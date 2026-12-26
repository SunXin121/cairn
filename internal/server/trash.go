package server

import (
	"cmp"
	"database/sql"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"
)

type TrashItem struct {
	Kind      string `json:"kind"` // repo | node
	ID        string `json:"id"`
	Type      string `json:"type"`
	Title     string `json:"title"`
	RepoID    string `json:"repo_id"`
	RepoName  string `json:"repo_name"`
	Path      string `json:"path,omitempty"`
	DeletedAt int64  `json:"deleted_at"`
}

func (s *Server) listTrashForUser(q querier, userID string) ([]TrashItem, error) {
	out := []TrashItem{}
	var nodeIDs []string
	err := scanRows(q, func(rows *sql.Rows) error {
		it := TrashItem{Kind: "repo", Type: "repo"}
		if err := rows.Scan(&it.ID, &it.Title, &it.DeletedAt); err != nil {
			return err
		}
		it.RepoID, it.RepoName = it.ID, it.Title
		out = append(out, it)
		return nil
	}, `SELECT id, name, deleted_at FROM repos WHERE deleted_at IS NOT NULL AND owner_id = ?`, userID)
	if err == nil {
		err = scanRows(q, func(rows *sql.Rows) error {
			it := TrashItem{Kind: "node"}
			if err := rows.Scan(&it.ID, &it.Type, &it.Title, &it.RepoID, &it.RepoName, &it.DeletedAt); err != nil {
				return err
			}
			out = append(out, it)
			nodeIDs = append(nodeIDs, it.ID)
			return nil
		}, `SELECT n.id, n.type, n.title, n.repo_id, r.name, n.deleted_at
FROM nodes n JOIN repos r ON r.id = n.repo_id
WHERE n.trash_root = 1 AND n.deleted_at IS NOT NULL AND r.deleted_at IS NULL
  AND `+repoEditableSQL("r"), userID, userID)
	}
	if err != nil {
		return nil, err
	}
	paths := nodeParentPaths(q, nodeIDs)
	for i := range out {
		if out[i].Kind == "node" {
			out[i].Path = paths[out[i].ID]
		}
	}
	slices.SortStableFunc(out, func(a, b TrashItem) int { return cmp.Compare(b.DeletedAt, a.DeletedAt) })
	return out, nil
}

func (s *Server) requireTrashAction(q querier, kind, id, userID string) (string, error) {
	switch kind {
	case "repo":
		var ownerID string
		err := q.QueryRow(`SELECT owner_id FROM repos WHERE id = ? AND deleted_at IS NOT NULL`, id).Scan(&ownerID)
		if errors.Is(err, sql.ErrNoRows) {
			return "", errStatus(http.StatusNotFound, "条目不存在")
		} else if err != nil {
			return "", err
		}
		if ownerID != userID {
			var memberCnt int
			_ = q.QueryRow(`SELECT COUNT(*) FROM repo_members WHERE repo_id = ? AND user_id = ?`, id, userID).Scan(&memberCnt)
			if memberCnt > 0 {
				return "", errStatus(http.StatusForbidden, "仅知识库所有者可执行此操作")
			}
			return "", errStatus(http.StatusNotFound, "条目不存在")
		}
		return id, nil

	case "node":
		var repoID string
		err := q.QueryRow(`SELECT n.repo_id FROM nodes n JOIN repos r ON r.id = n.repo_id
WHERE n.id = ? AND n.trash_root = 1 AND n.deleted_at IS NOT NULL AND r.deleted_at IS NULL`, id).Scan(&repoID)
		if errors.Is(err, sql.ErrNoRows) {
			return "", errStatus(http.StatusNotFound, "条目不存在")
		} else if err != nil {
			return "", err
		}
		if _, err := s.requireRepoEdit(q, repoID, userID, "条目不存在"); err != nil {
			return "", err
		}
		return repoID, nil

	default:
		return "", errStatus(http.StatusBadRequest, "未知类型")
	}
}

