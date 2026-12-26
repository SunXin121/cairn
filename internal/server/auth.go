package server

import (
	"context"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	sessionCookie          = "qj_s"
	sessionLifetime        = 30 * 24 * time.Hour
	sessionTouchThrottleMs = 60_000
	pbkdf2Iter             = 600_000
	maxLoginFails          = 5
	loginLockout           = 10 * time.Minute

	sessionCacheShards   = 16
	sessionCachePerShard = 1024
	loginLimiterMaxItems = 16384
)

var reUsername = regexp.MustCompile(`^[a-zA-Z0-9_.-]{2,32}$`)

type User struct {
	ID          string `json:"id"`
	Username    string `json:"username"`
	DisplayName string `json:"display_name"`
	Avatar      string `json:"avatar"`
	Role        string `json:"role"` // "admin" | "user"
	Disabled    bool   `json:"disabled"`
	RepoCount   int    `json:"repo_count,omitempty"`
	CreatedAt   int64  `json:"created_at"`
	LastLoginAt *int64 `json:"last_login_at,omitempty"`
}

type UserLookupItem struct {
	ID          string `json:"id"`
	Username    string `json:"username"`
	DisplayName string `json:"display_name"`
	Avatar      string `json:"avatar"`
}

type userRecord struct {
	User
	PasswordHash string
	PwVer        int64
	UpdatedAt    int64
}

type ctxKey int

const (
	ctxKeyUser ctxKey = iota + 1
	ctxKeySessionID
	ctxKeyClipUserID
)

// ---------- Sharded In-Memory Session LRU + Async Touch Buffer ----------

type sessionCacheNode struct {
	sid       string
	rawToken  string
	user      User
	lastSeen  int64
	expiresAt int64
	prev      *sessionCacheNode
	next      *sessionCacheNode
}

type sessionCacheShard struct {
	mu    sync.Mutex
	dbPtr *sql.DB
	items map[string]*sessionCacheNode
	head  *sessionCacheNode
	tail  *sessionCacheNode
}

type shardedSessionCache struct {
	shards  [sessionCacheShards]sessionCacheShard
	touchMu sync.Mutex
	touches map[string]int64
}

func fnvShard(s string, mask uint32) uint32 {
	var h uint32 = 2166136261
	for i := 0; i < len(s); i++ {
		h ^= uint32(s[i])
		h *= 16777619
	}
	return h & mask
}

func (sh *sessionCacheShard) removeNodeLocked(n *sessionCacheNode) {
	if n.prev != nil {
		n.prev.next = n.next
	} else {
		sh.head = n.next
	}
	if n.next != nil {
		n.next.prev = n.prev
	} else {
		sh.tail = n.prev
	}
	n.prev, n.next = nil, nil
}

func (sh *sessionCacheShard) pushFrontLocked(n *sessionCacheNode) {
	n.prev = nil
	n.next = sh.head
	if sh.head != nil {
		sh.head.prev = n
	} else {
		sh.tail = n
	}
	sh.head = n
}

func (c *shardedSessionCache) get(db *sql.DB, sid, token string, nowMs int64) (*User, int64, bool) {
	sh := &c.shards[fnvShard(sid, sessionCacheShards-1)]
	sh.mu.Lock()
	defer sh.mu.Unlock()
	if sh.dbPtr != db || sh.items == nil {
		return nil, 0, false
	}
	n, ok := sh.items[sid]
	if !ok {
		return nil, 0, false
	}
	if n.expiresAt <= nowMs {
		sh.removeNodeLocked(n)
		delete(sh.items, sid)
		return nil, 0, false
	}
	if subtle.ConstantTimeCompare([]byte(n.rawToken), []byte(token)) != 1 {
		return nil, 0, false
	}
	if sh.head != n {
		sh.removeNodeLocked(n)
		sh.pushFrontLocked(n)
	}
	uCopy := n.user
	return &uCopy, n.lastSeen, true
}

func (c *shardedSessionCache) put(db *sql.DB, sid, rawToken string, u User, lastSeen, expiresAt int64) {
	sh := &c.shards[fnvShard(sid, sessionCacheShards-1)]
	sh.mu.Lock()
	defer sh.mu.Unlock()
	if sh.dbPtr != db || sh.items == nil {
		sh.dbPtr = db
		sh.items = make(map[string]*sessionCacheNode, 32)
		sh.head, sh.tail = nil, nil
	}
	if existing, ok := sh.items[sid]; ok {
		existing.rawToken = rawToken
		existing.user = u
		existing.lastSeen = lastSeen
		existing.expiresAt = expiresAt
		if sh.head != existing {
			sh.removeNodeLocked(existing)
			sh.pushFrontLocked(existing)
		}
		return
	}
	for len(sh.items) >= sessionCachePerShard && sh.tail != nil {
		victim := sh.tail
		sh.removeNodeLocked(victim)
		delete(sh.items, victim.sid)
	}
	n := &sessionCacheNode{
		sid:       sid,
		rawToken:  rawToken,
		user:      u,
		lastSeen:  lastSeen,
		expiresAt: expiresAt,
	}
	sh.items[sid] = n
	sh.pushFrontLocked(n)
}

func (c *shardedSessionCache) markTouched(sid string, nowMs int64) {
	sh := &c.shards[fnvShard(sid, sessionCacheShards-1)]
	sh.mu.Lock()
	if sh.items != nil {
		if n, ok := sh.items[sid]; ok {
			n.lastSeen = nowMs
		}
	}
	sh.mu.Unlock()

	c.touchMu.Lock()
	if c.touches == nil {
		c.touches = map[string]int64{}
	}
	c.touches[sid] = nowMs
	c.touchMu.Unlock()
}

func (c *shardedSessionCache) deleteSession(sid string) {
	sh := &c.shards[fnvShard(sid, sessionCacheShards-1)]
	sh.mu.Lock()
	if sh.items != nil {
		if n, ok := sh.items[sid]; ok {
			sh.removeNodeLocked(n)
			delete(sh.items, sid)
		}
	}
	sh.mu.Unlock()

	c.touchMu.Lock()
	delete(c.touches, sid)
	c.touchMu.Unlock()
}

func (c *shardedSessionCache) deleteUserSessions(userID string, exceptSID string) {
	for i := range c.shards {
		sh := &c.shards[i]
		sh.mu.Lock()
		for sid, n := range sh.items {
			if n.user.ID == userID && sid != exceptSID {
				sh.removeNodeLocked(n)
				delete(sh.items, sid)
			}
		}
		sh.mu.Unlock()
	}
}

func (c *shardedSessionCache) clear() {
	for i := range c.shards {
		sh := &c.shards[i]
		sh.mu.Lock()
		sh.dbPtr = nil
		clear(sh.items)
		sh.head, sh.tail = nil, nil
		sh.mu.Unlock()
	}
	c.touchMu.Lock()
	clear(c.touches)
	c.touchMu.Unlock()
}

