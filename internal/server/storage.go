package server

import (
	"database/sql"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Attachments are referenced from markdown either by URL (/files/<id>/name) or, for
// drawing blocks, by bare id inside the block JSON ({"scene":"<id>","svg":"<id>"}).
var (
	reAttURL     = regexp.MustCompile(`/files/([0-9a-z]{20})`)
	reDrawingRef = regexp.MustCompile(`"(?:scene|svg)"\s*:\s*"([0-9a-z]{20})"`)
)

// Freshly uploaded files are not yet saved into any document; leave them alone for a while.
const cleanupGrace = 24 * time.Hour

func mayContainAttachmentRef(s string) bool {
	return strings.Contains(s, "/files/") || strings.Contains(s, `"scene"`) || strings.Contains(s, `"svg"`)
}

func collectRefs(md string, refs map[string]bool) {
	if !mayContainAttachmentRef(md) {
		return
	}
	if strings.Contains(md, "/files/") {
		for _, m := range reAttURL.FindAllStringSubmatch(md, -1) {
			refs[m[1]] = true
		}
	}
	if strings.Contains(md, `"scene"`) || strings.Contains(md, `"svg"`) {
		for _, m := range reDrawingRef.FindAllStringSubmatch(md, -1) {
			refs[m[1]] = true
		}
	}
}

// syncSourceAttachmentRefsTx updates attachment_refs inline inside an active write transaction
// and clears any trigger-inserted attachment_dirty entry so subsequent GET /files/{id} reads
// never contend on writeDB.
func syncSourceAttachmentRefsTx(tx *sql.Tx, kind, id, plainText string) error {
	if _, err := tx.Exec(`DELETE FROM attachment_refs WHERE source_kind = ? AND source_id = ?`, kind, id); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM attachment_dirty WHERE source_kind = ? AND source_id = ?`, kind, id); err != nil {
		return err
	}
	if plainText == "" || !mayContainAttachmentRef(plainText) {
		return nil
	}
	found := map[string]bool{}
	collectRefs(plainText, found)
	for attID := range found {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO attachment_refs(source_kind, source_id, att_id) VALUES(?,?,?)`, kind, id, attID); err != nil {
			return err
		}
	}
	return nil
}

// syncAttachmentRefs incrementally indexes only rows touched in attachment_dirty.
// Fast-checks roDB() first so clean read paths never acquire a writeDB transaction.
func (s *Server) syncAttachmentRefs() error {
	type dirtyItem struct{ kind, id string }
	rows, err := s.roDB().Query(`SELECT source_kind, source_id FROM attachment_dirty`)
	if err != nil {
		return err
	}
	var preCheck []dirtyItem
	for rows.Next() {
		var it dirtyItem
		if err := rows.Scan(&it.kind, &it.id); err != nil {
			rows.Close()
			return err
		}
		preCheck = append(preCheck, it)
	}
	rows.Close()
	if err := rows.Err(); err != nil || len(preCheck) == 0 {
		return err
	}

	return s.withTx(func(tx *sql.Tx) error {
		rows, err := tx.Query(`SELECT source_kind, source_id FROM attachment_dirty`)
		if err != nil {
			return err
		}
		var dirty []dirtyItem
		for rows.Next() {
			var it dirtyItem
			if err := rows.Scan(&it.kind, &it.id); err != nil {
				rows.Close()
				return err
			}
			dirty = append(dirty, it)
		}
		rows.Close()
		if err := rows.Err(); err != nil || len(dirty) == 0 {
			return err
		}

		delRefsStmt, err := tx.Prepare(`DELETE FROM attachment_refs WHERE source_kind = ? AND source_id = ?`)
		if err != nil {
			return err
		}
		defer delRefsStmt.Close()

		insRefStmt, err := tx.Prepare(`INSERT OR IGNORE INTO attachment_refs(source_kind, source_id, att_id) VALUES(?,?,?)`)
		if err != nil {
			return err
		}
		defer insRefStmt.Close()

		delDirtyStmt, err := tx.Prepare(`DELETE FROM attachment_dirty WHERE source_kind = ? AND source_id = ?`)
		if err != nil {
			return err
		}
		defer delDirtyStmt.Close()

		for _, it := range dirty {
			if _, err := delRefsStmt.Exec(it.kind, it.id); err != nil {
				return err
			}
			var text string
			var qerr error
			switch it.kind {
			case "repo":
				qerr = tx.QueryRow(`SELECT icon FROM repos WHERE id = ?`, it.id).Scan(&text)
			case "node":
				qerr = tx.QueryRow(`SELECT icon FROM nodes WHERE id = ?`, it.id).Scan(&text)
			case "doc":
				qerr = tx.QueryRow(`SELECT markdown FROM doc_contents WHERE node_id = ?`, it.id).Scan(&text)
			case "ver":
				vid, perr := strconv.ParseInt(it.id, 10, 64)
				if perr != nil {
					qerr = sql.ErrNoRows
				} else {
					text, qerr = versionText(tx, vid)
				}
			case "rec":
				qerr = tx.QueryRow(`SELECT data FROM bt_records WHERE id = ?`, it.id).Scan(&text)
			default:
				qerr = sql.ErrNoRows
			}
			if qerr != nil && !errors.Is(qerr, sql.ErrNoRows) {
				return qerr
			}
			if qerr == nil && text != "" && mayContainAttachmentRef(text) {
				found := map[string]bool{}
				collectRefs(text, found)
				for attID := range found {
					if _, err := insRefStmt.Exec(it.kind, it.id, attID); err != nil {
						return err
					}
				}
			}
			if _, err := delDirtyStmt.Exec(it.kind, it.id); err != nil {
				return err
			}
		}
		return nil
	})
}

