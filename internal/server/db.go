package server

import (
	"database/sql"
	"fmt"
	"path/filepath"

	_ "modernc.org/sqlite"
)

// migrations are applied in order; never edit an existing entry, only append.
var migrations = []string{
	`
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE repos (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon        TEXT NOT NULL DEFAULT '',
  sort        REAL NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE TABLE nodes (
  id         TEXT PRIMARY KEY,
  repo_id    TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  parent_id  TEXT,
  type       TEXT NOT NULL,
  title      TEXT NOT NULL DEFAULT '',
  sort       REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  trash_root INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX nodes_repo_parent ON nodes(repo_id, parent_id);
CREATE INDEX nodes_updated ON nodes(updated_at);
CREATE TABLE doc_contents (
  node_id    TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  markdown   TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE doc_versions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id    TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  title      TEXT NOT NULL DEFAULT '',
  markdown   TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX doc_versions_node ON doc_versions(node_id, created_at);
CREATE TABLE attachments (
  id         TEXT PRIMARY KEY,
  sha256     TEXT NOT NULL,
  name       TEXT NOT NULL,
  mime       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX attachments_sha ON attachments(sha256);
CREATE VIRTUAL TABLE docs_fts USING fts5(node_id UNINDEXED, title, body, tokenize = 'trigram');
`,
	// M2: read-only shares and backup bookkeeping
	`
CREATE TABLE shares (
  token         TEXT PRIMARY KEY,
  target_type   TEXT NOT NULL,
  target_id     TEXT NOT NULL,
  view_id       TEXT,
  password_hash TEXT NOT NULL DEFAULT '',
  expires_at    INTEGER,
  enabled       INTEGER NOT NULL DEFAULT 1,
  options       TEXT NOT NULL DEFAULT '{}',
  view_count    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX shares_target ON shares(target_type, target_id);
CREATE TABLE backup_blobs (
  target TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (target, sha256)
) WITHOUT ROWID;
`,
	// M3: bitable (多维表格). Records keep raw values keyed by field id in a JSON object;
	// seq backs the auto-number field.
	`
CREATE TABLE bt_fields (
  id            TEXT PRIMARY KEY,
  table_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  type          TEXT NOT NULL,
  options       TEXT NOT NULL DEFAULT '{}',
  sort          REAL NOT NULL DEFAULT 0
);
CREATE INDEX bt_fields_table ON bt_fields(table_node_id, sort);
CREATE TABLE bt_views (
  id            TEXT PRIMARY KEY,
  table_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  type          TEXT NOT NULL,
  config        TEXT NOT NULL DEFAULT '{}',
  sort          REAL NOT NULL DEFAULT 0
);
CREATE INDEX bt_views_table ON bt_views(table_node_id, sort);
CREATE TABLE bt_records (
  id            TEXT PRIMARY KEY,
  table_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  seq           INTEGER NOT NULL,
  data          TEXT NOT NULL DEFAULT '{}',
  sort          REAL NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX bt_records_table ON bt_records(table_node_id, sort);
`,
	// record change history; rows outlive their record so an undone delete keeps its log
	`
CREATE TABLE bt_record_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  table_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  record_id     TEXT NOT NULL,
  action        TEXT NOT NULL,
  changes       TEXT NOT NULL DEFAULT '[]',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX bt_record_history_rec ON bt_record_history(record_id, id);
`,
	// history as deltas (versions.go) and deferred full-text indexing of long documents
	`
ALTER TABLE doc_versions ADD COLUMN delta INTEGER NOT NULL DEFAULT 0;
ALTER TABLE doc_versions ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
ALTER TABLE doc_versions ADD COLUMN hash TEXT NOT NULL DEFAULT '';
UPDATE doc_versions SET size = length(markdown);
CREATE TABLE fts_pending (
  node_id TEXT PRIMARY KEY,
  due_at  INTEGER NOT NULL
) WITHOUT ROWID;
`,
	// links between documents (links.go); filled for existing documents by backfillLinks
	`
CREATE TABLE doc_links (
  src TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  dst TEXT NOT NULL,
  PRIMARY KEY (src, dst)
) WITHOUT ROWID;
CREATE INDEX doc_links_dst ON doc_links(dst);
`,
	// scheduled backups were replaced by the image host (imgbed.go): attachments already
	// uploaded there, so exports don't upload the same file twice
	`
DROP TABLE backup_blobs;
DELETE FROM settings WHERE key = 'backup_last' OR key LIKE 'backup_snapshots:%';
CREATE TABLE imgbed_uploads (
  target     TEXT NOT NULL,
  sha256     TEXT NOT NULL,
  url        TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (target, sha256)
) WITHOUT ROWID;
`,
	// Browser clipper metadata; native nodes remain the source of document content.
	`
CREATE TABLE clipper_memos (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  tags TEXT NOT NULL DEFAULT '[]',
  upstream_hash TEXT NOT NULL,
  native_hash TEXT NOT NULL,
  native_revision INTEGER NOT NULL
);
CREATE TABLE clipper_resources (
  resource_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE
);
CREATE INDEX clipper_resources_node ON clipper_resources(node_id);
CREATE TABLE clipper_edit_sessions (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  native_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
`,
	// Private remote MCP grants (revocable API keys + OAuth 2.1 with PKCE)
	`
DELETE FROM settings WHERE key = 'agent_token';
CREATE TABLE mcp_grants (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  name         TEXT NOT NULL,
  client_id    TEXT NOT NULL DEFAULT '',
  token_hash   TEXT NOT NULL UNIQUE,
  refresh_hash TEXT NOT NULL DEFAULT '',
  prefix       TEXT NOT NULL DEFAULT '',
  scopes       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  expires_at   INTEGER
);
CREATE INDEX mcp_grants_refresh ON mcp_grants(refresh_hash);
CREATE TABLE mcp_oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE TABLE mcp_oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes         TEXT NOT NULL,
  expires_at     INTEGER NOT NULL
);
`,
	// Performance & footprint indexes:
	// 1. (table_node_id, seq) index for O(1) autonumber allocation & history pruning index
	// 2. Pre-stored backlink snippet column on doc_links to avoid scanning full doc_contents
	// 3. Row-level incremental search text cache for Bitable records (bt_record_search)
	// 4. Trigger-maintained attachment reference index (attachment_refs + attachment_dirty)
	`
CREATE INDEX IF NOT EXISTS bt_records_table_seq ON bt_records(table_node_id, seq);
CREATE INDEX IF NOT EXISTS bt_record_history_table_rec ON bt_record_history(table_node_id, record_id, id);
ALTER TABLE doc_links ADD COLUMN snippet TEXT NOT NULL DEFAULT '';

CREATE TABLE bt_record_search (
  table_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  record_id     TEXT NOT NULL,
  sort          REAL NOT NULL DEFAULT 0,
  seq           INTEGER NOT NULL DEFAULT 0,
  line          TEXT NOT NULL DEFAULT '',
  dirty         INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (table_node_id, record_id)
) WITHOUT ROWID;
CREATE INDEX bt_record_search_dirty ON bt_record_search(table_node_id, dirty);

INSERT OR IGNORE INTO bt_record_search(table_node_id, record_id, sort, seq, dirty)
  SELECT table_node_id, id, sort, seq, 1 FROM bt_records;

CREATE TRIGGER trg_bt_rec_search_ins AFTER INSERT ON bt_records BEGIN
  INSERT INTO bt_record_search(table_node_id, record_id, sort, seq, line, dirty)
  VALUES (NEW.table_node_id, NEW.id, NEW.sort, NEW.seq, '', 1)
  ON CONFLICT(table_node_id, record_id) DO UPDATE SET sort = excluded.sort, seq = excluded.seq, dirty = 1;
END;
CREATE TRIGGER trg_bt_rec_search_upd AFTER UPDATE ON bt_records BEGIN
  INSERT INTO bt_record_search(table_node_id, record_id, sort, seq, line, dirty)
  VALUES (NEW.table_node_id, NEW.id, NEW.sort, NEW.seq, '', 1)
  ON CONFLICT(table_node_id, record_id) DO UPDATE SET
    sort = excluded.sort,
    seq = excluded.seq,
    dirty = CASE WHEN OLD.data IS NOT NEW.data THEN 1 ELSE bt_record_search.dirty END;
END;
CREATE TRIGGER trg_bt_rec_search_del AFTER DELETE ON bt_records BEGIN
  DELETE FROM bt_record_search WHERE table_node_id = OLD.table_node_id AND record_id = OLD.id;
END;
CREATE TRIGGER trg_bt_field_search_upd AFTER UPDATE OF type, options ON bt_fields BEGIN
  UPDATE bt_record_search SET dirty = 1 WHERE table_node_id = NEW.table_node_id;
END;
CREATE TRIGGER trg_bt_field_search_del AFTER DELETE ON bt_fields BEGIN
  UPDATE bt_record_search SET dirty = 1 WHERE table_node_id = OLD.table_node_id;
END;

CREATE TABLE attachment_refs (
  source_kind TEXT NOT NULL,
  source_id   TEXT NOT NULL,
  att_id      TEXT NOT NULL,
  PRIMARY KEY (source_kind, source_id, att_id)
) WITHOUT ROWID;
CREATE INDEX attachment_refs_att ON attachment_refs(att_id);

CREATE TABLE attachment_dirty (
  source_kind TEXT NOT NULL,
  source_id   TEXT NOT NULL,
  PRIMARY KEY (source_kind, source_id)
) WITHOUT ROWID;

INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id)
  SELECT 'repo', id FROM repos WHERE instr(icon, '/files/') > 0;
INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id)
  SELECT 'doc', node_id FROM doc_contents WHERE instr(markdown, '/files/') > 0 OR instr(markdown, '"scene"') > 0 OR instr(markdown, '"svg"') > 0;
INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id)
  SELECT 'ver', CAST(id AS TEXT) FROM doc_versions WHERE instr(markdown, '/files/') > 0 OR instr(markdown, '"scene"') > 0 OR instr(markdown, '"svg"') > 0;
INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id)
  SELECT 'rec', id FROM bt_records WHERE instr(data, '/files/') > 0;

CREATE TRIGGER trg_att_repo_ins AFTER INSERT ON repos
WHEN instr(NEW.icon, '/files/') > 0 BEGIN
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id) VALUES ('repo', NEW.id);
END;
CREATE TRIGGER trg_att_repo_upd AFTER UPDATE OF icon ON repos BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'repo' AND source_id = OLD.id;
  DELETE FROM attachment_dirty WHERE source_kind = 'repo' AND source_id = OLD.id;
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id)
    SELECT 'repo', NEW.id WHERE instr(NEW.icon, '/files/') > 0;
END;
CREATE TRIGGER trg_att_repo_del AFTER DELETE ON repos BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'repo' AND source_id = OLD.id;
  DELETE FROM attachment_dirty WHERE source_kind = 'repo' AND source_id = OLD.id;
END;

CREATE TRIGGER trg_att_doc_ins AFTER INSERT ON doc_contents
WHEN instr(NEW.markdown, '/files/') > 0 OR instr(NEW.markdown, '"scene"') > 0 OR instr(NEW.markdown, '"svg"') > 0 BEGIN
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id) VALUES ('doc', NEW.node_id);
END;
CREATE TRIGGER trg_att_doc_upd AFTER UPDATE OF markdown ON doc_contents BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'doc' AND source_id = OLD.node_id;
  DELETE FROM attachment_dirty WHERE source_kind = 'doc' AND source_id = OLD.node_id;
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id)
    SELECT 'doc', NEW.node_id WHERE instr(NEW.markdown, '/files/') > 0 OR instr(NEW.markdown, '"scene"') > 0 OR instr(NEW.markdown, '"svg"') > 0;
END;
CREATE TRIGGER trg_att_doc_del AFTER DELETE ON doc_contents BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'doc' AND source_id = OLD.node_id;
  DELETE FROM attachment_dirty WHERE source_kind = 'doc' AND source_id = OLD.node_id;
END;

CREATE TRIGGER trg_att_ver_ins AFTER INSERT ON doc_versions
WHEN instr(NEW.markdown, '/files/') > 0 OR instr(NEW.markdown, '"scene"') > 0 OR instr(NEW.markdown, '"svg"') > 0 BEGIN
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id) VALUES ('ver', CAST(NEW.id AS TEXT));
END;
CREATE TRIGGER trg_att_ver_upd AFTER UPDATE OF markdown ON doc_versions BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'ver' AND source_id = CAST(OLD.id AS TEXT);
  DELETE FROM attachment_dirty WHERE source_kind = 'ver' AND source_id = CAST(OLD.id AS TEXT);
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id)
    SELECT 'ver', CAST(NEW.id AS TEXT) WHERE instr(NEW.markdown, '/files/') > 0 OR instr(NEW.markdown, '"scene"') > 0 OR instr(NEW.markdown, '"svg"') > 0;
END;
CREATE TRIGGER trg_att_ver_del AFTER DELETE ON doc_versions BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'ver' AND source_id = CAST(OLD.id AS TEXT);
  DELETE FROM attachment_dirty WHERE source_kind = 'ver' AND source_id = CAST(OLD.id AS TEXT);
END;

CREATE TRIGGER trg_att_rec_ins AFTER INSERT ON bt_records
WHEN instr(NEW.data, '/files/') > 0 BEGIN
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id) VALUES ('rec', NEW.id);
END;
CREATE TRIGGER trg_att_rec_upd AFTER UPDATE OF data ON bt_records BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'rec' AND source_id = OLD.id;
  DELETE FROM attachment_dirty WHERE source_kind = 'rec' AND source_id = OLD.id;
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id)
    SELECT 'rec', NEW.id WHERE instr(NEW.data, '/files/') > 0;
END;
CREATE TRIGGER trg_att_rec_del AFTER DELETE ON bt_records BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'rec' AND source_id = OLD.id;
  DELETE FROM attachment_dirty WHERE source_kind = 'rec' AND source_id = OLD.id;
END;
`,
}

func openDB(dataDir string) (*sql.DB, error) {
	path := filepath.Join(dataDir, "qingjian.db")
	dsn := "file:" + path + "?_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-4000)&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(2)
	db.SetMaxIdleConns(2)
	if err := migrate(db); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func migrate(db *sql.DB) error {
	var version int
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		return err
	}
	for i := version; i < len(migrations); i++ {
		tx, err := db.Begin()
		if err != nil {
			return err
		}
		if _, err := tx.Exec(migrations[i]); err != nil {
			tx.Rollback()
			return fmt.Errorf("migration %d: %w", i+1, err)
		}
		if _, err := tx.Exec(fmt.Sprintf(`PRAGMA user_version = %d`, i+1)); err != nil {
			tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

func (s *Server) getSetting(key string) (string, bool) {
	var v string
	err := s.db.QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&v)
	if err != nil {
		return "", false
	}
	return v, true
}

func (s *Server) setSetting(key, value string) error {
	_, err := s.db.Exec(`INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value)
	return err
}
