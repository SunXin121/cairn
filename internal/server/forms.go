package server

import (
	"crypto/hmac"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"io/fs"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	formCookiePrefix     = "qj_fm_"
	formCookieMaxAge     = 7 * 24 * time.Hour
	defaultFormRateLimit = 10
	maxFormUploadMB      = 20
)

var formWritableFieldTypes = map[string]bool{
	"text": true, "longtext": true, "number": true, "select": true, "multiselect": true,
	"date": true, "checkbox": true, "url": true, "attachment": true, "rating": true,
	"progress": true, "phone": true, "email": true,
}

const maxFormRateEntries = 16384

type formRateSlot struct {
	key  string
	hits []int64
	prev int32
	next int32
}

// formRateLimiter enforces a per-(token, IP) sliding 60-second submission window
// using a fixed-capacity O(1) array-backed doubly-linked LRU (0 full-map scans, bounded RAM).
type formRateLimiter struct {
	mu    sync.Mutex
	cap   int
	index map[string]int32
	slots []formRateSlot
	head  int32 // MRU slot index (-1 when empty)
	tail  int32 // LRU slot index (-1 when empty)
}

func newFormRateLimiter() *formRateLimiter {
	return newFormRateLimiterWithCap(maxFormRateEntries)
}

func newFormRateLimiterWithCap(capacity int) *formRateLimiter {
	if capacity <= 0 {
		capacity = maxFormRateEntries
	}
	return &formRateLimiter{
		cap:   capacity,
		index: make(map[string]int32, min(capacity, 256)),
		head:  -1,
		tail:  -1,
	}
}

func (l *formRateLimiter) pushHead(idx int32) {
	l.slots[idx].prev = -1
	l.slots[idx].next = l.head
	if l.head != -1 {
		l.slots[l.head].prev = idx
	} else {
		l.tail = idx
	}
	l.head = idx
}

func (l *formRateLimiter) moveToHead(idx int32) {
	if l.head == idx {
		return
	}
	p := l.slots[idx].prev
	n := l.slots[idx].next
	if p != -1 {
		l.slots[p].next = n
	}
	if n != -1 {
		l.slots[n].prev = p
	} else {
		l.tail = p
	}
	l.slots[idx].prev = -1
	l.slots[idx].next = l.head
	if l.head != -1 {
		l.slots[l.head].prev = idx
	}
	l.head = idx
	if l.tail == -1 {
		l.tail = idx
	}
}

func (l *formRateLimiter) len() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.slots)
}

func (l *formRateLimiter) allow(key string, limitPerMin int) bool {
	return l.allowAt(key, limitPerMin, now())
}

func (l *formRateLimiter) allowAt(key string, limitPerMin int, nowMs int64) bool {
	if limitPerMin <= 0 {
		limitPerMin = defaultFormRateLimit
	}
	cutoff := nowMs - 60_000

	l.mu.Lock()
	defer l.mu.Unlock()

	if idx, ok := l.index[key]; ok {
		l.moveToHead(idx)
		slot := &l.slots[idx]
		kept := slot.hits[:0]
		for _, ts := range slot.hits {
			if ts > cutoff {
				kept = append(kept, ts)
			}
		}
		if len(kept) >= limitPerMin {
			slot.hits = kept
			return false
		}
		slot.hits = append(kept, nowMs)
		return true
	}

	if len(l.slots) < l.cap {
		idx := int32(len(l.slots))
		l.slots = append(l.slots, formRateSlot{
			key:  key,
			hits: []int64{nowMs},
			prev: -1,
			next: -1,
		})
		l.index[key] = idx
		l.pushHead(idx)
		return true
	}

	// Capacity full: evict LRU tail in O(1), reusing its backing timestamp slice.
	victim := l.tail
	delete(l.index, l.slots[victim].key)
	l.slots[victim].key = key
	l.slots[victim].hits = append(l.slots[victim].hits[:0], nowMs)
	l.index[key] = victim
	l.moveToHead(victim)
	return true
}

type formRowConfig struct {
	PasswordHash   string `json:"password_hash,omitempty"`
	PasswordEnc    string `json:"password_enc,omitempty"`
	MaxSubmissions *int64 `json:"max_submissions,omitempty"`
	RateLimitMin   int    `json:"rate_limit_min,omitempty"`
}

type FormPublishInfo struct {
	Exists         bool   `json:"exists"`
	Token          string `json:"token,omitempty"`
	Enabled        bool   `json:"enabled"`
	HasPassword    bool   `json:"has_password"`
	Password       string `json:"password,omitempty"`
	ExpiresAt      *int64 `json:"expires_at"`
	MaxSubmissions *int64 `json:"max_submissions"`
	SubmitCount    int64  `json:"submit_count"`
	RateLimitMin   int    `json:"rate_limit_min"`
	URL            string `json:"url,omitempty"`
}

type formShowIf struct {
	Conj  string      `json:"conj"`
	Conds []shareCond `json:"conds"`
}

type formFieldRule struct {
	FieldID      string      `json:"field_id"`
	Visible      *bool       `json:"visible,omitempty"`
	Required     bool        `json:"required"`
	Label        string      `json:"label,omitempty"`
	Placeholder  string      `json:"placeholder,omitempty"`
	Help         string      `json:"help,omitempty"`
	DefaultValue any         `json:"default_value,omitempty"`
	ShowIf       *formShowIf `json:"show_if,omitempty"`
}