func (s *Server) flushSessionTouches() {
	if s == nil || s.db == nil {
		return
	}
	s.sessionCache.touchMu.Lock()
	if len(s.sessionCache.touches) == 0 {
		s.sessionCache.touchMu.Unlock()
		return
	}
	pending := s.sessionCache.touches
	s.sessionCache.touches = map[string]int64{}
	s.sessionCache.touchMu.Unlock()

	_ = s.withTx(func(tx *sql.Tx) error {
		stmt, err := tx.Prepare(`UPDATE sessions SET last_seen = ? WHERE id = ? AND last_seen < ?`)
		if err != nil {
			return err
		}
		defer stmt.Close()
		for sid, ts := range pending {
			_, _ = stmt.Exec(ts, sid, ts)
		}
		return nil
	})
}

func sleepWithContext(r *http.Request, d time.Duration) {
	if r == nil {
		time.Sleep(d)
		return
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
	case <-r.Context().Done():
	}
}

func (s *Server) withAuthContext(r *http.Request, u *User, sid string) *http.Request {
	ctx := context.WithValue(r.Context(), ctxKeyUser, u)
	ctx = context.WithValue(ctx, ctxKeySessionID, sid)
	return r.WithContext(ctx)
}

func (s *Server) defaultAdminUsername() string {
	s.authMu.RLock()
	u := s.defaultAdminUser
	s.authMu.RUnlock()
	if u != "" {
		return u
	}
	if cfgU := strings.TrimSpace(s.cfg.AdminUser); cfgU != "" {
		return cfgU
	}
	return "admin"
}

func (s *Server) isEnvLockedUser(u *User) bool {
	if u == nil || s.cfg.AdminPassword == "" {
		return false
	}
	s.authMu.RLock()
	envID := s.bootstrapEnvAdminID
	s.authMu.RUnlock()
	return envID != "" && u.ID == envID
}

func scanUserRecord(row rowScanner) (*userRecord, error) {
	var ur userRecord
	var disabledInt int
	err := row.Scan(
		&ur.ID, &ur.Username, &ur.DisplayName, &ur.Avatar,
		&ur.PasswordHash, &ur.Role, &disabledInt, &ur.PwVer,
		&ur.CreatedAt, &ur.UpdatedAt, &ur.LastLoginAt,
	)
	if err != nil {
		return nil, err
	}
	ur.Disabled = disabledInt != 0
	return &ur, nil
}

const userRecordCols = `id, username, display_name, avatar, password_hash, role, disabled, pw_ver, created_at, updated_at, last_login_at`

func (s *Server) loadUserByID(q querier, id string) (*userRecord, error) {
	return scanUserRecord(q.QueryRow(`SELECT `+userRecordCols+` FROM users WHERE id = ?`, id))
}

func (s *Server) loadUserByUsername(q querier, username string) (*userRecord, error) {
	return scanUserRecord(q.QueryRow(`SELECT `+userRecordCols+` FROM users WHERE username = ?`, strings.TrimSpace(username)))
}

func (s *Server) loadUserWithRepoCount(q querier, id string) (*User, error) {
	var u User
	var disabledInt int
	err := q.QueryRow(`SELECT u.id, u.username, u.display_name, u.avatar, u.role, u.disabled, u.created_at, u.last_login_at,
  (SELECT COUNT(*) FROM repos r WHERE r.owner_id = u.id AND r.deleted_at IS NULL)
FROM users u WHERE u.id = ?`, id).
		Scan(&u.ID, &u.Username, &u.DisplayName, &u.Avatar, &u.Role, &disabledInt, &u.CreatedAt, &u.LastLoginAt, &u.RepoCount)
	if err != nil {
		return nil, err
	}
	u.Disabled = disabledInt != 0
	return &u, nil
}

// initAuth prepares the session secret, clears in-memory caches (including after hot-restore),
// and bootstraps the initial admin user.
func (s *Server) initAuth() error {
	s.clearAllCaches()

	adminUser := strings.TrimSpace(s.cfg.AdminUser)
	if adminUser == "" {
		adminUser = "admin"
	}
	if !reUsername.MatchString(adminUser) {
		return fmt.Errorf("invalid QINGJIAN_ADMIN_USER %q: must match ^[a-zA-Z0-9_.-]{2,32}$", adminUser)
	}

	if s.db == nil {
		secret := make([]byte, 32)
		rand.Read(secret)
		s.authMu.Lock()
		s.secret = secret
		s.defaultAdminUser = adminUser
		s.bootstrapEnvAdminID = ""
		s.pwVerified.Store(nil)
		s.authMu.Unlock()
		s.pwCache = sync.Map{}
		return nil
	}

	var secret []byte
	if v, ok := s.getSetting("session_secret"); ok {
		secret, _ = hex.DecodeString(v)
	}
	if len(secret) != 32 {
		secret = make([]byte, 32)
		rand.Read(secret)
		if err := s.setSetting("session_secret", hex.EncodeToString(secret)); err != nil {
			return err
		}
	}

	var envAdminID string
	ts := now()

	if s.cfg.AdminPassword != "" {
		existing, err := s.loadUserByUsername(s.roDB(), adminUser)
		if errors.Is(err, sql.ErrNoRows) {
			h, herr := hashPassword(s.cfg.AdminPassword)
			if herr != nil {
				return herr
			}
			envAdminID = newID()
			if _, ierr := s.db.Exec(`INSERT INTO users(id, username, display_name, avatar, password_hash, role, disabled, pw_ver, created_at, updated_at)
VALUES(?, ?, ?, '', ?, 'admin', 0, 1, ?, ?)`,
				envAdminID, adminUser, adminUser, h, ts, ts); ierr != nil {
				return ierr
			}
		} else if err != nil {
			return err
		} else {
			envAdminID = existing.ID
			nextHash := existing.PasswordHash
			needHashUpdate := !verifyHash(s.cfg.AdminPassword, existing.PasswordHash)
			if needHashUpdate {
				var herr error
				nextHash, herr = hashPassword(s.cfg.AdminPassword)
				if herr != nil {
					return herr
				}
			}
			if needHashUpdate || existing.Role != "admin" || existing.Disabled {
				if _, uerr := s.db.Exec(`UPDATE users SET password_hash = ?, role = 'admin', disabled = 0, updated_at = ? WHERE id = ?`,
					nextHash, ts, existing.ID); uerr != nil {
					return uerr
				}
			}
		}
	} else {
		// Support pre-seeded admin_password_hash setting used by tests, consuming it into users table.
		if legacyHash, ok := s.getSetting("admin_password_hash"); ok && strings.TrimSpace(legacyHash) != "" {
			existing, err := s.loadUserByUsername(s.roDB(), adminUser)
			if errors.Is(err, sql.ErrNoRows) {
				if _, ierr := s.db.Exec(`INSERT INTO users(id, username, display_name, avatar, password_hash, role, disabled, pw_ver, created_at, updated_at)
VALUES(?, ?, ?, '', ?, 'admin', 0, 1, ?, ?)`,
					newID(), adminUser, adminUser, legacyHash, ts, ts); ierr != nil {
					return ierr
				}
			} else if err != nil {
				return err
			} else {
				if _, uerr := s.db.Exec(`UPDATE users SET password_hash = ?, role = 'admin', disabled = 0, pw_ver = pw_ver + 1, updated_at = ? WHERE id = ?`,
					legacyHash, ts, existing.ID); uerr != nil {
					return uerr
				}
			}
			_, _ = s.db.Exec(`DELETE FROM settings WHERE key = 'admin_password_hash'`)
		} else {
			var userCount int
			if err := s.roDB().QueryRow(`SELECT COUNT(*) FROM users`).Scan(&userCount); err != nil {
				return err
			}
			if userCount == 0 {
				pw := randString(16)
				h, err := hashPassword(pw)
				if err != nil {
					return err
				}
				if _, err := s.db.Exec(`INSERT INTO users(id, username, display_name, avatar, password_hash, role, disabled, pw_ver, created_at, updated_at)
VALUES(?, ?, ?, '', ?, 'admin', 0, 1, ?, ?)`,
					newID(), adminUser, adminUser, h, ts, ts); err != nil {
					return err
				}
				log.Printf("============================================================")
				log.Printf(" No QINGJIAN_ADMIN_PASSWORD set. Generated bootstrap admin:")
				log.Printf("     Username: %s", adminUser)
				log.Printf("     Password: %s", pw)
				log.Printf(" Set QINGJIAN_ADMIN_USER / QINGJIAN_ADMIN_PASSWORD to customize.")
				log.Printf("============================================================")
			}
		}
	}

	s.authMu.Lock()
	s.secret = secret
	s.defaultAdminUser = adminUser
	s.bootstrapEnvAdminID = envAdminID
	s.pwVerified.Store(nil)
	s.authMu.Unlock()
	s.pwCache = sync.Map{}
	return nil
}

