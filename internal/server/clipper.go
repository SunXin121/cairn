package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

func clipError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]string{"error": code, "message": message})
}

type clipAPIError struct {
	status  int
	code    string
	message string
}

func (e *clipAPIError) Error() string { return e.message }

func clipErr(status int, code, message string) error {
	return &clipAPIError{status: status, code: code, message: message}
}

func writeClipErr(w http.ResponseWriter, err error) {
	var ce *clipAPIError
	if errors.As(err, &ce) {
		clipError(w, ce.status, ce.code, ce.message)
		return
	}
	if errors.Is(err, sql.ErrNoRows) {
		clipError(w, http.StatusNotFound, "not_found", "Document or target not found")
		return
	}
	logInternal(2, err)
	clipError(w, http.StatusInternalServerError, "internal_error", "Internal server error")
}

// clipperOriginAllowed permits chrome-extension://*, moz-extension://*, native clients, and same-origin requests.
func (s *Server) clipperOriginAllowed(r *http.Request) bool {
	if origin, err := url.Parse(r.Header.Get("Origin")); err == nil && origin.Host != "" && origin.User == nil && origin.Path == "" && origin.RawQuery == "" && origin.Fragment == "" {
		if origin.Scheme == "chrome-extension" || origin.Scheme == "moz-extension" {
			return true
		}
	}
	return s.sameOrigin(r) && r.Header.Get("Sec-Fetch-Site") != "cross-site"
}

func setClipperCORS(w http.ResponseWriter, r *http.Request) {
	if origin := r.Header.Get("Origin"); origin != "" {
		hd := w.Header()
		hd.Set("Access-Control-Allow-Origin", origin)
		hd.Set("Vary", "Origin")
		hd.Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
		hd.Set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
	}
}

func (s *Server) handleClipperOptions(w http.ResponseWriter, r *http.Request) {
	if !s.clipperOriginAllowed(r) {
		clipError(w, http.StatusForbidden, "forbidden", "Cross-site requests are not allowed")
		return
	}
	setClipperCORS(w, r)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) authenticateClipperRequest(r *http.Request) (userID string, hasCreds bool, ok bool) {
	auth := r.Header.Get("Authorization")
	if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		tok := auth[7:]
		if tok == "" {
			return "", false, false
		}
		trimmed := strings.TrimSpace(tok)
		if strings.HasPrefix(trimmed, "qj_") {
			if s.db == nil {
				return "", true, false
			}
			uid, valid := s.checkClipperTokenUser(trimmed)
			return uid, true, valid
		}
		if s.db == nil {
			return "admin", true, s.checkPassword(tok)
		}
		ur, err := s.loadUserByUsername(s.roDB(), s.defaultAdminUsername())
		if err == nil && !ur.Disabled && s.verifyUserPassword(ur, tok) {
			return ur.ID, true, true
		}
		return "", true, false
	}
	if username, pw, hasBasic := r.BasicAuth(); hasBasic && pw != "" {
		trimmedPW := strings.TrimSpace(pw)
		if strings.HasPrefix(trimmedPW, "qj_") && s.db != nil {
			if uid, valid := s.checkClipperTokenUser(trimmedPW); valid {
				return uid, true, true
			}
		}
		if s.db == nil {
			return "admin", true, s.checkPassword(pw)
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
			return ur.ID, true, true
		}
		return "", true, false
	}
	return "", false, false
}

func (s *Server) clipperUserID(r *http.Request) string {
	if r == nil {
		return ""
	}
	uid, _ := r.Context().Value(ctxKeyClipUserID).(string)
	return uid
}

// requireClipperAuth authenticates Bearer (qj_... key with clipper:write/mcp:write scope or admin password)
// and Basic Auth (user:password or qj_... key) with IP rate limiting and no WWW-Authenticate prompt.
func (s *Server) requireClipperAuth(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.clipperOriginAllowed(r) {
			clipError(w, http.StatusForbidden, "forbidden", "Cross-site requests are not allowed")
			return
		}
		setClipperCORS(w, r)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		ip := s.clientIP(r)
		blocked, _ := s.limiter.blocked(ip)
		var uid string
		var hasCreds, valid bool
		if !blocked {
			uid, hasCreds, valid = s.authenticateClipperRequest(r)
		}
		if !valid || uid == "" {
			if hasCreds && !blocked {
				s.limiter.fail(ip)
			}
			clipError(w, http.StatusUnauthorized, "unauthorized", "Valid user credentials or clipper key required")
			return
		}
		s.limiter.reset(ip)
		ctx := context.WithValue(r.Context(), ctxKeyClipUserID, uid)
		h(w, r.WithContext(ctx))
	})
}