func (s *Server) listTrash(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	out, err := s.listTrashForUser(s.roDB(), cur.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) restoreTrash(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	kind, id := r.PathValue("kind"), r.PathValue("id")
	var repoID string
	err := s.withTx(func(tx *sql.Tx) error {
		var authErr error
		repoID, authErr = s.requireTrashAction(tx, kind, id, cur.ID)
		if authErr != nil {
			return authErr
		}
		switch kind {
		case "repo":
			_, err := tx.Exec(`UPDATE repos SET deleted_at = NULL WHERE id = ?`, id)
			return err
		case "node":
			return restoreNode(tx, id)
		default:
			return errStatus(http.StatusBadRequest, "未知类型")
		}
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.invalidateRepoCaches(repoID)
	s.emitTreeChanged(repoID, s.clientID(r, ""))
	ok(w)
}

// restoreNode revives a trashed node with the descendants deleted together with it.
func restoreNode(tx *sql.Tx, id string) error {
	var deletedAt int64
	var parentID *string
	if err := tx.QueryRow(`SELECT deleted_at, parent_id FROM nodes WHERE id = ? AND trash_root = 1`, id).Scan(&deletedAt, &parentID); err == sql.ErrNoRows {
		return errStatus(http.StatusNotFound, "条目不存在")
	} else if err != nil {
		return err
	}
	ids, err := descendantIDs(tx, id, false)
	if err != nil {
		return err
	}
	type revivedNode struct {
		id    string
		typ   string
		title string
	}
	var revived []revivedNode
	for start := 0; start < len(ids); start += 500 {
		chunk := ids[start:min(len(ids), start+500)]
		ph := strings.TrimRight(strings.Repeat("?,", len(chunk)), ",")
		args := make([]any, 0, 1+len(chunk))
		args = append(args, deletedAt)
		for _, cid := range chunk {
			args = append(args, cid)
		}
		rows, qerr := tx.Query(`UPDATE nodes SET deleted_at = NULL, trash_root = 0
WHERE deleted_at = ? AND id IN (`+ph+`) RETURNING id, type, title`, args...)
		if qerr != nil {
			return qerr
		}
		for rows.Next() {
			var rn revivedNode
			if serr := rows.Scan(&rn.id, &rn.typ, &rn.title); serr != nil {
				rows.Close()
				return serr
			}
			revived = append(revived, rn)
		}
		rows.Close()
		if rerr := rows.Err(); rerr != nil {
			return rerr
		}
	}

	t := now()
	for _, rn := range revived {
		switch rn.typ {
		case "doc", "record_doc":
			var md string
			_ = tx.QueryRow(`SELECT markdown FROM doc_contents WHERE node_id = ?`, rn.id).Scan(&md)
			if err := indexDoc(tx, rn.id, rn.title, md, t); err != nil {
				return err
			}
		case "table":
			if err := upsertDocFTS(tx, rn.id, tokenizeForFTS(rn.title), ""); err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT OR IGNORE INTO bt_record_dirty(table_node_id, record_id)
SELECT table_node_id, id FROM bt_records WHERE table_node_id = ?`, rn.id); err != nil {
				return err
			}
			if err := indexTableRecords(tx, rn.id); err != nil {
				return err
			}
		}
	}
	// if the original parent is gone, put it back at the root
	if parentID == nil {
		return nil
	}
	var alive int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM nodes WHERE id = ? AND deleted_at IS NULL`, *parentID).Scan(&alive); err != nil {
		return err
	}
	if alive == 0 {
		_, err = tx.Exec(`UPDATE nodes SET parent_id = NULL WHERE id = ?`, id)
	}
	return err
}

func (s *Server) purgeTrash(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	kind, id := r.PathValue("kind"), r.PathValue("id")
	var repoID string
	err := s.withTx(func(tx *sql.Tx) error {
		var authErr error
		if repoID, authErr = s.requireTrashAction(tx, kind, id, cur.ID); authErr != nil {
			return authErr
		}
		return purgeItem(tx, kind, id)
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.invalidateRepoCaches(repoID)
	ok(w)
}

func purgeItem(tx *sql.Tx, kind, id string) error {
	switch kind {
	case "repo":
		if _, err := tx.Exec(`DELETE FROM fts_pending WHERE node_id IN (SELECT id FROM nodes WHERE repo_id = ?)`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM shares WHERE (target_type = 'repo' AND target_id = ?)
  OR (target_type = 'node' AND target_id IN (SELECT id FROM nodes WHERE repo_id = ?))`, id, id); err != nil {
			return err
		}
		// Cascading delete on repos -> nodes -> bt_records fires trg_nodes_fts_del & trg_bt_rec_dirty_del automatically.
		_, err := tx.Exec(`DELETE FROM repos WHERE id = ? AND deleted_at IS NOT NULL`, id)
		return err
	case "node":
		ids, err := descendantIDs(tx, id, false)
		if err != nil {
			return err
		}
		for start := 0; start < len(ids); start += 500 {
			chunk := ids[start:min(len(ids), start+500)]
			ph := strings.TrimRight(strings.Repeat("?,", len(chunk)), ",")
			args := make([]any, len(chunk))
			for i, x := range chunk {
				args[i] = x
			}
			if _, err := tx.Exec(`DELETE FROM fts_pending WHERE node_id IN (`+ph+`)`, args...); err != nil {
				return err
			}
			if _, err := tx.Exec(`DELETE FROM shares WHERE target_type = 'node' AND target_id IN (`+ph+`)`, args...); err != nil {
				return err
			}
		}
		// Deleting root node cascades to descendants & bt_records, firing FTS delete triggers automatically.
		_, err = tx.Exec(`DELETE FROM nodes WHERE id = ?`, id)
		return err
	}
	return nil
}

// emptyTrash permanently deletes only the trash items owned or editable by currentUser.
func (s *Server) emptyTrash(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	var n int
	err := s.withTx(func(tx *sql.Tx) error {
		type item struct{ kind, id string }
		var items []item
		err := scanRows(tx, func(rows *sql.Rows) error {
			var it item
			if serr := rows.Scan(&it.kind, &it.id); serr != nil {
				return serr
			}
			items = append(items, it)
			return nil
		}, `SELECT 'repo', id FROM repos WHERE deleted_at IS NOT NULL AND owner_id = ?
UNION ALL
SELECT 'node', n.id FROM nodes n JOIN repos r ON r.id = n.repo_id
WHERE n.trash_root = 1 AND n.deleted_at IS NOT NULL AND r.deleted_at IS NULL
  AND `+repoEditableSQL("r"), cur.ID, cur.ID, cur.ID)
		if err != nil {
			return err
		}
		for _, it := range items {
			if err := purgeItem(tx, it.kind, it.id); err != nil {
				return err
			}
		}
		n = len(items)
		return nil
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.invalidateRepoCaches("")
	writeJSON(w, http.StatusOK, map[string]int{"purged": n})
}

func (s *Server) purgeExpiredTrash(age time.Duration) (int, error) {
	cutoff := time.Now().Add(-age).UnixMilli()
	var n int
	err := s.withTx(func(tx *sql.Tx) (err error) {
		if n, err = purgeTrashedBefore(tx, cutoff); err != nil {
			return err
		}
		// deleted records stay restorable through undo only briefly; their log goes with the trash
		return purgeDeletedRecordHistory(tx, cutoff)
	})
	if err == nil && n > 0 {
		s.invalidateRepoCaches("")
	}
	return n, err
}

// purgeTrashedBefore deletes the repos and trashed nodes deleted before cutoff (unix ms).
func purgeTrashedBefore(tx *sql.Tx, cutoff int64) (int, error) {
	type item struct{ kind, id string }
	var items []item
	err := scanRows(tx, func(rows *sql.Rows) error {
		var it item
		if err := rows.Scan(&it.kind, &it.id); err != nil {
			return err
		}
		items = append(items, it)
		return nil
	}, `SELECT 'repo', id FROM repos WHERE deleted_at < ? UNION ALL SELECT 'node', id FROM nodes WHERE trash_root = 1 AND deleted_at < ?`, cutoff, cutoff)
	if err != nil {
		return 0, err
	}
	for _, it := range items {
		if err := purgeItem(tx, it.kind, it.id); err != nil {
			return 0, err
		}
	}
	return len(items), nil
}
