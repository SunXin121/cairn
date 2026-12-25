package server

import (
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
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
)

// initAuth prepares the session secret and the admin password.
// Precedence: QINGJIAN_ADMIN_PASSWORD env > stored hash > newly generated random password.
func (s *Server) initAuth() error {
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

	if s.cfg.AdminPassword != "" {
		sum := sha256.Sum256([]byte("env:" + s.cfg.AdminPassword))
		s.authMu.Lock()
		s.secret = secret
		s.storedHash = ""
		s.pwFingerprint = sum[:]
		s.pwVerified.Store(nil)
		s.authMu.Unlock()
		return nil
	}
	hash, ok := s.getSetting("admin_password_hash")
	if !ok {
		pw := randString(16)
		h, err := hashPassword(pw)
		if err != nil {
			return err
		}
		if err := s.setSetting("admin_password_hash", h); err != nil {
			return err
		}
		hash = h
		log.Printf("============================================================")
		log.Printf(" No QINGJIAN_ADMIN_PASSWORD set. Generated admin password:")
		log.Printf("     %s", pw)
		log.Printf(" Set QINGJIAN_ADMIN_PASSWORD to use your own password.")
		log.Printf("============================================================")
	}
	sum := sha256.Sum256([]byte("hash:" + hash))
	s.authMu.Lock()
	s.secret = secret
	s.storedHash = hash
	s.pwFingerprint = sum[:]
	s.pwVerified.Store(nil)
	s.authMu.Unlock()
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

func (s *Server) checkPassword(pw string) bool {
	if s.cfg.AdminPassword != "" {
		a := sha256.Sum256([]byte(pw))
		b := sha256.Sum256([]byte(s.cfg.AdminPassword))
		return subtle.ConstantTimeCompare(a[:], b[:]) == 1
	}
	s.authMu.RLock()
	secret := s.secret
	stored := s.storedHash
	s.authMu.RUnlock()
	// PBKDF2 is deliberately slow, and the clipper sends the password with every request:
	// remember a keyed digest of the last password that verified and compare against it.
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

// sign signs payload with HMAC-SHA256 bound to secret and pwFingerprint.
func (s *Server) sign(payload string) string {
	s.authMu.RLock()
	secret := s.secret
	fp := s.pwFingerprint
	s.authMu.RUnlock()
	m := hmac.New(sha256.New, secret)
	m.Write(fp)
	m.Write([]byte("|" + payload))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func (s *Server) createSessionRow(userAgent, ip string) (sessionID, token string, exp time.Time, err error) {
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
	_, err = s.db.Exec(`INSERT INTO sessions(id, token_hash, user_agent, ip, created_at, last_seen, expires_at)
VALUES(?, ?, ?, ?, ?, ?, ?)`,
		sessionID, sha256Hex(token), ua, ip, t, t, exp.UnixMilli())
	if err != nil {
		return "", "", time.Time{}, err
	}
	return sessionID, token, exp, nil
}

func (s *Server) issueSession(w http.ResponseWriter, r *http.Request) (string, error) {
	sid, token, exp, err := s.createSessionRow(r.UserAgent(), s.clientIP(r))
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

func (s *Server) newSessionToken() (string, time.Time) {
	_, tok, exp, err := s.createSessionRow("", "")
	if err == nil {
		return tok, exp
	}
	exp = time.Now().Add(sessionLifetime)
	payload := strconv.FormatInt(exp.Unix(), 10)
	return payload + "." + s.sign(payload), exp
}

func (s *Server) sessionFromToken(token string, touch bool) (string, bool) {
	parts := strings.Split(token, ".")
	switch len(parts) {
	case 3:
		sid, expStr, sig := parts[0], parts[1], parts[2]
		if sid == "" {
			return "", false
		}
		payload := sid + "." + expStr
		if !hmac.Equal([]byte(sig), []byte(s.sign(payload))) {
			return "", false
		}
		expUnix, err := strconv.ParseInt(expStr, 10, 64)
		if err != nil || time.Now().Unix() >= expUnix {
			return "", false
		}
		if s.db == nil {
			return sid, true
		}
		var storedHash string
		var lastSeen, expiresAt int64
		err = s.roDB().QueryRow(`SELECT token_hash, last_seen, expires_at FROM sessions WHERE id = ?`, sid).
			Scan(&storedHash, &lastSeen, &expiresAt)
		if err != nil {
			return "", false
		}
		wantHash := sha256Hex(token)
		if subtle.ConstantTimeCompare([]byte(storedHash), []byte(wantHash)) != 1 {
			return "", false
		}
		nowMs := now()
		if expiresAt <= nowMs {
			return "", false
		}
		if touch && nowMs-lastSeen >= sessionTouchThrottleMs {
			_, _ = s.db.Exec(`UPDATE sessions SET last_seen = ? WHERE id = ?`, nowMs, sid)
		}
		return sid, true

	case 2:
		// Fallback only for bare unit-test Server instances without a database.
		if s.db != nil {
			return "", false
		}
		payload, sig := parts[0], parts[1]
		if !hmac.Equal([]byte(sig), []byte(s.sign(payload))) {
			return "", false
		}
		expUnix, err := strconv.ParseInt(payload, 10, 64)
		if err != nil || time.Now().Unix() >= expUnix {
			return "", false
		}
		return "legacy", true
	default:
		return "", false
	}
}

func (s *Server) validSession(token string) bool {
	_, ok := s.sessionFromToken(token, true)
	return ok
}

func (s *Server) currentSessionID(r *http.Request) (string, bool) {
	c, err := r.Cookie(sessionCookie)
	if err != nil {
		return "", false
	}
	return s.sessionFromToken(c.Value, true)
}

func (s *Server) isAdmin(r *http.Request) bool {
	_, ok := s.currentSessionID(r)
	return ok
}

func (s *Server) isSecure(r *http.Request) bool {
	return r.TLS != nil || (s.cfg.TrustProxy && r.Header.Get("X-Forwarded-Proto") == "https")
}

func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustProxy {
		// The proxy appends the address it saw to whatever the client sent, so only the
		// last entry is trustworthy; earlier ones are client-controlled.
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
// X-Forwarded-Host is only believed behind a trusted proxy, like the other forwarded headers.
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

func (s *Server) requireAdmin(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.isAdmin(r) {
			httpError(w, http.StatusUnauthorized, "未登录")
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead && !s.sameOrigin(r) {
			httpError(w, http.StatusForbidden, "跨站请求被拒绝")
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

// GET /api/audit-logs?limit=100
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

// PATCH /api/settings
func (s *Server) updateSettings(w http.ResponseWriter, r *http.Request) {
	var in struct {
		PublicSiteIndex *bool `json:"public_site_index"`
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
		s.audit("admin", "settings.update", "public_site_index", s.clientIP(r), map[string]any{
			"public_site_index": *in.PublicSiteIndex,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                true,
		"public_site_index": s.publicSiteIndexEnabled(),
	})
}

// ---- login rate limiting ----

type loginLimiter struct {
	mu    sync.Mutex
	fails map[string]*failRecord
}

type failRecord struct {
	count int
	until time.Time
	last  time.Time
}

func newLoginLimiter() *loginLimiter { return &loginLimiter{fails: map[string]*failRecord{}} }

func (l *loginLimiter) blocked(ip string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	rec := l.fails[ip]
	if rec == nil {
		return false, 0
	}
	if d := time.Until(rec.until); d > 0 {
		return true, d
	}
	return false, 0
}

func (l *loginLimiter) fail(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	rec := l.fails[ip]
	if rec == nil || time.Since(rec.last) > loginLockout {
		rec = &failRecord{}
		l.fails[ip] = rec
	}
	rec.count++
	rec.last = time.Now()
	if rec.count >= maxLoginFails {
		rec.until = time.Now().Add(loginLockout)
		rec.count = 0
	}
	// opportunistic cleanup
	if len(l.fails) > 10000 {
		for k, v := range l.fails {
			if time.Since(v.last) > loginLockout {
				delete(l.fails, k)
			}
		}
	}
}

func (l *loginLimiter) reset(ip string) {
	l.mu.Lock()
	delete(l.fails, ip)
	l.mu.Unlock()
}

// ---- auth & session handlers ----

type SessionView struct {
	ID        string `json:"id"`
	IP        string `json:"ip"`
	UserAgent string `json:"user_agent"`
	CreatedAt int64  `json:"created_at"`
	LastSeen  int64  `json:"last_seen"`
	Current   bool   `json:"current"`
}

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
		Password string `json:"password"`
		TOTPCode string `json:"totp_code"`
	}
	if err := readJSON(r, &body); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if !s.checkPassword(body.Password) {
		s.limiter.fail(ip)
		s.audit("anonymous", "auth.login.fail", "", ip, map[string]any{"reason": "bad_password"})
		time.Sleep(400 * time.Millisecond)
		httpError(w, http.StatusUnauthorized, "密码错误")
		return
	}

	totpActive := s.totpEnabled()
	usedRecovery := false
	if totpActive {
		code := strings.TrimSpace(body.TOTPCode)
		if code == "" {
			writeJSON(w, http.StatusAccepted, map[string]any{"totp_required": true})
			return
		}
		validTOTP := false
		validTOTP, usedRecovery = s.verifyActiveTOTPOrRecovery(code)
		if !validTOTP {
			s.limiter.fail(ip)
			s.audit("anonymous", "auth.totp.fail", "", ip, nil)
			time.Sleep(400 * time.Millisecond)
			httpError(w, http.StatusUnauthorized, "两步验证码或恢复码无效")
			return
		}
	}

	s.limiter.reset(ip)
	sid, err := s.issueSession(w, r)
	if err != nil {
		serverError(w, r, err)
		return
	}
	if usedRecovery {
		s.audit("admin", "auth.totp.recovery_used", sid, ip, nil)
	}
	s.audit("admin", "auth.login", sid, ip, map[string]any{"totp": totpActive})
	ok(w)
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if s.db != nil {
		if c, err := r.Cookie(sessionCookie); err == nil {
			if sid, valid := s.sessionFromToken(c.Value, false); valid {
				_, _ = s.db.Exec(`DELETE FROM sessions WHERE id = ?`, sid)
				s.audit("admin", "auth.logout", sid, s.clientIP(r), nil)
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

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]bool{
		"admin":             s.isAdmin(r),
		"has_passkey":       s.hasPasskeys(),
		"totp_enabled":      s.totpEnabled(),
		"password_from_env": s.cfg.AdminPassword != "",
	})
}

// GET /api/auth/sessions
func (s *Server) listSessions(w http.ResponseWriter, r *http.Request) {
	nowMs := now()
	_, _ = s.db.Exec(`DELETE FROM sessions WHERE expires_at <= ?`, nowMs)
	curID, _ := s.currentSessionID(r)

	rows, err := s.roDB().Query(`SELECT id, ip, user_agent, created_at, last_seen
FROM sessions WHERE expires_at > ? ORDER BY last_seen DESC, created_at DESC`, nowMs)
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

// DELETE /api/auth/sessions/{id}
func (s *Server) revokeSession(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	curID, _ := s.currentSessionID(r)
	res, err := s.db.Exec(`DELETE FROM sessions WHERE id = ?`, id)
	if err != nil {
		serverError(w, r, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		httpError(w, http.StatusNotFound, "会话不存在")
		return
	}
	s.audit("admin", "auth.session.revoke", id, s.clientIP(r), nil)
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

// POST /api/auth/sessions/revoke-others
func (s *Server) revokeOtherSessions(w http.ResponseWriter, r *http.Request) {
	curID, _ := s.currentSessionID(r)
	res, err := s.db.Exec(`DELETE FROM sessions WHERE id != ?`, curID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	revoked, _ := res.RowsAffected()
	s.audit("admin", "auth.session.revoke_others", curID, s.clientIP(r), map[string]any{"revoked": revoked})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "revoked": revoked})
}

// POST /api/auth/password
func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	if s.cfg.AdminPassword != "" {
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
	if !s.checkPassword(body.CurrentPassword) {
		s.limiter.fail(ip)
		s.audit("admin", "auth.password.fail", "", ip, nil)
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
	err = s.withTx(func(tx *sql.Tx) error {
		if _, err := tx.Exec(`INSERT INTO settings(key, value) VALUES('admin_password_hash', ?)
ON CONFLICT(key) DO UPDATE SET value = excluded.value`, newHash); err != nil {
			return err
		}
		_, err := tx.Exec(`DELETE FROM sessions`)
		return err
	})
	if err != nil {
		serverError(w, r, err)
		return
	}

	sum := sha256.Sum256([]byte("hash:" + newHash))
	s.authMu.Lock()
	s.storedHash = newHash
	s.pwFingerprint = sum[:]
	s.pwVerified.Store(nil)
	s.authMu.Unlock()

	sid, err := s.issueSession(w, r)
	if err != nil {
		serverError(w, r, err)
		return
	}
	s.audit("admin", "auth.password.change", sid, ip, nil)
	ok(w)
}