func (s *Server) registerClipper(mux *http.ServeMux) {
	mux.HandleFunc("OPTIONS /api/clip/{rest...}", s.handleClipperOptions)
	c := s.requireClipperAuth
	mux.Handle("GET /api/clip/targets", c(s.clipTargetsHandler))
	mux.Handle("POST /api/clip/upload", c(s.clipUploadHandler))
	mux.Handle("POST /api/clip/docs", c(s.clipCreateDocHandler))
	mux.Handle("GET /api/clip/docs/{id}", c(s.clipGetDocHandler))
	mux.Handle("PATCH /api/clip/docs/{id}", c(s.clipUpdateDocHandler))
	mux.Handle("DELETE /api/clip/docs/{id}", c(s.clipDeleteDocHandler))
	mux.Handle("/api/clip/", c(func(w http.ResponseWriter, r *http.Request) {
		clipError(w, http.StatusNotFound, "not_found", "Unknown clipper endpoint")
	}))
}

type clipTarget struct {
	ID        string  `json:"id"`
	RepoID    string  `json:"repo_id"`
	ParentID  *string `json:"parent_id"`
	Name      string  `json:"name"`
	IsDefault bool    `json:"is_default,omitempty"`
}

func (s *Server) clipTargetsHandler(w http.ResponseWriter, r *http.Request) {
	clipUID := s.clipperUserID(r)
	rows, err := s.roDB().Query(`SELECT r.id, r.name FROM repos r
WHERE r.deleted_at IS NULL AND `+repoEditableSQL("r")+`
ORDER BY (CASE WHEN r.owner_id = ? THEN 0 ELSE 1 END), r.sort, r.created_at, r.id`, clipUID, clipUID, clipUID)
	if err != nil {
		writeClipErr(w, err)
		return
	}
	targets := []clipTarget{}
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			rows.Close()
			writeClipErr(w, err)
			return
		}
		targets = append(targets, clipTarget{
			ID:        id,
			RepoID:    id,
			ParentID:  nil,
			Name:      name,
			IsDefault: len(targets) == 0,
		})
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		writeClipErr(w, err)
		return
	}

	// Include active top-level non-clipped docs and any active parent docs that organize sub-pages.
	docRows, err := s.roDB().Query(`SELECT n.repo_id, n.id, r.name, n.title
FROM nodes n
JOIN repos r ON r.id = n.repo_id
WHERE n.type = 'doc' AND n.deleted_at IS NULL AND r.deleted_at IS NULL
  AND `+repoEditableSQL("r")+`
  AND ((n.parent_id IS NULL AND n.clipped = 0)
    OR EXISTS(SELECT 1 FROM nodes c WHERE c.parent_id = n.id AND c.type IN ('doc', 'table') AND c.deleted_at IS NULL))
ORDER BY (CASE WHEN r.owner_id = ? THEN 0 ELSE 1 END), r.sort, n.sort, n.created_at, n.id`, clipUID, clipUID, clipUID)
	if err != nil {
		writeClipErr(w, err)
		return
	}
	defer docRows.Close()
	for docRows.Next() {
		var repoID, docID, repoName, docTitle string
		if err := docRows.Scan(&repoID, &docID, &repoName, &docTitle); err != nil {
			writeClipErr(w, err)
			return
		}
		pid := docID
		targets = append(targets, clipTarget{
			ID:       repoID + ":" + docID,
			RepoID:   repoID,
			ParentID: &pid,
			Name:     repoName + " / " + nodeDisplayTitle(docTitle, "doc"),
		})
	}
	if err := docRows.Err(); err != nil {
		writeClipErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"targets": targets})
}

