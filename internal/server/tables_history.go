package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"sort"
	"strconv"
	"sync/atomic"
)

// 记录修改历史. Every record change made through the ops endpoint is logged with the old
// and new value of each touched field. Quick successive edits of the same fields are
// merged into one entry, so typing, fixing a typo or undoing does not flood the log.

const (
	historyMergeWindow = 60_000 // ms
	historyPageSize    = 50
)

type historyChange struct {
	Field string `json:"field"`
	// name and type of the field at the time, for fields deleted or retyped since
	Name string          `json:"name"`
	Type string          `json:"type"`
	Old  json.RawMessage `json:"old,omitempty"`
	New  json.RawMessage `json:"new,omitempty"`
}

type historyEntry struct {
	ID        int64           `json:"id"`
	Actor     string          `json:"actor"`
	Action    string          `json:"action"` // create | update | delete | restore
	Changes   []historyChange `json:"changes"`
	CreatedAt int64           `json:"created_at"`
	UpdatedAt int64           `json:"updated_at"`
}

type fieldMeta struct {
	name, typ string
	order     int
}

// historyWriter logs the record ops of one request; it lives inside the ops transaction.
type historyWriter struct {
	tx           *sql.Tx
	batch        *opBatchState
	tableID      string
	t            int64
	actor        string
	fields       map[string]fieldMeta // nil: (re)load on next use
	insertedRecs map[string]bool      // records that received new history rows in this tx
}

func (h *historyWriter) effectiveActor() string {
	if h.actor != "" {
		return h.actor
	}
	return "admin"
}

func (h *historyWriter) invalidateFields() { h.fields = nil }

func (h *historyWriter) field(id string) (fieldMeta, bool, error) {
	if h.fields == nil {
		rows, err := h.tx.Query(`SELECT id, name, type FROM bt_fields WHERE table_node_id = ? ORDER BY sort, rowid`, h.tableID)
		if err != nil {
			return fieldMeta{}, false, err
		}
		defer rows.Close()
		h.fields = map[string]fieldMeta{}
		for i := 0; rows.Next(); i++ {
			var fid string
			var m fieldMeta
			if err := rows.Scan(&fid, &m.name, &m.typ); err != nil {
				return fieldMeta{}, false, err
			}
			m.order = i
			h.fields[fid] = m
		}
		if err := rows.Err(); err != nil {
			return fieldMeta{}, false, err
		}
	}
	m, ok := h.fields[id]
	return m, ok, nil
}

// recordData returns the stored values of a record, or ok=false if it does not exist.
func (h *historyWriter) recordData(id string) (map[string]json.RawMessage, bool, error) {
	var raw string
	q := `SELECT data FROM bt_records WHERE id = ? AND table_node_id = ?`
	var err error
	if h.batch != nil {
		if st, serr := h.batch.stmt(q); serr == nil {
			err = st.QueryRow(id, h.tableID).Scan(&raw)
		} else {
			err = serr
		}
	} else {
		err = h.tx.QueryRow(q, id, h.tableID).Scan(&raw)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	} else if err != nil {
		return nil, false, err
	}
	data := map[string]json.RawMessage{}
	json.Unmarshal([]byte(raw), &data)
	return data, true, nil
}

// normValue maps "no value" (missing, null) to nil.
func normValue(v json.RawMessage) json.RawMessage {
	if len(v) == 0 || string(v) == "null" {
		return nil
	}
	return v
}

func sameJSON(a, b json.RawMessage) bool {
	a, b = normValue(a), normValue(b)
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	if bytes.Equal(bytes.TrimSpace(a), bytes.TrimSpace(b)) {
		return true
	}
	var x, y any
	if json.Unmarshal(a, &x) != nil || json.Unmarshal(b, &y) != nil {
		return string(a) == string(b)
	}
	return reflect.DeepEqual(x, y)
}

// diff builds the changes between old values and new ones (only keys present in next),
// ordered like the table's fields. Unknown fields are skipped.
func (h *historyWriter) diff(old, next map[string]json.RawMessage) ([]historyChange, error) {
	type item struct {
		c     historyChange
		order int
	}
	var items []item
	for k, v := range next {
		if sameJSON(old[k], v) {
			continue
		}
		m, ok, err := h.field(k)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		items = append(items, item{historyChange{Field: k, Name: m.name, Type: m.typ, Old: normValue(old[k]), New: normValue(v)}, m.order})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].order < items[j].order })
	out := make([]historyChange, len(items))
	for i, it := range items {
		out[i] = it.c
	}
	return out, nil
}