func (s *Server) secretBytes() []byte {
	s.authMu.RLock()
	defer s.authMu.RUnlock()
	return s.secret
}

func hashPassword(pw string) (string, error) {
	salt := make([]byte, 16)
	rand.Read(salt)
	key, err := pbkdf2.Key(sha256.New, pw, salt, pbkdf2Iter, 32)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("pbkdf2$%d$%x$%x", pbkdf2Iter, salt, key), nil
}

func verifyHash(pw, stored string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 4 || parts[0] != "pbkdf2" {
		return false
	}
	iter, err := strconv.Atoi(parts[1])
	if err != nil {
		return false
	}
	salt, err1 := hex.DecodeString(parts[2])
	want, err2 := hex.DecodeString(parts[3])
	if err1 != nil || err2 != nil {
		return false
	}
	got, err := pbkdf2.Key(sha256.New, pw, salt, iter, len(want))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(got, want) == 1
}

func (s *Server) verifyUserPassword(ur *userRecord, pw string) bool {
	if ur == nil {
		return false
	}
	if s.isEnvLockedUser(&ur.User) {
		a := sha256.Sum256([]byte(pw))
		b := sha256.Sum256([]byte(s.cfg.AdminPassword))
		return subtle.ConstantTimeCompare(a[:], b[:]) == 1
	}
	secret := s.secretBytes()
	m := hmac.New(sha256.New, secret)
	m.Write([]byte(ur.PasswordHash))
	m.Write([]byte{0})
	m.Write([]byte(pw))
	digest := m.Sum(nil)
	if known, ok := s.pwCache.Load(ur.ID); ok {
		if kb, ok2 := known.([]byte); ok2 && hmac.Equal(kb, digest) {
			return true
		}
	}
	if !verifyHash(pw, ur.PasswordHash) {
		return false
	}
	s.pwCache.Store(ur.ID, digest)
	return true
}

// checkPassword verifies pw against the default admin user (or bare unit-test Server fields when db == nil).
func (s *Server) checkPassword(pw string) bool {
	if s.db != nil {
		ur, err := s.loadUserByUsername(s.roDB(), s.defaultAdminUsername())
		if err != nil || ur.Disabled {
			return false
		}
		return s.verifyUserPassword(ur, pw)
	}
	if s.cfg.AdminPassword != "" {
		a := sha256.Sum256([]byte(pw))
		b := sha256.Sum256([]byte(s.cfg.AdminPassword))
		return subtle.ConstantTimeCompare(a[:], b[:]) == 1
	}
	s.authMu.RLock()
	secret := s.secret
	stored := s.storedHash
	s.authMu.RUnlock()
	m := hmac.New(sha256.New, secret)
	m.Write([]byte(pw))
	digest := m.Sum(nil)
	if known := s.pwVerified.Load(); known != nil && hmac.Equal(*known, digest) {
		return true
	}
	if !verifyHash(pw, stored) {
		return false
	}
	s.pwVerified.Store(&digest)
	return true
}

