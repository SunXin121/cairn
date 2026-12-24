package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strings"
)

func nodeDisplayTitle(title, typ string) string {
	if t := strings.TrimSpace(title); t != "" {
		return t
	}
	switch typ {
	case "group":
		return "未命名分组"
	case "table":
		return "未命名表格"
	default:
		return "无标题文档"
	}
}

// nodeParentPaths resolves "外层目录 / 父目录" strings for a bounded slice of node IDs.
func nodeParentPaths(q querier, ids []string) map[string]string {
	out := map[string]string{}
	if len(ids) == 0 {
		return out
	}
	ph := strings.TrimRight(strings.Repeat("?,", len(ids)), ",")
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	rows, err := q.Query(`WITH RECURSIVE anc(target_id, parent_id, depth) AS (
  SELECT id, parent_id, 0 FROM nodes WHERE id IN (`+ph+`) AND parent_id IS NOT NULL
  UNION ALL
  SELECT anc.target_id, p.parent_id, anc.depth + 1
  FROM anc JOIN nodes p ON p.id = anc.parent_id
  WHERE anc.depth < 16
)
SELECT anc.target_id, p.title, p.type
FROM anc JOIN nodes p ON p.id = anc.parent_id
ORDER BY anc.target_id, anc.depth DESC`, args...)
	if err != nil {
		return out
	}
	defer rows.Close()
	parts := map[string][]string{}
	for rows.Next() {
		var targetID, title, typ string
		if err := rows.Scan(&targetID, &title, &typ); err == nil {
			parts[targetID] = append(parts[targetID], nodeDisplayTitle(title, typ))
		}
	}
	for id, p := range parts {
		out[id] = strings.Join(p, " / ")
	}
	return out
}

var nodeTypes = map[string]bool{"doc": true, "group": true, "table": true}