func fileSize(p string) int64 {
	if st, err := os.Stat(p); err == nil {
		return st.Size()
	}
	return 0
}

// referencedAttachments returns the distinct referenced attachment IDs across active content,
// trashed items, and version history (using roDB() after flushing any pending dirty refs).
func (s *Server) referencedAttachments() (map[string]bool, error) {
	if err := s.syncAttachmentRefs(); err != nil {
		return nil, err
	}
	refs := map[string]bool{}
	rows, err := s.roDB().Query(`SELECT DISTINCT att_id FROM attachment_refs`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		refs[id] = true
	}
	return refs, rows.Err()
}

// storageStats computes all attachment, blob, orphan, and DB metrics purely via O(1)-memory
// SQLite aggregations on roDB() without materializing attachment tables into Go maps or locking writeDB.
func (s *Server) storageStats(w http.ResponseWriter, r *http.Request) {
	if err := s.syncAttachmentRefs(); err != nil {
		serverError(w, r, err)
		return
	}
	cutoff := time.Now().Add(-cleanupGrace).UnixMilli()
	ro := s.roDB()

	var (
		totalAtts   int
		logicalSize int64
		totalBlobs  int
		storedSize  int64
		unrefAtts   int
		unrefBytes  int64
		docs        int
		versions    int
	)
	err := ro.QueryRow(`SELECT
  (SELECT COUNT(*) FROM attachments),
  (SELECT COALESCE(SUM(size), 0) FROM attachments),
  (SELECT COUNT(DISTINCT sha256) FROM attachments),
  (SELECT COALESCE(SUM(sz), 0) FROM (SELECT MAX(size) AS sz FROM attachments GROUP BY sha256)),
  (SELECT COUNT(*) FROM attachments a WHERE a.created_at < ? AND NOT EXISTS (SELECT 1 FROM attachment_refs r WHERE r.att_id = a.id)),
  (SELECT COALESCE(SUM(sz), 0) FROM (
    SELECT MAX(a.size) AS sz
    FROM attachments a
    GROUP BY a.sha256
    HAVING MAX(CASE WHEN a.created_at >= ? OR EXISTS (SELECT 1 FROM attachment_refs r WHERE r.att_id = a.id) THEN 1 ELSE 0 END) = 0
  )),
  (SELECT COUNT(*) FROM doc_contents),
  (SELECT COUNT(*) FROM doc_versions)`, cutoff, cutoff).
		Scan(&totalAtts, &logicalSize, &totalBlobs, &storedSize, &unrefAtts, &unrefBytes, &docs, &versions)
	if err != nil {
		serverError(w, r, err)
		return
	}

	dbPath := filepath.Join(s.cfg.DataDir, "qingjian.db")
	writeJSON(w, http.StatusOK, map[string]any{
		"attachments":        totalAtts,
		"blobs":              totalBlobs,
		"logical_bytes":      logicalSize,
		"stored_bytes":       storedSize,
		"unreferenced":       unrefAtts,
		"unreferenced_bytes": unrefBytes,
		"docs":               docs,
		"versions":           versions,
		"db_bytes":           fileSize(dbPath) + fileSize(dbPath+"-wal"),
		"grace_hours":        int(cleanupGrace.Hours()),
	})
}