type formViewSpec struct {
	Title         string          `json:"title"`
	Description   string          `json:"description"`
	CoverColor    string          `json:"cover_color"`
	SubmitText    string          `json:"submit_text"`
	ThankYouText  string          `json:"thank_you_text"`
	AllowResubmit *bool           `json:"allow_resubmit"`
	Fields        []formFieldRule `json:"fields"`
}

type PublicFormField struct {
	ID           string          `json:"id"`
	Name         string          `json:"name"`
	Type         string          `json:"type"`
	Options      json.RawMessage `json:"options"`
	Required     bool            `json:"required"`
	Label        string          `json:"label"`
	Placeholder  string          `json:"placeholder,omitempty"`
	Help         string          `json:"help,omitempty"`
	DefaultValue any             `json:"default_value,omitempty"`
	ShowIf       *formShowIf     `json:"show_if,omitempty"`
}

type activeFormCtx struct {
	Token       string
	TableID     string
	RepoID      string
	ViewID      string
	TableTitle  string
	DefaultTpl  string
	Enabled     bool
	SubmitCount int64
	ExpiresAt   *int64
	RowCfg      formRowConfig
	Spec        formViewSpec
	TableFields []Field
	PubFields   []PublicFormField
}

func (fm *activeFormCtx) rateLimit() int {
	if fm.RowCfg.RateLimitMin > 0 {
		return fm.RowCfg.RateLimitMin
	}
	return defaultFormRateLimit
}

func (fm *activeFormCtx) formTitle() string {
	return nonEmpty(fm.Spec.Title, nonEmpty(fm.TableTitle, "表单收集"))
}

func (fm *activeFormCtx) closedReason(at int64) string {
	if fm.ExpiresAt != nil && *fm.ExpiresAt <= at {
		return "表单已截止收集"
	}
	if fm.RowCfg.MaxSubmissions != nil && *fm.RowCfg.MaxSubmissions > 0 && fm.SubmitCount >= *fm.RowCfg.MaxSubmissions {
		return "表单收集份数已达上限"
	}
	return ""
}

func sanitizePublicFieldOptions(raw json.RawMessage) json.RawMessage {
	var in map[string]json.RawMessage
	if json.Unmarshal(raw, &in) != nil || len(in) == 0 {
		return json.RawMessage(`{}`)
	}
	out := map[string]json.RawMessage{}
	for _, k := range []string{"choices", "precision", "thousands", "time", "max"} {
		if v, ok := in[k]; ok {
			out[k] = v
		}
	}
	b, _ := json.Marshal(out)
	return b
}

func buildPublicFormFields(tableFields []Field, spec formViewSpec) []PublicFormField {
	byID := make(map[string]Field, len(tableFields))
	for _, f := range tableFields {
		if formWritableFieldTypes[f.Type] {
			byID[f.ID] = f
		}
	}
	out := []PublicFormField{}
	if len(spec.Fields) == 0 {
		for _, f := range tableFields {
			if !formWritableFieldTypes[f.Type] {
				continue
			}
			out = append(out, PublicFormField{
				ID:      f.ID,
				Name:    f.Name,
				Type:    f.Type,
				Options: sanitizePublicFieldOptions(f.Options),
				Label:   f.Name,
			})
		}
		return out
	}

	seen := map[string]bool{}
	for _, rule := range spec.Fields {
		f, ok := byID[rule.FieldID]
		if !ok || seen[f.ID] {
			continue
		}
		seen[f.ID] = true
		if rule.Visible != nil && !*rule.Visible {
			continue
		}
		out = append(out, PublicFormField{
			ID:           f.ID,
			Name:         f.Name,
			Type:         f.Type,
			Options:      sanitizePublicFieldOptions(f.Options),
			Required:     rule.Required,
			Label:        nonEmpty(rule.Label, f.Name),
			Placeholder:  rule.Placeholder,
			Help:         rule.Help,
			DefaultValue: rule.DefaultValue,
			ShowIf:       rule.ShowIf,
		})
	}
	return out
}