func (s *Server) loadNode(q querier, id string) (*Node, error) {
	var n Node
	err := q.QueryRow(`SELECT id, repo_id, parent_id, type, title, sort, created_at, updated_at FROM nodes WHERE id = ? AND deleted_at IS NULL`, id).
		Scan(&n.ID, &n.RepoID, &n.ParentID, &n.Type, &n.Title, &n.Sort, &n.CreatedAt, &n.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &n, nil
}

func (s *Server) createNode(w http.ResponseWriter, r *http.Request) {
	var in struct {
		RepoID   string  `json:"repo_id"`
		ParentID *string `json:"parent_id"`
		Type     string  `json:"type"`
		Title    string  `json:"title"`
		Markdown string  `json:"markdown"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if in.Type == "" {
		in.Type = "doc"
	}
	if !nodeTypes[in.Type] {
		httpError(w, http.StatusBadRequest, "不支持的节点类型")
		return
	}
	if _, err := s.loadRepo(in.RepoID); err != nil {
		httpError(w, http.StatusNotFound, "知识库不存在")
		return
	}
	if in.ParentID != nil && *in.ParentID == "" {
		in.ParentID = nil
	}
	n := Node{ID: newID(), RepoID: in.RepoID, ParentID: in.ParentID, Type: in.Type, Title: strings.TrimSpace(in.Title), CreatedAt: now()}
	n.UpdatedAt = n.CreatedAt
	err := s.withTx(func(tx *sql.Tx) error {
		if in.ParentID != nil {
			p, err := s.loadNode(tx, *in.ParentID)
			if err != nil || p.RepoID != in.RepoID {
				return errStatus(http.StatusBadRequest, "父节点不存在")
			}
		}
		if err := tx.QueryRow(`SELECT COALESCE(MAX(sort), 0) + 1 FROM nodes WHERE repo_id = ? AND parent_id IS ?`, n.RepoID, n.ParentID).Scan(&n.Sort); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO nodes(id, repo_id, parent_id, type, title, sort, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)`,
			n.ID, n.RepoID, n.ParentID, n.Type, n.Title, n.Sort, n.CreatedAt, n.UpdatedAt); err != nil {
			return err
		}
		switch n.Type {
		case "doc":
			if _, err := tx.Exec(`INSERT INTO doc_contents(node_id, markdown, updated_at) VALUES(?,?,?)`, n.ID, in.Markdown, n.UpdatedAt); err != nil {
				return err
			}
			if err := indexDoc(tx, n.ID, n.Title, in.Markdown, n.CreatedAt); err != nil {
				return err
			}
		case "table":
			if err := initTable(tx, n.ID, n.CreatedAt); err != nil {
				return err
			}
			// tables are found by title in search
			if _, err := tx.Exec(`INSERT INTO docs_fts(node_id, title, body) VALUES(?,?,'')`, n.ID, n.Title); err != nil {
				return err
			}
		}
		return touchRepo(tx, n.RepoID, n.UpdatedAt)
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	writeJSON(w, http.StatusCreated, n)
}

// touchRepo marks a repo as changed at t.
func touchRepo(tx *sql.Tx, repoID string, t int64) error {
	_, err := tx.Exec(`UPDATE repos SET updated_at = ? WHERE id = ?`, t, repoID)
	return err
}

func (s *Server) updateNode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var in struct {
		Title *string `json:"title"`
	}
	if err := readJSON(r, &in); err != nil || in.Title == nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	title := strings.TrimSpace(*in.Title)
	var n *Node
	err := s.withTx(func(tx *sql.Tx) error {
		var err error
		if n, err = s.loadNode(tx, id); err != nil {
			return errStatus(http.StatusNotFound, "节点不存在")
		}
		if err := renameLinks(tx, id, n.Type, n.Title, title); err != nil {
			return err
		}
		n.Title, n.UpdatedAt = title, now()
		if _, err := tx.Exec(`UPDATE nodes SET title = ?, updated_at = ? WHERE id = ?`, n.Title, n.UpdatedAt, id); err != nil {
			return err
		}
		_, err = tx.Exec(`UPDATE docs_fts SET title = ? WHERE node_id = ?`, n.Title, id)
		return err
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	writeJSON(w, http.StatusOK, n)
}

// moveNode places a node under parent_id (null = root) with the given sort key,
// optionally moving the node and its entire subtree into another repository.
func (s *Server) moveNode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var in struct {
		RepoID   *string  `json:"repo_id"`
		ParentID *string  `json:"parent_id"`
		Sort     *float64 `json:"sort"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if in.ParentID != nil && *in.ParentID == "" {
		in.ParentID = nil
	}
	err := s.withTx(func(tx *sql.Tx) error {
		n, err := s.loadNode(tx, id)
		if err != nil {
			return errStatus(http.StatusNotFound, "节点不存在")
		}
		targetRepo := n.RepoID
		if in.RepoID != nil && strings.TrimSpace(*in.RepoID) != "" {
			targetRepo = strings.TrimSpace(*in.RepoID)
		}
		crossRepo := targetRepo != n.RepoID
		if crossRepo {
			var exists string
			if err := tx.QueryRow(`SELECT id FROM repos WHERE id = ? AND deleted_at IS NULL`, targetRepo).Scan(&exists); err != nil {
				return errStatus(http.StatusNotFound, "目标知识库不存在")
			}
		}
		if in.ParentID != nil {
			p, err := s.loadNode(tx, *in.ParentID)
			if err != nil || p.RepoID != targetRepo {
				return errStatus(http.StatusBadRequest, "目标位置不存在")
			}
			// walk up from the new parent; hitting the node itself means a cycle
			for cur := p; cur != nil; {
				if cur.ID == n.ID {
					return errStatus(http.StatusBadRequest, "不能移动到自身的子节点下")
				}
				if cur.ParentID == nil {
					break
				}
				if cur, err = s.loadNode(tx, *cur.ParentID); err != nil {
					break
				}
			}
		}
		var sortVal float64
		if in.Sort != nil {
			sortVal = *in.Sort
		} else {
			if err := tx.QueryRow(`SELECT COALESCE(MAX(sort), 0) + 1 FROM nodes WHERE repo_id = ? AND parent_id IS ?`, targetRepo, in.ParentID).Scan(&sortVal); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(`UPDATE nodes SET repo_id = ?, parent_id = ?, sort = ? WHERE id = ?`, targetRepo, in.ParentID, sortVal, id); err != nil {
			return err
		}
		if crossRepo {
			oldRepo := n.RepoID
			ids, err := descendantIDs(tx, id, false)
			if err != nil {
				return err
			}
			for _, subID := range ids {
				if subID != id {
					if _, err := tx.Exec(`UPDATE nodes SET repo_id = ? WHERE id = ?`, targetRepo, subID); err != nil {
						return err
					}
				}
				if err := rewriteLinkRepo(tx, subID, oldRepo, targetRepo); err != nil {
					return err
				}
			}
			t := now()
			if err := touchRepo(tx, oldRepo, t); err != nil {
				return err
			}
			if err := touchRepo(tx, targetRepo, t); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	ok(w)
}

func rewriteLinkRepo(tx *sql.Tx, nodeID, oldRepo, newRepo string) error {
	if oldRepo == newRepo {
		return nil
	}
	re, err := regexp.Compile(`/r/` + regexp.QuoteMeta(oldRepo) + `/([dt])/` + regexp.QuoteMeta(nodeID) + `\b`)
	if err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT c.node_id, c.markdown FROM doc_links l JOIN doc_contents c ON c.node_id = l.src WHERE l.dst = ?`, nodeID)
	if err != nil {
		return err
	}
	type patch struct{ id, md string }
	var patches []patch
	for rows.Next() {
		var p patch
		if err := rows.Scan(&p.id, &p.md); err != nil {
			rows.Close()
			return err
		}
		next := re.ReplaceAllString(p.md, `/r/`+newRepo+`/$1/`+nodeID)
		if next != p.md {
			patches = append(patches, patch{id: p.id, md: next})
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, p := range patches {
		if _, err := tx.Exec(`UPDATE doc_contents SET markdown = ? WHERE node_id = ?`, p.md, p.id); err != nil {
			return err
		}
	}
	return nil
}

// duplicateNode creates a sibling copy of a document, table, or empty group right below it.
func (s *Server) duplicateNode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var copyNode Node
	err := s.withTx(func(tx *sql.Tx) error {
		orig, err := s.loadNode(tx, id)
		if err != nil {
			return errStatus(http.StatusNotFound, "节点不存在")
		}
		t := now()
		var nextSort sql.NullFloat64
		if err := tx.QueryRow(`SELECT MIN(sort) FROM nodes WHERE repo_id = ? AND parent_id IS ? AND sort > ? AND deleted_at IS NULL`,
			orig.RepoID, orig.ParentID, orig.Sort).Scan(&nextSort); err != nil {
			return err
		}
		newSort := orig.Sort + 1
		if nextSort.Valid {
			newSort = (orig.Sort + nextSort.Float64) / 2
		}
		baseTitle := nodeDisplayTitle(orig.Title, orig.Type)
		copyNode = Node{
			ID:        newID(),
			RepoID:    orig.RepoID,
			ParentID:  orig.ParentID,
			Type:      orig.Type,
			Title:     baseTitle + " (副本)",
			Sort:      newSort,
			CreatedAt: t,
			UpdatedAt: t,
		}
		if _, err := tx.Exec(`INSERT INTO nodes(id, repo_id, parent_id, type, title, sort, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)`,
			copyNode.ID, copyNode.RepoID, copyNode.ParentID, copyNode.Type, copyNode.Title, copyNode.Sort, copyNode.CreatedAt, copyNode.UpdatedAt); err != nil {
			return err
		}
		switch orig.Type {
		case "doc":
			var md string
			if err := tx.QueryRow(`SELECT markdown FROM doc_contents WHERE node_id = ?`, orig.ID).Scan(&md); err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if _, err := tx.Exec(`INSERT INTO doc_contents(node_id, markdown, updated_at) VALUES(?,?,?)`, copyNode.ID, md, t); err != nil {
				return err
			}
			if err := indexDoc(tx, copyNode.ID, copyNode.Title, md, t); err != nil {
				return err
			}
		case "table":
			tbl, err := s.loadTableData(tx, orig.ID)
			if err != nil {
				return err
			}
			fieldMap := map[string]string{}
			var replPairs []string
			for _, f := range tbl.Fields {
				nf := newID()
				fieldMap[f.ID] = nf
				replPairs = append(replPairs, f.ID, nf)
			}
			// Self-referential link fields point to the duplicated table itself
			replPairs = append(replPairs, orig.ID, copyNode.ID)
			remapper := strings.NewReplacer(replPairs...)
			for _, f := range tbl.Fields {
				opts := remapper.Replace(string(f.Options))
				if f.Type == "link" {
					opts = setOptKeys(json.RawMessage(opts), map[string]any{"pair": nil, "pairName": nil})
				}
				if _, err := tx.Exec(`INSERT INTO bt_fields(id, table_node_id, name, type, options, sort) VALUES(?,?,?,?,?,?)`,
					fieldMap[f.ID], copyNode.ID, f.Name, f.Type, opts, f.Sort); err != nil {
					return err
				}
			}
			for _, v := range tbl.Views {
				cfg := remapper.Replace(string(v.Config))
				if _, err := tx.Exec(`INSERT INTO bt_views(id, table_node_id, name, type, config, sort) VALUES(?,?,?,?,?,?)`,
					newID(), copyNode.ID, v.Name, v.Type, cfg, v.Sort); err != nil {
					return err
				}
			}
			recMap := map[string]string{}
			var recPairs []string
			for _, rec := range tbl.Records {
				nr := newID()
				recMap[rec.ID] = nr
				recPairs = append(recPairs, rec.ID, nr)
			}
			recRemapper := strings.NewReplacer(append(replPairs, recPairs...)...)
			for _, rec := range tbl.Records {
				data := recRemapper.Replace(string(rec.Data))
				if _, err := tx.Exec(`INSERT INTO bt_records(id, table_node_id, seq, data, sort, created_at, updated_at) VALUES(?,?,?,?,?,?,?)`,
					recMap[rec.ID], copyNode.ID, rec.Seq, data, rec.Sort, t, t); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(`INSERT INTO docs_fts(node_id, title, body) VALUES(?,?,'')`, copyNode.ID, copyNode.Title); err != nil {
				return err
			}
			if err := queueTableIndex(tx, copyNode.ID, t); err != nil {
				return err
			}
		}
		return touchRepo(tx, copyNode.RepoID, t)
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	writeJSON(w, http.StatusCreated, copyNode)
}

const pinnedSettingKey = "pinned_nodes"

func (s *Server) readPinIDs() []string {
	raw, ok := s.getSetting(pinnedSettingKey)
	if !ok || raw == "" {
		return nil
	}
	var ids []string
	_ = json.Unmarshal([]byte(raw), &ids)
	return ids
}

func (s *Server) writePinIDs(ids []string) error {
	b, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	return s.setSetting(pinnedSettingKey, string(b))
}

func (s *Server) listPins(w http.ResponseWriter, r *http.Request) {
	ids := s.readPinIDs()
	out := []RecentDoc{}
	if len(ids) == 0 {
		writeJSON(w, http.StatusOK, out)
		return
	}
	ph := strings.TrimRight(strings.Repeat("?,", len(ids)), ",")
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	rows, err := s.db.Query(`SELECT n.id, n.repo_id, r.name, n.title, n.type, n.updated_at,
  EXISTS(SELECT 1 FROM clipper_memos cm WHERE cm.node_id = n.id)
FROM nodes n JOIN repos r ON r.id = n.repo_id
WHERE n.id IN (`+ph+`) AND n.deleted_at IS NULL AND r.deleted_at IS NULL`, args...)
	if err != nil {
		serverError(w, r, err)
		return
	}
	byID := map[string]RecentDoc{}
	var aliveIDs []string
	for rows.Next() {
		var d RecentDoc
		var clipped int
		if err := rows.Scan(&d.ID, &d.RepoID, &d.RepoName, &d.Title, &d.Type, &d.UpdatedAt, &clipped); err != nil {
			rows.Close()
			serverError(w, r, err)
			return
		}
		d.Clipped = clipped != 0
		byID[d.ID] = d
		aliveIDs = append(aliveIDs, d.ID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	paths := nodeParentPaths(s.db, aliveIDs)
	for _, id := range ids {
		if d, ok := byID[id]; ok {
			d.Path = paths[id]
			out = append(out, d)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) addPin(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := s.loadNode(s.db, id); err != nil {
		httpError(w, http.StatusNotFound, "节点不存在")
		return
	}
	ids := s.readPinIDs()
	ids = slices.DeleteFunc(ids, func(x string) bool { return x == id })
	ids = append([]string{id}, ids...)
	if len(ids) > 100 {
		ids = ids[:100]
	}
	if err := s.writePinIDs(ids); err != nil {
		serverError(w, r, err)
		return
	}
	ok(w)
}

func (s *Server) removePin(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ids := slices.DeleteFunc(s.readPinIDs(), func(x string) bool { return x == id })
	if err := s.writePinIDs(ids); err != nil {
		serverError(w, r, err)
		return
	}
	ok(w)
}

// descendantIDs returns id plus all descendants (including already-deleted ones when all=true).
func descendantIDs(tx *sql.Tx, id string, onlyAlive bool) ([]string, error) {
	q := `WITH RECURSIVE sub(id) AS (SELECT ? UNION ALL SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id`
	if onlyAlive {
		q += ` WHERE n.deleted_at IS NULL`
	}
	q += `) SELECT id FROM sub`
	rows, err := tx.Query(q, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var x string
		if err := rows.Scan(&x); err != nil {
			return nil, err
		}
		ids = append(ids, x)
	}
	return ids, rows.Err()
}

func (s *Server) deleteNode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	err := s.withTx(func(tx *sql.Tx) error {
		if _, err := s.loadNode(tx, id); errors.Is(err, sql.ErrNoRows) {
			return errStatus(http.StatusNotFound, "节点不存在")
		} else if err != nil {
			return err
		}
		ids, err := descendantIDs(tx, id, true)
		if err != nil {
			return err
		}
		t := now()
		for _, x := range ids {
			if _, err := tx.Exec(`UPDATE nodes SET deleted_at = ?, trash_root = ? WHERE id = ?`, t, boolInt(x == id), x); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	ok(w)
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
