package server

import (
	"cmp"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	shareCookie       = "qj_sh"
	shareCookieMaxAge = 7 * 24 * time.Hour
)

var (
	reShareSlug        = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$`)
	reservedShareSlugs = map[string]bool{
		"api": true, "login": true, "settings": true, "shares": true,
		"trash": true, "files": true, "icons": true, "mcp": true,
		"oauth": true, "healthz": true, "drawio": true, "excalidraw-assets": true,
		"r": true, "s": true, "f": true, "templates": true,
	}
)

func validateShareSlug(raw string) (*string, error) {
	slug := strings.TrimSpace(raw)
	if slug == "" {
		return nil, nil
	}
	if reservedShareSlugs[slug] {
		return nil, errStatus(http.StatusBadRequest, "该短链别名为系统保留名称，请换一个")
	}
	if !reShareSlug.MatchString(slug) {
		return nil, errStatus(http.StatusBadRequest, "短链别名需为 3-64 位小写字母、数字或连字符，且不能以连字符开头或结尾")
	}
	return &slug, nil
}

// Share is a read-only public link to a single document or table, a parent doc (with its
// subtree below it), or a whole repo.
type Share struct {
	Token         string  `json:"token"`
	Slug          string  `json:"slug"`
	TargetType    string  `json:"target_type"` // node | repo
	TargetID      string  `json:"target_id"`
	ViewID        *string `json:"view_id"`
	HasPassword   bool    `json:"has_password"`
	Password      string  `json:"password,omitempty"`
	AllowIndexing bool    `json:"allow_indexing"`
	ExpiresAt     *int64  `json:"expires_at"`
	Enabled       bool    `json:"enabled"`
	ViewCount     int64   `json:"view_count"`
	CreatedAt     int64   `json:"created_at"`
	UpdatedAt     int64   `json:"updated_at"`

	// resolved from the target
	Title       string `json:"title"`
	NodeType    string `json:"node_type"`
	RepoID      string `json:"repo_id"`
	RepoName    string `json:"repo_name"`
	TargetAlive bool   `json:"target_alive"`

	passwordHash string
	passwordEnc  string
	shareSubtree *bool
	createdBy    string
}

type shareOptions struct {
	AllowIndexing bool   `json:"allow_indexing,omitempty"`
	PasswordEnc   string `json:"password_enc,omitempty"`
	ShareSubtree  *bool  `json:"share_subtree,omitempty"`
}

func (sh *Share) publicKey() string {
	if sh.Slug != "" {
		return sh.Slug
	}
	return sh.Token
}

func (sh *Share) subtreeEnabled() bool {
	return sh.shareSubtree == nil || *sh.shareSubtree
}

func (s *Server) shareHasChildren(sh *Share) bool {
	if sh.TargetType != "node" || !sh.subtreeEnabled() {
		return false
	}
	var exists int
	err := s.roDB().QueryRow(`SELECT EXISTS(SELECT 1 FROM nodes WHERE parent_id = ? AND type IN ('doc', 'table') AND deleted_at IS NULL)`, sh.TargetID).Scan(&exists)
	return err == nil && exists == 1
}

func (s *Server) sharePasswordKey() []byte {
	sum := sha256.Sum256(append([]byte("share-password-v1|"), s.secretBytes()...))
	return sum[:]
}

func (s *Server) encryptSharePassword(pw string) (string, error) {
	if pw == "" {
		return "", nil
	}
	block, err := aes.NewCipher(s.sharePasswordKey())
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	ct := gcm.Seal(nonce, nonce, []byte(pw), nil)
	return base64.RawStdEncoding.EncodeToString(ct), nil
}

func (s *Server) decryptSharePassword(enc string) string {
	if enc == "" {
		return ""
	}
	raw, err := base64.RawStdEncoding.DecodeString(enc)
	if err != nil {
		return ""
	}
	block, err := aes.NewCipher(s.sharePasswordKey())
	if err != nil {
		return ""
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil || len(raw) < gcm.NonceSize() {
		return ""
	}
	pt, err := gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], nil)
	if err != nil {
		return ""
	}
	return string(pt)
}

func (sh *Share) expired() bool {
	return sh.ExpiresAt != nil && *sh.ExpiresAt <= now()
}

// publicIndexable reports whether search engines are allowed to index this share.
// Password-protected, disabled, dead or expired shares are never indexable.
func (sh *Share) publicIndexable() bool {
	return sh.Enabled && sh.TargetAlive && !sh.expired() && !sh.HasPassword && sh.AllowIndexing
}

const shareSelect = `SELECT s.token, COALESCE(s.slug, ''), s.target_type, s.target_id, s.view_id, COALESCE(n.type, ''), s.password_hash, s.options, s.expires_at, s.enabled, s.view_count, COALESCE(s.created_by, ''), s.created_at, s.updated_at,
  COALESCE(n.title, r.name, ''), COALESCE(n.repo_id, r.id, ''), COALESCE(nr.name, r.name, ''),
  CASE WHEN s.target_type = 'node'
    THEN n.id IS NOT NULL AND n.deleted_at IS NULL AND nr.deleted_at IS NULL
    ELSE r.id IS NOT NULL AND r.deleted_at IS NULL END
FROM shares s
LEFT JOIN nodes n ON s.target_type = 'node' AND n.id = s.target_id
LEFT JOIN repos nr ON nr.id = n.repo_id
LEFT JOIN repos r ON s.target_type = 'repo' AND r.id = s.target_id`

func (s *Server) scanShare(row rowScanner) (*Share, error) {
	var sh Share
	var enabled, alive int
	var rawOpts string
	err := row.Scan(&sh.Token, &sh.Slug, &sh.TargetType, &sh.TargetID, &sh.ViewID, &sh.NodeType, &sh.passwordHash, &rawOpts, &sh.ExpiresAt, &enabled, &sh.ViewCount,
		&sh.createdBy, &sh.CreatedAt, &sh.UpdatedAt, &sh.Title, &sh.RepoID, &sh.RepoName, &alive)
	if err != nil {
		return nil, err
	}
	var opts shareOptions
	_ = json.Unmarshal([]byte(rawOpts), &opts)
	sh.Enabled, sh.TargetAlive, sh.HasPassword = enabled == 1, alive == 1, sh.passwordHash != ""
	sh.AllowIndexing = opts.AllowIndexing && !sh.HasPassword
	sh.passwordEnc = opts.PasswordEnc
	sh.shareSubtree = opts.ShareSubtree
	if sh.HasPassword && sh.passwordEnc != "" {
		sh.Password = s.decryptSharePassword(sh.passwordEnc)
	}
	return &sh, nil
}

func (s *Server) loadShare(tokenOrSlug string) (*Share, error) {
	return s.scanShare(s.roDB().QueryRow(shareSelect+` WHERE s.token = ? OR s.slug = ?`, tokenOrSlug, tokenOrSlug))
}

func (s *Server) checkSlugAvailable(slug string, excludeToken string) error {
	var cnt int
	if err := s.roDB().QueryRow(`SELECT COUNT(*) FROM shares WHERE (slug = ? OR token = ?) AND token != ?`, slug, slug, excludeToken).Scan(&cnt); err != nil {
		return err
	}
	if cnt > 0 {
		return errStatus(http.StatusConflict, "该短链别名已被其他分享占用")
	}
	return nil
}

func (s *Server) canUserReadShare(userID string, sh *Share) bool {
	if sh == nil || userID == "" {
		return false
	}
	if sh.RepoID != "" {
		return s.repoRoleAny(s.roDB(), sh.RepoID, userID).CanRead()
	}
	return sh.createdBy != "" && sh.createdBy == userID
}

func (s *Server) requireShareEdit(userID string, sh *Share) error {
	if sh == nil || userID == "" {
		return errStatus(http.StatusNotFound, "分享不存在")
	}
	if sh.RepoID != "" {
		role := s.repoRoleAny(s.roDB(), sh.RepoID, userID)
		if !role.CanRead() {
			return errStatus(http.StatusNotFound, "分享不存在")
		}
		if !role.CanEdit() {
			return errStatus(http.StatusForbidden, "当前知识库为只读权限")
		}
		return nil
	}
	if sh.createdBy != "" && sh.createdBy == userID {
		return nil
	}
	return errStatus(http.StatusNotFound, "分享不存在")
}

// ---------- admin API ----------

func (s *Server) listShares(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	q := shareSelect
	var args []any
	if tt, tid := r.URL.Query().Get("target_type"), r.URL.Query().Get("target_id"); tt != "" && tid != "" {
		q += ` WHERE s.target_type = ? AND s.target_id = ?`
		args = append(args, tt, tid)
	}
	rows, err := s.roDB().Query(q+` ORDER BY s.created_at DESC`, args...)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	out := []*Share{}
	for rows.Next() {
		sh, err := s.scanShare(rows)
		if err != nil {
			serverError(w, r, err)
			return
		}
		if s.canUserReadShare(cur.ID, sh) {
			out = append(out, sh)
		}
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) createShare(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	var in struct {
		TargetType    string  `json:"target_type"`
		TargetID      string  `json:"target_id"`
		Slug          string  `json:"slug"`
		Password      string  `json:"password"`
		AllowIndexing bool    `json:"allow_indexing"`
		ShareSubtree  *bool   `json:"share_subtree"`
		ExpiresAt     *int64  `json:"expires_at"`
		ViewID        *string `json:"view_id"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	slugPtr, err := validateShareSlug(in.Slug)
	if err != nil {
		writeError(w, err, r)
		return
	}
	if slugPtr != nil {
		if err := s.checkSlugAvailable(*slugPtr, ""); err != nil {
			writeError(w, err, r)
			return
		}
	}
	switch in.TargetType {
	case "node":
		n, err := s.loadNode(s.roDB(), in.TargetID)
		if err != nil {
			httpError(w, http.StatusNotFound, "文档不存在")
			return
		}
		if _, err := s.requireRepoEdit(s.roDB(), n.RepoID, cur.ID, "文档不存在"); err != nil {
			writeError(w, err, r)
			return
		}
		if !nodeTypes[n.Type] {
			httpError(w, http.StatusBadRequest, "只能分享文档、多维表格或知识库")
			return
		}
		if in.ViewID != nil && (*in.ViewID == "" || n.Type != "table") {
			in.ViewID = nil
		}
	case "repo":
		if _, err := s.requireRepoEdit(s.roDB(), in.TargetID, cur.ID, "知识库不存在"); err != nil {
			writeError(w, err, r)
			return
		}
	default:
		httpError(w, http.StatusBadRequest, "不支持的分享类型")
		return
	}
	hash := ""
	pwEnc := ""
	if in.Password != "" {
		h, err := hashPassword(in.Password)
		if err != nil {
			serverError(w, r, err)
			return
		}
		enc, err := s.encryptSharePassword(in.Password)
		if err != nil {
			serverError(w, r, err)
			return
		}
		hash = h
		pwEnc = enc
	}
	optsRaw, _ := json.Marshal(shareOptions{
		AllowIndexing: in.AllowIndexing && hash == "",
		PasswordEnc:   pwEnc,
		ShareSubtree:  in.ShareSubtree,
	})
	t := now()
	token := randString(22)
	if in.TargetType != "node" {
		in.ViewID = nil
	}
	if _, err := s.db.Exec(`INSERT INTO shares(token, slug, target_type, target_id, view_id, password_hash, options, expires_at, created_by, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		token, slugPtr, in.TargetType, in.TargetID, in.ViewID, hash, string(optsRaw), in.ExpiresAt, cur.ID, t, t); err != nil {
		if strings.Contains(err.Error(), "UNIQUE") {
			httpError(w, http.StatusConflict, "该短链别名已被其他分享占用")
			return
		}
		serverError(w, r, err)
		return
	}
	sh, err := s.loadShare(token)
	if err != nil {
		serverError(w, r, err)
		return
	}
	s.audit(cur.Username, "share.create", sh.Token, s.clientIP(r), map[string]any{
		"target_type": sh.TargetType,
		"target_id":   sh.TargetID,
		"slug":        sh.Slug,
	})
	writeJSON(w, http.StatusCreated, sh)
}

// updateShare accepts any subset of {slug, password, expires_at, enabled, view_id, allow_indexing, share_subtree}.
// password "" removes the password; slug "" removes the custom slug; expires_at null makes the link permanent.
func (s *Server) updateShare(w http.ResponseWriter, r *http.Request) {
	curUser := s.currentUser(r)
	tokenOrSlug := r.PathValue("token")
	var in map[string]json.RawMessage
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	cur, err := s.loadShare(tokenOrSlug)
	if err != nil {
		httpError(w, http.StatusNotFound, "分享不存在")
		return
	}
	if err := s.requireShareEdit(curUser.ID, cur); err != nil {
		writeError(w, err, r)
		return
	}
	token := cur.Token
	sets := []string{}
	args := []any{}
	hasPw := cur.HasPassword
	pwEnc := cur.passwordEnc
	allowIdx := cur.AllowIndexing
	shareSub := cur.shareSubtree
	optsChanged := false
	if raw, ok := in["slug"]; ok {
		var slugVal *string
		if string(raw) != "null" {
			var sVal string
			if json.Unmarshal(raw, &sVal) != nil {
				httpError(w, http.StatusBadRequest, "短链别名格式错误")
				return
			}
			var serr error
			slugVal, serr = validateShareSlug(sVal)
			if serr != nil {
				writeError(w, serr, r)
				return
			}
		}
		if slugVal != nil {
			if err := s.checkSlugAvailable(*slugVal, token); err != nil {
				writeError(w, err, r)
				return
			}
		}
		sets, args = append(sets, "slug = ?"), append(args, slugVal)
	}
	if raw, ok := in["password"]; ok {
		var pw string
		if json.Unmarshal(raw, &pw) != nil {
			httpError(w, http.StatusBadRequest, "密码格式错误")
			return
		}
		hash := ""
		if pw != "" {
			h, err := hashPassword(pw)
			if err != nil {
				serverError(w, r, err)
				return
			}
			enc, err := s.encryptSharePassword(pw)
			if err != nil {
				serverError(w, r, err)
				return
			}
			hash = h
			pwEnc = enc
			hasPw = true
			optsChanged = true
			if allowIdx {
				allowIdx = false
			}
		} else {
			hasPw = false
			if pwEnc != "" {
				pwEnc = ""
				optsChanged = true
			}
		}
		sets, args = append(sets, "password_hash = ?"), append(args, hash)
	}
	if raw, ok := in["allow_indexing"]; ok {
		var idx bool
		if json.Unmarshal(raw, &idx) != nil {
			httpError(w, http.StatusBadRequest, "请求格式错误")
			return
		}
		allowIdx = idx && !hasPw
		optsChanged = true
	}
	if raw, ok := in["share_subtree"]; ok {
		var sub *bool
		if json.Unmarshal(raw, &sub) != nil {
			httpError(w, http.StatusBadRequest, "请求格式错误")
			return
		}
		shareSub = sub
		optsChanged = true
	}
	if optsChanged {
		optsRaw, _ := json.Marshal(shareOptions{AllowIndexing: allowIdx, PasswordEnc: pwEnc, ShareSubtree: shareSub})
		sets, args = append(sets, "options = ?"), append(args, string(optsRaw))
	}
	if raw, ok := in["expires_at"]; ok {
		var exp *int64
		if json.Unmarshal(raw, &exp) != nil {
			httpError(w, http.StatusBadRequest, "有效期格式错误")
			return
		}
		sets, args = append(sets, "expires_at = ?"), append(args, exp)
	}
	if raw, ok := in["view_id"]; ok {
		var v *string
		if json.Unmarshal(raw, &v) != nil {
			httpError(w, http.StatusBadRequest, "请求格式错误")
			return
		}
		if v != nil && *v == "" {
			v = nil
		}
		sets, args = append(sets, "view_id = ?"), append(args, v)
	}
	if raw, ok := in["enabled"]; ok {
		var en bool
		if json.Unmarshal(raw, &en) != nil {
			httpError(w, http.StatusBadRequest, "请求格式错误")
			return
		}
		sets, args = append(sets, "enabled = ?"), append(args, boolInt(en))
	}
	if len(sets) > 0 {
		sets, args = append(sets, "updated_at = ?"), append(args, now())
		if _, err := s.db.Exec(`UPDATE shares SET `+strings.Join(sets, ", ")+` WHERE token = ?`, append(args, token)...); err != nil {
			if strings.Contains(err.Error(), "UNIQUE") {
				httpError(w, http.StatusConflict, "该短链别名已被其他分享占用")
				return
			}
			serverError(w, r, err)
			return
		}
	}
	sh, err := s.loadShare(token)
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, sh)
}

// regenerateShare swaps the token, which invalidates the old link (and visitor cookies).
func (s *Server) regenerateShare(w http.ResponseWriter, r *http.Request) {
	curUser := s.currentUser(r)
	cur, err := s.loadShare(r.PathValue("token"))
	if err != nil {
		httpError(w, http.StatusNotFound, "分享不存在")
		return
	}
	if err := s.requireShareEdit(curUser.ID, cur); err != nil {
		writeError(w, err, r)
		return
	}
	next := randString(22)
	res, err := s.db.Exec(`UPDATE shares SET token = ?, updated_at = ? WHERE token = ?`, next, now(), cur.Token)
	if err != nil {
		serverError(w, r, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		httpError(w, http.StatusNotFound, "分享不存在")
		return
	}
	sh, err := s.loadShare(next)
	if err != nil {
		serverError(w, r, err)
		return
	}
	s.audit(curUser.Username, "share.regenerate", next, s.clientIP(r), map[string]any{"prev_token": cur.Token})
	writeJSON(w, http.StatusOK, sh)
}

func (s *Server) deleteShare(w http.ResponseWriter, r *http.Request) {
	curUser := s.currentUser(r)
	key := r.PathValue("token")
	cur, err := s.loadShare(key)
	if err != nil {
		httpError(w, http.StatusNotFound, "分享不存在")
		return
	}
	if err := s.requireShareEdit(curUser.ID, cur); err != nil {
		writeError(w, err, r)
		return
	}
	if _, err := s.db.Exec(`DELETE FROM shares WHERE token = ?`, cur.Token); err != nil {
		serverError(w, r, err)
		return
	}
	s.audit(curUser.Username, "share.delete", cur.Token, s.clientIP(r), nil)
	ok(w)
}

// ---------- public (visitor) API ----------

// activeShare resolves a token or slug for visitors. It writes the error response itself and
// returns nil when the link is unusable or a password is still required.
func (s *Server) activeShare(w http.ResponseWriter, r *http.Request, requireAuth bool) *Share {
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	sh, err := s.loadShare(r.PathValue("token"))
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		serverError(w, r, err)
		return nil
	}
	if err != nil || !sh.Enabled || !sh.TargetAlive {
		httpError(w, http.StatusNotFound, "链接不存在或已被关闭")
		return nil
	}
	if sh.expired() {
		httpError(w, http.StatusGone, "分享链接已过期")
		return nil
	}
	if requireAuth && !s.shareAuthorized(r, sh) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "需要访问密码", "need_password": true})
		return nil
	}
	if requireAuth {
		s.ensureShareVisitorCookie(w, r, sh)
	}
	return sh
}

func (s *Server) shareSig(sh *Share, exp string) string {
	return s.sign("share|" + sh.Token + "|" + sh.passwordHash + "|" + exp)
}

func (s *Server) publicShareSig(sh *Share, exp string) string {
	return s.sign("public|" + sh.Token + "|" + exp)
}

func shareCookieName(token string) string {
	return shareCookie + "_" + token
}

func (s *Server) hasValidShareVisitorCookie(r *http.Request, sh *Share) bool {
	c, err := r.Cookie(shareCookieName(sh.Token))
	if err != nil && sh.HasPassword {
		c, err = r.Cookie(shareCookie)
	}
	if err != nil {
		return false
	}
	exp, sig, found := strings.Cut(c.Value, ".")
	if !found {
		return false
	}
	t, err := strconv.ParseInt(exp, 10, 64)
	if err != nil || time.Now().Unix() >= t {
		return false
	}
	if sh.HasPassword {
		return hmac.Equal([]byte(sig), []byte(s.shareSig(sh, exp)))
	}
	return hmac.Equal([]byte(sig), []byte(s.publicShareSig(sh, exp))) ||
		hmac.Equal([]byte(sig), []byte(s.shareSig(sh, exp)))
}

func (s *Server) ensureShareVisitorCookie(w http.ResponseWriter, r *http.Request, sh *Share) {
	if sh == nil || sh.HasPassword || s.hasValidShareVisitorCookie(r, sh) {
		return
	}
	exp := time.Now().Add(shareCookieMaxAge)
	if sh.ExpiresAt != nil && time.UnixMilli(*sh.ExpiresAt).Before(exp) {
		exp = time.UnixMilli(*sh.ExpiresAt)
	}
	payload := strconv.FormatInt(exp.Unix(), 10)
	http.SetCookie(w, &http.Cookie{
		Name:     shareCookieName(sh.Token),
		Value:    payload + "." + s.publicShareSig(sh, payload),
		Path:     "/",
		Expires:  exp,
		HttpOnly: true,
		Secure:   s.isSecure(r),
		SameSite: http.SameSiteLaxMode,
	})
}

func (s *Server) shareAuthorized(r *http.Request, sh *Share) bool {
	if !sh.HasPassword {
		return true
	}
	if u := s.currentUser(r); u != nil && sh.RepoID != "" && s.repoRoleAlive(s.roDB(), sh.RepoID, u.ID).CanRead() {
		return true
	}
	return s.hasValidShareVisitorCookie(r, sh)
}

func isLowerAlnum20(s string) bool {
	if len(s) != 20 {
		return false
	}
	for i := 0; i < 20; i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z')) {
			return false
		}
	}
	return true
}

// appendShareTokenToFiles appends ?share=<shareToken> to /files/<20-char-id>/<name> URLs
// inside Markdown, HTML, JSON, or icon strings while handling balanced parentheses in filenames.
func appendShareTokenToFiles(text, shareToken string) string {
	if shareToken == "" || !strings.Contains(text, "/files/") {
		return text
	}
	var b strings.Builder
	b.Grow(len(text) + 64)
	cur := 0
	for cur < len(text) {
		rel := strings.Index(text[cur:], "/files/")
		if rel < 0 {
			b.WriteString(text[cur:])
			break
		}
		idx := cur + rel
		b.WriteString(text[cur:idx])
		// Must have /files/<20-alnum>/
		if idx+28 > len(text) || text[idx+27] != '/' || !isLowerAlnum20(text[idx+7:idx+27]) {
			b.WriteString("/files/")
			cur = idx + 7
			continue
		}

		pos := idx + 28
		parenDepth := 0
		for pos < len(text) {
			c := text[pos]
			if c <= ' ' || c == '"' || c == '\'' || c == '<' || c == '>' || c == '\\' || c == '`' || c == '?' || c == '#' {
				break
			}
			if c == '(' {
				parenDepth++
				pos++
				continue
			}
			if c == ')' {
				if parenDepth > 0 {
					parenDepth--
					pos++
					continue
				}
				break
			}
			pos++
		}
		pathPart := text[idx:pos]
		qStart := pos
		for pos < len(text) && (pos == qStart && (text[pos] == '?' || text[pos] == '#') || pos > qStart) {
			c := text[pos]
			if c <= ' ' || c == '"' || c == '\'' || c == '<' || c == '>' || c == '\\' || c == '`' {
				break
			}
			if c == '(' {
				parenDepth++
				pos++
				continue
			}
			if c == ')' {
				if parenDepth > 0 {
					parenDepth--
					pos++
					continue
				}
				break
			}
			pos++
		}
		suffix := text[qStart:pos]
		query, frag := suffix, ""
		if hIdx := strings.IndexByte(suffix, '#'); hIdx >= 0 {
			query = suffix[:hIdx]
			frag = suffix[hIdx:]
		}
		if strings.Contains(query, "?share=") || strings.Contains(query, "&share=") {
			b.WriteString(pathPart)
			b.WriteString(suffix)
		} else if strings.HasPrefix(query, "?") && len(query) > 1 {
			b.WriteString(pathPart)
			b.WriteString("?share=")
			b.WriteString(shareToken)
			b.WriteByte('&')
			b.WriteString(query[1:])
			b.WriteString(frag)
		} else {
			b.WriteString(pathPart)
			b.WriteString("?share=")
			b.WriteString(shareToken)
			b.WriteString(frag)
		}
		cur = pos
	}
	return b.String()
}

