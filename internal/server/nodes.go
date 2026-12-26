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
	case "table":
		return "未命名表格"
	default:
		return "无标题文档"
	}
}

func normalizeNodeTags(raw []string) ([]string, error) {
	if len(raw) > 100 {
		return nil, errStatus(http.StatusBadRequest, "标签数量最多 100 个")
	}
	out := make([]string, 0, len(raw))
	seen := map[string]bool{}
	for _, t := range raw {
		t = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(t), "#"))
		if len(t) > 200 {
			return nil, errStatus(http.StatusBadRequest, "单个标签长度不能超过 200 字符")
		}
		if t != "" && !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	slices.Sort(out)
	return out, nil
}

func loadNodeTags(q querier, nodeID string) ([]string, error) {
	tags := []string{}
	rows, err := q.Query(`SELECT tag FROM node_tags WHERE node_id = ? ORDER BY tag`, nodeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var t string
		if err := rows.Scan(&t); err != nil {
			return nil, err
		}
		tags = append(tags, t)
	}
	return tags, rows.Err()
}

func loadNodeTagsBatch(q querier, ids []string) map[string][]string {
	out := map[string][]string{}
	if len(ids) == 0 {
		return out
	}
	for start := 0; start < len(ids); start += 500 {
		chunk := ids[start:min(len(ids), start+500)]
		ph := strings.TrimRight(strings.Repeat("?,", len(chunk)), ",")
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		rows, err := q.Query(`SELECT node_id, tag FROM node_tags WHERE node_id IN (`+ph+`) ORDER BY tag`, args...)
		if err != nil {
			return out
		}
		for rows.Next() {
			var nid, tag string
			if rows.Scan(&nid, &tag) == nil {
				out[nid] = append(out[nid], tag)
			}
		}
		rows.Close()
	}
	return out
}