// loadFormAdminInfo verifies the table and form view exist, and reads bt_forms metadata if published.
func (s *Server) loadFormAdminInfo(q querier, tableID, viewID string) (*FormPublishInfo, error) {
	var viewType string
	err := q.QueryRow(`SELECT v.type
FROM bt_views v
JOIN nodes n ON n.id = v.table_node_id
JOIN repos r ON r.id = n.repo_id
WHERE v.table_node_id = ? AND v.id = ? AND n.type = 'table' AND n.deleted_at IS NULL AND r.deleted_at IS NULL`,
		tableID, viewID).Scan(&viewType)
	if err != nil {
		return nil, err
	}
	if viewType != "form" {
		return nil, errStatus(http.StatusBadRequest, "仅表单类型视图支持公开收集发布")
	}

	var (
		token       string
		rawCfg      string
		enabledInt  int
		submitCount int64
		expiresAt   *int64
	)
	err = q.QueryRow(`SELECT token, config, enabled, submit_count, expires_at
FROM bt_forms WHERE table_node_id = ? AND view_id = ?`, tableID, viewID).
		Scan(&token, &rawCfg, &enabledInt, &submitCount, &expiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return &FormPublishInfo{
			Exists:       false,
			Enabled:      false,
			SubmitCount:  0,
			RateLimitMin: defaultFormRateLimit,
		}, nil
	}
	if err != nil {
		return nil, err
	}
	var cfg formRowConfig
	_ = json.Unmarshal([]byte(rawCfg), &cfg)
	rl := cfg.RateLimitMin
	if rl <= 0 {
		rl = defaultFormRateLimit
	}
	hasPw := cfg.PasswordHash != ""
	pw := ""
	if hasPw && cfg.PasswordEnc != "" {
		pw = s.decryptSharePassword(cfg.PasswordEnc)
	}
	return &FormPublishInfo{
		Exists:         true,
		Token:          token,
		Enabled:        enabledInt == 1,
		HasPassword:    hasPw,
		Password:       pw,
		ExpiresAt:      expiresAt,
		MaxSubmissions: cfg.MaxSubmissions,
		SubmitCount:    submitCount,
		RateLimitMin:   rl,
		URL:            "/f/" + token,
	}, nil
}

// GET /api/tables/{id}/views/{vid}/form
func (s *Server) getFormPublish(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	tableID, viewID := r.PathValue("id"), r.PathValue("vid")
	n, err := s.loadNode(s.roDB(), tableID)
	if err != nil || n.Type != "table" {
		httpError(w, http.StatusNotFound, "表格或表单视图不存在")
		return
	}
	if _, err := s.requireRepoEdit(s.roDB(), n.RepoID, cur.ID, "表格或表单视图不存在"); err != nil {
		writeError(w, err, r)
		return
	}
	info, err := s.loadFormAdminInfo(s.roDB(), tableID, viewID)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "表格或表单视图不存在")
		return
	} else if err != nil {
		writeError(w, err, r)
		return
	}
	writeJSON(w, http.StatusOK, info)
}

