package server

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"log"
	"strconv"
	"unicode/utf8"
)

// Document history uses reverse binary varint byte-deltas + raw-deflate compressed keyframes:
//   - The newest stored version (HEAD) is always delta = 0 (deflate-compressed full text), so
//     addVersion inside saveDoc performs 0 delta replays and viewing the latest version performs
//     0 delta replays.
//   - Each older version (delta = 1) stores a compact reverse binary byte-offset delta that
//     reconstructs that version directly from the version immediately after it (v_{k+1} -> v_k).
//   - Every versionKeyframeEvery-th historical version remains a compressed keyframe (delta = 0),
//     bounding cold historical reads while pruning oldest versions > maxVersions in 1 SQL DELETE
//     with zero delta replay or row materialisation.

const (
	versionKeyframeEvery = 100
	versionDeltaMaxRatio = 0.75
)

func contentHash(md string) string {
	h := sha256.Sum256([]byte(md))
	return hex.EncodeToString(h[:16])
}

func syncVersionAttachmentRefsTx(tx *sql.Tx, vid int64, plainMD string) error {
	return syncSourceAttachmentRefsTx(tx, "ver", strconv.FormatInt(vid, 10), plainMD)
}

// versionText rebuilds the full markdown of version id.
func versionText(q querier, id int64) (string, error) {
	var nodeID, targetData string
	var targetDelta bool
	if err := q.QueryRow(`SELECT node_id, delta, markdown FROM doc_versions WHERE id = ?`, id).
		Scan(&nodeID, &targetDelta, &targetData); err != nil {
		return "", err
	}
	// Fast path: latest version or checkpoint keyframe needs zero extra SQL queries and zero delta replays.
	if !targetDelta {
		return decodeVersionFull(targetData)
	}

	// Reverse-delta layout: find the nearest keyframe (delta = 0) at or above id, then walk descending.
	var key int64
	if err := q.QueryRow(`SELECT COALESCE(MIN(id), 0) FROM doc_versions WHERE node_id = ? AND id >= ? AND delta = 0`, nodeID, id).Scan(&key); err != nil {
		return "", err
	}
	if key > 0 {
		rows, err := q.Query(`SELECT delta, markdown FROM doc_versions WHERE node_id = ? AND id <= ? AND id >= ? ORDER BY id DESC`, nodeID, key, id)
		if err != nil {
			return "", err
		}
		defer rows.Close()
		var text string
		for first := true; rows.Next(); first = false {
			var isDelta bool
			var data string
			if err := rows.Scan(&isDelta, &data); err != nil {
				return "", err
			}
			if first || !isDelta {
				if text, err = decodeVersionFull(data); err != nil {
					return "", err
				}
				continue
			}
			if text, err = applyBinaryDelta(text, data); err != nil {
				return "", err
			}
		}
		return text, rows.Err()
	}

	// Fallback for uncompacted legacy forward-delta rows (keyframe below id, walking ascending).
	if err := q.QueryRow(`SELECT COALESCE(MAX(id), 0) FROM doc_versions WHERE node_id = ? AND id <= ? AND delta = 0`, nodeID, id).Scan(&key); err != nil {
		return "", err
	}
	if key == 0 {
		return "", errBadDelta
	}
	rows, err := q.Query(`SELECT delta, markdown FROM doc_versions WHERE node_id = ? AND id >= ? AND id <= ? ORDER BY id ASC`, nodeID, key, id)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var text string
	for first := true; rows.Next(); first = false {
		var isDelta bool
		var data string
		if err := rows.Scan(&isDelta, &data); err != nil {
			return "", err
		}
		if first || !isDelta {
			if text, err = decodeVersionFull(data); err != nil {
				return "", err
			}
			continue
		}
		if text, err = applyBinaryDelta(text, data); err != nil {
			return "", err
		}
	}
	return text, rows.Err()
}

// latestVersion returns id, time and content hash of a document's newest version
// (sql.ErrNoRows when it has none). The hash is empty for versions stored before hashes.
func latestVersion(q querier, nodeID string) (id, at int64, hash string, err error) {
	err = q.QueryRow(`SELECT id, created_at, hash FROM doc_versions WHERE node_id = ? ORDER BY id DESC LIMIT 1`, nodeID).Scan(&id, &at, &hash)
	return
}