func (s *Server) clipUploadHandler(w http.ResponseWriter, r *http.Request) {
	limit := s.cfg.MaxUploadMB << 20
	if limit <= 0 {
		limit = 10 << 20
	}
	r.Body = http.MaxBytesReader(w, r.Body, limit+1<<20)
	mr, err := r.MultipartReader()
	if err != nil {
		clipError(w, http.StatusBadRequest, "invalid_multipart", "multipart/form-data is required")
		return
	}
	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			clipError(w, http.StatusBadRequest, "missing_file", "file field is required")
			return
		}
		if err != nil {
			var mbe *http.MaxBytesError
			if errors.As(err, &mbe) {
				clipError(w, http.StatusRequestEntityTooLarge, "file_too_large", fmt.Sprintf("File exceeds %dMB upload limit", s.cfg.MaxUploadMB))
				return
			}
			clipError(w, http.StatusBadRequest, "invalid_multipart", "Invalid multipart upload")
			return
		}
		if part.FormName() != "file" {
			part.Close()
			continue
		}
		att, err := s.storeUploadForUser(part, part.FileName(), part.Header.Get("Content-Type"), limit, s.clipperUserID(r))
		part.Close()
		if err != nil {
			var mbe *http.MaxBytesError
			if errors.As(err, &mbe) || errors.Is(err, errTooLarge) {
				clipError(w, http.StatusRequestEntityTooLarge, "file_too_large", fmt.Sprintf("File exceeds %dMB upload limit", s.cfg.MaxUploadMB))
				return
			}
			writeClipErr(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{
			"attachment": map[string]any{
				"id":   att.ID,
				"name": att.Name,
				"mime": att.Mime,
				"size": att.Size,
				"url":  att.URL,
			},
		})
		return
	}
}

type clipDoc struct {
	ID        string   `json:"id"`
	RepoID    string   `json:"repo_id"`
	ParentID  *string  `json:"parent_id"`
	Title     string   `json:"title"`
	Markdown  string   `json:"markdown"`
	Tags      []string `json:"tags"`
	SourceURL string   `json:"source_url"`
	Rev       int64    `json:"rev"`
	UpdatedAt int64    `json:"updated_at"`
	URL       string   `json:"url"`
}

func normalizeClipTags(raw []string) ([]string, error) {
	if len(raw) > 100 {
		return nil, clipErr(http.StatusBadRequest, "invalid_request", "Too many tags (maximum 100)")
	}
	out := []string{}
	seen := map[string]bool{}
	for _, t := range raw {
		t = strings.TrimSpace(t)
		if len(t) > 200 {
			return nil, clipErr(http.StatusBadRequest, "invalid_request", "Tag exceeds length limit")
		}
		if t != "" && !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out, nil
}

func (s *Server) resolveClipTarget(q querier, targetID, userID string) (string, *string, error) {
	targetID = strings.TrimSpace(targetID)
	if targetID == "" {
		return "", nil, clipErr(http.StatusBadRequest, "invalid_request", "target_id is required")
	}
	repoID, parentPart, hasParent := strings.Cut(targetID, ":")
	role := s.repoRoleAlive(q, repoID, userID)
	if !role.CanRead() {
		return "", nil, clipErr(http.StatusNotFound, "not_found", "Target repository not found")
	}
	if !role.CanEdit() {
		return "", nil, clipErr(http.StatusForbidden, "forbidden", "Read-only access to target repository")
	}
	if hasParent {
		if parentPart == "" {
			return "", nil, clipErr(http.StatusBadRequest, "invalid_request", "Invalid target_id")
		}
		var exists string
		if err := q.QueryRow(`SELECT id FROM nodes WHERE id = ? AND repo_id = ? AND type = 'doc' AND deleted_at IS NULL`, parentPart, repoID).Scan(&exists); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return "", nil, clipErr(http.StatusNotFound, "not_found", "Target parent document not found")
			}
			return "", nil, err
		}
		return repoID, &parentPart, nil
	}
	return repoID, nil, nil
}