func (s *Server) shareAuth(w http.ResponseWriter, r *http.Request) {
	if !s.sameOrigin(r) {
		httpError(w, http.StatusForbidden, "跨站请求被拒绝")
		return
	}
	sh := s.activeShare(w, r, false)
	if sh == nil {
		return
	}
	ip := "share:" + s.clientIP(r)
	if blocked, d := s.limiter.blocked(ip); blocked {
		httpError(w, http.StatusTooManyRequests, fmt.Sprintf("尝试次数过多，请 %d 分钟后再试", int(d.Minutes())+1))
		return
	}
	var in struct {
		Password string `json:"password"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if sh.HasPassword && !verifyHash(in.Password, sh.passwordHash) {
		s.limiter.fail(ip)
		time.Sleep(400 * time.Millisecond)
		httpError(w, http.StatusUnauthorized, "密码错误")
		return
	}
	s.limiter.reset(ip)
	exp := time.Now().Add(shareCookieMaxAge)
	if sh.ExpiresAt != nil && time.UnixMilli(*sh.ExpiresAt).Before(exp) {
		exp = time.UnixMilli(*sh.ExpiresAt)
	}
	payload := strconv.FormatInt(exp.Unix(), 10)
	http.SetCookie(w, &http.Cookie{
		Name:     shareCookieName(sh.Token),
		Value:    payload + "." + s.shareSig(sh, payload),
		Path:     "/",
		Expires:  exp,
		HttpOnly: true,
		Secure:   s.isSecure(r),
		SameSite: http.SameSiteLaxMode,
	})
	ok(w)
}

type publicNode struct {
	ID        string  `json:"id"`
	ParentID  *string `json:"parent_id"`
	Type      string  `json:"type"`
	Title     string  `json:"title"`
	Icon      string  `json:"icon,omitempty"`
	Sort      float64 `json:"sort"`
	UpdatedAt int64   `json:"updated_at"`
}

func (s *Server) shareInfo(w http.ResponseWriter, r *http.Request) {
	sh := s.activeShare(w, r, true)
	if sh == nil {
		return
	}
	if _, err := s.db.Exec(`UPDATE shares SET view_count = view_count + 1 WHERE token = ?`, sh.Token); err != nil {
		logInternal(1, err) // only a statistic: still show the page
	}
	out := map[string]any{
		"token":          sh.Token,
		"slug":           sh.Slug,
		"type":           sh.TargetType,
		"title":          sh.Title,
		"expires_at":     sh.ExpiresAt,
		"allow_indexing": sh.publicIndexable(),
	}
	if sh.TargetType == "repo" {
		repo, err := s.loadRepo(sh.TargetID)
		if err != nil {
			httpError(w, http.StatusNotFound, "知识库不存在")
			return
		}
		repoMap := map[string]any{
			"name":        repo.Name,
			"description": repo.Description,
			"icon":        appendShareTokenToFiles(repo.Icon, sh.Token),
			"home_doc_id": repo.HomeDocID,
			"updated_at":  repo.UpdatedAt,
		}
		out["repo"] = repoMap
		if repo.HomeDocID != "" {
			out["home_doc_id"] = repo.HomeDocID
		}
	} else {
		out["doc_id"] = sh.TargetID
		out["node_type"] = sh.NodeType
		if s.shareHasChildren(sh) {
			out["has_children"] = true
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) shareTree(w http.ResponseWriter, r *http.Request) {
	sh := s.activeShare(w, r, true)
	if sh == nil {
		return
	}
	if sh.TargetType != "repo" && !sh.subtreeEnabled() {
		httpError(w, http.StatusNotFound, "not found")
		return
	}
	nodes, err := s.treeNodes(sh.RepoID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	if sh.TargetType == "node" {
		nodes = subtree(nodes, sh.TargetID)
		if len(nodes) == 0 {
			httpError(w, http.StatusNotFound, "not found")
			return
		}
	}
	out := make([]publicNode, 0, len(nodes))
	for _, n := range nodes {
		out = append(out, publicNode{n.ID, n.ParentID, n.Type, n.Title, appendShareTokenToFiles(n.Icon, sh.Token), n.Sort, n.UpdatedAt})
	}
	writeJSON(w, http.StatusOK, out)
}

// subtree keeps the nodes below root (in their order), with root's children made
// top-level: a shared parent doc shows its descendants as a clean tree.
func subtree(nodes []Node, root string) []Node {
	kids := map[string][]int{}
	for i, n := range nodes {
		if n.ParentID != nil {
			kids[*n.ParentID] = append(kids[*n.ParentID], i)
		}
	}
	keep := map[int]bool{}
	var walk func(id string)
	walk = func(id string) {
		for _, i := range kids[id] {
			keep[i] = true
			walk(nodes[i].ID)
		}
	}
	walk(root)
	out := make([]Node, 0, len(keep))
	for i, n := range nodes {
		if !keep[i] {
			continue
		}
		if *n.ParentID == root {
			n.ParentID = nil
		}
		out = append(out, n)
	}
	return out
}

// shareScope is an SQL condition on `n` (a nodes row) selecting the nodes the share
// exposes: the shared node (plus its subtree when subtree sharing is enabled), or a shared repo's nodes.
func shareScope(sh *Share) (string, []any) {
	switch {
	case sh.TargetType == "repo":
		return `n.repo_id = ? AND n.type IN ('doc', 'table')`, []any{sh.TargetID}
	case sh.TargetType == "node" && sh.subtreeEnabled():
		return `n.type IN ('doc', 'table') AND n.id IN (WITH RECURSIVE sub(id) AS (
  SELECT ?
  UNION ALL
  SELECT x.id FROM nodes x JOIN sub ON x.parent_id = sub.id WHERE x.type IN ('doc', 'table') AND x.deleted_at IS NULL
) SELECT id FROM sub)`, []any{sh.TargetID}
	default:
		return `n.id = ?`, []any{sh.TargetID}
	}
}

// shareCovers reports whether the node is alive and visible through the share.
func (s *Server) shareCovers(sh *Share, id string) bool {
	cond, args := shareScope(sh)
	var n int
	err := s.roDB().QueryRow(`SELECT COUNT(*) FROM nodes n WHERE n.id = ? AND n.deleted_at IS NULL AND `+cond, append([]any{id}, args...)...).Scan(&n)
	return err == nil && n > 0
}

func (s *Server) shareRecordDocVisible(sh *Share, d *Doc) bool {
	if d.TableID == "" || d.RecordID == "" {
		return false
	}
	tSchema, err := s.loadTableSchema(s.roDB(), d.TableID)
	if err != nil {
		return false
	}
	viewID, restricted, err := s.sharedTableView(sh, tSchema, "")
	if err != nil {
		return false
	}
	if !restricted {
		var exists int
		err := s.roDB().QueryRow(`SELECT EXISTS(SELECT 1 FROM bt_records WHERE table_node_id = ? AND id = ? AND doc_id = ?)`,
			d.TableID, d.RecordID, d.ID).Scan(&exists)
		return err == nil && exists == 1
	}
	t, err := s.loadTableData(s.roDB(), d.TableID)
	if err != nil {
		return false
	}
	if linked := s.linkedTables(s.roDB(), t); len(linked) > 0 {
		if s.restrictLinkedShare(sh, linked) != nil {
			return false
		}
		t.Linked = linked
	}
	if restrictShareView(t, viewID) != nil {
		return false
	}
	for _, r := range t.Records {
		if r.ID == d.RecordID {
			return true
		}
	}
	return false
}

func (s *Server) shareDoc(w http.ResponseWriter, r *http.Request) {
	sh := s.activeShare(w, r, true)
	if sh == nil {
		return
	}
	id := r.PathValue("id")
	d, err := s.loadDoc(id)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "文档不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}
	visible := false
	if d.Type == "record_doc" {
		visible = s.shareRecordDocVisible(sh, d)
	} else {
		visible = s.shareCovers(sh, d.ID)
	}
	if !visible {
		httpError(w, http.StatusNotFound, "文档不存在")
		return
	}
	out := map[string]any{
		"id":         d.ID,
		"title":      d.Title,
		"icon":       appendShareTokenToFiles(d.Icon, sh.Token),
		"tags":       d.Tags,
		"properties": d.Properties,
		"markdown":   appendShareTokenToFiles(d.Markdown, sh.Token),
		"updated_at": d.ContentUpdatedAt,
	}
	if d.TableID != "" {
		out["table_id"] = d.TableID
		out["record_id"] = d.RecordID
	}
	writeJSON(w, http.StatusOK, out)
}

// shareTable serves a table visible through the share: the shared table itself, any
// table of a shared repo or parent doc subtree, or a table embedded in a shared document.
func (s *Server) shareTable(w http.ResponseWriter, r *http.Request) {
	sh := s.activeShare(w, r, true)
	if sh == nil {
		return
	}
	id := r.PathValue("id")
	t, err := s.loadTableData(s.roDB(), id)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "表格不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}
	viewID, restricted, err := s.sharedTableView(sh, t, r.URL.Query().Get("view"))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			httpError(w, http.StatusNotFound, "表格不存在")
		} else if errors.Is(err, errShareView) {
			httpError(w, http.StatusUnprocessableEntity, errShareView.Error())
		} else {
			serverError(w, r, err)
		}
		return
	}
	linked := s.linkedTables(s.roDB(), t)
	if len(linked) > 0 {
		if err := s.restrictLinkedShare(sh, linked); err != nil {
			if errors.Is(err, errShareView) {
				httpError(w, http.StatusUnprocessableEntity, errShareView.Error())
			} else {
				serverError(w, r, err)
			}
			return
		}
		t.Linked = linked
	}
	if restricted {
		if err := restrictShareView(t, viewID); err != nil {
			httpError(w, http.StatusUnprocessableEntity, errShareView.Error())
			return
		}
	}
	for i := range t.Records {
		if strings.Contains(string(t.Records[i].Data), "/files/") {
			t.Records[i].Data = json.RawMessage(appendShareTokenToFiles(string(t.Records[i].Data), sh.Token))
		}
	}
	out := map[string]any{"id": t.ID, "title": t.Title, "updated_at": t.UpdatedAt,
		"fields": t.Fields, "views": t.Views, "records": t.Records}
	// linked tables: only the fields and records the visible computed fields read
	if len(linked) > 0 {
		trimLinked(t, linked)
		lite := map[string]any{}
		for id, lt := range linked {
			for i := range lt.Records {
				if strings.Contains(string(lt.Records[i].Data), "/files/") {
					lt.Records[i].Data = json.RawMessage(appendShareTokenToFiles(string(lt.Records[i].Data), sh.Token))
				}
			}
			lite[id] = map[string]any{"id": lt.ID, "title": lt.Title, "updated_at": lt.UpdatedAt,
				"fields": lt.Fields, "views": []View{}, "records": lt.Records}
		}
		out["linked"] = lite
	}
	writeJSON(w, http.StatusOK, out)
}

type PublicSearchHit struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Type        string `json:"type"`
	TableID     string `json:"table_id,omitempty"`
	Path        string `json:"path,omitempty"`
	Snippet     string `json:"snippet"`
	UpdatedAt   int64  `json:"updated_at"`
	RecordID    string `json:"record_id,omitempty"`
	RecordTitle string `json:"record_title,omitempty"`
}

// shareSearch searches documents and Bitable records strictly within the share's visible scope,
// enforcing view filters and hidden-column projections on restricted/embedded tables.
func (s *Server) shareSearch(w http.ResponseWriter, r *http.Request) {
	sh := s.activeShare(w, r, true)
	if sh == nil {
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	out := []PublicSearchHit{}
	if q == "" {
		writeJSON(w, http.StatusOK, out)
		return
	}
	if runes := []rune(q); len(runes) > 200 {
		q = string(runes[:200])
	}
	ftsExpr, hlTerms := buildFTSQuery(q)
	if ftsExpr == "" {
		writeJSON(w, http.StatusOK, out)
		return
	}

	cond, scopeArgs := shareScope(sh)
	nodeRows, err := s.roDB().Query(`SELECT n.id, n.parent_id, n.type, n.title, n.updated_at FROM nodes n WHERE n.deleted_at IS NULL AND `+cond, scopeArgs...)
	if err != nil {
		serverError(w, r, err)
		return
	}
	allowed := map[string]Node{}
	for nodeRows.Next() {
		var n Node
		if err := nodeRows.Scan(&n.ID, &n.ParentID, &n.Type, &n.Title, &n.UpdatedAt); err != nil {
			nodeRows.Close()
			serverError(w, r, err)
			return
		}
		allowed[n.ID] = n
	}
	nodeRows.Close()
	if err := nodeRows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	if len(allowed) == 0 {
		writeJSON(w, http.StatusOK, out)
		return
	}

	// Compute relative parent paths strictly bounded inside the share's visible node set
	relPath := func(id string) string {
		var parts []string
		cur, ok := allowed[id]
		for depth := 0; ok && cur.ParentID != nil && depth < 16; depth++ {
			pid := *cur.ParentID
			if sh.TargetType == "node" && pid == sh.TargetID {
				break
			}
			p, exists := allowed[pid]
			if !exists {
				break
			}
			parts = append(parts, nodeDisplayTitle(p.Title, p.Type))
			cur = p
		}
		slices.Reverse(parts)
		return strings.Join(parts, " / ")
	}

	type scoredPublicHit struct {
		hit   PublicSearchHit
		score float64
	}
	var candidates []scoredPublicHit
	tableRowMatched := map[string]bool{}
	restrictedTables := map[string]string{} // tableID -> viewID

	// Identify unrestricted covered tables vs view-locked tables, plus any tables embedded in covered docs
	var unrestrictedTableIDs []string
	for id, n := range allowed {
		if n.Type == "table" {
			if sh.TargetType == "node" && sh.TargetID == id && sh.ViewID != nil {
				restrictedTables[id] = *sh.ViewID
			} else {
				unrestrictedTableIDs = append(unrestrictedTableIDs, id)
			}
		}
	}

	// Check covered documents for embedded tables outside unrestrictedTableIDs
	embedRows, err := s.roDB().Query(`SELECT d.markdown FROM doc_contents d JOIN nodes n ON n.id = d.node_id
WHERE n.deleted_at IS NULL AND d.markdown LIKE '%`+"```"+`table%' AND `+cond, scopeArgs...)
	if err == nil {
		for embedRows.Next() {
			var md string
			if embedRows.Scan(&md) == nil {
				for _, ref := range embeddedTables(md) {
					if _, isUnrestricted := allowed[ref.Table]; !isUnrestricted {
						if _, seen := restrictedTables[ref.Table]; !seen {
							restrictedTables[ref.Table] = ref.View
						}
					}
				}
			}
		}
		embedRows.Close()
	}

	// 1. Search unrestricted covered tables via contentless records_fts
	if len(unrestrictedTableIDs) > 0 {
		ph := strings.TrimRight(strings.Repeat("?,", len(unrestrictedTableIDs)), ",")
		recArgs := make([]any, 0, 1+len(unrestrictedTableIDs))
		recArgs = append(recArgs, ftsExpr)
		for _, tid := range unrestrictedTableIDs {
			recArgs = append(recArgs, tid)
		}
		rRows, err := s.roDB().Query(`SELECT br.table_node_id, br.id, br.seq, br.data,
  br.updated_at, bm25(records_fts, 10.0, 1.0)
FROM records_fts rf
JOIN bt_records br ON br.rowid = rf.rowid
WHERE records_fts MATCH ? AND br.table_node_id IN (`+ph+`)
ORDER BY bm25(records_fts, 10.0, 1.0) LIMIT 80`, recArgs...)
		if err != nil {
			serverError(w, r, err)
			return
		}
		perTable := map[string]int{}
		fieldsByTable := map[string][]indexableField{}
		for rRows.Next() {
			var tid, rid, rawData string
			var seq, updatedAt int64
			var score float64
			if err := rRows.Scan(&tid, &rid, &seq, &rawData, &updatedAt, &score); err != nil {
				rRows.Close()
				serverError(w, r, err)
				return
			}
			tn, ok := allowed[tid]
			if !ok || perTable[tid] >= maxRowsPerTableHit {
				continue
			}
			perTable[tid]++
			tableRowMatched[tid] = true
			if updatedAt == 0 {
				updatedAt = tn.UpdatedAt
			}
			flds, fok := fieldsByTable[tid]
			if !fok {
				flds, _ = loadIndexableFields(s.roDB(), tid)
				fieldsByTable[tid] = flds
			}
			rTitle, lineRaw := formatRecordSearchValues(flds, seq, rawData)
			candidates = append(candidates, scoredPublicHit{
				hit: PublicSearchHit{
					ID:          tid,
					Title:       tn.Title,
					Type:        "table",
					Path:        relPath(tid),
					Snippet:     makeSnippetMulti(lineRaw, hlTerms),
					UpdatedAt:   updatedAt,
					RecordID:    rid,
					RecordTitle: rTitle,
				},
				score: score,
			})
		}
		rRows.Close()
	}

	// 2. Search view-restricted / embedded tables strictly after restrictShareView projection
	visibleRestrictedRecDocs := map[string]struct {
		tableID    string
		tableTitle string
		recordID   string
	}{}
	for tid := range restrictedTables {
		t, err := s.loadTableData(s.roDB(), tid)
		if err != nil {
			continue
		}
		viewID, restricted, err := s.sharedTableView(sh, t, "")
		if err != nil {
			continue
		}
		if linked := s.linkedTables(s.roDB(), t); len(linked) > 0 {
			if s.restrictLinkedShare(sh, linked) != nil {
				continue
			}
			t.Linked = linked
		}
		if restricted && restrictShareView(t, viewID) != nil {
			continue
		}
		for _, rec := range t.Records {
			if rec.DocID != "" {
				visibleRestrictedRecDocs[rec.DocID] = struct {
					tableID    string
					tableTitle string
					recordID   string
				}{tableID: tid, tableTitle: t.Title, recordID: rec.ID}
			}
		}
		fields := make([]indexableField, 0, len(t.Fields))
		for idx, f := range t.Fields {
			if f := f; true {
				var o struct {
					Choices []struct{ ID, Name string } `json:"choices"`
				}
				_ = json.Unmarshal(f.Options, &o)
				var choices map[string]string
				if f.Type == "select" || f.Type == "multiselect" {
					choices = map[string]string{}
					for _, c := range o.Choices {
						choices[c.ID] = c.Name
					}
				}
				fields = append(fields, indexableField{id: f.ID, typ: f.Type, isPrimary: idx == 0, choices: choices})
			}
		}
		matchedRows := 0
		for _, rec := range t.Records {
			titleRaw, lineRaw := formatRecordSearchValues(fields, rec.Seq, string(rec.Data))
			if lineRaw == "" {
				continue
			}
			allMatch := true
			for _, term := range hlTerms {
				if indexFold(lineRaw, term) < 0 && indexFold(titleRaw, term) < 0 {
					allMatch = false
					break
				}
			}
			if !allMatch {
				continue
			}
			matchedRows++
			tableRowMatched[tid] = true
			candidates = append(candidates, scoredPublicHit{
				hit: PublicSearchHit{
					ID:          tid,
					Title:       t.Title,
					Type:        "table",
					Path:        relPath(tid),
					Snippet:     makeSnippetMulti(lineRaw, hlTerms),
					UpdatedAt:   rec.UpdatedAt,
					RecordID:    rec.ID,
					RecordTitle: titleRaw,
				},
				score: -5.0,
			})
			if matchedRows >= maxRowsPerTableHit {
				break
			}
		}
	}

	// 3. Search covered documents, record_docs & table titles via contentless docs_fts scoped by repo_id BEFORE LIMIT 80
	searchRepos := []string{}
	seenRepo := map[string]bool{}
	if sh.RepoID != "" {
		seenRepo[sh.RepoID] = true
		searchRepos = append(searchRepos, sh.RepoID)
	}
	for tid := range restrictedTables {
		var trID string
		if s.roDB().QueryRow(`SELECT repo_id FROM nodes WHERE id = ?`, tid).Scan(&trID) == nil && trID != "" && !seenRepo[trID] {
			seenRepo[trID] = true
			searchRepos = append(searchRepos, trID)
		}
	}
	if len(searchRepos) > 0 {
		repoPH := strings.TrimRight(strings.Repeat("?,", len(searchRepos)), ",")
		docArgs := make([]any, 0, 1+len(searchRepos))
		docArgs = append(docArgs, ftsExpr)
		for _, rid := range searchRepos {
			docArgs = append(docArgs, rid)
		}
		dRows, err := s.roDB().Query(`SELECT n.id, n.title, n.type, n.updated_at,
  COALESCE(br.table_node_id, ''), COALESCE(br.id, ''),
  bm25(docs_fts, 10.0, 1.0)
FROM docs_fts f
JOIN nodes n ON n.rowid = f.rowid
LEFT JOIN bt_records br ON n.type = 'record_doc' AND br.doc_id = n.id
WHERE docs_fts MATCH ? AND n.repo_id IN (`+repoPH+`) AND n.deleted_at IS NULL
ORDER BY bm25(docs_fts, 10.0, 1.0) LIMIT 80`, docArgs...)
		if err != nil {
			serverError(w, r, err)
			return
		}
		unrestrictedSet := map[string]bool{}
		for _, tid := range unrestrictedTableIDs {
			unrestrictedSet[tid] = true
		}
		var docHitIndices []int
		var docHitIDs []string
		for dRows.Next() {
			var h PublicSearchHit
			var score float64
			if err := dRows.Scan(&h.ID, &h.Title, &h.Type, &h.UpdatedAt, &h.TableID, &h.RecordID, &score); err != nil {
				dRows.Close()
				serverError(w, r, err)
				return
			}
			if h.Type == "record_doc" {
				if unrestrictedSet[h.TableID] {
					tn := allowed[h.TableID]
					h.RecordTitle = nonEmpty(h.Title, "未命名记录")
					h.Title = tn.Title
					h.Path = relPath(h.TableID)
				} else if vis, ok := visibleRestrictedRecDocs[h.ID]; ok {
					h.RecordTitle = nonEmpty(h.Title, "未命名记录")
					h.Title = vis.tableTitle
					h.TableID = vis.tableID
					h.RecordID = vis.recordID
					h.Path = relPath(vis.tableID)
				} else {
					continue
				}
				docHitIndices = append(docHitIndices, len(candidates))
				docHitIDs = append(docHitIDs, h.ID)
				candidates = append(candidates, scoredPublicHit{hit: h, score: score})
				continue
			}
			if _, ok := allowed[h.ID]; !ok {
				continue
			}
			if h.Type == "table" {
				if tableRowMatched[h.ID] {
					continue
				}
				if _, locked := restrictedTables[h.ID]; locked {
					t, terr := s.loadTableData(s.roDB(), h.ID)
					if terr != nil {
						continue
					}
					if linked := s.linkedTables(s.roDB(), t); len(linked) > 0 {
						if s.restrictLinkedShare(sh, linked) != nil {
							continue
						}
						t.Linked = linked
					}
					vid, rest, verr := s.sharedTableView(sh, t, "")
					if verr != nil || (rest && restrictShareView(t, vid) != nil) {
						continue
					}
				}
				h.Path = relPath(h.ID)
				candidates = append(candidates, scoredPublicHit{hit: h, score: score})
				continue
			}
			h.Path = relPath(h.ID)
			docHitIndices = append(docHitIndices, len(candidates))
			docHitIDs = append(docHitIDs, h.ID)
			candidates = append(candidates, scoredPublicHit{hit: h, score: score})
		}
		dRows.Close()
		if err := dRows.Err(); err != nil {
			serverError(w, r, err)
			return
		}
		if len(docHitIDs) > 0 {
			mdByID := make(map[string]string, len(docHitIDs))
			mdPH := strings.TrimRight(strings.Repeat("?,", len(docHitIDs)), ",")
			mdArgs := make([]any, len(docHitIDs))
			for i, id := range docHitIDs {
				mdArgs[i] = id
			}
			if mRows, merr := s.roDB().Query(`SELECT node_id, markdown FROM doc_contents WHERE node_id IN (`+mdPH+`)`, mdArgs...); merr == nil {
				for mRows.Next() {
					var nid, md string
					if mRows.Scan(&nid, &md) == nil {
						mdByID[nid] = md
					}
				}
				mRows.Close()
			}
			for _, idx := range docHitIndices {
				if md := mdByID[candidates[idx].hit.ID]; md != "" {
					candidates[idx].hit.Snippet = makeSnippetMulti(searchableText(md), hlTerms)
				}
			}
		}
	}

	slices.SortStableFunc(candidates, func(a, b scoredPublicHit) int {
		if c := cmp.Compare(a.score, b.score); c != 0 {
			return c
		}
		return cmp.Compare(b.hit.UpdatedAt, a.hit.UpdatedAt)
	})
	if len(candidates) > maxSearchHits {
		candidates = candidates[:maxSearchHits]
	}
	out = make([]PublicSearchHit, len(candidates))
	for i, c := range candidates {
		out[i] = c.hit
	}
	writeJSON(w, http.StatusOK, out)
}