// sameAsLatest reports whether md equals the newest stored version of the document.
func sameAsLatest(tx *sql.Tx, nodeID, md string) (bool, error) {
	id, _, hash, err := latestVersion(tx, nodeID)
	if errors.Is(err, sql.ErrNoRows) {
		return md == "", nil
	} else if err != nil {
		return false, err
	}
	if hash != "" {
		return hash == contentHash(md), nil
	}
	prev, err := versionText(tx, id)
	return err == nil && prev == md, err
}

// addVersion stores md as the newest compressed keyframe (delta = 0), converts the previous
// newest keyframe into a reverse binary byte-delta (md -> prev) with zero delta replays, and
// prunes versions beyond maxVersions in a single DELETE.
func addVersion(tx *sql.Tx, nodeID, title, md string, t int64) error {
	var prevID int64
	var prevDelta bool
	var prevStored string
	prevErr := tx.QueryRow(`SELECT id, delta, markdown FROM doc_versions WHERE node_id = ? ORDER BY id DESC LIMIT 1`, nodeID).
		Scan(&prevID, &prevDelta, &prevStored)
	if prevErr != nil && !errors.Is(prevErr, sql.ErrNoRows) {
		return prevErr
	}

	encodedHead := encodeVersionFull(md)
	res, err := tx.Exec(`INSERT INTO doc_versions(node_id, title, markdown, created_at, delta, size, hash) VALUES(?,?,?,?,0,?,?)`,
		nodeID, title, encodedHead, t, utf8.RuneCountInString(md), contentHash(md))
	if err != nil {
		return err
	}
	newID, _ := res.LastInsertId()
	if newID > 0 {
		if err := syncVersionAttachmentRefsTx(tx, newID, md); err != nil {
			return err
		}
	}

	if prevErr == nil && !prevDelta {
		// Count consecutive reverse deltas immediately below prevID since the previous checkpoint.
		var chain int
		if err := tx.QueryRow(`SELECT COUNT(*) FROM doc_versions
WHERE node_id = ? AND id < ? AND id > COALESCE((SELECT MAX(id) FROM doc_versions WHERE node_id = ? AND id < ? AND delta = 0), 0)`,
			nodeID, prevID, nodeID, prevID).Scan(&chain); err != nil {
			return err
		}
		if chain < versionKeyframeEvery-1 {
			if prevPlain, derr := decodeVersionFull(prevStored); derr == nil {
				revDelta := makeBinaryDelta(md, prevPlain)
				limit := max(int(float64(len(prevPlain))*versionDeltaMaxRatio), 64)
				if len(revDelta) < len(prevStored) && len(revDelta) <= limit {
					if _, err := tx.Exec(`UPDATE doc_versions SET markdown = ?, delta = 1 WHERE id = ?`, revDelta, prevID); err != nil {
						return err
					}
					if err := syncVersionAttachmentRefsTx(tx, prevID, prevPlain); err != nil {
						return err
					}
				}
			}
		}
	}

	return pruneVersions(tx, nodeID)
}

func pruneVersions(tx *sql.Tx, nodeID string) error {
	var cut int64
	err := tx.QueryRow(`SELECT id FROM doc_versions WHERE node_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?`, nodeID, maxVersions-1).Scan(&cut)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	} else if err != nil {
		return err
	}
	// With reverse deltas, cut and all newer versions depend only on rows >= cut (never < cut).
	_, err = tx.Exec(`DELETE FROM doc_versions WHERE node_id = ? AND id < ?`, nodeID, cut)
	return err
}

// compactVersions converts uncompacted full-copy or forward-delta history into reverse
// binary deltas + deflate-compressed keyframes.
func (s *Server) compactVersions() {
	s.dbMu.RLock()
	if v, _ := s.getSetting("versions_compacted_v2"); v == "1" {
		s.dbMu.RUnlock()
		return
	}
	rows, err := s.roDB().Query(`SELECT DISTINCT node_id FROM doc_versions`)
	if err != nil {
		s.dbMu.RUnlock()
		log.Printf("compact versions: %v", err)
		return
	}
	var nodes []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			s.dbMu.RUnlock()
			log.Printf("compact versions: %v", err)
			return
		}
		nodes = append(nodes, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		s.dbMu.RUnlock()
		log.Printf("compact versions: %v", err)
		return
	}
	s.dbMu.RUnlock()
	var saved int64
	for _, n := range nodes {
		select {
		case <-s.stop:
			return
		default:
		}
		s.dbMu.RLock()
		x, err := s.compactNodeVersions(n)
		s.dbMu.RUnlock()
		if err != nil {
			log.Printf("compact versions of %s: %v", n, err)
			return
		}
		saved += x
	}
	s.dbMu.RLock()
	_ = s.setSetting("versions_compacted", "1")
	err = s.setSetting("versions_compacted_v2", "1")
	s.dbMu.RUnlock()
	if err != nil {
		log.Printf("compact versions: %v", err)
	}
	if saved > 0 {
		log.Printf("history: stored %d MB less by keeping versions as reverse binary deltas", saved>>20)
	}
}

