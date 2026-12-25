package server

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

type Attachment struct {
	ID        string `json:"id"`
	SHA256    string `json:"sha256"`
	Name      string `json:"name"`
	Mime      string `json:"mime"`
	Size      int64  `json:"size"`
	CreatedAt int64  `json:"created_at"`
	URL       string `json:"url"`
}

func fileURL(id, name string) string { return "/files/" + id + "/" + url.PathEscape(name) }

func (s *Server) blobPath(sum string) string {
	return filepath.Join(s.filesDir, sum[:2], sum[2:4], sum)
}

func sanitizeName(name string) string {
	name = filepath.Base(strings.ReplaceAll(name, "\\", "/"))
	name = strings.Map(func(r rune) rune {
		if r < 32 || strings.ContainsRune(`/\:*?"<>|`, r) {
			return '_'
		}
		return r
	}, name)
	if name == "" || name == "." || name == ".." {
		name = "file"
	}
	if len(name) > 200 {
		ext := filepath.Ext(name)
		if len(ext) > 20 {
			ext = ""
		}
		name = name[:200-len(ext)] + ext
	}
	return name
}

func (s *Server) uploadFile(w http.ResponseWriter, r *http.Request) {
	limit := s.cfg.MaxUploadMB << 20
	r.Body = http.MaxBytesReader(w, r.Body, limit+1<<20)
	mr, err := r.MultipartReader()
	if err != nil {
		httpError(w, http.StatusBadRequest, "需要 multipart/form-data")
		return
	}
	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			httpError(w, http.StatusBadRequest, "缺少 file 字段")
			return
		}
		if err != nil {
			httpError(w, http.StatusBadRequest, "上传失败："+err.Error())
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
				httpError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("文件超过 %dMB 限制", s.cfg.MaxUploadMB))
				return
			}
			serverError(w, r, err)
			return
		}
		writeJSON(w, http.StatusCreated, att)
		return
	}
}

var errTooLarge = errors.New("file too large")

func (s *Server) storeUpload(src io.Reader, name, contentType string, limit int64) (*Attachment, error) {
	tmp, err := os.CreateTemp(filepath.Join(s.filesDir, "tmp"), "up-*")
	if err != nil {
		return nil, err
	}
	defer os.Remove(tmp.Name())
	h := sha256.New()
	head := make([]byte, 512)
	n, _ := io.ReadFull(src, head)
	head = head[:n]
	h.Write(head)
	tmp.Write(head)
	size, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(src, limit-int64(n)+1))
	size += int64(n)
	if err != nil {
		tmp.Close()
		return nil, err
	}
	if size > limit {
		tmp.Close()
		return nil, errTooLarge
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	sum := hex.EncodeToString(h.Sum(nil))
	dst := s.blobPath(sum)
	// held until the attachment row exists so cleanup can't remove the blob in between
	s.blobMu.Lock()
	defer s.blobMu.Unlock()
	if _, err := os.Stat(dst); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return nil, err
		}
		if err := os.Rename(tmp.Name(), dst); err != nil {
			return nil, err
		}
	}

	name = sanitizeName(name)
	mt := strings.TrimSpace(strings.Split(contentType, ";")[0])
	if mt == "" || mt == "application/octet-stream" {
		mt = mime.TypeByExtension(strings.ToLower(filepath.Ext(name)))
	}
	if mt == "" {
		mt = http.DetectContentType(head)
	}
	mt = strings.Split(mt, ";")[0]
	att := &Attachment{ID: randString(20), SHA256: sum, Name: name, Mime: mt, Size: size, CreatedAt: now()}
	if _, err := s.db.Exec(`INSERT INTO attachments(id, sha256, name, mime, size, created_at) VALUES(?,?,?,?,?,?)`,
		att.ID, att.SHA256, att.Name, att.Mime, att.Size, att.CreatedAt); err != nil {
		return nil, err
	}
	att.URL = fileURL(att.ID, att.Name)
	return att, nil
}

func (s *Server) loadAttachment(id string) (*Attachment, error) {
	var a Attachment
	err := s.roDB().QueryRow(`SELECT id, sha256, name, mime, size, created_at FROM attachments WHERE id = ?`, id).
		Scan(&a.ID, &a.SHA256, &a.Name, &a.Mime, &a.Size, &a.CreatedAt)
	if err != nil {
		return nil, err
	}
	a.URL = fileURL(a.ID, a.Name)
	return &a, nil
}

// inline-safe types are displayed in the browser; everything else downloads.
func inlineType(mt string) bool {
	switch {
	case strings.HasPrefix(mt, "image/"), strings.HasPrefix(mt, "video/"), strings.HasPrefix(mt, "audio/"),
		mt == "application/pdf", strings.HasPrefix(mt, "text/plain"), mt == "application/json":
		return true
	}
	return false
}

