package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	versionInterval = 60 * 1000 // ms between automatic snapshots
	maxVersions     = 300
)

type Doc struct {
	Node
	TableID          string         `json:"table_id,omitempty"`
	RecordID         string         `json:"record_id,omitempty"`
	Rev              int64          `json:"rev,omitempty"`
	Icon             string         `json:"icon"`
	Tags             []string       `json:"tags"`
	Properties       map[string]any `json:"properties"`
	Markdown         string         `json:"markdown"`
	ContentUpdatedAt int64          `json:"content_updated_at"`
}

func isDocLikeType(typ string) bool {
	return typ == "doc" || typ == "record_doc"
}

func parseNodeProperties(raw string) map[string]any {
	out := map[string]any{}
	if strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &out)
	}
	if out == nil {
		out = map[string]any{}
	}
	return out
}

func (s *Server) loadDocQ(q querier, id string) (*Doc, error) {
	var n Node
	var rawProps string
	err := q.QueryRow(`SELECT id, repo_id, parent_id, type, title, icon, properties, sort, created_at, updated_at
FROM nodes WHERE id = ? AND deleted_at IS NULL`, id).
		Scan(&n.ID, &n.RepoID, &n.ParentID, &n.Type, &n.Title, &n.Icon, &rawProps, &n.Sort, &n.CreatedAt, &n.UpdatedAt)
	if err != nil {
		return nil, err
	}
	if !isDocLikeType(n.Type) {
		return nil, sql.ErrNoRows
	}
	tags, err := loadNodeTags(q, id)
	if err != nil {
		return nil, err
	}
	n.Tags = tags
	d := &Doc{
		Node:       n,
		Icon:       n.Icon,
		Tags:       tags,
		Properties: parseNodeProperties(rawProps),
	}
	if n.Type == "record_doc" {
		_ = q.QueryRow(`SELECT table_node_id, id FROM bt_records WHERE doc_id = ?`, id).Scan(&d.TableID, &d.RecordID)
	}
	err = q.QueryRow(`SELECT markdown, rev, updated_at FROM doc_contents WHERE node_id = ?`, id).Scan(&d.Markdown, &d.Rev, &d.ContentUpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return d, err
}

func (s *Server) loadDoc(id string) (*Doc, error) {
	return s.loadDocQ(s.roDB(), id)
}

func (s *Server) getDoc(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	d, err := s.loadDoc(r.PathValue("id"))
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "文档不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}
	acc := s.nodeAccessAlive(s.roDB(), d.ID, cur.ID)
	if !acc.EffectiveRole.CanRead() {
		httpError(w, http.StatusNotFound, "文档不存在")
		return
	}
	d.Role = string(acc.EffectiveRole)
	d.CanManageMembers = acc.CanManageMembers
	d.CanEditSubtree = acc.CanEditSubtree
	d.RepoAccessible = acc.RepoRole.CanRead()
	if acc.CanManageMembers {
		_ = s.roDB().QueryRow(`SELECT COUNT(*) FROM node_members WHERE node_id = ?`, d.ID).Scan(&d.MemberCount)
	}
	var directCnt int
	if !acc.RepoRole.IsOwner() {
		_ = s.roDB().QueryRow(`SELECT COUNT(*) FROM node_members WHERE node_id = ? AND user_id = ?`, d.ID, cur.ID).Scan(&directCnt)
		d.DirectCollab = directCnt > 0
	} else {
		d.DirectCollab = d.MemberCount > 0
	}
	writeJSON(w, http.StatusOK, d)
}

// saveDoc stores markdown/delta, title, and/or document metadata (icon, tags, properties).
// If base_updated_at is given and does not match the stored content timestamp, it returns
// 409 unless force is set — protects against editing the same document from two tabs.
func (s *Server) saveDoc(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	var in struct {
		Markdown       *string         `json:"markdown"`
		Delta          *string         `json:"delta"`
		DeltaBaseLen   *int            `json:"delta_base_len"`
		DeltaTargetLen *int            `json:"delta_target_len"`
		Title          *string         `json:"title"`
		Icon           *string         `json:"icon"`
		Tags           *[]string       `json:"tags"`
		Properties     json.RawMessage `json:"properties"`
		BaseUpdatedAt  *int64          `json:"base_updated_at"`
		Force          bool            `json:"force"`
		Snapshot       bool            `json:"snapshot"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if in.Icon != nil && len(strings.TrimSpace(*in.Icon)) > 512 {
		httpError(w, http.StatusBadRequest, "图标长度超出限制")
		return
	}
	var normTags []string
	if in.Tags != nil {
		var terr error
		normTags, terr = normalizeNodeTags(*in.Tags)
		if terr != nil {
			writeError(w, terr, r)
			return
		}
	}
	var nextPropsMap map[string]any
	var nextPropsJSON string
	hasPropsUpdate := false
	if len(in.Properties) > 0 {
		hasPropsUpdate = true
		trimmed := strings.TrimSpace(string(in.Properties))
		if trimmed == "null" {
			nextPropsMap = map[string]any{}
			nextPropsJSON = "{}"
		} else {
			if !strings.HasPrefix(trimmed, "{") || json.Unmarshal(in.Properties, &nextPropsMap) != nil || nextPropsMap == nil {
				httpError(w, http.StatusBadRequest, "文档属性格式错误")
				return
			}
			b, merr := json.Marshal(nextPropsMap)
			if merr != nil || len(b) > 64<<10 {
				httpError(w, http.StatusBadRequest, "文档属性超出大小限制")
				return
			}
			nextPropsJSON = string(b)
		}
	}

	errConflict := errors.New("conflict")
	var (
		n            *Node
		retUpdatedAt int64
		retRev       int64
		conflictAt   int64
		finalIcon    string
		finalTags    []string
		finalProps   map[string]any
		treeTouched  bool
	)
	contentOrTitleSave := in.Markdown != nil || in.Delta != nil || in.Title != nil || in.Snapshot
	// Skip pulling potentially multi-MB doc_contents.markdown overflow pages when full markdown
	// is supplied (`in.Markdown != nil`) or on metadata-only saves (`!contentOrTitleSave`).
	needExistingMD := contentOrTitleSave && in.Markdown == nil

	err := s.withTx(func(tx *sql.Tx) error {
		var rawProps string
		var nodeObj Node
		if err := tx.QueryRow(`SELECT id, repo_id, parent_id, type, title, icon, properties, sort, created_at, updated_at
FROM nodes WHERE id = ? AND deleted_at IS NULL`, id).
			Scan(&nodeObj.ID, &nodeObj.RepoID, &nodeObj.ParentID, &nodeObj.Type, &nodeObj.Title, &nodeObj.Icon, &rawProps, &nodeObj.Sort, &nodeObj.CreatedAt, &nodeObj.UpdatedAt); err != nil || !isDocLikeType(nodeObj.Type) {
			return errStatus(http.StatusNotFound, "文档不存在")
		}
		if _, err := s.requireNodeEdit(tx, nodeObj.ID, cur.ID, "文档不存在"); err != nil {
			return err
		}
		n = &nodeObj

		var md string
		var contentUpdated, curRev int64
		if needExistingMD {
			if err := tx.QueryRow(`SELECT markdown, rev, updated_at FROM doc_contents WHERE node_id = ?`, id).Scan(&md, &curRev, &contentUpdated); err != nil {
				return err
			}
		} else {
			if err := tx.QueryRow(`SELECT rev, updated_at FROM doc_contents WHERE node_id = ?`, id).Scan(&curRev, &contentUpdated); err != nil {
				return err
			}
		}
		if in.BaseUpdatedAt != nil && *in.BaseUpdatedAt != contentUpdated && !in.Force {
			conflictAt = contentUpdated
			return errConflict
		}

		finalIcon = n.Icon
		if in.Icon != nil {
			finalIcon = strings.TrimSpace(*in.Icon)
		}
		iconChanged := finalIcon != n.Icon

		propsJSON := rawProps
		if hasPropsUpdate {
			propsJSON = nextPropsJSON
			finalProps = nextPropsMap
		} else {
			finalProps = parseNodeProperties(rawProps)
		}

		if in.Tags != nil {
			if err := replaceNodeTagsTx(tx, id, normTags); err != nil {
				return err
			}
			finalTags = normTags
		} else {
			var terr error
			finalTags, terr = loadNodeTags(tx, id)
			if terr != nil {
				return terr
			}
		}

		nowTS := now()
		if !contentOrTitleSave {
			// Metadata-only update (icon, tags, properties): keep doc_contents.updated_at intact
			// so an active editor autosave timer does not falsely conflict with itself.
			if iconChanged && n.Type == "doc" {
				treeTouched = true
			}
			if iconChanged {
				if _, err := tx.Exec(`UPDATE nodes SET icon = ?, properties = ?, rev = rev + 1, updated_at = ? WHERE id = ?`,
					finalIcon, propsJSON, nowTS, id); err != nil {
					return err
				}
				if err := syncSourceAttachmentRefsTx(tx, "node", id, finalIcon); err != nil {
					return err
				}
			} else {
				if _, err := tx.Exec(`UPDATE nodes SET properties = ?, rev = rev + 1, updated_at = ? WHERE id = ?`,
					propsJSON, nowTS, id); err != nil {
					return err
				}
			}
			if err := touchRepo(tx, n.RepoID, nowTS); err != nil {
				return err
			}
			retUpdatedAt = contentUpdated
			retRev = curRev
			return nil
		}

		t := nowTS
		if t <= contentUpdated {
			t = contentUpdated + 1 // keep updated_at strictly increasing for conflict detection
		}
		retUpdatedAt = t
		retRev = curRev + 1
		oldTitle := n.Title
		if in.Title != nil {
			n.Title = strings.TrimSpace(*in.Title)
		}
		if (n.Title != oldTitle || iconChanged) && n.Type == "doc" {
			treeTouched = true
		}

		mdMutated := false
		if in.Markdown != nil {
			md = *in.Markdown
			mdMutated = true
		} else if in.Delta != nil {
			if in.BaseUpdatedAt == nil || *in.BaseUpdatedAt != contentUpdated || (in.DeltaBaseLen != nil && *in.DeltaBaseLen != len(md)) {
				return errStatus(http.StatusPreconditionFailed, "增量基准不匹配")
			}
			patched, derr := applyDelta(md, *in.Delta)
			if derr != nil || (in.DeltaTargetLen != nil && len(patched) != *in.DeltaTargetLen) {
				return errStatus(http.StatusPreconditionFailed, "增量校验失败")
			}
			md = patched
			mdMutated = true
		}
		if err := renameLinks(tx, id, n.Type, oldTitle, n.Title); err != nil {
			return err
		}
		n.UpdatedAt = t
		if iconChanged {
			if _, err := tx.Exec(`UPDATE nodes SET title = ?, icon = ?, properties = ?, rev = rev + 1, updated_at = ? WHERE id = ?`,
				n.Title, finalIcon, propsJSON, t, id); err != nil {
				return err
			}
			if err := syncSourceAttachmentRefsTx(tx, "node", id, finalIcon); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(`UPDATE nodes SET title = ?, properties = ?, rev = rev + 1, updated_at = ? WHERE id = ?`,
				n.Title, propsJSON, t, id); err != nil {
				return err
			}
		}

		if mdMutated {
			if _, err := tx.Exec(`UPDATE doc_contents SET markdown = ?, rev = rev + 1, updated_at = ? WHERE node_id = ?`, md, t, id); err != nil {
				return err
			}
			if err := syncSourceAttachmentRefsTx(tx, "doc", id, md); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(`UPDATE doc_contents SET rev = rev + 1, updated_at = ? WHERE node_id = ?`, t, id); err != nil {
				return err
			}
		}

		if err := indexDoc(tx, id, n.Title, md, t); err != nil {
			return err
		}
		if err := touchRepo(tx, n.RepoID, t); err != nil {
			return err
		}
		// snapshot: only compare / add reverse delta when one is due (0 delta replays!)
		_, lastAt, _, verr := latestVersion(tx, id)
		if verr != nil && !errors.Is(verr, sql.ErrNoRows) {
			return verr
		}
		if in.Snapshot || errors.Is(verr, sql.ErrNoRows) || t-lastAt >= versionInterval {
			same, err := sameAsLatest(tx, id, md)
			if err == nil && !same {
				err = addVersion(tx, id, n.Title, md, t)
			}
			return err
		}
		return nil
	})
	if errors.Is(err, errConflict) {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "文档已在其他地方被修改", "updated_at": conflictAt})
		return
	} else if err != nil {
		writeError(w, err, r)
		return
	}
	cid := s.clientID(r, "")
	if contentOrTitleSave {
		s.emitDocUpdated(id, n.RepoID, n.Title, retUpdatedAt, retRev, cid)
	}
	if treeTouched {
		s.emitTreeChanged(n.RepoID, cid)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"updated_at": retUpdatedAt,
		"rev":        retRev,
		"title":      n.Title,
		"icon":       finalIcon,
		"tags":       finalTags,
		"properties": finalProps,
	})
}

type Version struct {
	ID        int64  `json:"id"`
	NodeID    string `json:"node_id"`
	Title     string `json:"title"`
	Markdown  string `json:"markdown,omitempty"`
	Size      int    `json:"size"`
	CreatedAt int64  `json:"created_at"`
}

func (s *Server) listVersions(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	docID := r.PathValue("id")
	n, err := s.loadNode(s.roDB(), docID)
	if err != nil || !isDocLikeType(n.Type) || !s.nodeRoleAlive(s.roDB(), n.ID, cur.ID).CanRead() {
		httpError(w, http.StatusNotFound, "文档不存在")
		return
	}
	rows, err := s.roDB().Query(`SELECT id, node_id, title, size, created_at FROM doc_versions WHERE node_id = ? ORDER BY id DESC`, docID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	out := []Version{}
	for rows.Next() {
		var v Version
		if err := rows.Scan(&v.ID, &v.NodeID, &v.Title, &v.Size, &v.CreatedAt); err != nil {
			serverError(w, r, err)
			return
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) loadVersion(r *http.Request) (*Version, error) {
	vid, err := strconv.ParseInt(r.PathValue("vid"), 10, 64)
	if err != nil {
		return nil, sql.ErrNoRows
	}
	var v Version
	if err := s.roDB().QueryRow(`SELECT id, node_id, title, created_at FROM doc_versions WHERE id = ?`, vid).
		Scan(&v.ID, &v.NodeID, &v.Title, &v.CreatedAt); err != nil {
		return nil, err
	}
	if v.Markdown, err = versionText(s.roDB(), vid); err != nil {
		return nil, err
	}
	v.Size = utf8.RuneCountInString(v.Markdown)
	return &v, nil
}

func (s *Server) getVersion(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	v, err := s.loadVersion(r)
	if err != nil {
		httpError(w, http.StatusNotFound, "版本不存在")
		return
	}
	n, err := s.loadNode(s.roDB(), v.NodeID)
	if err != nil || !s.nodeRoleAlive(s.roDB(), n.ID, cur.ID).CanRead() {
		httpError(w, http.StatusNotFound, "版本不存在")
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func (s *Server) restoreVersion(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	v, err := s.loadVersion(r)
	if err != nil {
		httpError(w, http.StatusNotFound, "版本不存在")
		return
	}
	d, err := s.loadDoc(v.NodeID)
	if err != nil {
		httpError(w, http.StatusNotFound, "文档不存在")
		return
	}
	if _, err := s.requireNodeEdit(s.roDB(), d.ID, cur.ID, "文档不存在"); err != nil {
		writeError(w, err, r)
		return
	}
	t := now()
	if t <= d.ContentUpdatedAt {
		t = d.ContentUpdatedAt + 1
	}
	var newRev int64
	err = s.withTx(func(tx *sql.Tx) error {
		// snapshot the current content first so the restore itself is undoable
		if err := addVersion(tx, d.ID, d.Title, d.Markdown, t-1); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE nodes SET title = ?, rev = rev + 1, updated_at = ? WHERE id = ?`, v.Title, t, d.ID); err != nil {
			return err
		}
		if err := renameLinks(tx, d.ID, d.Type, d.Title, v.Title); err != nil {
			return err
		}
		if err := tx.QueryRow(`UPDATE doc_contents SET markdown = ?, rev = rev + 1, updated_at = ? WHERE node_id = ? RETURNING rev`, v.Markdown, t, d.ID).Scan(&newRev); err != nil {
			return err
		}
		if err := syncSourceAttachmentRefsTx(tx, "doc", d.ID, v.Markdown); err != nil {
			return err
		}
		if err := indexDoc(tx, d.ID, v.Title, v.Markdown, t); err != nil {
			return err
		}
		return addVersion(tx, d.ID, v.Title, v.Markdown, t)
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	cid := s.clientID(r, "")
	s.emitDocUpdated(d.ID, d.RepoID, v.Title, t, newRev, cid)
	if d.Type == "doc" && d.Title != v.Title {
		s.emitTreeChanged(d.RepoID, cid)
	}
	writeJSON(w, http.StatusOK, map[string]any{"updated_at": t})
}

type RecentDoc struct {
	ID        string   `json:"id"`
	RepoID    string   `json:"repo_id"`
	RepoName  string   `json:"repo_name"`
	Path      string   `json:"path,omitempty"`
	Title     string   `json:"title"`
	Icon      string   `json:"icon,omitempty"`
	Tags      []string `json:"tags,omitempty"`
	Type      string   `json:"type"`
	Clipped   bool     `json:"clipped,omitempty"`
	UpdatedAt int64    `json:"updated_at"`
}

func (s *Server) recentDocs(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	rows, err := s.roDB().Query(`SELECT n.id, n.repo_id, r.name, n.title, n.icon, n.type, n.updated_at, n.clipped,
  CASE WHEN `+repoReadableSQL("r")+` THEN 1 ELSE 0 END
FROM nodes n JOIN repos r ON r.id = n.repo_id
WHERE n.type IN ('doc', 'table') AND n.deleted_at IS NULL AND r.deleted_at IS NULL
  AND `+nodeReadableSQL("n", "r")+`
ORDER BY n.updated_at DESC LIMIT 30`, append([]any{cur.ID, cur.ID}, nodeReadableArgs(cur.ID)...)...)
	if err != nil {
		serverError(w, r, err)
		return
	}
	out := []RecentDoc{}
	var ids []string
	for rows.Next() {
		var d RecentDoc
		var clipped, repoReadable int
		if err := rows.Scan(&d.ID, &d.RepoID, &d.RepoName, &d.Title, &d.Icon, &d.Type, &d.UpdatedAt, &clipped, &repoReadable); err != nil {
			rows.Close()
			serverError(w, r, err)
			return
		}
		d.RepoName = visibleRepoName(d.RepoName, repoReadable != 0)
		d.Clipped = clipped != 0
		out = append(out, d)
		ids = append(ids, d.ID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	paths := s.nodeParentPathsForUser(s.roDB(), ids, cur.ID)
	tagsByID := loadNodeTagsBatch(s.roDB(), ids)
	for i := range out {
		out[i].Path = paths[out[i].ID]
		out[i].Tags = tagsByID[out[i].ID]
	}
	writeJSON(w, http.StatusOK, out)
}