// PUT /api/tables/{id}/views/{vid}/form
func (s *Server) saveFormPublish(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	tableID, viewID := r.PathValue("id"), r.PathValue("vid")
	var in map[string]json.RawMessage
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	n, err := s.loadNode(s.roDB(), tableID)
	if err != nil || n.Type != "table" {
		httpError(w, http.StatusNotFound, "表格或表单视图不存在")
		return
	}
	if _, err := s.requireRepoEdit(s.roDB(), n.RepoID, cur.ID, "表格或表单视图不存在"); err != nil {
		writeError(w, err, r)
		return
	}

	var out *FormPublishInfo
	err = s.withTx(func(tx *sql.Tx) error {
		cur, err := s.loadFormAdminInfo(tx, tableID, viewID)
		if errors.Is(err, sql.ErrNoRows) {
			return errStatus(http.StatusNotFound, "表格或表单视图不存在")
		} else if err != nil {
			return err
		}

		var cfg formRowConfig
		enabled := cur.Enabled
		expiresAt := cur.ExpiresAt
		if cur.Exists {
			var rawCfg string
			if err := tx.QueryRow(`SELECT config FROM bt_forms WHERE table_node_id = ? AND view_id = ?`, tableID, viewID).Scan(&rawCfg); err != nil {
				return err
			}
			_ = json.Unmarshal([]byte(rawCfg), &cfg)
		} else {
			enabled = true
			cfg.RateLimitMin = defaultFormRateLimit
		}

		if raw, ok := in["enabled"]; ok {
			if json.Unmarshal(raw, &enabled) != nil {
				return errStatus(http.StatusBadRequest, "enabled 格式错误")
			}
		}

		clearPw := false
		if raw, ok := in["clear_password"]; ok {
			_ = json.Unmarshal(raw, &clearPw)
		}
		if clearPw {
			cfg.PasswordHash = ""
			cfg.PasswordEnc = ""
		} else if raw, ok := in["password"]; ok && string(raw) != "null" {
			var pw string
			if json.Unmarshal(raw, &pw) != nil {
				return errStatus(http.StatusBadRequest, "密码格式错误")
			}
			if pw != "" {
				h, herr := hashPassword(pw)
				if herr != nil {
					return herr
				}
				enc, eerr := s.encryptSharePassword(pw)
				if eerr != nil {
					return eerr
				}
				cfg.PasswordHash = h
				cfg.PasswordEnc = enc
			}
		}

		if raw, ok := in["expires_at"]; ok {
			var exp *int64
			if json.Unmarshal(raw, &exp) != nil {
				return errStatus(http.StatusBadRequest, "截止时间格式错误")
			}
			expiresAt = exp
		}
		if raw, ok := in["max_submissions"]; ok {
			var maxSub *int64
			if json.Unmarshal(raw, &maxSub) != nil {
				return errStatus(http.StatusBadRequest, "收集上限格式错误")
			}
			if maxSub != nil && *maxSub <= 0 {
				maxSub = nil
			}
			cfg.MaxSubmissions = maxSub
		}
		if raw, ok := in["rate_limit_min"]; ok && string(raw) != "null" {
			var rl int
			if json.Unmarshal(raw, &rl) != nil {
				return errStatus(http.StatusBadRequest, "限流配置格式错误")
			}
			if rl <= 0 {
				rl = defaultFormRateLimit
			} else if rl > 600 {
				rl = 600
			}
			cfg.RateLimitMin = rl
		}
		if cfg.RateLimitMin <= 0 {
			cfg.RateLimitMin = defaultFormRateLimit
		}

		cfgBytes, _ := json.Marshal(cfg)
		ts := now()
		if !cur.Exists {
			token := randString(20)
			if _, err := tx.Exec(`INSERT INTO bt_forms(token, table_node_id, view_id, config, enabled, submit_count, expires_at, created_at, updated_at)
VALUES(?, ?, ?, ?, ?, 0, ?, ?, ?)`,
				token, tableID, viewID, string(cfgBytes), boolInt(enabled), expiresAt, ts, ts); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(`UPDATE bt_forms SET config = ?, enabled = ?, expires_at = ?, updated_at = ? WHERE table_node_id = ? AND view_id = ?`,
				string(cfgBytes), boolInt(enabled), expiresAt, ts, tableID, viewID); err != nil {
				return err
			}
		}

		var loadErr error
		out, loadErr = s.loadFormAdminInfo(tx, tableID, viewID)
		return loadErr
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// POST /api/tables/{id}/views/{vid}/form/regenerate
func (s *Server) regenerateFormToken(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	tableID, viewID := r.PathValue("id"), r.PathValue("vid")
	n, err := s.loadNode(s.roDB(), tableID)
	if err != nil || n.Type != "table" {
		httpError(w, http.StatusNotFound, "表格或表单视图不存在")
		return
	}
	if _, err := s.requireRepoEdit(s.roDB(), n.RepoID, cur.ID, "表格或表单视图不存在"); err != nil {
		writeError(w, err, r)
		return
	}
	var out *FormPublishInfo
	err = s.withTx(func(tx *sql.Tx) error {
		cur, err := s.loadFormAdminInfo(tx, tableID, viewID)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && !cur.Exists) {
			return errStatus(http.StatusNotFound, "该表单尚未开启公开收集")
		} else if err != nil {
			return err
		}
		newToken := randString(20)
		if _, err := tx.Exec(`UPDATE bt_forms SET token = ?, updated_at = ? WHERE table_node_id = ? AND view_id = ?`,
			newToken, now(), tableID, viewID); err != nil {
			return err
		}
		var loadErr error
		out, loadErr = s.loadFormAdminInfo(tx, tableID, viewID)
		return loadErr
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// ---------- Write-Only Public Visitor Form Endpoints (/api/f/{token}*) ----------

// loadActivePublicForm loads ONLY form configuration, view spec, and field definitions.
// SECURITY INVARIANT: It NEVER queries bt_records or linked tables.
func (s *Server) loadActivePublicForm(q querier, token string) (*activeFormCtx, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return nil, sql.ErrNoRows
	}
	var (
		fm         activeFormCtx
		enabledInt int
		rawFormCfg string
		viewType   string
		rawViewCfg string
	)
	err := q.QueryRow(`SELECT f.token, f.table_node_id, n.repo_id, f.view_id, n.title, COALESCE(n.default_template_id, ''),
  f.enabled, f.submit_count, f.expires_at, f.config, v.type, v.config
FROM bt_forms f
JOIN bt_views v ON v.id = f.view_id AND v.table_node_id = f.table_node_id
JOIN nodes n ON n.id = f.table_node_id
JOIN repos r ON r.id = n.repo_id
WHERE f.token = ? AND n.type = 'table' AND n.deleted_at IS NULL AND r.deleted_at IS NULL`,
		token).Scan(&fm.Token, &fm.TableID, &fm.RepoID, &fm.ViewID, &fm.TableTitle, &fm.DefaultTpl,
		&enabledInt, &fm.SubmitCount, &fm.ExpiresAt, &rawFormCfg, &viewType, &rawViewCfg)
	if err != nil {
		return nil, err
	}
	if enabledInt != 1 || viewType != "form" {
		return nil, sql.ErrNoRows
	}
	_ = json.Unmarshal([]byte(rawFormCfg), &fm.RowCfg)

	var v WrapperFormConfig
	_ = json.Unmarshal([]byte(rawViewCfg), &v)
	if v.Form != nil {
		fm.Spec = *v.Form
	}

	rows, err := q.Query(`SELECT id, name, type, options, sort FROM bt_fields WHERE table_node_id = ? ORDER BY sort, rowid`, fm.TableID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var fld Field
		var opts string
		if err := rows.Scan(&fld.ID, &fld.Name, &fld.Type, &opts, &fld.Sort); err != nil {
			return nil, err
		}
		fld.Options = json.RawMessage(opts)
		fm.TableFields = append(fm.TableFields, fld)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	fm.PubFields = buildPublicFormFields(fm.TableFields, fm.Spec)
	fm.Enabled = true
	return &fm, nil
}

type WrapperFormConfig struct {
	Form *formViewSpec `json:"form"`
}

func (s *Server) formSig(token, pwHash, exp string) string {
	return s.sign("form|" + token + "|" + pwHash + "|" + exp)
}

func (s *Server) formUploadTicket(token, attID string) string {
	return s.sign("form-upload|" + token + "|" + attID)
}

func (s *Server) verifyFormUploadTicket(token, attID, ticket string) bool {
	if token == "" || attID == "" || ticket == "" {
		return false
	}
	want := s.formUploadTicket(token, attID)
	return hmac.Equal([]byte(ticket), []byte(want))
}

func (s *Server) formAuthorized(r *http.Request, fm *activeFormCtx) bool {
	if fm.RowCfg.PasswordHash == "" {
		return true
	}
	if u := s.currentUser(r); u != nil && s.repoRoleAlive(s.roDB(), fm.RepoID, u.ID).CanRead() {
		return true
	}
	c, err := r.Cookie(formCookiePrefix + fm.Token)
	if err != nil {
		return false
	}
	exp, sig, found := strings.Cut(c.Value, ".")
	if !found || !hmac.Equal([]byte(sig), []byte(s.formSig(fm.Token, fm.RowCfg.PasswordHash, exp))) {
		return false
	}
	t, err := strconv.ParseInt(exp, 10, 64)
	return err == nil && time.Now().Unix() < t
}

// GET /api/f/{token}
func (s *Server) getPublicForm(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	w.Header().Set("Cache-Control", "no-store")

	fm, err := s.loadActivePublicForm(s.roDB(), r.PathValue("token"))
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "表单不存在或已关闭收集")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}

	title := fm.formTitle()
	if reason := fm.closedReason(now()); reason != "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"accepting":     false,
			"closed_reason": reason,
			"title":         title,
		})
		return
	}

	if !s.formAuthorized(r, fm) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{
			"error":        "password_required",
			"has_password": true,
			"title":        title,
		})
		return
	}

	allowResubmit := true
	if fm.Spec.AllowResubmit != nil {
		allowResubmit = *fm.Spec.AllowResubmit
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"accepting":      true,
		"title":          title,
		"description":    fm.Spec.Description,
		"cover_color":    fm.Spec.CoverColor,
		"submit_text":    nonEmpty(fm.Spec.SubmitText, "提交"),
		"thank_you_text": nonEmpty(fm.Spec.ThankYouText, "感谢您的提交！"),
		"allow_resubmit": allowResubmit,
		"fields":         fm.PubFields,
	})
}