// checkGrantTokenForFiles checks if tok is an active MCP/Clipper grant with mcp:read, mcp:write, or clipper:write.
func (s *Server) checkGrantTokenForFiles(tok string) bool {
	tok = strings.TrimSpace(tok)
	if !strings.HasPrefix(tok, "qj_") && !strings.HasPrefix(tok, "qjo_") {
		return false
	}
	hash := sha256Hex(tok)
	var id, storedHash, rawScopes string
	var lastUsed, expiresAt *int64
	err := s.roDB().QueryRow(`SELECT id, token_hash, scopes, last_used_at, expires_at FROM mcp_grants WHERE token_hash = ?`, hash).
		Scan(&id, &storedHash, &rawScopes, &lastUsed, &expiresAt)
	if err != nil || subtle.ConstantTimeCompare([]byte(storedHash), []byte(hash)) != 1 {
		return false
	}
	t := now()
	if expiresAt != nil && *expiresAt <= t {
		return false
	}
	scopes := normalizeScopes([]string{rawScopes})
	if !slices.Contains(scopes, ScopeMCPRead) && !slices.Contains(scopes, ScopeMCPWrite) && !slices.Contains(scopes, ScopeClipper) {
		return false
	}
	if lastUsed == nil || t-*lastUsed > 30_000 {
		_, _ = s.db.Exec(`UPDATE mcp_grants SET last_used_at = ? WHERE id = ?`, t, id)
	}
	return true
}

// isAuthorizedFileClient checks Path 1: admin session cookie, valid Bearer MCP/Clipper token, or Basic clipper auth.
func (s *Server) isAuthorizedFileClient(r *http.Request) bool {
	if s.isAdmin(r) {
		return true
	}
	if strings.TrimSpace(r.Header.Get("Authorization")) == "" {
		return false
	}
	tok, hasCreds := extractClipperToken(r)
	if !hasCreds {
		return false
	}
	ip := "file-auth:" + s.clientIP(r)
	if blocked, _ := s.limiter.blocked(ip); blocked {
		return false
	}
	if s.checkGrantTokenForFiles(tok) || s.checkPassword(tok) {
		s.limiter.reset(ip)
		return true
	}
	s.limiter.fail(ip)
	return false
}

// verifyFormPreviewAccess checks Path 2: ?ft=<formToken>.<ticket> (or bare ?ft=<ticket>) against active bt_forms.
func (s *Server) verifyFormPreviewAccess(attID, ft string) bool {
	if attID == "" || ft == "" {
		return false
	}
	if tok, sig, hasDot := strings.Cut(ft, "."); hasDot && tok != "" && sig != "" {
		if !s.verifyFormUploadTicket(tok, attID, sig) {
			return false
		}
		_, err := s.loadActivePublicForm(s.roDB(), tok)
		return err == nil
	}
	rows, err := s.roDB().Query(`SELECT token FROM bt_forms WHERE enabled = 1`)
	if err != nil {
		return false
	}
	var tokens []string
	for rows.Next() {
		var tok string
		if rows.Scan(&tok) == nil {
			tokens = append(tokens, tok)
		}
	}
	rows.Close()
	for _, tok := range tokens {
		if s.verifyFormUploadTicket(tok, attID, ft) {
			if _, err := s.loadActivePublicForm(s.roDB(), tok); err == nil {
				return true
			}
		}
	}
	return false
}

func (s *Server) flushAttachmentRefsIfDirty() {
	var hasDirty int
	if err := s.roDB().QueryRow(`SELECT EXISTS(SELECT 1 FROM attachment_dirty)`).Scan(&hasDirty); err == nil && hasDirty == 1 {
		_ = s.syncAttachmentRefs()
	}
}

type shareCandidate struct {
	key        string
	fromQuery  bool
	fromCookie bool
}

func collectShareCandidates(r *http.Request) []shareCandidate {
	var out []shareCandidate
	byKey := map[string]int{}
	add := func(key string, fromQuery, fromCookie bool) {
		key = strings.TrimSpace(key)
		if key == "" {
			return
		}
		if idx, exists := byKey[key]; exists {
			if fromQuery {
				out[idx].fromQuery = true
			}
			if fromCookie {
				out[idx].fromCookie = true
			}
			return
		}
		byKey[key] = len(out)
		out = append(out, shareCandidate{key: key, fromQuery: fromQuery, fromCookie: fromCookie})
	}
	if q := r.URL.Query().Get("share"); q != "" {
		add(q, true, false)
	}
	prefix := shareCookie + "_"
	for _, c := range r.Cookies() {
		if strings.HasPrefix(c.Name, prefix) {
			add(strings.TrimPrefix(c.Name, prefix), false, true)
		}
	}
	return out
}