func replaceNodeTagsTx(tx *sql.Tx, nodeID string, tags []string) error {
	if _, err := tx.Exec(`DELETE FROM node_tags WHERE node_id = ?`, nodeID); err != nil {
		return err
	}
	if len(tags) == 0 {
		return nil
	}
	stmt, err := tx.Prepare(`INSERT INTO node_tags(node_id, tag) VALUES(?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, tag := range tags {
		if _, err := stmt.Exec(nodeID, tag); err != nil {
			return err
		}
	}
	return nil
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

var nodeTypes = map[string]bool{"doc": true, "table": true}

func (s *Server) loadNode(q querier, id string) (*Node, error) {
	var n Node
	err := q.QueryRow(`SELECT id, repo_id, parent_id, type, title, icon, COALESCE(default_template_id, ''), sort, created_at, updated_at FROM nodes WHERE id = ? AND deleted_at IS NULL`, id).
		Scan(&n.ID, &n.RepoID, &n.ParentID, &n.Type, &n.Title, &n.Icon, &n.DefaultTemplateID, &n.Sort, &n.CreatedAt, &n.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return &n, nil
}

func (s *Server) createNode(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	var in struct {
		RepoID     string         `json:"repo_id"`
		ParentID   *string        `json:"parent_id"`
		Type       string         `json:"type"`
		Title      string         `json:"title"`
		Icon       string         `json:"icon"`
		Tags       []string       `json:"tags"`
		Properties map[string]any `json:"properties"`
		Markdown   string         `json:"markdown"`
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
	if in.ParentID != nil && *in.ParentID == "" {
		in.ParentID = nil
	}
	if err := s.requireCreateNode(s.roDB(), in.RepoID, in.ParentID, cur.ID, "知识库不存在"); err != nil {
		writeError(w, err, r)
		return
	}
	tags, err := normalizeNodeTags(in.Tags)
	if err != nil {
		writeError(w, err, r)
		return
	}
	propsJSON := "{}"
	if len(in.Properties) > 0 {
		b, merr := json.Marshal(in.Properties)
		if merr != nil {
			httpError(w, http.StatusBadRequest, "属性格式错误")
			return
		}
		propsJSON = string(b)
	}
	icon := strings.TrimSpace(in.Icon)
	if len(icon) > 512 {
		httpError(w, http.StatusBadRequest, "图标长度超出限制")
		return
	}
	n := Node{
		ID:        newID(),
		RepoID:    in.RepoID,
		ParentID:  in.ParentID,
		Type:      in.Type,
		Title:     strings.TrimSpace(in.Title),
		Icon:      icon,
		Tags:      tags,
		CreatedAt: now(),
	}
	n.UpdatedAt = n.CreatedAt
	err = s.withTx(func(tx *sql.Tx) error {
		if in.ParentID != nil {
			p, err := s.loadNode(tx, *in.ParentID)
			if err != nil || p.RepoID != in.RepoID || !nodeTypes[p.Type] {
				return errStatus(http.StatusBadRequest, "父节点不存在")
			}
		}
		if err := tx.QueryRow(`SELECT COALESCE(MAX(sort), 0) + 1 FROM nodes WHERE repo_id = ? AND parent_id IS ?`, n.RepoID, n.ParentID).Scan(&n.Sort); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO nodes(id, repo_id, parent_id, type, title, icon, properties, sort, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
			n.ID, n.RepoID, n.ParentID, n.Type, n.Title, n.Icon, propsJSON, n.Sort, n.CreatedAt, n.UpdatedAt); err != nil {
			return err
		}
		if len(tags) > 0 {
			if err := replaceNodeTagsTx(tx, n.ID, tags); err != nil {
				return err
			}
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
			if err := upsertDocFTS(tx, n.ID, tokenizeForFTS(n.Title), ""); err != nil {
				return err
			}
		}
		return touchRepo(tx, n.RepoID, n.UpdatedAt)
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.emitTreeChanged(n.RepoID, s.clientID(r, ""))
	writeJSON(w, http.StatusCreated, n)
}

// touchRepo marks a repo as changed at t.
func touchRepo(tx *sql.Tx, repoID string, t int64) error {
	_, err := tx.Exec(`UPDATE repos SET updated_at = ? WHERE id = ?`, t, repoID)
	return err
}

func (s *Server) updateNode(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	var in struct {
		Title             *string `json:"title"`
		Icon              *string `json:"icon"`
		DefaultTemplateID *string `json:"default_template_id"`
	}
	if err := readJSON(r, &in); err != nil || (in.Title == nil && in.Icon == nil && in.DefaultTemplateID == nil) {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if in.Icon != nil && len(strings.TrimSpace(*in.Icon)) > 512 {
		httpError(w, http.StatusBadRequest, "图标长度超出限制")
		return
	}
	var n *Node
	err := s.withTx(func(tx *sql.Tx) error {
		var err error
		if n, err = s.loadNode(tx, id); err != nil {
			return errStatus(http.StatusNotFound, "节点不存在")
		}
		if _, err := s.requireNodeEdit(tx, n.ID, cur.ID, "节点不存在"); err != nil {
			return err
		}
		if in.Title != nil {
			title := strings.TrimSpace(*in.Title)
			if err := renameLinks(tx, id, n.Type, n.Title, title); err != nil {
				return err
			}
			n.Title = title
		}
		if in.Icon != nil {
			n.Icon = strings.TrimSpace(*in.Icon)
		}
		var defaultTplPtr *string
		if n.DefaultTemplateID != "" {
			cp := n.DefaultTemplateID
			defaultTplPtr = &cp
		}
		if in.DefaultTemplateID != nil {
			tid := strings.TrimSpace(*in.DefaultTemplateID)
			if tid == "" {
				defaultTplPtr = nil
				n.DefaultTemplateID = ""
			} else {
				tplKind, ok := s.canUserReadTemplateKind(tx, tid, cur.ID)
				if !ok || (tplKind != "doc" && tplKind != "record_doc") {
					return errStatus(http.StatusBadRequest, "默认正文模板不存在或类型不支持")
				}
				defaultTplPtr = &tid
				n.DefaultTemplateID = tid
			}
		}
		n.UpdatedAt = now()
		if _, err := tx.Exec(`UPDATE nodes SET title = ?, icon = ?, default_template_id = ?, rev = rev + 1, updated_at = ? WHERE id = ?`,
			n.Title, n.Icon, defaultTplPtr, n.UpdatedAt, id); err != nil {
			return err
		}
		if in.Title != nil {
			if err := reindexNodeTitleTx(tx, id, n.Type, n.Title); err != nil {
				return err
			}
		}
		n.Tags, _ = loadNodeTags(tx, id)
		return nil
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.emitTreeChanged(n.RepoID, s.clientID(r, ""))
	writeJSON(w, http.StatusOK, n)
}

// moveNode places a node under parent_id (null = root) with the given sort key,
// optionally moving the node and its entire subtree into another repository.
func (s *Server) moveNode(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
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
	var oldRepoEvt, targetRepoEvt string
	err := s.withTx(func(tx *sql.Tx) error {
		n, err := s.loadNode(tx, id)
		if err != nil {
			return errStatus(http.StatusNotFound, "节点不存在")
		}
		if err := s.requireStructuralNodeEdit(tx, n, cur.ID, "节点不存在"); err != nil {
			return err
		}
		oldRepoEvt = n.RepoID
		targetRepo := n.RepoID
		if in.RepoID != nil && strings.TrimSpace(*in.RepoID) != "" {
			targetRepo = strings.TrimSpace(*in.RepoID)
		}
		targetRepoEvt = targetRepo
		crossRepo := targetRepo != n.RepoID
		if crossRepo {
			if _, err := s.requireRepoEdit(tx, n.RepoID, cur.ID, "节点不存在"); err != nil {
				return err
			}
			if _, err := s.requireRepoEdit(tx, targetRepo, cur.ID, "目标知识库不存在"); err != nil {
				return err
			}
		} else if err := s.requireCreateNode(tx, targetRepo, in.ParentID, cur.ID, "目标位置不存在"); err != nil {
			return err
		}
		if in.ParentID != nil {
			p, err := s.loadNode(tx, *in.ParentID)
			if err != nil || p.RepoID != targetRepo || !nodeTypes[p.Type] {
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
			for start := 0; start < len(ids); start += 500 {
				chunk := ids[start:min(len(ids), start+500)]
				ph := strings.TrimRight(strings.Repeat("?,", len(chunk)), ",")
				args := make([]any, 0, 1+len(chunk))
				args = append(args, targetRepo)
				for _, subID := range chunk {
					args = append(args, subID)
				}
				if _, err := tx.Exec(`UPDATE nodes SET repo_id = ? WHERE id IN (`+ph+`)`, args...); err != nil {
					return err
				}
			}
			if err := rewriteLinksBatchRepo(tx, ids, oldRepo, targetRepo); err != nil {
				return err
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
	cid := s.clientID(r, "")
	s.emitTreeChanged(targetRepoEvt, cid)
	if oldRepoEvt != "" && oldRepoEvt != targetRepoEvt {
		s.emitTreeChanged(oldRepoEvt, cid)
	}
	ok(w)
}

func rewriteLinksBatchRepo(tx *sql.Tx, nodeIDs []string, oldRepo, newRepo string) error {
	if oldRepo == newRepo || len(nodeIDs) == 0 {
		return nil
	}
	movedSet := make(map[string]bool, len(nodeIDs))
	for _, nid := range nodeIDs {
		movedSet[nid] = true
	}
	re, err := regexp.Compile(`/r/` + regexp.QuoteMeta(oldRepo) + `/([dt])/([0-9a-z]+)\b`)
	if err != nil {
		return err
	}

	seenSrc := map[string]bool{}
	type patch struct{ id, md string }
	var patches []patch

	for start := 0; start < len(nodeIDs); start += 500 {
		chunk := nodeIDs[start:min(len(nodeIDs), start+500)]
		ph := strings.TrimRight(strings.Repeat("?,", len(chunk)), ",")
		args := make([]any, len(chunk))
		for i, nid := range chunk {
			args[i] = nid
		}
		rows, err := tx.Query(`SELECT DISTINCT c.node_id, c.markdown
FROM doc_links l
JOIN doc_contents c ON c.node_id = l.src
WHERE l.dst IN (`+ph+`)`, args...)
		if err != nil {
			return err
		}
		for rows.Next() {
			var srcID, md string
			if err := rows.Scan(&srcID, &md); err != nil {
				rows.Close()
				return err
			}
			if seenSrc[srcID] {
				continue
			}
			seenSrc[srcID] = true
			next := re.ReplaceAllStringFunc(md, func(m string) string {
				sub := re.FindStringSubmatch(m)
				if len(sub) == 3 && movedSet[sub[2]] {
					return `/r/` + newRepo + `/` + sub[1] + `/` + sub[2]
				}
				return m
			})
			if next != md {
				patches = append(patches, patch{id: srcID, md: next})
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
	}

	if len(patches) > 0 {
		stmt, err := tx.Prepare(`UPDATE doc_contents SET markdown = ? WHERE node_id = ?`)
		if err != nil {
			return err
		}
		defer stmt.Close()
		for _, p := range patches {
			if _, err := stmt.Exec(p.md, p.id); err != nil {
				return err
			}
		}
	}
	return nil
}

// duplicateNode creates a sibling copy of a document or table right below it.
func (s *Server) duplicateNode(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	var copyNode Node
	err := s.withTx(func(tx *sql.Tx) error {
		orig, err := s.loadNode(tx, id)
		if err != nil || !nodeTypes[orig.Type] {
			return errStatus(http.StatusNotFound, "节点不存在")
		}
		if err := s.requireStructuralNodeEdit(tx, orig, cur.ID, "节点不存在"); err != nil {
			return err
		}
		var rawProps string
		if err := tx.QueryRow(`SELECT properties FROM nodes WHERE id = ?`, orig.ID).Scan(&rawProps); err != nil {
			rawProps = "{}"
		}
		origTags, err := loadNodeTags(tx, orig.ID)
		if err != nil {
			return err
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
			Icon:      orig.Icon,
			Tags:      origTags,
			Sort:      newSort,
			CreatedAt: t,
			UpdatedAt: t,
		}
		if _, err := tx.Exec(`INSERT INTO nodes(id, repo_id, parent_id, type, title, icon, properties, sort, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
			copyNode.ID, copyNode.RepoID, copyNode.ParentID, copyNode.Type, copyNode.Title, copyNode.Icon, rawProps, copyNode.Sort, copyNode.CreatedAt, copyNode.UpdatedAt); err != nil {
			return err
		}
		if len(origTags) > 0 {
			if err := replaceNodeTagsTx(tx, copyNode.ID, origTags); err != nil {
				return err
			}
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
			if len(tbl.Records) > 0 {
				recStmt, err := tx.Prepare(`INSERT INTO bt_records(id, table_node_id, seq, data, sort, created_at, updated_at) VALUES(?,?,?,?,?,?,?)`)
				if err != nil {
					return err
				}
				defer recStmt.Close()
				for _, rec := range tbl.Records {
					data := recRemapper.Replace(string(rec.Data))
					if _, err := recStmt.Exec(recMap[rec.ID], copyNode.ID, rec.Seq, data, rec.Sort, t, t); err != nil {
						return err
					}
				}
			}
			if err := upsertDocFTS(tx, copyNode.ID, tokenizeForFTS(copyNode.Title), ""); err != nil {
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
	s.emitTreeChanged(copyNode.RepoID, s.clientID(r, ""))
	writeJSON(w, http.StatusCreated, copyNode)
}

func (s *Server) listPins(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	rows, err := s.roDB().Query(`SELECT n.id, n.repo_id, r.name, n.title, n.icon, n.type, n.updated_at, n.clipped,
  CASE WHEN `+repoReadableSQL("r")+` THEN 1 ELSE 0 END
FROM pins p
JOIN nodes n ON n.id = p.node_id
JOIN repos r ON r.id = n.repo_id
WHERE p.user_id = ? AND n.type IN ('doc', 'table') AND n.deleted_at IS NULL AND r.deleted_at IS NULL
  AND `+nodeReadableSQL("n", "r")+`
ORDER BY p.sort ASC, p.created_at DESC`, append([]any{cur.ID, cur.ID, cur.ID}, nodeReadableArgs(cur.ID)...)...)
	if err != nil {
		serverError(w, r, err)
		return
	}
	out := []RecentDoc{}
	var aliveIDs []string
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
		aliveIDs = append(aliveIDs, d.ID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	paths := s.nodeParentPathsForUser(s.roDB(), aliveIDs, cur.ID)
	tagsByID := loadNodeTagsBatch(s.roDB(), aliveIDs)
	for i := range out {
		out[i].Path = paths[out[i].ID]
		out[i].Tags = tagsByID[out[i].ID]
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) addPin(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	err := s.withTx(func(tx *sql.Tx) error {
		n, err := s.loadNode(tx, id)
		if err != nil || !nodeTypes[n.Type] {
			return errStatus(http.StatusNotFound, "节点不存在")
		}
		if _, err := s.requireNodeRead(tx, n.ID, cur.ID, "节点不存在"); err != nil {
			return err
		}
		var nextSort float64
		if err := tx.QueryRow(`SELECT COALESCE(MIN(sort), 1) - 1 FROM pins WHERE user_id = ?`, cur.ID).Scan(&nextSort); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO pins(user_id, node_id, sort, created_at) VALUES(?, ?, ?, ?)
ON CONFLICT(user_id, node_id) DO UPDATE SET sort = excluded.sort, created_at = excluded.created_at`, cur.ID, id, nextSort, now()); err != nil {
			return err
		}
		_, err = tx.Exec(`DELETE FROM pins WHERE user_id = ? AND node_id NOT IN (SELECT node_id FROM pins WHERE user_id = ? ORDER BY sort ASC, created_at DESC LIMIT 100)`,
			cur.ID, cur.ID)
		return err
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	ok(w)
}

func (s *Server) removePin(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	if _, err := s.db.Exec(`DELETE FROM pins WHERE user_id = ? AND node_id = ?`, cur.ID, r.PathValue("id")); err != nil {
		serverError(w, r, err)
		return
	}
	ok(w)
}

type TagCount struct {
	Tag   string `json:"tag"`
	Count int    `json:"count"`
}

func (s *Server) listTags(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	repoID := strings.TrimSpace(r.URL.Query().Get("repo_id"))
	q := `SELECT nt.tag, COUNT(*) AS cnt
FROM node_tags nt
JOIN nodes n ON n.id = nt.node_id
JOIN repos rp ON rp.id = n.repo_id
WHERE n.deleted_at IS NULL AND rp.deleted_at IS NULL AND ` + nodeReadableSQL("n", "rp")
	args := nodeReadableArgs(cur.ID)
	if repoID != "" {
		q += ` AND n.repo_id = ?`
		args = append(args, repoID)
	}
	q += ` GROUP BY nt.tag ORDER BY cnt DESC, nt.tag ASC`
	rows, err := s.roDB().Query(q, args...)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	out := []TagCount{}
	for rows.Next() {
		var tc TagCount
		if err := rows.Scan(&tc.Tag, &tc.Count); err != nil {
			serverError(w, r, err)
			return
		}
		out = append(out, tc)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tags": out})
}

// descendantIDs returns id plus all descendants (including already-deleted ones when onlyAlive=false).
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

func softDeleteNodeTx(tx *sql.Tx, id string) error {
	n, err := (&Server{}).loadNode(tx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return errStatus(http.StatusNotFound, "节点不存在")
	} else if err != nil {
		return err
	}
	ids, err := descendantIDs(tx, id, true)
	if err != nil {
		return err
	}
	t := now()
	// Batch soft-delete in chunks of 500; trg_nodes_fts_softdel automatically cleans docs_fts, records_fts & bt_record_dirty.
	for start := 0; start < len(ids); start += 500 {
		chunk := ids[start:min(len(ids), start+500)]
		ph := strings.TrimRight(strings.Repeat("?,", len(chunk)), ",")
		updArgs := make([]any, 0, 2+len(chunk))
		updArgs = append(updArgs, t, id)
		delArgs := make([]any, len(chunk))
		for i, x := range chunk {
			updArgs = append(updArgs, x)
			delArgs[i] = x
		}
		if _, err := tx.Exec(`UPDATE nodes SET deleted_at = ?, trash_root = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE id IN (`+ph+`)`, updArgs...); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM fts_pending WHERE node_id IN (`+ph+`)`, delArgs...); err != nil {
			return err
		}
	}
	return touchRepo(tx, n.RepoID, t)
}

func (s *Server) deleteNode(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	var repoID string
	err := s.withTx(func(tx *sql.Tx) error {
		n, err := s.loadNode(tx, id)
		if err != nil {
			return errStatus(http.StatusNotFound, "节点不存在")
		}
		if err := s.requireStructuralNodeEdit(tx, n, cur.ID, "节点不存在"); err != nil {
			return err
		}
		repoID = n.RepoID
		return softDeleteNodeTx(tx, id)
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.emitTreeChanged(repoID, s.clientID(r, ""))
	ok(w)
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
