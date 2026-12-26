package server

import (
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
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
	cur := s.currentUser(r)
	uploaderID := ""
	if cur != nil {
		uploaderID = cur.ID
	}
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
		att, err := s.storeUploadForUser(part, part.FileName(), part.Header.Get("Content-Type"), limit, uploaderID)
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
	return s.storeUploadForUser(src, name, contentType, limit, "")
}

func (s *Server) storeUploadForUser(src io.Reader, name, contentType string, limit int64, uploaderID string) (*Attachment, error) {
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
	_, _ = tmp.Write(head)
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
	var upPtr *string
	if strings.TrimSpace(uploaderID) != "" {
		uid := strings.TrimSpace(uploaderID)
		upPtr = &uid
	}

	// Hold blobMu strictly around blob placement + attachment row registration so orphan GC
	// cannot unlink dst in between, while streaming upload & hashing run concurrency-free.
	s.blobMu.Lock()
	if _, err := os.Stat(dst); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			s.blobMu.Unlock()
			return nil, err
		}
		if err := os.Rename(tmp.Name(), dst); err != nil {
			s.blobMu.Unlock()
			return nil, err
		}
	}
	_, dbErr := s.db.Exec(`INSERT INTO attachments(id, sha256, name, mime, size, uploader_id, created_at) VALUES(?,?,?,?,?,?,?)`,
		att.ID, att.SHA256, att.Name, att.Mime, att.Size, upPtr, att.CreatedAt)
	s.blobMu.Unlock()
	if dbErr != nil {
		return nil, dbErr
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

// checkGrantTokenForFilesUser checks if tok is an active MCP/Clipper grant owned by a non-disabled user.
func (s *Server) checkGrantTokenForFilesUser(tok string) (string, bool) {
	tok = strings.TrimSpace(tok)
	if !strings.HasPrefix(tok, "qj_") && !strings.HasPrefix(tok, "qjo_") {
		return "", false
	}
	hash := sha256Hex(tok)
	var id, userID, storedHash, rawScopes string
	var lastUsed, expiresAt *int64
	err := s.roDB().QueryRow(`SELECT g.id, g.user_id, g.token_hash, g.scopes, g.last_used_at, g.expires_at
FROM mcp_grants g
JOIN users u ON u.id = g.user_id
WHERE g.token_hash = ? AND u.disabled = 0`, hash).
		Scan(&id, &userID, &storedHash, &rawScopes, &lastUsed, &expiresAt)
	if err != nil || subtle.ConstantTimeCompare([]byte(storedHash), []byte(hash)) != 1 {
		return "", false
	}
	t := now()
	if expiresAt != nil && *expiresAt <= t {
		return "", false
	}
	scopes := normalizeScopes([]string{rawScopes})
	if !slices.Contains(scopes, ScopeMCPRead) && !slices.Contains(scopes, ScopeMCPWrite) && !slices.Contains(scopes, ScopeClipper) {
		return "", false
	}
	if lastUsed == nil || t-*lastUsed > 30_000 {
		_, _ = s.db.Exec(`UPDATE mcp_grants SET last_used_at = ? WHERE id = ?`, t, id)
	}
	return userID, true
}

// resolveFileRequestUserID resolves an authenticated user ID from session cookie, Bearer grant, or Basic Auth.
func (s *Server) resolveFileRequestUserID(r *http.Request) string {
	if u := s.currentUser(r); u != nil {
		return u.ID
	}
	authHdr := r.Header.Get("Authorization")
	if strings.TrimSpace(authHdr) == "" {
		return ""
	}
	ip := "file-auth:" + s.clientIP(r)
	if blocked, _ := s.limiter.blocked(ip); blocked {
		return ""
	}

	// 1. Bearer <token or bootstrap admin password>
	if len(authHdr) > 7 && strings.EqualFold(authHdr[:7], "Bearer ") {
		tok := authHdr[7:]
		if tok == "" {
			return ""
		}
		if uid, ok := s.checkGrantTokenForFilesUser(tok); ok {
			s.limiter.reset(ip)
			return uid
		}
		if ur, err := s.loadUserByUsername(s.roDB(), s.defaultAdminUsername()); err == nil && !ur.Disabled && s.verifyUserPassword(ur, tok) {
			s.limiter.reset(ip)
			return ur.ID
		}
		s.limiter.fail(ip)
		return ""
	}

	// 2. Basic <user:password or user:qj_key>
	if username, pw, ok := r.BasicAuth(); ok && pw != "" {
		if uid, gok := s.checkGrantTokenForFilesUser(pw); gok {
			s.limiter.reset(ip)
			return uid
		}
		uname := strings.TrimSpace(username)
		if uname == "" {
			uname = s.defaultAdminUsername()
		}
		ur, err := s.loadUserByUsername(s.roDB(), uname)
		if errors.Is(err, sql.ErrNoRows) && strings.EqualFold(uname, "admin") && !strings.EqualFold(s.defaultAdminUsername(), "admin") {
			ur, err = s.loadUserByUsername(s.roDB(), s.defaultAdminUsername())
		}
		if err == nil && !ur.Disabled && s.verifyUserPassword(ur, pw) {
			s.limiter.reset(ip)
			return ur.ID
		}
		s.limiter.fail(ip)
	}
	return ""
}

// canUserAccessAttachment checks if attachment attID exists and whether userID uploaded it
// or has viewer+ access to any repo/node/doc/version/record referencing attID using a
// single SQL EXISTS query on roDB() (with deduplicated node fallback for page-level guests).
func (s *Server) canUserAccessAttachment(userID, attID string) (exists bool, allowed bool) {
	if userID == "" || attID == "" {
		return false, false
	}
	ro := s.roDB()
	var uploaderID sql.NullString
	err := ro.QueryRow(`SELECT uploader_id FROM attachments WHERE id = ?`, attID).Scan(&uploaderID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, false
	} else if err != nil {
		return true, false
	}
	if uploaderID.Valid && uploaderID.String == userID {
		return true, true
	}

	s.flushAttachmentRefsIfDirty()

	// Single-query fast path covering repo owners (even on trashed repos/nodes) and active repo members
	// across all 5 source kinds ('repo', 'node', 'doc', 'ver', 'rec') without N+1 loops.
	var repoLevelAllowed int
	err = ro.QueryRow(`SELECT EXISTS(
  SELECT 1 FROM attachment_refs ar
  LEFT JOIN repos r_direct ON ar.source_kind = 'repo' AND r_direct.id = ar.source_id
  LEFT JOIN doc_versions dv ON ar.source_kind = 'ver' AND dv.id = CAST(ar.source_id AS INTEGER)
  LEFT JOIN bt_records br ON ar.source_kind = 'rec' AND br.id = ar.source_id
  LEFT JOIN nodes n ON n.id = CASE
    WHEN ar.source_kind IN ('node', 'doc') THEN ar.source_id
    WHEN ar.source_kind = 'ver' THEN dv.node_id
    WHEN ar.source_kind = 'rec' THEN br.table_node_id
    ELSE NULL
  END
  LEFT JOIN repos r_node ON r_node.id = n.repo_id
  WHERE ar.att_id = ? AND (
    (r_direct.id IS NOT NULL AND (
      r_direct.owner_id = ? OR
      (r_direct.deleted_at IS NULL AND EXISTS(SELECT 1 FROM repo_members rm WHERE rm.repo_id = r_direct.id AND rm.user_id = ?))
    ))
    OR
    (r_node.id IS NOT NULL AND (
      r_node.owner_id = ? OR
      (n.deleted_at IS NULL AND r_node.deleted_at IS NULL AND EXISTS(SELECT 1 FROM repo_members rm WHERE rm.repo_id = r_node.id AND rm.user_id = ?))
    ))
  )
)`, attID, userID, userID, userID, userID).Scan(&repoLevelAllowed)
	if err == nil && repoLevelAllowed == 1 {
		return true, true
	}

	// Page-level node_members fallback: only evaluate if userID has any node_members grant at all,
	// and deduplicate across all 300+ 'ver' / 'rec' rows down to distinct alive node IDs.
	var hasNodeGrants int
	if ro.QueryRow(`SELECT EXISTS(SELECT 1 FROM node_members WHERE user_id = ?)`, userID).Scan(&hasNodeGrants) != nil || hasNodeGrants == 0 {
		return true, false
	}

	rows, err := ro.Query(`SELECT DISTINCT n.id
FROM attachment_refs ar
LEFT JOIN doc_versions dv ON ar.source_kind = 'ver' AND dv.id = CAST(ar.source_id AS INTEGER)
LEFT JOIN bt_records br ON ar.source_kind = 'rec' AND br.id = ar.source_id
JOIN nodes n ON n.id = CASE
  WHEN ar.source_kind IN ('node', 'doc') THEN ar.source_id
  WHEN ar.source_kind = 'ver' THEN dv.node_id
  WHEN ar.source_kind = 'rec' THEN br.table_node_id
  ELSE NULL
END
JOIN repos r ON r.id = n.repo_id
WHERE ar.att_id = ? AND n.deleted_at IS NULL AND r.deleted_at IS NULL`, attID)
	if err != nil {
		return true, false
	}
	var nodeIDs []string
	for rows.Next() {
		var nid string
		if rows.Scan(&nid) == nil && nid != "" {
			nodeIDs = append(nodeIDs, nid)
		}
	}
	rows.Close()

	for _, nid := range nodeIDs {
		if s.nodeRoleAlive(ro, nid, userID).CanRead() {
			return true, true
		}
	}
	return true, false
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

// loadSingleRecordEvalTables populates ONLY the target record (and any transitively linked
// target records across link fields) so restrictShareView can evaluate view filters, hidden
// columns, formulas, lookups, and rollups in O(1) rows without hydrating 50k-row tables.
func (s *Server) loadSingleRecordEvalTables(q querier, sh *Share, root *TableData, targetRec Record) (map[string]*TableData, error) {
	hasLinkField := false
	hasSelfLink := false
	for _, f := range root.Fields {
		if f.Type == "link" {
			hasLinkField = true
			if parseOpts(f.Options).Table == root.ID {
				hasSelfLink = true
			}
		}
	}
	root.Records = []Record{targetRec}
	if !hasLinkField {
		return nil, nil
	}

	// Collect transitively linked record IDs starting from targetRec via bounded BFS.
	schemas := map[string]*TableData{root.ID: root}
	loadedRecs := map[string]map[string]Record{
		root.ID: {targetRec.ID: targetRec},
	}
	type linkWork struct {
		tableID string
		rec     Record
	}
	queue := []linkWork{{tableID: root.ID, rec: targetRec}}
	linkedOut := map[string]*TableData{}

	for len(queue) > 0 && len(schemas) <= maxLinkedTables+1 {
		// Group pending IDs to fetch per target table in this BFS wave.
		pendingByTable := map[string][]string{}
		seenPending := map[string]map[string]bool{}
		for _, item := range queue {
			tb := schemas[item.tableID]
			if tb == nil {
				continue
			}
			var rawMap map[string]json.RawMessage
			if json.Unmarshal(item.rec.Data, &rawMap) != nil || len(rawMap) == 0 {
				continue
			}
			for _, f := range tb.Fields {
				if f.Type != "link" {
					continue
				}
				dstTableID := parseOpts(f.Options).Table
				if dstTableID == "" {
					continue
				}
				if dstTableID != root.ID && schemas[dstTableID] == nil {
					if len(linkedOut) >= maxLinkedTables {
						continue
					}
					lt, err := s.loadTableSchema(q, dstTableID)
					if err != nil {
						continue
					}
					schemas[dstTableID] = lt
					linkedOut[dstTableID] = lt
					loadedRecs[dstTableID] = map[string]Record{}
				}
				rawLinks := rawMap[f.ID]
				if len(rawLinks) == 0 {
					continue
				}
				var ids []string
				if json.Unmarshal(rawLinks, &ids) != nil {
					continue
				}
				for _, rid := range ids {
					if rid == "" || loadedRecs[dstTableID][rid].ID != "" {
						continue
					}
					if seenPending[dstTableID] == nil {
						seenPending[dstTableID] = map[string]bool{}
					}
					if !seenPending[dstTableID][rid] {
						seenPending[dstTableID][rid] = true
						pendingByTable[dstTableID] = append(pendingByTable[dstTableID], rid)
					}
				}
			}
		}
		queue = queue[:0]

		for dstTID, rids := range pendingByTable {
			for start := 0; start < len(rids); start += 128 {
				chunk := rids[start:min(start+128, len(rids))]
				ph := strings.TrimRight(strings.Repeat("?,", len(chunk)), ",")
				args := make([]any, 0, len(chunk)+1)
				args = append(args, dstTID)
				for _, id := range chunk {
					args = append(args, id)
				}
				rows, err := q.Query(`SELECT id, COALESCE(doc_id, ''), seq, data, sort, created_at, updated_at
FROM bt_records WHERE table_node_id = ? AND id IN (`+ph+`)`, args...)
				if err != nil {
					continue
				}
				for rows.Next() {
					var r Record
					var dStr string
					if rows.Scan(&r.ID, &r.DocID, &r.Seq, &dStr, &r.Sort, &r.CreatedAt, &r.UpdatedAt) == nil {
						r.Data = json.RawMessage(dStr)
						loadedRecs[dstTID][r.ID] = r
						queue = append(queue, linkWork{tableID: dstTID, rec: r})
					}
				}
				rows.Close()
			}
		}
	}

	if hasSelfLink && len(loadedRecs[root.ID]) > 1 {
		root.Records = make([]Record, 0, len(loadedRecs[root.ID]))
		root.Records = append(root.Records, targetRec)
		for rid, r := range loadedRecs[root.ID] {
			if rid != targetRec.ID {
				root.Records = append(root.Records, r)
			}
		}
	}

	// Enforce embedded-view restrictions on linked tables without calling full-table loadTableData.
	for tid, lt := range linkedOut {
		recs := make([]Record, 0, len(loadedRecs[tid]))
		for _, r := range loadedRecs[tid] {
			recs = append(recs, r)
		}
		lt.Records = recs
		viewID, restricted, verr := s.sharedTableView(sh, lt, "")
		if errors.Is(verr, sql.ErrNoRows) {
			lt.Views = []View{}
			continue
		}
		if verr != nil {
			return nil, verr
		}
		if restricted {
			// Attach any sub-linked tables already loaded in linkedOut for computed filters on lt.
			subLinked := map[string]*TableData{}
			for subID, subT := range linkedOut {
				if subID != tid {
					subLinked[subID] = subT
				}
			}
			if len(subLinked) > 0 {
				lt.Linked = subLinked
			}
			if err := restrictShareView(lt, viewID); err != nil {
				return nil, err
			}
		}
		lt.Views = []View{}
	}
	return linkedOut, nil
}

func (s *Server) attachmentAllowedByShare(attID string, sh *Share) bool {
	ro := s.roDB()
	rows, err := ro.Query(`SELECT source_kind, source_id FROM attachment_refs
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
			err := ro.QueryRow(`SELECT n.type FROM nodes n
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
				// Schema-only load (0 records) suffices for sharedTableView check.
				if t, terr := s.loadTableSchema(ro, rr.id); terr == nil {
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
			// Single-row lookup instead of hydrating all 50k rows of the table via loadTableData.
			var tableID, rawData string
			var rec Record
			err := ro.QueryRow(`SELECT br.table_node_id, br.id, COALESCE(br.doc_id, ''), br.seq, br.data, br.sort, br.created_at, br.updated_at
FROM bt_records br
JOIN nodes n ON n.id = br.table_node_id
JOIN repos r ON r.id = n.repo_id
WHERE br.id = ? AND n.deleted_at IS NULL AND r.deleted_at IS NULL`, rr.id).
				Scan(&tableID, &rec.ID, &rec.DocID, &rec.Seq, &rawData, &rec.Sort, &rec.CreatedAt, &rec.UpdatedAt)
			if err != nil || !strings.Contains(rawData, attID) {
				continue
			}
			rec.Data = json.RawMessage(rawData)

			t, err := s.loadTableSchema(ro, tableID)
			if err != nil {
				continue
			}
			viewID, restricted, err := s.sharedTableView(sh, t, "")
			if err != nil {
				continue
			}
			if !restricted {
				return true
			}

			// Fast O(1) hidden-column check before filter evaluation: if attID only appears
			// in hidden fields of viewID, it is never projected in the restricted view.
			visible := t.visibleFields(viewID)
			rawMap := recordData(&rec)
			inVisibleField := false
			for _, vf := range visible {
				if rawVal, ok := rawMap[vf.ID]; ok && strings.Contains(string(rawVal), attID) {
					inVisibleField = true
					break
				}
			}
			if !inVisibleField {
				continue
			}

			linked, lerr := s.loadSingleRecordEvalTables(ro, sh, t, rec)
			if lerr != nil {
				continue
			}
			if len(linked) > 0 {
				t.Linked = linked
			}
			if restrictShareView(t, viewID) != nil {
				continue
			}
			for _, kept := range t.Records {
				if kept.ID == rec.ID && strings.Contains(string(kept.Data), attID) {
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
//  1. Authenticated user (session cookie, Bearer grant, or Basic Auth) with uploader or repo viewer+ access
//  2. Form upload preview HMAC ticket (?ft=...)
//  3. Active, authorized public share referencing the attachment
func (s *Server) serveFile(w http.ResponseWriter, r *http.Request) {
	attID := r.PathValue("id")
	userID := s.resolveFileRequestUserID(r)
	fullAuth := false
	if userID != "" {
		exists, allowed := s.canUserAccessAttachment(userID, attID)
		if !exists {
			http.NotFound(w, r)
			return
		}
		fullAuth = allowed
	}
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