// POST /api/f/{token}/auth
func (s *Server) authPublicForm(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	if !s.sameOrigin(r) {
		httpError(w, http.StatusForbidden, "跨站请求被拒绝")
		return
	}
	fm, err := s.loadActivePublicForm(s.roDB(), r.PathValue("token"))
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "表单不存在或已关闭收集")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}

	ip := "form:" + s.clientIP(r)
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
	if fm.RowCfg.PasswordHash != "" && !verifyHash(in.Password, fm.RowCfg.PasswordHash) {
		s.limiter.fail(ip)
		time.Sleep(400 * time.Millisecond)
		httpError(w, http.StatusUnauthorized, "访问密码错误")
		return
	}
	s.limiter.reset(ip)

	exp := time.Now().Add(formCookieMaxAge)
	if fm.ExpiresAt != nil && time.UnixMilli(*fm.ExpiresAt).Before(exp) {
		exp = time.UnixMilli(*fm.ExpiresAt)
	}
	payload := strconv.FormatInt(exp.Unix(), 10)
	http.SetCookie(w, &http.Cookie{
		Name:     formCookiePrefix + fm.Token,
		Value:    payload + "." + s.formSig(fm.Token, fm.RowCfg.PasswordHash, payload),
		Path:     "/",
		Expires:  exp,
		HttpOnly: true,
		Secure:   s.isSecure(r),
		SameSite: http.SameSiteLaxMode,
	})
	ok(w)
}

// POST /api/f/{token}/upload
func (s *Server) uploadPublicFormFile(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	if !s.sameOrigin(r) {
		httpError(w, http.StatusForbidden, "跨站请求被拒绝")
		return
	}
	fm, err := s.loadActivePublicForm(s.roDB(), r.PathValue("token"))
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "表单不存在或已关闭收集")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}
	if reason := fm.closedReason(now()); reason != "" {
		httpError(w, http.StatusBadRequest, reason)
		return
	}
	if !s.formAuthorized(r, fm) {
		httpError(w, http.StatusUnauthorized, "需要访问密码")
		return
	}
	hasAttField := false
	for _, pf := range fm.PubFields {
		if pf.Type == "attachment" {
			hasAttField = true
			break
		}
	}
	if !hasAttField {
		httpError(w, http.StatusForbidden, "该表单不包含附件上传项")
		return
	}

	ip := "form-upload:" + fm.Token + ":" + s.clientIP(r)
	if !s.formLimiter.allow(ip, max(20, fm.rateLimit()*4)) {
		httpError(w, http.StatusTooManyRequests, "上传过于频繁，请稍后再试")
		return
	}

	capMB := s.cfg.MaxUploadMB
	if capMB <= 0 || capMB > maxFormUploadMB {
		capMB = maxFormUploadMB
	}
	limit := capMB << 20
	r.Body = http.MaxBytesReader(w, r.Body, limit+1<<20)
	mr, err := r.MultipartReader()
	if err != nil {
		httpError(w, http.StatusBadRequest, "需要 multipart/form-data")
		return
	}
	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			httpError(w, http.StatusBadRequest, "未选择上传文件")
			return
		}
		if err != nil {
			var mbe *http.MaxBytesError
			if errors.As(err, &mbe) {
				httpError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("单个文件不能超过 %dMB", capMB))
				return
			}
			httpError(w, http.StatusBadRequest, "文件上传失败")
			return
		}
		if part.FormName() != "file" {
			part.Close()
			continue
		}
		att, err := s.storeUpload(part, part.FileName(), part.Header.Get("Content-Type"), limit)
		part.Close()
		if err != nil {
			var mbe *http.MaxBytesError
			if errors.As(err, &mbe) || errors.Is(err, errTooLarge) {
				httpError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("单个文件不能超过 %dMB", capMB))
				return
			}
			serverError(w, r, err)
			return
		}
		ticket := s.formUploadTicket(fm.Token, att.ID)
		writeJSON(w, http.StatusCreated, map[string]any{
			"attachment": map[string]any{
				"id":     att.ID,
				"name":   att.Name,
				"mime":   att.Mime,
				"size":   att.Size,
				"url":    att.URL + "?ft=" + fm.Token + "." + ticket,
				"ticket": ticket,
			},
		})
		return
	}
}