// sign signs payload with HMAC-SHA256 bound to s.secret.
func (s *Server) sign(payload string) string {
	secret := s.secretBytes()
	m := hmac.New(sha256.New, secret)
	m.Write([]byte("cairn-sig-v1|" + payload))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func (s *Server) createSessionRowForUser(userID, userAgent, ip string) (sessionID, token string, exp time.Time, err error) {
	exp = time.Now().Add(sessionLifetime)
	sessionID = randString(20)
	payload := sessionID + "." + strconv.FormatInt(exp.Unix(), 10)
	token = payload + "." + s.sign(payload)
	if s.db == nil {
		return sessionID, token, exp, nil
	}
	ua := strings.TrimSpace(userAgent)
	if len(ua) > 512 {
		ua = ua[:512]
	}
	t := now()
	_, err = s.db.Exec(`INSERT INTO sessions(id, user_id, token_hash, user_agent, ip, created_at, last_seen, expires_at)
VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
		sessionID, userID, sha256Hex(token), ua, ip, t, t, exp.UnixMilli())
	if err != nil {
		return "", "", time.Time{}, err
	}
	return sessionID, token, exp, nil
}

func (s *Server) issueSessionForUser(w http.ResponseWriter, r *http.Request, userID string) (string, error) {
	sid, token, exp, err := s.createSessionRowForUser(userID, r.UserAgent(), s.clientIP(r))
	if err != nil {
		return "", err
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    token,
		Path:     "/",
		Expires:  exp,
		HttpOnly: true,
		Secure:   s.isSecure(r),
		SameSite: http.SameSiteLaxMode,
	})
	return sid, nil
}

func (s *Server) currentUserFromToken(token string, touch bool) (string, *User, bool) {
	d1 := strings.IndexByte(token, '.')
	if d1 < 0 {
		return "", nil, false
	}
	d2Rel := strings.IndexByte(token[d1+1:], '.')
	if d2Rel >= 0 {
		d2 := d1 + 1 + d2Rel
		if strings.IndexByte(token[d2+1:], '.') >= 0 {
			return "", nil, false
		}
		sid := token[:d1]
		expStr := token[d1+1 : d2]
		sig := token[d2+1:]
		if sid == "" {
			return "", nil, false
		}

		if s.db != nil {
			nowMs := now()
			ro := s.roDB()
			if cachedUser, lastSeen, hit := s.sessionCache.get(ro, sid, token, nowMs); hit {
				if touch && nowMs-lastSeen >= sessionTouchThrottleMs {
					s.sessionCache.markTouched(sid, nowMs)
				}
				return sid, cachedUser, true
			}
		}

		payload := token[:d2]
		if !hmac.Equal([]byte(sig), []byte(s.sign(payload))) {
			return "", nil, false
		}
		expUnix, err := strconv.ParseInt(expStr, 10, 64)
		if err != nil || time.Now().Unix() >= expUnix {
			return "", nil, false
		}
		if s.db == nil {
			adm := s.defaultAdminUsername()
			return sid, &User{ID: "admin", Username: adm, DisplayName: adm, Role: "admin"}, true
		}

		ro := s.roDB()
		var (
			storedHash          string
			lastSeen, expiresAt int64
			u                   User
			disabledInt         int
		)
		err = ro.QueryRow(`SELECT s.token_hash, s.last_seen, s.expires_at,
  u.id, u.username, u.display_name, u.avatar, u.role, u.disabled, u.created_at, u.last_login_at
FROM sessions s
JOIN users u ON u.id = s.user_id
WHERE s.id = ? AND u.disabled = 0`, sid).
			Scan(&storedHash, &lastSeen, &expiresAt,
				&u.ID, &u.Username, &u.DisplayName, &u.Avatar, &u.Role, &disabledInt, &u.CreatedAt, &u.LastLoginAt)
		if err != nil || disabledInt != 0 {
			return "", nil, false
		}
		wantHash := sha256Hex(token)
		if subtle.ConstantTimeCompare([]byte(storedHash), []byte(wantHash)) != 1 {
			return "", nil, false
		}
		nowMs := now()
		if expiresAt <= nowMs {
			return "", nil, false
		}
		s.sessionCache.put(ro, sid, token, u, lastSeen, expiresAt)
		if touch && nowMs-lastSeen >= sessionTouchThrottleMs {
			s.sessionCache.markTouched(sid, nowMs)
		}
		return sid, &u, true
	}

	// Legacy 2-part token (supported only when s.db == nil in bare unit tests)
	if s.db != nil {
		return "", nil, false
	}
	payload, sig := token[:d1], token[d1+1:]
	if !hmac.Equal([]byte(sig), []byte(s.sign(payload))) {
		return "", nil, false
	}
	expUnix, err := strconv.ParseInt(payload, 10, 64)
	if err != nil || time.Now().Unix() >= expUnix {
		return "", nil, false
	}
	adm := s.defaultAdminUsername()
	return "legacy", &User{ID: "admin", Username: adm, DisplayName: adm, Role: "admin"}, true
}

func (s *Server) currentUserFromSession(r *http.Request, touch bool) (string, *User, bool) {
	if r == nil {
		return "", nil, false
	}
	if u, ok := r.Context().Value(ctxKeyUser).(*User); ok && u != nil && !u.Disabled {
		sid, _ := r.Context().Value(ctxKeySessionID).(string)
		return sid, u, true
	}
	c, err := r.Cookie(sessionCookie)
	if err != nil {
		return "", nil, false
	}
	return s.currentUserFromToken(c.Value, touch)
}

func (s *Server) currentUser(r *http.Request) *User {
	_, u, ok := s.currentUserFromSession(r, true)
	if !ok {
		return nil
	}
	return u
}

func (s *Server) currentSessionID(r *http.Request) (string, bool) {
	sid, _, ok := s.currentUserFromSession(r, true)
	return sid, ok
}

func (s *Server) isSecure(r *http.Request) bool {
	return r.TLS != nil || (s.cfg.TrustProxy && r.Header.Get("X-Forwarded-Proto") == "https")
}

func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			if ip := strings.TrimSpace(xff[strings.LastIndex(xff, ",")+1:]); ip != "" {
				return ip
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// sameOrigin rejects cross-site state-changing requests (defence in depth on top of SameSite=Lax).
func (s *Server) sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.User != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	host := r.Host
	if fh := r.Header.Get("X-Forwarded-Host"); s.cfg.TrustProxy && fh != "" {
		host = fh
	}
	scheme := "http"
	if s.isSecure(r) {
		scheme = "https"
	}
	return u.Scheme == scheme && strings.EqualFold(u.Host, host)
}

func (s *Server) requireAuth(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sid, u, ok := s.currentUserFromSession(r, true)
		if !ok || u == nil || u.Disabled {
			httpError(w, http.StatusUnauthorized, "未登录")
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead && !s.sameOrigin(r) {
			httpError(w, http.StatusForbidden, "跨站请求被拒绝")
			return
		}
		h(w, s.withAuthContext(r, u, sid))
	})
}

func (s *Server) requireSysAdmin(h http.HandlerFunc) http.Handler {
	return s.requireAuth(func(w http.ResponseWriter, r *http.Request) {
		u := s.currentUser(r)
		if u == nil || u.Role != "admin" {
			httpError(w, http.StatusForbidden, "需要管理员权限")
			return
		}
		h(w, r)
	})
}

// ---- audit logging ----

type AuditLogEntry struct {
	ID        int64           `json:"id"`
	Actor     string          `json:"actor"`
	Action    string          `json:"action"`
	Target    string          `json:"target"`
	IP        string          `json:"ip"`
	Detail    json.RawMessage `json:"detail"`
	CreatedAt int64           `json:"created_at"`
}

func (s *Server) audit(actor, action, target, ip string, detail map[string]any) {
	if s == nil || s.db == nil {
		return
	}
	raw := "{}"
	if len(detail) > 0 {
		if b, err := json.Marshal(detail); err == nil {
			raw = string(b)
		}
	}
	if _, err := s.db.Exec(`INSERT INTO audit_logs(actor, action, target, ip, detail, created_at) VALUES(?, ?, ?, ?, ?, ?)`,
		actor, action, target, ip, raw, now()); err != nil {
		logInternal(2, err)
	}
}

// GET /api/audit-logs?limit=100 (requireSysAdmin)
func (s *Server) listAuditLogs(w http.ResponseWriter, r *http.Request) {
	limit := 100
	if q := strings.TrimSpace(r.URL.Query().Get("limit")); q != "" {
		if n, err := strconv.Atoi(q); err == nil && n > 0 {
			limit = min(n, 500)
		}
	}
	rows, err := s.roDB().Query(`SELECT id, actor, action, target, ip, detail, created_at
FROM audit_logs ORDER BY id DESC LIMIT ?`, limit)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	logs := []AuditLogEntry{}
	for rows.Next() {
		var item AuditLogEntry
		var detailStr string
		if err := rows.Scan(&item.ID, &item.Actor, &item.Action, &item.Target, &item.IP, &detailStr, &item.CreatedAt); err != nil {
			serverError(w, r, err)
			return
		}
		if json.Valid([]byte(detailStr)) {
			item.Detail = json.RawMessage(detailStr)
		} else {
			item.Detail = json.RawMessage(`{}`)
		}
		logs = append(logs, item)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"logs": logs})
}

// PATCH /api/settings (requireSysAdmin)
func (s *Server) updateSettings(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	actor := "admin"
	if cur != nil {
		actor = cur.Username
	}
	var in struct {
		PublicSiteIndex *bool `json:"public_site_index"`
		AllowRegister   *bool `json:"allow_register"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if in.PublicSiteIndex != nil {
		val := "0"
		if *in.PublicSiteIndex {
			val = "1"
		}
		if err := s.setSetting("public_site_index", val); err != nil {
			serverError(w, r, err)
			return
		}
		s.audit(actor, "settings.update", "public_site_index", s.clientIP(r), map[string]any{
			"public_site_index": *in.PublicSiteIndex,
		})
	}
	if in.AllowRegister != nil {
		val := "0"
		if *in.AllowRegister {
			val = "1"
		}
		if err := s.setSetting("allow_register", val); err != nil {
			serverError(w, r, err)
			return
		}
		s.audit(actor, "settings.update", "allow_register", s.clientIP(r), map[string]any{
			"allow_register": *in.AllowRegister,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                true,
		"public_site_index": s.publicSiteIndexEnabled(),
		"allow_register":    s.allowRegisterEnabled(),
	})
}

// ---- login rate limiting (fixed 16,384-slot O(1) doubly-linked LRU) ----

type loginLimiter struct {
	mu    sync.Mutex
	fails map[string]*failRecord
	head  *failRecord
	tail  *failRecord
}

type failRecord struct {
	ip    string
	count int
	until time.Time
	last  time.Time
	prev  *failRecord
	next  *failRecord
}

func newLoginLimiter() *loginLimiter {
	return &loginLimiter{fails: make(map[string]*failRecord, 64)}
}

func (l *loginLimiter) unlinkLocked(rec *failRecord) {
	if rec.prev != nil {
		rec.prev.next = rec.next
	} else {
		l.head = rec.next
	}
	if rec.next != nil {
		rec.next.prev = rec.prev
	} else {
		l.tail = rec.prev
	}
	rec.prev, rec.next = nil, nil
}

func (l *loginLimiter) pushFrontLocked(rec *failRecord) {
	rec.prev = nil
	rec.next = l.head
	if l.head != nil {
		l.head.prev = rec
	} else {
		l.tail = rec
	}
	l.head = rec
}

func (l *loginLimiter) blocked(ip string) (bool, time.Duration) {
	if l == nil {
		return false, 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	rec := l.fails[ip]
	if rec == nil {
		return false, 0
	}
	if d := time.Until(rec.until); d > 0 {
		if l.head != rec {
			l.unlinkLocked(rec)
			l.pushFrontLocked(rec)
		}
		return true, d
	}
	return false, 0
}

func (l *loginLimiter) fail(ip string) {
	if l == nil {
		return
	}
	nowT := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.fails == nil {
		l.fails = make(map[string]*failRecord, 64)
	}
	rec := l.fails[ip]
	if rec != nil {
		if nowT.Sub(rec.last) > loginLockout {
			rec.count = 0
			rec.until = time.Time{}
		}
		if l.head != rec {
			l.unlinkLocked(rec)
			l.pushFrontLocked(rec)
		}
	} else {
		for len(l.fails) >= loginLimiterMaxItems && l.tail != nil {
			victim := l.tail
			l.unlinkLocked(victim)
			delete(l.fails, victim.ip)
		}
		rec = &failRecord{ip: ip}
		l.fails[ip] = rec
		l.pushFrontLocked(rec)
	}
	rec.count++
	rec.last = nowT
	if rec.count >= maxLoginFails {
		rec.until = nowT.Add(loginLockout)
		rec.count = 0
	}
}

func (l *loginLimiter) reset(ip string) {
	if l == nil {
		return
	}
	l.mu.Lock()
	if rec := l.fails[ip]; rec != nil {
		l.unlinkLocked(rec)
		delete(l.fails, ip)
	}
	l.mu.Unlock()
}

// ---- auth, registration, profile & session handlers ----

type SessionView struct {
	ID        string `json:"id"`
	IP        string `json:"ip"`
	UserAgent string `json:"user_agent"`
	CreatedAt int64  `json:"created_at"`
	LastSeen  int64  `json:"last_seen"`
	Current   bool   `json:"current"`
}

// POST /api/auth/login (runs outside outer withDBReadLock so failed login sleep never holds dbMu.RLock)
func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if !s.sameOrigin(r) {
		httpError(w, http.StatusForbidden, "跨站请求被拒绝")
		return
	}
	ip := s.clientIP(r)
	if blocked, d := s.limiter.blocked(ip); blocked {
		httpError(w, http.StatusTooManyRequests, fmt.Sprintf("尝试次数过多，请 %d 分钟后再试", int(d.Minutes())+1))
		return
	}
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
		TOTPCode string `json:"totp_code"`
	}
	if err := readJSON(r, &body); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}

	s.dbMu.RLock()
	username := strings.TrimSpace(body.Username)
	if username == "" {
		username = s.defaultAdminUsername()
	}

	ur, err := s.loadUserByUsername(s.roDB(), username)
	if err != nil || !s.verifyUserPassword(ur, body.Password) {
		s.limiter.fail(ip)
		s.audit("anonymous", "auth.login.fail", username, ip, map[string]any{"reason": "bad_password"})
		s.dbMu.RUnlock()
		sleepWithContext(r, 400*time.Millisecond)
		httpError(w, http.StatusUnauthorized, "用户名或密码错误")
		return
	}
	if ur.Disabled {
		s.dbMu.RUnlock()
		httpError(w, http.StatusForbidden, "该账号已被禁用")
		return
	}

	totpActive := s.userTOTPEnabled(ur.ID)
	usedRecovery := false
	if totpActive {
		code := strings.TrimSpace(body.TOTPCode)
		if code == "" {
			s.dbMu.RUnlock()
			writeJSON(w, http.StatusAccepted, map[string]any{"totp_required": true})
			return
		}
		validTOTP := false
		validTOTP, usedRecovery = s.verifyUserTOTPOrRecovery(ur.ID, code)
		if !validTOTP {
			s.limiter.fail(ip)
			s.audit(ur.Username, "auth.totp.fail", ur.ID, ip, nil)
			s.dbMu.RUnlock()
			sleepWithContext(r, 400*time.Millisecond)
			httpError(w, http.StatusUnauthorized, "两步验证码或恢复码无效")
			return
		}
	}

	s.limiter.reset(ip)
	loginAt := now()
	if _, err := s.db.Exec(`UPDATE users SET last_login_at = ? WHERE id = ?`, loginAt, ur.ID); err != nil {
		s.dbMu.RUnlock()
		serverError(w, r, err)
		return
	}
	ur.User.LastLoginAt = &loginAt

	sid, err := s.issueSessionForUser(w, r, ur.ID)
	if err != nil {
		s.dbMu.RUnlock()
		serverError(w, r, err)
		return
	}
	if usedRecovery {
		s.audit(ur.Username, "auth.totp.recovery_used", sid, ip, nil)
	}
	s.audit(ur.Username, "auth.login", sid, ip, map[string]any{"totp": totpActive})
	s.dbMu.RUnlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":   true,
		"user": ur.User,
	})
}