func loadClipDoc(q querier, id string) (*clipDoc, error) {
	var d clipDoc
	err := q.QueryRow(`SELECT n.id, n.repo_id, n.parent_id, n.title, n.source_url, d.markdown, d.rev, d.updated_at
FROM nodes n
JOIN repos r ON r.id = n.repo_id
JOIN doc_contents d ON d.node_id = n.id
WHERE n.id = ? AND n.type = 'doc' AND n.deleted_at IS NULL AND r.deleted_at IS NULL`, id).
		Scan(&d.ID, &d.RepoID, &d.ParentID, &d.Title, &d.SourceURL, &d.Markdown, &d.Rev, &d.UpdatedAt)
	if err != nil {
		return nil, err
	}
	d.Tags = []string{}
	rows, err := q.Query(`SELECT tag FROM node_tags WHERE node_id = ? ORDER BY tag`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var tag string
		if err := rows.Scan(&tag); err != nil {
			return nil, err
		}
		d.Tags = append(d.Tags, tag)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	d.URL = "/r/" + d.RepoID + "/d/" + d.ID
	return &d, nil
}

func (s *Server) clipCreateDocHandler(w http.ResponseWriter, r *http.Request) {
	var in struct {
		TargetID  string   `json:"target_id"`
		Title     string   `json:"title"`
		Markdown  string   `json:"markdown"`
		Tags      []string `json:"tags"`
		SourceURL string   `json:"source_url"`
	}
	if err := readJSON(r, &in); err != nil {
		clipError(w, http.StatusBadRequest, "invalid_request", "Invalid JSON payload")
		return
	}
	title := strings.TrimSpace(in.Title)
	sourceURL := strings.TrimSpace(in.SourceURL)
	md := strings.ReplaceAll(in.Markdown, "\r\n", "\n")
	if len(title) > 1000 || len(md) > 16<<20 || len(sourceURL) > 4096 {
		clipError(w, http.StatusBadRequest, "invalid_request", "Document exceeds size limits")
		return
	}
	tags, err := normalizeClipTags(in.Tags)
	if err != nil {
		writeClipErr(w, err)
		return
	}

	clipUID := s.clipperUserID(r)
	var out *clipDoc
	err = s.withTx(func(tx *sql.Tx) error {
		repoID, parentID, err := s.resolveClipTarget(tx, in.TargetID, clipUID)
		if err != nil {
			return err
		}
		id := newID()
		t := now()
		var sortVal float64
		if err := tx.QueryRow(`SELECT COALESCE(MAX(sort), 0) + 1 FROM nodes WHERE repo_id = ? AND parent_id IS ?`, repoID, parentID).Scan(&sortVal); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO nodes(id, repo_id, parent_id, type, title, sort, rev, clipped, source_url, created_at, updated_at)
VALUES(?, ?, ?, 'doc', ?, ?, 1, 1, ?, ?, ?)`,
			id, repoID, parentID, title, sortVal, sourceURL, t, t); err != nil {
			return err
		}
		for _, tag := range tags {
			if _, err := tx.Exec(`INSERT INTO node_tags(node_id, tag) VALUES(?, ?)`, id, tag); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(`INSERT INTO doc_contents(node_id, markdown, rev, updated_at) VALUES(?, ?, 1, ?)`, id, md, t); err != nil {
			return err
		}
		if err := indexDoc(tx, id, title, md, t); err != nil {
			return err
		}
		if err := addVersion(tx, id, title, md, t); err != nil {
			return err
		}
		if err := touchRepo(tx, repoID, t); err != nil {
			return err
		}
		out = &clipDoc{
			ID:        id,
			RepoID:    repoID,
			ParentID:  parentID,
			Title:     title,
			Markdown:  md,
			Tags:      tags,
			SourceURL: sourceURL,
			Rev:       1,
			UpdatedAt: t,
			URL:       "/r/" + repoID + "/d/" + id,
		}
		return nil
	})
	if err != nil {
		writeClipErr(w, err)
		return
	}
	s.emitTreeChanged(out.RepoID, s.clientID(r, "clipper"))
	writeJSON(w, http.StatusCreated, map[string]any{"doc": out})
}

func (s *Server) clipGetDocHandler(w http.ResponseWriter, r *http.Request) {
	clipUID := s.clipperUserID(r)
	d, err := loadClipDoc(s.roDB(), r.PathValue("id"))
	if err != nil {
		writeClipErr(w, err)
		return
	}
	if !s.repoRoleAlive(s.roDB(), d.RepoID, clipUID).CanRead() {
		clipError(w, http.StatusNotFound, "not_found", "Document or target not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"doc": d})
}

func (s *Server) clipUpdateDocHandler(w http.ResponseWriter, r *http.Request) {
	clipUID := s.clipperUserID(r)
	id := r.PathValue("id")
	var in struct {
		Title         *string   `json:"title"`
		Markdown      *string   `json:"markdown"`
		Tags          *[]string `json:"tags"`
		BaseUpdatedAt int64     `json:"base_updated_at"`
		BaseRev       int64     `json:"base_rev"`
	}
	if err := readJSON(r, &in); err != nil {
		clipError(w, http.StatusBadRequest, "invalid_request", "Invalid JSON payload")
		return
	}
	if in.Title != nil && len(strings.TrimSpace(*in.Title)) > 1000 {
		clipError(w, http.StatusBadRequest, "invalid_request", "Title exceeds length limit")
		return
	}
	if in.Markdown != nil && len(*in.Markdown) > 16<<20 {
		clipError(w, http.StatusBadRequest, "invalid_request", "Markdown exceeds size limit")
		return
	}
	var normTags []string
	if in.Tags != nil {
		var err error
		normTags, err = normalizeClipTags(*in.Tags)
		if err != nil {
			writeClipErr(w, err)
			return
		}
	}

	var out *clipDoc
	err := s.withTx(func(tx *sql.Tx) error {
		cur, err := loadClipDoc(tx, id)
		if err != nil {
			return err
		}
		role := s.repoRoleAlive(tx, cur.RepoID, clipUID)
		if !role.CanRead() {
			return clipErr(http.StatusNotFound, "not_found", "Document or target not found")
		}
		if !role.CanEdit() {
			return clipErr(http.StatusForbidden, "forbidden", "Read-only access to target repository")
		}
		if (in.BaseUpdatedAt > 0 && in.BaseUpdatedAt != cur.UpdatedAt) || (in.BaseRev > 0 && in.BaseRev != cur.Rev) {
			return clipErr(http.StatusConflict, "conflict", "Document modified in Cairn")
		}

		// Snapshot previous version if it differs from the latest stored snapshot.
		samePrev, verr := sameAsLatest(tx, id, cur.Markdown)
		if verr != nil {
			return verr
		}
		if !samePrev {
			if err := addVersion(tx, id, cur.Title, cur.Markdown, cur.UpdatedAt); err != nil {
				return err
			}
		}

		newTitle := cur.Title
		if in.Title != nil {
			newTitle = strings.TrimSpace(*in.Title)
		}
		newMD := cur.Markdown
		if in.Markdown != nil {
			newMD = strings.ReplaceAll(*in.Markdown, "\r\n", "\n")
		}
		t := now()
		if t <= cur.UpdatedAt {
			t = cur.UpdatedAt + 1
		}
		newRev := cur.Rev + 1

		if err := renameLinks(tx, id, "doc", cur.Title, newTitle); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE nodes SET title = ?, rev = ?, updated_at = ? WHERE id = ?`, newTitle, newRev, t, id); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE doc_contents SET markdown = ?, rev = ?, updated_at = ? WHERE node_id = ?`, newMD, newRev, t, id); err != nil {
			return err
		}
		if in.Tags != nil {
			if _, err := tx.Exec(`DELETE FROM node_tags WHERE node_id = ?`, id); err != nil {
				return err
			}
			for _, tag := range normTags {
				if _, err := tx.Exec(`INSERT INTO node_tags(node_id, tag) VALUES(?, ?)`, id, tag); err != nil {
					return err
				}
			}
		}
		if err := indexDoc(tx, id, newTitle, newMD, t); err != nil {
			return err
		}
		sameNext, verr := sameAsLatest(tx, id, newMD)
		if verr != nil {
			return verr
		}
		if !sameNext {
			if err := addVersion(tx, id, newTitle, newMD, t); err != nil {
				return err
			}
		}
		if err := touchRepo(tx, cur.RepoID, t); err != nil {
			return err
		}
		out, err = loadClipDoc(tx, id)
		return err
	})
	if err != nil {
		writeClipErr(w, err)
		return
	}
	cid := s.clientID(r, "clipper")
	s.emitDocUpdated(out.ID, out.RepoID, out.Title, out.UpdatedAt, out.Rev, cid)
	if in.Title != nil {
		s.emitTreeChanged(out.RepoID, cid)
	}
	writeJSON(w, http.StatusOK, map[string]any{"doc": out})
}

func (s *Server) clipDeleteDocHandler(w http.ResponseWriter, r *http.Request) {
	clipUID := s.clipperUserID(r)
	id := r.PathValue("id")
	var repoID string
	err := s.withTx(func(tx *sql.Tx) error {
		n, err := s.loadNode(tx, id)
		if err != nil || n.Type != "doc" {
			return clipErr(http.StatusNotFound, "not_found", "Document not found")
		}
		role := s.repoRoleAlive(tx, n.RepoID, clipUID)
		if !role.CanRead() {
			return clipErr(http.StatusNotFound, "not_found", "Document not found")
		}
		if !role.CanEdit() {
			return clipErr(http.StatusForbidden, "forbidden", "Read-only access to target repository")
		}
		repoID = n.RepoID
		return softDeleteNodeTx(tx, id)
	})
	if err != nil {
		writeClipErr(w, err)
		return
	}
	s.emitTreeChanged(repoID, s.clientID(r, "clipper"))
	ok(w)
}
