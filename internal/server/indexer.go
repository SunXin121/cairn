package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strconv"
	"strings"
	"time"
)

// Full-text indexing of long documents is deferred. Short documents are indexed inside
// the save transaction; long ones are queued in fts_pending (surviving restarts) and
// indexed once they have been quiet for ftsQuietPeriod.

const (
	ftsInlineBytes  = 64 << 10
	ftsQuietPeriod  = 10 * time.Second
	tableIndexDelay = 3 * time.Second
)

// indexDoc records the links of a saved document and updates its search index, now or
// later depending on size.
func indexDoc(tx *sql.Tx, id, title, md string, t int64) error {
	if err := updateLinks(tx, id, md); err != nil {
		return err
	}
	if len(md) <= ftsInlineBytes {
		if _, err := tx.Exec(`DELETE FROM fts_pending WHERE node_id = ?`, id); err != nil {
			return err
		}
		return reindexDoc(tx, id, title, md)
	}
	_, err := tx.Exec(`INSERT INTO fts_pending(node_id, due_at) VALUES(?, ?) ON CONFLICT(node_id) DO UPDATE SET due_at = excluded.due_at`,
		id, t+ftsQuietPeriod.Milliseconds())
	return err
}

func reindexDoc(tx *sql.Tx, id, title, md string) error {
	var repoID string
	if err := tx.QueryRow(`SELECT repo_id FROM nodes WHERE id = ?`, id).Scan(&repoID); err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM docs_fts WHERE node_id = ?`, id); err != nil {
		return err
	}
	bodyRaw := searchableText(md)
	_, err := tx.Exec(`INSERT INTO docs_fts(node_id, repo_id, title_seg, body_seg, body_raw) VALUES(?,?,?,?,?)`,
		id, repoID, tokenizeForFTS(title), tokenizeForFTS(bodyRaw), bodyRaw)
	return err
}

func (s *Server) indexLoop() {
	defer close(s.indexDone)
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	for {
		s.indexPending(now())
		select {
		case <-s.stop:
			return
		case <-t.C:
		}
	}
}

// indexPending indexes the queued documents and tables whose quiet period ended before `at`.
func (s *Server) indexPending(at int64) {
	s.dbMu.RLock()
	defer s.dbMu.RUnlock()
	rows, err := s.roDB().Query(`SELECT node_id FROM fts_pending WHERE due_at <= ? ORDER BY due_at LIMIT 20`, at)
	if err != nil {
		log.Printf("search index: %v", err)
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			log.Printf("search index: %v", err)
			return
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		log.Printf("search index: %v", err)
		return
	}
	for _, id := range ids {
		if err := s.indexOne(id, at); err != nil {
			log.Printf("search index %s: %v", id, err)
		}
	}
}

func (s *Server) indexOne(id string, at int64) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// saved again since it was picked: leave it for later
	res, err := tx.Exec(`DELETE FROM fts_pending WHERE node_id = ? AND due_at <= ?`, id, at)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil
	}
	var typ, title, repoID string
	var deletedAt sql.NullInt64
	err = tx.QueryRow(`SELECT type, title, repo_id, deleted_at FROM nodes WHERE id = ?`, id).Scan(&typ, &title, &repoID, &deletedAt)
	if errors.Is(err, sql.ErrNoRows) || deletedAt.Valid {
		_, _ = tx.Exec(`DELETE FROM docs_fts WHERE node_id = ?`, id)
		_, _ = tx.Exec(`DELETE FROM records_fts WHERE table_id = ?`, id)
		return tx.Commit()
	} else if err != nil {
		return err
	}
	if typ == "table" {
		if _, err := tx.Exec(`DELETE FROM docs_fts WHERE node_id = ?`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(`INSERT INTO docs_fts(node_id, repo_id, title_seg, body_seg, body_raw) VALUES(?,?,?,'','')`,
			id, repoID, tokenizeForFTS(title)); err != nil {
			return err
		}
		if err := indexTableRecords(tx, id); err != nil {
			return err
		}
		return tx.Commit()
	}
	var md string
	err = tx.QueryRow(`SELECT markdown FROM doc_contents WHERE node_id = ?`, id).Scan(&md)
	if errors.Is(err, sql.ErrNoRows) {
		return tx.Commit()
	} else if err != nil {
		return err
	}
	if err := reindexDoc(tx, id, title, md); err != nil {
		return err
	}
	return tx.Commit()
}

// queueTableIndex schedules a table's records for incremental row-level full-text indexing.
func queueTableIndex(tx *sql.Tx, id string, t int64) error {
	_, err := tx.Exec(`INSERT INTO fts_pending(node_id, due_at) VALUES(?, ?) ON CONFLICT(node_id) DO UPDATE SET due_at = excluded.due_at`,
		id, t+tableIndexDelay.Milliseconds())
	return err
}

type indexableField struct {
	id        string
	typ       string
	isPrimary bool
	choices   map[string]string // select / multiselect: choice id → name
}

func loadIndexableFields(q querier, tableID string) ([]indexableField, error) {
	rows, err := q.Query(`SELECT id, type, options FROM bt_fields WHERE table_node_id = ? ORDER BY sort, rowid`, tableID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var fields []indexableField
	idx := 0
	for rows.Next() {
		var fid, typ, opts string
		if err := rows.Scan(&fid, &typ, &opts); err != nil {
			return nil, err
		}
		isPrimary := idx == 0
		idx++
		switch typ {
		case "text", "longtext", "url", "phone", "email", "date", "number", "rating", "progress", "attachment":
			fields = append(fields, indexableField{id: fid, typ: typ, isPrimary: isPrimary})
		case "select", "multiselect":
			var o struct {
				Choices []struct{ ID, Name string } `json:"choices"`
			}
			_ = json.Unmarshal([]byte(opts), &o)
			f := indexableField{id: fid, typ: typ, isPrimary: isPrimary, choices: map[string]string{}}
			for _, c := range o.Choices {
				f.choices[c.ID] = c.Name
			}
			fields = append(fields, f)
		default:
			if isPrimary {
				fields = append(fields, indexableField{id: fid, typ: typ, isPrimary: true})
			}
		}
	}
	return fields, rows.Err()
}

func formatRecordSearchValues(fields []indexableField, seq int64, raw string) (titleRaw, lineRaw string) {
	var data map[string]any
	if json.Unmarshal([]byte(raw), &data) != nil {
		return fmt.Sprintf("#%d", seq), ""
	}
	var line strings.Builder
	wrote := false
	put := func(s string, isPrimary bool) {
		s = strings.TrimSpace(s)
		if s == "" {
			return
		}
		if isPrimary && titleRaw == "" {
			titleRaw = s
		}
		if wrote {
			line.WriteString(" · ")
		}
		line.WriteString(s)
		wrote = true
	}
	for _, f := range fields {
		if f.typ == "autonumber" && f.isPrimary {
			put(strconv.FormatInt(seq, 10), true)
			continue
		}
		switch v := data[f.id].(type) {
		case string:
			if f.choices != nil {
				put(f.choices[v], f.isPrimary)
			} else {
				put(v, f.isPrimary)
			}
		case float64:
			if f.typ == "progress" {
				put(strconv.FormatFloat(v*100, 'f', -1, 64)+"%", f.isPrimary)
			} else {
				put(strconv.FormatFloat(v, 'f', -1, 64), f.isPrimary)
			}
		case []any:
			var parts []string
			for _, x := range v {
				switch item := x.(type) {
				case string:
					if f.choices != nil {
						if name := strings.TrimSpace(f.choices[item]); name != "" {
							parts = append(parts, name)
						}
					}
				case map[string]any:
					if f.typ == "attachment" {
						if name, _ := item["name"].(string); strings.TrimSpace(name) != "" {
							parts = append(parts, strings.TrimSpace(name))
						}
					}
				}
			}
			if len(parts) > 0 {
				put(strings.Join(parts, ", "), f.isPrimary)
			}
		}
	}
	if titleRaw == "" {
		titleRaw = fmt.Sprintf("#%d", seq)
	}
	return titleRaw, line.String()
}

// indexTableRecords incrementally updates records_fts only for rows marked dirty in bt_record_search.
func indexTableRecords(tx *sql.Tx, tableID string) error {
	var repoID string
	if err := tx.QueryRow(`SELECT repo_id FROM nodes WHERE id = ?`, tableID).Scan(&repoID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		return err
	}
	if _, err := tx.Exec(`DELETE FROM records_fts WHERE table_id = ? AND record_id NOT IN (SELECT id FROM bt_records WHERE table_node_id = ?)`, tableID, tableID); err != nil {
		return err
	}
	fields, err := loadIndexableFields(tx, tableID)
	if err != nil {
		return err
	}

	dirtyRows, err := tx.Query(`SELECT s.record_id, s.seq, r.data
FROM bt_record_search s
JOIN bt_records r ON r.table_node_id = s.table_node_id AND r.id = s.record_id
WHERE s.table_node_id = ? AND s.dirty = 1`, tableID)
	if err != nil {
		return err
	}
	type dirtyUpdate struct {
		recID    string
		titleRaw string
		lineRaw  string
	}
	var updates []dirtyUpdate
	for dirtyRows.Next() {
		var recID, raw string
		var seq int64
		if err := dirtyRows.Scan(&recID, &seq, &raw); err != nil {
			dirtyRows.Close()
			return err
		}
		titleRaw, lineRaw := formatRecordSearchValues(fields, seq, raw)
		updates = append(updates, dirtyUpdate{recID: recID, titleRaw: titleRaw, lineRaw: lineRaw})
	}
	dirtyRows.Close()
	if err := dirtyRows.Err(); err != nil {
		return err
	}

	for _, u := range updates {
		if _, err := tx.Exec(`UPDATE bt_record_search SET line = ?, dirty = 0 WHERE table_node_id = ? AND record_id = ?`,
			u.lineRaw, tableID, u.recID); err != nil {
			return err
		}
		if _, err := tx.Exec(`DELETE FROM records_fts WHERE table_id = ? AND record_id = ?`, tableID, u.recID); err != nil {
			return err
		}
		if u.lineRaw != "" {
			if _, err := tx.Exec(`INSERT INTO records_fts(record_id, table_id, repo_id, title_seg, body_seg, title_raw, line_raw)
VALUES(?,?,?,?,?,?,?)`,
				u.recID, tableID, repoID, tokenizeForFTS(u.titleRaw), tokenizeForFTS(u.lineRaw), u.titleRaw, u.lineRaw); err != nil {
				return err
			}
		}
	}
	return nil
}

// backfillTableIndex queues every existing table once on startup if not yet indexed.
func (s *Server) backfillTableIndex() error {
	if _, done := s.getSetting("tables_indexed"); done {
		return nil
	}
	if _, err := s.db.Exec(`INSERT INTO fts_pending(node_id, due_at) SELECT id, 0 FROM nodes WHERE type = 'table' ON CONFLICT(node_id) DO NOTHING`); err != nil {
		return err
	}
	return s.setSetting("tables_indexed", "1")
}