// cleanupAttachments flushes dirty refs outside blobMu, then atomically deletes unreferenced
// attachment rows past the grace period and unlinks zero-ref CAS blobs under blobMu.
func (s *Server) cleanupAttachments() (removed int, freed int64, err error) {
	if err := s.syncAttachmentRefs(); err != nil {
		return 0, 0, err
	}
	cutoff := time.Now().Add(-cleanupGrace).UnixMilli()

	// Fast read-only check before acquiring blobMu or writeDB transaction.
	var hasOrphans int
	if err := s.roDB().QueryRow(`SELECT EXISTS(
  SELECT 1 FROM attachments a
  WHERE a.created_at < ? AND NOT EXISTS (SELECT 1 FROM attachment_refs r WHERE r.att_id = a.id)
)`, cutoff).Scan(&hasOrphans); err != nil {
		return 0, 0, err
	}

	if hasOrphans != 0 {
		s.blobMu.Lock()
		deletedBlobs := map[string]int64{}
		var zeroRefBlobs map[string]int64

		txErr := s.withTx(func(tx *sql.Tx) error {
			rows, qerr := tx.Query(`DELETE FROM attachments
WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM attachment_refs r WHERE r.att_id = attachments.id)
RETURNING sha256, size`, cutoff)
			if qerr != nil {
				return qerr
			}
			for rows.Next() {
				var sha string
				var sz int64
				if serr := rows.Scan(&sha, &sz); serr != nil {
					rows.Close()
					return serr
				}
				removed++
				deletedBlobs[sha] = sz
			}
			rows.Close()
			if rerr := rows.Err(); rerr != nil {
				return rerr
			}
			if len(deletedBlobs) == 0 {
				return nil
			}
			chkStmt, perr := tx.Prepare(`SELECT EXISTS(SELECT 1 FROM attachments WHERE sha256 = ?)`)
			if perr != nil {
				return perr
			}
			defer chkStmt.Close()

			zeroRefBlobs = make(map[string]int64, len(deletedBlobs))
			for sha, sz := range deletedBlobs {
				var stillUsed int
				if serr := chkStmt.QueryRow(sha).Scan(&stillUsed); serr != nil {
					return serr
				}
				if stillUsed == 0 {
					zeroRefBlobs[sha] = sz
				}
			}
			return nil
		})
		if txErr != nil {
			s.blobMu.Unlock()
			return 0, 0, txErr
		}
		for sha, size := range zeroRefBlobs {
			if os.Remove(s.blobPath(sha)) == nil {
				freed += size
			}
		}
		s.blobMu.Unlock()
	}

	// Clean stale partial uploads outside blobMu.
	if entries, err := os.ReadDir(filepath.Join(s.filesDir, "tmp")); err == nil {
		for _, e := range entries {
			if info, err := e.Info(); err == nil && time.Since(info.ModTime()) > cleanupGrace {
				_ = os.Remove(filepath.Join(s.filesDir, "tmp", e.Name()))
			}
		}
	}
	return removed, freed, nil
}

func (s *Server) cleanupFiles(w http.ResponseWriter, r *http.Request) {
	removed, freed, err := s.cleanupAttachments()
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"removed": removed, "freed_bytes": freed})
}