// POST /api/auth/register
func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	if !s.sameOrigin(r) {
		httpError(w, http.StatusForbidden, "跨站请求被拒绝")
		return
	}
	ip := s.clientIP(r)
	if blocked, d := s.limiter.blocked(ip); blocked {
		httpError(w, http.StatusTooManyRequests, fmt.Sprintf("尝试次数过多，请 %d 分钟后再试", int(d.Minutes())+1))
		return
	}
	if !s.allowRegisterEnabled() {
		httpError(w, http.StatusForbidden, "当前未开放注册")
		return
	}

	var body struct {
		Username    string `json:"username"`
		DisplayName string `json:"display_name"`
		Password    string `json:"password"`
	}
	if err := readJSON(r, &body); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	username := strings.TrimSpace(body.Username)
	if !reUsername.MatchString(username) {
		httpError(w, http.StatusBadRequest, "用户名需为 2-32 位字母、数字或 _ . -")
		return
	}
	if utf8.RuneCountInString(body.Password) < 8 {
		httpError(w, http.StatusBadRequest, "密码长度至少为 8 位")
		return
	}
	displayName := strings.TrimSpace(body.DisplayName)
	if displayName == "" {
		displayName = username
	}
	if runes := []rune(displayName); len(runes) > 64 {
		displayName = string(runes[:64])
	}

	// Fast duplicate username check before expensive 600k-iteration PBKDF2
	if s.db != nil {
		var exists int
		if err := s.roDB().QueryRow(`SELECT EXISTS(SELECT 1 FROM users WHERE username = ?)`, username).Scan(&exists); err == nil && exists == 1 {
			httpError(w, http.StatusConflict, "该用户名已被占用")
			return
		}
	}

	pwHash, err := hashPassword(body.Password)
	if err != nil {
		serverError(w, r, err)
		return
	}
	ts := now()
	u := User{
		ID:          newID(),
		Username:    username,
		DisplayName: displayName,
		Avatar:      "",
		Role:        "user",
		Disabled:    false,
		CreatedAt:   ts,
		LastLoginAt: &ts,
	}
	if _, err := s.db.Exec(`INSERT INTO users(id, username, display_name, avatar, password_hash, role, disabled, pw_ver, created_at, updated_at, last_login_at)
VALUES(?, ?, ?, '', ?, 'user', 0, 1, ?, ?, ?)`,
		u.ID, u.Username, u.DisplayName, pwHash, ts, ts, ts); err != nil {
		if strings.Contains(err.Error(), "UNIQUE") {
			httpError(w, http.StatusConflict, "该用户名已被占用")
			return
		}
		serverError(w, r, err)
		return
	}

	if _, err := s.issueSessionForUser(w, r, u.ID); err != nil {
		serverError(w, r, err)
		return
	}
	s.audit(u.Username, "auth.register", u.ID, ip, map[string]any{"username": u.Username})
	writeJSON(w, http.StatusCreated, map[string]any{
		"ok":   true,
		"user": u,
	})
}