func isFormValueEmpty(typ string, val any) bool {
	if val == nil {
		return true
	}
	switch typ {
	case "checkbox":
		b, _ := val.(bool)
		return !b
	case "multiselect":
		if arr, ok := val.([]string); ok {
			return len(arr) == 0
		}
		if arr, ok := val.([]any); ok {
			return len(arr) == 0
		}
		return true
	case "attachment":
		if arr, ok := val.([]map[string]any); ok {
			return len(arr) == 0
		}
		if arr, ok := val.([]any); ok {
			return len(arr) == 0
		}
		return true
	default:
		if s, ok := val.(string); ok {
			return strings.TrimSpace(s) == ""
		}
		return false
	}
}

func (s *Server) sanitizeFormFieldValue(fm *activeFormCtx, pf PublicFormField, rawVal any, tickets map[string]string) (any, bool, error) {
	if rawVal == nil {
		return nil, false, nil
	}
	label := nonEmpty(pf.Label, pf.Name)
	var fOpts evalFieldOpts
	_ = json.Unmarshal(pf.Options, &fOpts)

	switch pf.Type {
	case "text", "url", "phone", "email":
		strVal, ok := rawVal.(string)
		if !ok {
			strVal = fmt.Sprint(rawVal)
		}
		strVal = strings.TrimSpace(strings.ReplaceAll(strVal, "\n", " "))
		if strVal == "" {
			return nil, false, nil
		}
		if len(strVal) > 4096 {
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」内容超过长度限制", label))
		}
		return strVal, true, nil

	case "longtext":
		strVal, ok := rawVal.(string)
		if !ok {
			strVal = fmt.Sprint(rawVal)
		}
		strVal = strings.ReplaceAll(strVal, "\r\n", "\n")
		if strings.TrimSpace(strVal) == "" {
			return nil, false, nil
		}
		if len(strVal) > 256<<10 {
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」内容超过长度限制", label))
		}
		return strVal, true, nil

	case "number", "rating", "progress":
		var num float64
		switch v := rawVal.(type) {
		case float64:
			num = v
		case string:
			trimmed := strings.TrimSpace(v)
			if trimmed == "" {
				return nil, false, nil
			}
			isPct := pf.Type == "progress" && strings.HasSuffix(trimmed, "%")
			trimmed = strings.TrimSuffix(reNumStrip.Replace(trimmed), "%")
			parsed, err := strconv.ParseFloat(trimmed, 64)
			if err != nil {
				return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」请输入有效数字", label))
			}
			if isPct {
				parsed /= 100.0
			}
			num = parsed
		default:
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」请输入有效数字", label))
		}
		if math.IsNaN(num) || math.IsInf(num, 0) {
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」请输入有效数字", label))
		}
		if pf.Type == "rating" {
			maxR := 5
			if fOpts.Max != nil && *fOpts.Max >= 1 && *fOpts.Max <= 10 {
				maxR = *fOpts.Max
			}
			if num < 0 || num > float64(maxR) {
				return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」评分超出范围", label))
			}
		}
		return num, true, nil

	case "checkbox":
		switch v := rawVal.(type) {
		case bool:
			if !v {
				return nil, false, nil
			}
			return true, true, nil
		default:
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」格式错误", label))
		}

	case "select":
		cid, ok := rawVal.(string)
		if !ok {
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」选项格式错误", label))
		}
		cid = strings.TrimSpace(cid)
		if cid == "" {
			return nil, false, nil
		}
		valid := false
		for _, c := range fOpts.Choices {
			if c.ID == cid {
				valid = true
				break
			}
		}
		if !valid {
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」包含无效选项", label))
		}
		return cid, true, nil

	case "multiselect":
		arr, ok := rawVal.([]any)
		if !ok {
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」选项格式错误", label))
		}
		allowed := map[string]bool{}
		for _, c := range fOpts.Choices {
			allowed[c.ID] = true
		}
		var ids []string
		for _, item := range arr {
			cid, ok := item.(string)
			if !ok {
				return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」包含无效选项", label))
			}
			cid = strings.TrimSpace(cid)
			if cid == "" {
				continue
			}
			if !allowed[cid] {
				return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」包含无效选项", label))
			}
			if !slices.Contains(ids, cid) {
				ids = append(ids, cid)
			}
		}
		if len(ids) == 0 {
			return nil, false, nil
		}
		return ids, true, nil

	case "date":
		strVal, ok := rawVal.(string)
		if !ok {
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」日期格式错误", label))
		}
		strVal = strings.TrimSpace(strVal)
		if strVal == "" {
			return nil, false, nil
		}
		formatted, dok := parseBitableDate(strVal, fOpts.Time)
		if !dok {
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」日期格式错误", label))
		}
		return formatted, true, nil

	case "attachment":
		arr, ok := rawVal.([]any)
		if !ok {
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」附件格式错误", label))
		}
		if len(arr) > 20 {
			return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」附件数量不能超过 20 个", label))
		}
		var out []map[string]any
		seen := map[string]bool{}
		for _, item := range arr {
			var attID, inlineTicket string
			switch x := item.(type) {
			case string:
				attID = strings.TrimSpace(x)
			case map[string]any:
				attID, _ = x["id"].(string)
				inlineTicket, _ = x["ticket"].(string)
			default:
				return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」附件格式错误", label))
			}
			attID = strings.TrimSpace(attID)
			if attID == "" || seen[attID] {
				continue
			}
			seen[attID] = true
			ticket := inlineTicket
			if tickets != nil && tickets[attID] != "" {
				ticket = tickets[attID]
			}
			if !s.verifyFormUploadTicket(fm.Token, attID, ticket) {
				return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」包含未经授权的附件凭证", label))
			}
			att, err := s.loadAttachment(attID)
			if err != nil {
				return nil, false, errStatus(http.StatusBadRequest, fmt.Sprintf("「%s」上传的附件不存在或已失效", label))
			}
			out = append(out, map[string]any{
				"id":   att.ID,
				"name": att.Name,
				"url":  att.URL,
				"mime": att.Mime,
				"size": att.Size,
			})
		}
		if len(out) == 0 {
			return nil, false, nil
		}
		return out, true, nil
	}
	return nil, false, nil
}