func (h *historyWriter) insert(recordID, action string, changes []historyChange) error {
	if changes == nil {
		changes = []historyChange{}
	}
	raw, _ := json.Marshal(changes)
	q := `INSERT INTO bt_record_history(table_node_id, record_id, actor, action, changes, created_at, updated_at) VALUES(?,?,?,?,?,?,?)`
	var err error
	if h.batch != nil {
		_, err = h.batch.exec(q, h.tableID, recordID, h.effectiveActor(), action, string(raw), h.t, h.t)
	} else {
		_, err = h.tx.Exec(q, h.tableID, recordID, h.effectiveActor(), action, string(raw), h.t, h.t)
	}
	if err == nil {
		if h.insertedRecs == nil {
			h.insertedRecs = map[string]bool{}
		}
		h.insertedRecs[recordID] = true
	}
	return err
}

// capTouchedHistory enforces maxLiveRecordHistory incrementally on only the (table_node_id, record_id)
// pairs touched in this transaction using the composite index bt_record_history_table_rec(table_node_id, record_id, id).
func (h *historyWriter) capTouchedHistory() error {
	if len(h.insertedRecs) == 0 {
		return nil
	}
	capQ := `DELETE FROM bt_record_history
WHERE table_node_id = ? AND record_id = ?
  AND id <= COALESCE((
    SELECT id FROM bt_record_history
    WHERE table_node_id = ? AND record_id = ?
    ORDER BY id DESC LIMIT 1 OFFSET ?
  ), -1)`
	for recID := range h.insertedRecs {
		var err error
		if h.batch != nil {
			_, err = h.batch.exec(capQ, h.tableID, recID, h.tableID, recID, maxLiveRecordHistory)
		} else {
			_, err = h.tx.Exec(capQ, h.tableID, recID, h.tableID, recID, maxLiveRecordHistory)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// updateChanges returns what a merge patch would change in a record; ok=false if the
// record does not exist.
func (h *historyWriter) updateChanges(recordID string, patch json.RawMessage) ([]historyChange, bool, error) {
	old, ok, err := h.recordData(recordID)
	if err != nil || !ok {
		return nil, ok, err
	}
	next := map[string]json.RawMessage{}
	if err := json.Unmarshal(patch, &next); err != nil {
		return nil, true, opError{"记录格式错误"}
	}
	changes, err := h.diff(old, next)
	return changes, true, err
}

func (h *historyWriter) logUpdate(recordID string, changes []historyChange) error {
	if len(changes) == 0 {
		return nil
	}
	// merge into the previous entry when it touched the same fields moments ago
	var (
		lastID     int64
		lastActor  string
		lastAction string
		lastRaw    string
		lastAt     int64
	)
	qLast := `SELECT id, actor, action, changes, updated_at FROM bt_record_history WHERE record_id = ? AND table_node_id = ? ORDER BY id DESC LIMIT 1`
	var err error
	if h.batch != nil {
		if st, serr := h.batch.stmt(qLast); serr == nil {
			err = st.QueryRow(recordID, h.tableID).Scan(&lastID, &lastActor, &lastAction, &lastRaw, &lastAt)
		} else {
			err = serr
		}
	} else {
		err = h.tx.QueryRow(qLast, recordID, h.tableID).Scan(&lastID, &lastActor, &lastAction, &lastRaw, &lastAt)
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err == nil && lastAction == "update" && lastActor == h.effectiveActor() && h.t-lastAt <= historyMergeWindow {
		var prev []historyChange
		json.Unmarshal([]byte(lastRaw), &prev)
		if sameFields(prev, changes) {
			oldOf := map[string]json.RawMessage{}
			for _, c := range prev {
				oldOf[c.Field] = c.Old
			}
			merged := changes[:0]
			for _, c := range changes {
				c.Old = oldOf[c.Field]
				if !sameJSON(c.Old, c.New) {
					merged = append(merged, c)
				}
			}
			if len(merged) == 0 {
				// the edits cancel out (e.g. undo): forget them
				_, err = h.tx.Exec(`DELETE FROM bt_record_history WHERE id = ?`, lastID)
				return err
			}
			raw, _ := json.Marshal(merged)
			_, err = h.tx.Exec(`UPDATE bt_record_history SET changes = ?, updated_at = ? WHERE id = ?`, string(raw), h.t, lastID)
			return err
		}
	}
	return h.insert(recordID, "update", changes)
}

func sameFields(a, b []historyChange) bool {
	if len(a) != len(b) {
		return false
	}
	set := map[string]bool{}
	for _, c := range a {
		set[c.Field] = true
	}
	for _, c := range b {
		if !set[c.Field] {
			return false
		}
	}
	return true
}

// logCreate records a new record with its initial values; re-creating a record that has
// history (undoing a delete) is logged as a restore.
func (h *historyWriter) logCreate(recordID string, data string) error {
	return h.logCreateParsed(recordID, data, nil)
}

func (h *historyWriter) logCreateParsed(recordID string, data string, parsedOut *map[string]json.RawMessage) error {
	var one int
	q := `SELECT 1 FROM bt_record_history WHERE record_id = ? AND table_node_id = ? LIMIT 1`
	var err error
	if h.batch != nil {
		if st, serr := h.batch.stmt(q); serr == nil {
			err = st.QueryRow(recordID, h.tableID).Scan(&one)
		} else {
			err = serr
		}
	} else {
		err = h.tx.QueryRow(q, recordID, h.tableID).Scan(&one)
	}
	if err == nil {
		return h.insert(recordID, "restore", nil)
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	next := map[string]json.RawMessage{}
	json.Unmarshal([]byte(data), &next)
	if parsedOut != nil {
		*parsedOut = next
	}
	changes, err := h.diff(nil, next)
	if err != nil {
		return err
	}
	return h.insert(recordID, "create", changes)
}

func (h *historyWriter) logDelete(recordID string) error {
	return h.insert(recordID, "delete", nil)
}

// recordHistory lists a record's change log, newest first, a page at a time.
func (s *Server) recordHistory(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	tableID, recordID := r.PathValue("id"), r.PathValue("rid")
	n, err := s.loadNode(s.roDB(), tableID)
	if err != nil || n.Type != "table" || !s.nodeRoleAlive(s.roDB(), n.ID, cur.ID).CanRead() {
		httpError(w, http.StatusNotFound, "表格不存在")
		return
	}
	q := `SELECT id, actor, action, changes, created_at, updated_at FROM bt_record_history WHERE table_node_id = ? AND record_id = ?`
	args := []any{tableID, recordID}
	if before, _ := strconv.ParseInt(r.URL.Query().Get("before"), 10, 64); before > 0 {
		q += ` AND id < ?`
		args = append(args, before)
	}
	q += ` ORDER BY id DESC LIMIT ?`
	args = append(args, historyPageSize+1)
	rows, err := s.roDB().Query(q, args...)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	out := []historyEntry{}
	for rows.Next() {
		var e historyEntry
		var raw string
		if err := rows.Scan(&e.ID, &e.Actor, &e.Action, &raw, &e.CreatedAt, &e.UpdatedAt); err != nil {
			serverError(w, r, err)
			return
		}
		e.Changes = []historyChange{}
		json.Unmarshal([]byte(raw), &e.Changes)
		out = append(out, e)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	more := len(out) > historyPageSize
	if more {
		out = out[:historyPageSize]
	}
	writeJSON(w, http.StatusOK, map[string]any{"entries": out, "more": more})
}

const maxLiveRecordHistory = 200

var lastOrphanHistoryPruneMs atomic.Int64

// maybePruneOrphanRecordHistory ensures deleted-record history is bounded even when TrashDays == 0.
func (s *Server) maybePruneOrphanRecordHistory(nowMs int64) {
	if s == nil || s.db == nil || s.cfg.TrashDays > 0 {
		return
	}
	const pruneIntervalMs = 6 * 3600 * 1000
	const defaultOrphanRetentionMs = 30 * 24 * 3600 * 1000
	prev := lastOrphanHistoryPruneMs.Load()
	if nowMs-prev < pruneIntervalMs || !lastOrphanHistoryPruneMs.CompareAndSwap(prev, nowMs) {
		return
	}
	_ = s.withTx(func(tx *sql.Tx) error {
		return purgeDeletedRecordHistory(tx, nowMs-defaultOrphanRetentionMs)
	})
}

// purgeDeletedRecordHistory drops the log of records deleted before cutoff (ms) and caps
// any over-limit records via the covering index bt_record_history_table_rec without full-table window scans.
func purgeDeletedRecordHistory(tx *sql.Tx, cutoff int64) error {
	if _, err := tx.Exec(`DELETE FROM bt_record_history
WHERE NOT EXISTS (SELECT 1 FROM bt_records r WHERE r.id = bt_record_history.record_id)
  AND NOT EXISTS (
    SELECT 1 FROM bt_record_history h2
    WHERE h2.record_id = bt_record_history.record_id AND h2.updated_at >= ?
  )`, cutoff); err != nil {
		return err
	}
	rows, err := tx.Query(`SELECT table_node_id, record_id
FROM bt_record_history
GROUP BY table_node_id, record_id
HAVING COUNT(*) > ?`, maxLiveRecordHistory)
	if err != nil {
		return err
	}
	type pair struct{ tbl, rec string }
	var over []pair
	for rows.Next() {
		var p pair
		if err := rows.Scan(&p.tbl, &p.rec); err != nil {
			rows.Close()
			return err
		}
		over = append(over, p)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, p := range over {
		if _, err := tx.Exec(`DELETE FROM bt_record_history
WHERE table_node_id = ? AND record_id = ?
  AND id <= COALESCE((
    SELECT id FROM bt_record_history
    WHERE table_node_id = ? AND record_id = ?
    ORDER BY id DESC LIMIT 1 OFFSET ?
  ), -1)`, p.tbl, p.rec, p.tbl, p.rec, maxLiveRecordHistory); err != nil {
			return err
		}
	}
	return nil
}