// PATCH /api/auth/profile (requireAuth)
func (s *Server) handleUpdateProfile(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	var in struct {
		DisplayName *string `json:"display_name"`
		Avatar      *string `json:"avatar"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	ur, err := s.loadUserByID(s.roDB(), cur.ID)
	if err != nil {
		httpError(w, http.StatusUnauthorized, "未登录")
		return
	}
	displayName := ur.DisplayName
	if in.DisplayName != nil {
		displayName = strings.TrimSpace(*in.DisplayName)
		if displayName == "" {
			displayName = ur.Username
		}
		if runes := []rune(displayName); len(runes) > 64 {
			displayName = string(runes[:64])
		}
	}
	avatar := ur.Avatar
	if in.Avatar != nil {
		avatar = strings.TrimSpace(*in.Avatar)
		if len(avatar) > 512 {
			httpError(w, http.StatusBadRequest, "头像地址超出长度限制")
			return
		}
	}
	ts := now()
	if _, err := s.db.Exec(`UPDATE users SET display_name = ?, avatar = ?, updated_at = ? WHERE id = ?`,
		displayName, avatar, ts, cur.ID); err != nil {
		serverError(w, r, err)
		return
	}
	s.sessionCache.deleteUserSessions(cur.ID, "")
	updated, err := s.loadUserByID(s.roDB(), cur.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":   true,
		"user": updated.User,
	})
}

// POST /api/auth/logout
func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if s.db != nil {
		if c, err := r.Cookie(sessionCookie); err == nil {
			if sid, u, valid := s.currentUserFromToken(c.Value, false); valid {
				s.sessionCache.deleteSession(sid)
				_, _ = s.db.Exec(`DELETE FROM sessions WHERE id = ?`, sid)
				actor := "user"
				if u != nil {
					actor = u.Username
				}
				s.audit(actor, "auth.logout", sid, s.clientIP(r), nil)
			}
		}
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookie,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   s.isSecure(r),
		SameSite: http.SameSiteLaxMode,
	})
	ok(w)
}

// GET /api/auth/me
func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	_, u, ok := s.currentUserFromSession(r, true)
	if ok && u != nil && !u.Disabled {
		writeJSON(w, http.StatusOK, map[string]any{
			"authenticated":     true,
			"admin":             u.Role == "admin",
			"allow_register":    s.allowRegisterEnabled(),
			"has_passkey":       s.userHasPasskeys(u.ID),
			"totp_enabled":      s.userTOTPEnabled(u.ID),
			"password_from_env": s.isEnvLockedUser(u),
			"user":              u,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"authenticated":     false,
		"admin":             false,
		"allow_register":    s.allowRegisterEnabled(),
		"has_passkey":       s.anyActiveUserHasPasskeys(),
		"totp_enabled":      false,
		"password_from_env": false,
		"user":              nil,
	})
}

// GET /api/auth/sessions (requireAuth)
func (s *Server) listSessions(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	s.flushSessionTouches()
	nowMs := now()
	curID, _ := s.currentSessionID(r)

	rows, err := s.roDB().Query(`SELECT id, ip, user_agent, created_at, last_seen
FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen DESC, created_at DESC`, cur.ID, nowMs)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	list := []SessionView{}
	for rows.Next() {
		var sv SessionView
		if err := rows.Scan(&sv.ID, &sv.IP, &sv.UserAgent, &sv.CreatedAt, &sv.LastSeen); err != nil {
			serverError(w, r, err)
			return
		}
		sv.Current = sv.ID == curID
		list = append(list, sv)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessions": list})
}

// DELETE /api/auth/sessions/{id} (requireAuth)
func (s *Server) revokeSession(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	curID, _ := s.currentSessionID(r)
	res, err := s.db.Exec(`DELETE FROM sessions WHERE id = ? AND user_id = ?`, id, cur.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		httpError(w, http.StatusNotFound, "会话不存在")
		return
	}
	s.sessionCache.deleteSession(id)
	s.audit(cur.Username, "auth.session.revoke", id, s.clientIP(r), nil)
	if id == curID {
		http.SetCookie(w, &http.Cookie{
			Name:     sessionCookie,
			Value:    "",
			Path:     "/",
			MaxAge:   -1,
			HttpOnly: true,
			Secure:   s.isSecure(r),
			SameSite: http.SameSiteLaxMode,
		})
	}
	ok(w)
}

// POST /api/auth/sessions/revoke-others (requireAuth)
func (s *Server) revokeOtherSessions(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	curID, _ := s.currentSessionID(r)
	res, err := s.db.Exec(`DELETE FROM sessions WHERE user_id = ? AND id != ?`, cur.ID, curID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	s.sessionCache.deleteUserSessions(cur.ID, curID)
	revoked, _ := res.RowsAffected()
	s.audit(cur.Username, "auth.session.revoke_others", curID, s.clientIP(r), map[string]any{"revoked": revoked})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "revoked": revoked})
}

// POST /api/auth/password (requireAuth)
func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	if s.isEnvLockedUser(cur) {
		httpError(w, http.StatusBadRequest, "当前管理密码由环境变量 QINGJIAN_ADMIN_PASSWORD 锁定，请修改环境变量后重启")
		return
	}
	ip := s.clientIP(r)
	if blocked, d := s.limiter.blocked(ip); blocked {
		httpError(w, http.StatusTooManyRequests, fmt.Sprintf("尝试次数过多，请 %d 分钟后再试", int(d.Minutes())+1))
		return
	}
	var body struct {
		CurrentPassword string `json:"current_password"`
		NewPassword     string `json:"new_password"`
	}
	if err := readJSON(r, &body); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if utf8.RuneCountInString(body.NewPassword) < 8 {
		httpError(w, http.StatusBadRequest, "新密码长度至少为 8 位")
		return
	}
	ur, err := s.loadUserByID(s.roDB(), cur.ID)
	if err != nil {
		httpError(w, http.StatusUnauthorized, "未登录")
		return
	}
	if !s.verifyUserPassword(ur, body.CurrentPassword) {
		s.limiter.fail(ip)
		s.audit(cur.Username, "auth.password.fail", cur.ID, ip, nil)
		time.Sleep(400 * time.Millisecond)
		httpError(w, http.StatusUnauthorized, "当前密码错误")
		return
	}
	s.limiter.reset(ip)

	newHash, err := hashPassword(body.NewPassword)
	if err != nil {
		serverError(w, r, err)
		return
	}
	ts := now()
	err = s.withTx(func(tx *sql.Tx) error {
		if _, err := tx.Exec(`UPDATE users SET password_hash = ?, pw_ver = pw_ver + 1, updated_at = ? WHERE id = ?`,
			newHash, ts, cur.ID); err != nil {
			return err
		}
		_, err := tx.Exec(`DELETE FROM sessions WHERE user_id = ?`, cur.ID)
		return err
	})
	if err != nil {
		serverError(w, r, err)
		return
	}
	s.pwCache.Delete(cur.ID)
	s.sessionCache.deleteUserSessions(cur.ID, "")

	sid, err := s.issueSessionForUser(w, r, cur.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	s.audit(cur.Username, "auth.password.change", sid, ip, nil)
	ok(w)
}

// ---- System Admin User Management (/api/admin/users*) & User Lookup (/api/users/lookup) ----

// GET /api/users/lookup?q=... (requireAuth)
func (s *Server) lookupUsers(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	var (
		rows *sql.Rows
		err  error
	)
	if q == "" {
		rows, err = s.roDB().Query(`SELECT id, username, display_name, avatar
FROM users
WHERE disabled = 0 AND id != ?
ORDER BY username ASC LIMIT 12`, cur.ID)
	} else {
		esc := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(strings.ToLower(q))
		sub := "%" + esc + "%"
		pref := esc + "%"
		rows, err = s.roDB().Query(`SELECT id, username, display_name, avatar
FROM users
WHERE disabled = 0 AND id != ?
  AND (lower(username) LIKE ? ESCAPE '\' OR lower(display_name) LIKE ? ESCAPE '\')
ORDER BY (lower(username) = ?) DESC, (lower(username) LIKE ? ESCAPE '\') DESC, username ASC
LIMIT 12`, cur.ID, sub, sub, strings.ToLower(q), pref)
	}
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	users := []UserLookupItem{}
	for rows.Next() {
		var it UserLookupItem
		if err := rows.Scan(&it.ID, &it.Username, &it.DisplayName, &it.Avatar); err != nil {
			serverError(w, r, err)
			return
		}
		if it.DisplayName == "" {
			it.DisplayName = it.Username
		}
		users = append(users, it)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"users": users})
}

// GET /api/admin/users (requireSysAdmin)
func (s *Server) adminListUsers(w http.ResponseWriter, r *http.Request) {
	rows, err := s.roDB().Query(`SELECT u.id, u.username, u.display_name, u.avatar, u.role, u.disabled, u.created_at, u.last_login_at,
  (SELECT COUNT(*) FROM repos r WHERE r.owner_id = u.id AND r.deleted_at IS NULL)
FROM users u
ORDER BY u.created_at ASC, u.username ASC`)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	users := []User{}
	for rows.Next() {
		var u User
		var disabledInt int
		if err := rows.Scan(&u.ID, &u.Username, &u.DisplayName, &u.Avatar, &u.Role, &disabledInt, &u.CreatedAt, &u.LastLoginAt, &u.RepoCount); err != nil {
			serverError(w, r, err)
			return
		}
		u.Disabled = disabledInt != 0
		users = append(users, u)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"users": users})
}

// POST /api/admin/users (requireSysAdmin)
func (s *Server) adminCreateUser(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	var in struct {
		Username    string `json:"username"`
		DisplayName string `json:"display_name"`
		Password    string `json:"password"`
		Role        string `json:"role"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	username := strings.TrimSpace(in.Username)
	if !reUsername.MatchString(username) {
		httpError(w, http.StatusBadRequest, "用户名需为 2-32 位字母、数字或 _ . -")
		return
	}
	if utf8.RuneCountInString(in.Password) < 8 {
		httpError(w, http.StatusBadRequest, "密码长度至少为 8 位")
		return
	}
	role := strings.TrimSpace(in.Role)
	if role == "" {
		role = "user"
	}
	if role != "user" && role != "admin" {
		httpError(w, http.StatusBadRequest, "无效的用户角色")
		return
	}
	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" {
		displayName = username
	}
	if runes := []rune(displayName); len(runes) > 64 {
		displayName = string(runes[:64])
	}

	if s.db != nil {
		var exists int
		if err := s.roDB().QueryRow(`SELECT EXISTS(SELECT 1 FROM users WHERE username = ?)`, username).Scan(&exists); err == nil && exists == 1 {
			httpError(w, http.StatusConflict, "该用户名已被占用")
			return
		}
	}

	pwHash, err := hashPassword(in.Password)
	if err != nil {
		serverError(w, r, err)
		return
	}
	ts := now()
	u := User{
		ID:          newID(),
		Username:    username,
		DisplayName: displayName,
		Avatar:      "",
		Role:        role,
		Disabled:    false,
		CreatedAt:   ts,
	}
	if _, err := s.db.Exec(`INSERT INTO users(id, username, display_name, avatar, password_hash, role, disabled, pw_ver, created_at, updated_at)
VALUES(?, ?, ?, '', ?, ?, 0, 1, ?, ?)`,
		u.ID, u.Username, u.DisplayName, pwHash, u.Role, ts, ts); err != nil {
		if strings.Contains(err.Error(), "UNIQUE") {
			httpError(w, http.StatusConflict, "该用户名已被占用")
			return
		}
		serverError(w, r, err)
		return
	}
	s.audit(cur.Username, "admin.user.create", u.ID, s.clientIP(r), map[string]any{
		"username": u.Username,
		"role":     u.Role,
	})
	writeJSON(w, http.StatusCreated, u)
}

// PATCH /api/admin/users/{id} (requireSysAdmin)
func (s *Server) adminUpdateUser(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	targetID := r.PathValue("id")
	var in struct {
		DisplayName *string `json:"display_name"`
		Role        *string `json:"role"`
		Disabled    *bool   `json:"disabled"`
		NewPassword *string `json:"new_password"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}

	target, err := s.loadUserByID(s.roDB(), targetID)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "用户不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}

	if targetID == cur.ID {
		if in.Disabled != nil && *in.Disabled {
			httpError(w, http.StatusBadRequest, "不能禁用当前登录的管理员账号")
			return
		}
		if in.Role != nil && strings.TrimSpace(*in.Role) != "admin" {
			httpError(w, http.StatusBadRequest, "不能降级当前登录的管理员账号")
			return
		}
	}
	if s.isEnvLockedUser(&target.User) {
		if (in.Disabled != nil && *in.Disabled) || (in.Role != nil && strings.TrimSpace(*in.Role) != "admin") {
			httpError(w, http.StatusBadRequest, "不能禁用或降级由环境变量锁定的初始管理员账号")
			return
		}
		if in.NewPassword != nil && *in.NewPassword != "" {
			httpError(w, http.StatusBadRequest, "该账号密码由环境变量 QINGJIAN_ADMIN_PASSWORD 锁定")
			return
		}
	}

	nextDisplayName := target.DisplayName
	if in.DisplayName != nil {
		nextDisplayName = strings.TrimSpace(*in.DisplayName)
		if nextDisplayName == "" {
			nextDisplayName = target.Username
		}
		if runes := []rune(nextDisplayName); len(runes) > 64 {
			nextDisplayName = string(runes[:64])
		}
	}

	nextRole := target.Role
	if in.Role != nil {
		nextRole = strings.TrimSpace(*in.Role)
		if nextRole != "admin" && nextRole != "user" {
			httpError(w, http.StatusBadRequest, "无效的用户角色")
			return
		}
	}

	nextDisabled := target.Disabled
	if in.Disabled != nil {
		nextDisabled = *in.Disabled
	}

	var nextHash string
	hasPasswordReset := false
	if in.NewPassword != nil && *in.NewPassword != "" {
		if utf8.RuneCountInString(*in.NewPassword) < 8 {
			httpError(w, http.StatusBadRequest, "新密码长度至少为 8 位")
			return
		}
		var herr error
		nextHash, herr = hashPassword(*in.NewPassword)
		if herr != nil {
			serverError(w, r, herr)
			return
		}
		hasPasswordReset = true
	}

	ts := now()
	err = s.withTx(func(tx *sql.Tx) error {
		curTarget, txErr := s.loadUserByID(tx, targetID)
		if errors.Is(txErr, sql.ErrNoRows) {
			return errStatus(http.StatusNotFound, "用户不存在")
		} else if txErr != nil {
			return txErr
		}
		if (curTarget.Role == "admin" && !curTarget.Disabled) && (nextRole != "admin" || nextDisabled) {
			var otherAdmins int
			if qerr := tx.QueryRow(`SELECT COUNT(*) FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?`, targetID).Scan(&otherAdmins); qerr != nil {
				return qerr
			}
			if otherAdmins == 0 {
				return errStatus(http.StatusBadRequest, "系统至少需要保留一名启用中的管理员")
			}
		}
		if hasPasswordReset {
			if _, uerr := tx.Exec(`UPDATE users SET display_name = ?, role = ?, disabled = ?, password_hash = ?, pw_ver = pw_ver + 1, updated_at = ? WHERE id = ?`,
				nextDisplayName, nextRole, boolInt(nextDisabled), nextHash, ts, targetID); uerr != nil {
				return uerr
			}
		} else {
			if _, uerr := tx.Exec(`UPDATE users SET display_name = ?, role = ?, disabled = ?, updated_at = ? WHERE id = ?`,
				nextDisplayName, nextRole, boolInt(nextDisabled), ts, targetID); uerr != nil {
				return uerr
			}
		}
		if nextDisabled || hasPasswordReset {
			if _, derr := tx.Exec(`DELETE FROM sessions WHERE user_id = ?`, targetID); derr != nil {
				return derr
			}
		}
		return nil
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.sessionCache.deleteUserSessions(targetID, "")
	if nextDisabled || hasPasswordReset {
		s.pwCache.Delete(targetID)
	}
	if nextDisabled {
		s.mcpGrantCache.deleteUserGrants(targetID)
	}

	updated, err := s.loadUserWithRepoCount(s.roDB(), targetID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	s.audit(cur.Username, "admin.user.update", targetID, s.clientIP(r), map[string]any{
		"username":       updated.Username,
		"role":           updated.Role,
		"disabled":       updated.Disabled,
		"password_reset": hasPasswordReset,
	})
	writeJSON(w, http.StatusOK, updated)
}

// DELETE /api/admin/users/{id} (requireSysAdmin)
func (s *Server) adminDeleteUser(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	targetID := r.PathValue("id")
	if targetID == cur.ID {
		httpError(w, http.StatusBadRequest, "不能删除当前登录的管理员账号")
		return
	}

	var deletedUsername string
	err := s.withTx(func(tx *sql.Tx) error {
		target, txErr := s.loadUserByID(tx, targetID)
		if errors.Is(txErr, sql.ErrNoRows) {
			return errStatus(http.StatusNotFound, "用户不存在")
		} else if txErr != nil {
			return txErr
		}
		if s.isEnvLockedUser(&target.User) {
			return errStatus(http.StatusBadRequest, "不能删除由环境变量锁定的初始管理员账号")
		}
		deletedUsername = target.Username
		if target.Role == "admin" && !target.Disabled {
			var otherAdmins int
			if qerr := tx.QueryRow(`SELECT COUNT(*) FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?`, targetID).Scan(&otherAdmins); qerr != nil {
				return qerr
			}
			if otherAdmins == 0 {
				return errStatus(http.StatusBadRequest, "系统至少需要保留一名启用中的管理员")
			}
		}

		// Clean up fts_pending and non-FK shares for all repos owned by targetID.
		// Cascading delete on users -> repos -> nodes -> bt_records automatically removes docs_fts & records_fts via triggers.
		var ownedRepoIDs []string
		if err := scanRows(tx, func(rows *sql.Rows) error {
			var rid string
			if serr := rows.Scan(&rid); serr != nil {
				return serr
			}
			ownedRepoIDs = append(ownedRepoIDs, rid)
			return nil
		}, `SELECT id FROM repos WHERE owner_id = ?`, targetID); err != nil {
			return err
		}
		for _, rid := range ownedRepoIDs {
			if _, err := tx.Exec(`DELETE FROM fts_pending WHERE node_id IN (SELECT id FROM nodes WHERE repo_id = ?)`, rid); err != nil {
				return err
			}
			if _, err := tx.Exec(`DELETE FROM shares WHERE (target_type = 'repo' AND target_id = ?)
  OR (target_type = 'node' AND target_id IN (SELECT id FROM nodes WHERE repo_id = ?))`, rid, rid); err != nil {
				return err
			}
		}

		if _, err := tx.Exec(`DELETE FROM users WHERE id = ?`, targetID); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.pwCache.Delete(targetID)
	s.sessionCache.deleteUserSessions(targetID, "")
	s.mcpGrantCache.deleteUserGrants(targetID)
	s.invalidateRepoCaches("")
	s.audit(cur.Username, "admin.user.delete", targetID, s.clientIP(r), map[string]any{"username": deletedUsername})
	ok(w)
}