// POST /api/f/{token}/submit
func (s *Server) submitPublicForm(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	if !s.sameOrigin(r) {
		httpError(w, http.StatusForbidden, "跨站请求被拒绝")
		return
	}
	fm, err := s.loadActivePublicForm(s.roDB(), r.PathValue("token"))
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "表单不存在或已关闭收集")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}
	if !s.formAuthorized(r, fm) {
		httpError(w, http.StatusUnauthorized, "需要访问密码")
		return
	}

	var in struct {
		Data    map[string]any    `json:"data"`
		HP      string            `json:"_hp"`
		Tickets map[string]string `json:"tickets"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}

	// Honeypot triggered: pretend success without writing anything
	if strings.TrimSpace(in.HP) != "" {
		writeJSON(w, http.StatusCreated, map[string]any{"ok": true})
		return
	}

	if reason := fm.closedReason(now()); reason != "" {
		httpError(w, http.StatusBadRequest, reason)
		return
	}

	clientIP := s.clientIP(r)
	if !s.formLimiter.allow("submit:"+fm.Token+":"+clientIP, fm.rateLimit()) {
		httpError(w, http.StatusTooManyRequests, "提交过于频繁，请稍后再试")
		return
	}

	// Stage 1: Sanitize all visible writable field inputs
	candidateData := map[string]any{}
	for _, pf := range fm.PubFields {
		rawVal, exists := in.Data[pf.ID]
		if !exists {
			continue
		}
		sanitized, hasVal, serr := s.sanitizeFormFieldValue(fm, pf, rawVal, in.Tickets)
		if serr != nil {
			writeError(w, serr, r)
			return
		}
		if hasVal {
			candidateData[pf.ID] = sanitized
		}
	}

	// Stage 2: Evaluate conditional show_if rules against candidateData using isomorphic bitable_eval
	candJSON, _ := json.Marshal(candidateData)
	ts := now()
	evalTbl := TableData{
		Node:    Node{ID: fm.TableID, Title: fm.TableTitle},
		Fields:  fm.TableFields,
		Records: []Record{{ID: "form_sub", Seq: 1, Data: candJSON, CreatedAt: ts, UpdatedAt: ts}},
	}
	dt := deriveTable(&evalTbl)
	evalRec := dt.ctx.records[0]

	finalData := map[string]any{}
	for _, pf := range fm.PubFields {
		active := true
		if pf.ShowIf != nil && len(pf.ShowIf.Conds) > 0 {
			matcher, merr := dt.buildFilterMatcher(&viewFilterSpec{
				Conj:  pf.ShowIf.Conj,
				Conds: pf.ShowIf.Conds,
			}, false)
			if merr == nil && matcher != nil {
				active = matcher(evalRec)
			}
		}
		if !active {
			// Hidden by show_if: drop submitted value and skip required check!
			continue
		}
		val, hasVal := candidateData[pf.ID]
		if pf.Required && (!hasVal || isFormValueEmpty(pf.Type, val)) {
			httpError(w, http.StatusBadRequest, "请填写必填项："+nonEmpty(pf.Label, pf.Name))
			return
		}
		if hasVal {
			finalData[pf.ID] = val
		}
	}

	// Stage 3: Atomic writeDB transaction re-checking quota/expiry, inserting record, optional default record_doc, history & audit log
	rawRecordData, _ := json.Marshal(finalData)
	recID := newID()
	var (
		createOp  tableOp
		newRev    int64
		recDocEvt *recordDocEvent
	)

	err = s.withTx(func(tx *sql.Tx) error {
		var (
			enabledInt  int
			submitCount int64
			expiresAt   *int64
			rawCfg      string
		)
		if err := tx.QueryRow(`SELECT enabled, submit_count, expires_at, config FROM bt_forms WHERE token = ?`, fm.Token).
			Scan(&enabledInt, &submitCount, &expiresAt, &rawCfg); err != nil {
			return errStatus(http.StatusNotFound, "表单不存在或已关闭收集")
		}
		if enabledInt != 1 {
			return errStatus(http.StatusNotFound, "表单已关闭收集")
		}
		var liveCfg formRowConfig
		_ = json.Unmarshal([]byte(rawCfg), &liveCfg)
		if expiresAt != nil && *expiresAt <= ts {
			return errStatus(http.StatusBadRequest, "表单已截止收集")
		}
		if liveCfg.MaxSubmissions != nil && *liveCfg.MaxSubmissions > 0 && submitCount >= *liveCfg.MaxSubmissions {
			return errStatus(http.StatusBadRequest, "表单收集份数已达上限")
		}

		var seq int64
		var sortVal float64
		if err := tx.QueryRow(`SELECT COALESCE(MAX(seq), 0) + 1, COALESCE(MAX(sort), 0) + 1 FROM bt_records WHERE table_node_id = ?`, fm.TableID).
			Scan(&seq, &sortVal); err != nil {
			return err
		}
		createOp = tableOp{
			Op:   "record.create",
			ID:   recID,
			Data: rawRecordData,
			Seq:  &seq,
			Sort: &sortVal,
		}
		h := &historyWriter{tx: tx, tableID: fm.TableID, t: ts, actor: "form"}
		l := &linkSync{tx: tx, tableID: fm.TableID, t: ts}
		if err := applyTableOp(tx, fm.TableID, createOp, ts, h, l); err != nil {
			return err
		}
		if err := h.capTouchedHistory(); err != nil {
			return err
		}

		// If the table has a default_template_id configured, initialize record_doc automatically!
		var liveDefaultTpl string
		_ = tx.QueryRow(`SELECT COALESCE(default_template_id, '') FROM nodes WHERE id = ?`, fm.TableID).Scan(&liveDefaultTpl)
		if liveDefaultTpl != "" {
			if docID, _, _, created, derr := s.ensureRecordDocTx(tx, fm.TableID, recID, "", "", ts); derr == nil && created {
				recDocEvt = &recordDocEvent{RecordID: recID, DocID: docID}
			}
		}

		if _, err := tx.Exec(`UPDATE bt_forms SET submit_count = submit_count + 1, updated_at = ? WHERE token = ?`, ts, fm.Token); err != nil {
			return err
		}

		auditDetail, _ := json.Marshal(map[string]string{
			"form_token": fm.Token,
			"view_id":    fm.ViewID,
			"record_id":  recID,
		})
		if _, err := tx.Exec(`INSERT INTO audit_logs(actor, action, target, ip, detail, created_at) VALUES('form', 'form.submit', ?, ?, ?, ?)`,
			fm.TableID, clientIP, string(auditDetail), ts); err != nil {
			return err
		}

		if err := queueTableIndex(tx, fm.TableID, ts); err != nil {
			return err
		}
		if err := tx.QueryRow(`UPDATE nodes SET updated_at = ?, rev = rev + 1 WHERE id = ? RETURNING rev`, ts, fm.TableID).Scan(&newRev); err != nil {
			return err
		}
		return touchRepo(tx, fm.RepoID, ts)
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	invalidateTableCache(s.roDB(), fm.TableID)

	s.emitTableOps(fm.TableID, fm.RepoID, newRev, "", "form", []tableOp{createOp}, recDocEvt)
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true})
}

// GET /f/{token} serves the SPA index.html strictly marked noindex, nofollow.
func (s *Server) serveFormHTML(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Robots-Tag", "noindex, nofollow")
	if s.static == nil {
		http.NotFound(w, r)
		return
	}
	raw, err := fs.ReadFile(s.static, "index.html")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Security-Policy", s.pageCSP())
	w.Header().Set("Content-Type", "text/html; charset=utf-8")

	page := string(raw)
	if !strings.Contains(page, `name="robots"`) {
		page = strings.Replace(page, "<head>", "<head>\n    <meta name=\"robots\" content=\"noindex, nofollow\" />", 1)
	}
	if fm, ferr := s.loadActivePublicForm(s.roDB(), r.PathValue("token")); ferr == nil {
		titleTag := "<title>" + html.EscapeString(fm.formTitle()+" - Cairn") + "</title>"
		page = strings.Replace(page, "<title>Cairn</title>", titleTag, 1)
	}
	_, _ = w.Write([]byte(page))
}