func (s *Server) compactNodeVersions(nodeID string) (saved int64, err error) {
	rows, err := s.roDB().Query(`SELECT id FROM doc_versions WHERE node_id = ? ORDER BY id ASC`, nodeID)
	if err != nil {
		return 0, err
	}
	var ids []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return 0, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if rerr := rows.Err(); rerr != nil || len(ids) == 0 {
		return 0, rerr
	}

	// Reconstruct all extant version plaintexts once on roDB before writing reverse deltas in batches.
	type verEntry struct {
		id     int64
		oldLen int
		plain  string
	}
	entries := make([]verEntry, 0, len(ids))
	for _, id := range ids {
		var raw string
		if qerr := s.roDB().QueryRow(`SELECT markdown FROM doc_versions WHERE id = ?`, id).Scan(&raw); errors.Is(qerr, sql.ErrNoRows) {
			continue
		} else if qerr != nil {
			return 0, qerr
		}
		plain, verr := versionText(s.roDB(), id)
		if verr != nil {
			return 0, verr
		}
		entries = append(entries, verEntry{id: id, oldLen: len(raw), plain: plain})
	}
	if len(entries) == 0 {
		return 0, nil
	}

	// Assign reverse binary deltas walking backward from newest (len(entries)-1) to oldest (0).
	type encodedVer struct {
		id      int64
		isDelta bool
		payload string
		plain   string
		oldLen  int
	}
	encoded := make([]encodedVer, len(entries))
	chain := 0
	for i := len(entries) - 1; i >= 0; i-- {
		e := entries[i]
		if i == len(entries)-1 || chain >= versionKeyframeEvery-1 {
			comp := encodeVersionFull(e.plain)
			encoded[i] = encodedVer{id: e.id, isDelta: false, payload: comp, plain: e.plain, oldLen: e.oldLen}
			chain = 0
			continue
		}
		newerPlain := entries[i+1].plain
		revDelta := makeBinaryDelta(newerPlain, e.plain)
		compFull := encodeVersionFull(e.plain)
		if len(revDelta) < len(compFull) {
			encoded[i] = encodedVer{id: e.id, isDelta: true, payload: revDelta, plain: e.plain, oldLen: e.oldLen}
			chain++
		} else {
			encoded[i] = encodedVer{id: e.id, isDelta: false, payload: compFull, plain: e.plain, oldLen: e.oldLen}
			chain = 0
		}
	}

	// Commit from newest to oldest so every reverse-delta base exists at commit boundaries.
	for end := len(encoded); end > 0; end -= 20 {
		start := max(0, end-20)
		tx, terr := s.db.Begin()
		if terr != nil {
			return saved, terr
		}
		stmt, perr := tx.Prepare(`UPDATE doc_versions SET markdown = ?, delta = ?, hash = ?, size = ? WHERE id = ?`)
		if perr != nil {
			tx.Rollback()
			return saved, perr
		}
		for i := end - 1; i >= start; i-- {
			ev := encoded[i]
			if ev.isDelta && i+1 < len(encoded) {
				var baseExists int
				_ = tx.QueryRow(`SELECT COUNT(*) FROM doc_versions WHERE id = ?`, encoded[i+1].id).Scan(&baseExists)
				if baseExists == 0 {
					ev.isDelta = false
					ev.payload = encodeVersionFull(ev.plain)
				}
			}
			res, uerr := stmt.Exec(ev.payload, ev.isDelta, contentHash(ev.plain), utf8.RuneCountInString(ev.plain), ev.id)
			if uerr != nil {
				stmt.Close()
				tx.Rollback()
				return saved, uerr
			}
			if n, _ := res.RowsAffected(); n > 0 {
				if diff := ev.oldLen - len(ev.payload); diff > 0 {
					saved += int64(diff)
				}
				if serr := syncVersionAttachmentRefsTx(tx, ev.id, ev.plain); serr != nil {
					stmt.Close()
					tx.Rollback()
					return saved, serr
				}
			}
		}
		stmt.Close()
		if cerr := tx.Commit(); cerr != nil {
			return saved, cerr
		}
	}
	return saved, nil
}