func (s *Server) attachmentAllowedByShare(attID string, sh *Share) bool {
	rows, err := s.roDB().Query(`SELECT source_kind, source_id FROM attachment_refs
WHERE att_id = ? AND source_kind IN ('repo', 'node', 'doc', 'rec')`, attID)
	if err != nil {
		return false
	}
	type refRow struct{ kind, id string }
	var refs []refRow
	for rows.Next() {
		var rr refRow
		if rows.Scan(&rr.kind, &rr.id) == nil {
			refs = append(refs, rr)
		}
	}
	rows.Close()
	if len(refs) == 0 {
		return false
	}

	for _, rr := range refs {
		switch rr.kind {
		case "repo":
			if sh.TargetType == "repo" && sh.TargetID == rr.id {
				return true
			}

		case "node", "doc":
			var nodeType string
			err := s.roDB().QueryRow(`SELECT n.type FROM nodes n
JOIN repos r ON r.id = n.repo_id
WHERE n.id = ? AND n.deleted_at IS NULL AND r.deleted_at IS NULL`, rr.id).Scan(&nodeType)
			if err != nil {
				continue
			}
			switch nodeType {
			case "doc":
				if s.shareCovers(sh, rr.id) {
					return true
				}
			case "table":
				if s.shareCovers(sh, rr.id) {
					return true
				}
				if t, terr := s.loadTableData(s.roDB(), rr.id); terr == nil {
					if _, _, verr := s.sharedTableView(sh, t, ""); verr == nil {
						return true
					}
				}
			case "record_doc":
				if d, derr := s.loadDoc(rr.id); derr == nil && s.shareRecordDocVisible(sh, d) {
					return true
				}
			}

		case "rec":
			var tableID string
			err := s.roDB().QueryRow(`SELECT br.table_node_id FROM bt_records br
JOIN nodes n ON n.id = br.table_node_id
JOIN repos r ON r.id = n.repo_id
WHERE br.id = ? AND n.deleted_at IS NULL AND r.deleted_at IS NULL`, rr.id).Scan(&tableID)
			if err != nil {
				continue
			}
			t, err := s.loadTableData(s.roDB(), tableID)
			if err != nil {
				continue
			}
			viewID, restricted, err := s.sharedTableView(sh, t, "")
			if err != nil {
				continue
			}
			if restricted {
				if linked := s.linkedTables(s.roDB(), t); len(linked) > 0 {
					if s.restrictLinkedShare(sh, linked) != nil {
						continue
					}
					t.Linked = linked
				}
				if restrictShareView(t, viewID) != nil {
					continue
				}
			}
			for _, rec := range t.Records {
				if rec.ID == rr.id && strings.Contains(string(rec.Data), attID) {
					return true
				}
			}
		}
	}
	return false
}

func (s *Server) verifyShareFileAccess(r *http.Request, attID string) bool {
	candidates := collectShareCandidates(r)
	if len(candidates) == 0 {
		return false
	}
	s.flushAttachmentRefsIfDirty()
	for _, cand := range candidates {
		sh, err := s.loadShare(cand.key)
		if err != nil || !sh.Enabled || !sh.TargetAlive || sh.expired() {
			continue
		}
		if sh.HasPassword {
			if !s.hasValidShareVisitorCookie(r, sh) {
				continue
			}
		} else if !cand.fromQuery && !s.hasValidShareVisitorCookie(r, sh) {
			continue
		}
		if s.attachmentAllowedByShare(attID, sh) {
			return true
		}
	}
	return false
}

// serveFile serves attachments strictly within authorized scope:
//  1. Admin session or valid Bearer/Basic MCP/Clipper credentials
//  2. Form upload preview HMAC ticket (?ft=...)
//  3. Active, authorized public share referencing the attachment
func (s *Server) serveFile(w http.ResponseWriter, r *http.Request) {
	attID := r.PathValue("id")
	fullAuth := s.isAuthorizedFileClient(r)
	scopedAuth := false
	if !fullAuth {
		if ft := strings.TrimSpace(r.URL.Query().Get("ft")); ft != "" {
			if qf := strings.TrimSpace(r.URL.Query().Get("form")); qf != "" && !strings.Contains(ft, ".") {
				ft = qf + "." + ft
			}
			scopedAuth = s.verifyFormPreviewAccess(attID, ft)
		}
		if !scopedAuth {
			scopedAuth = s.verifyShareFileAccess(r, attID)
		}
	}
	if !fullAuth && !scopedAuth {
		w.Header().Set("Cache-Control", "private, no-store")
		httpError(w, http.StatusForbidden, "无权访问该附件")
		return
	}

	a, err := s.loadAttachment(attID)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(s.blobPath(a.SHA256))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	hd := w.Header()
	hd.Set("Content-Type", a.Mime)
	hd.Set("Content-Security-Policy", "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox")
	if fullAuth {
		hd.Set("Cache-Control", "private, max-age=31536000, immutable")
	} else {
		hd.Set("Cache-Control", "private, no-cache")
	}
	disp := "attachment"
	if inlineType(a.Mime) && r.URL.Query().Get("download") == "" {
		disp = "inline"
	}
	hd.Set("Content-Disposition", mime.FormatMediaType(disp, map[string]string{"filename": a.Name}))
	http.ServeContent(w, r, "", time.UnixMilli(a.CreatedAt), f)
}
