package server

import (
	"database/sql"
	"fmt"
	"path/filepath"
	"runtime"
	"time"

	_ "modernc.org/sqlite"
)

// migrations holds the clean-slate Cairn baseline schema (v1).
var migrations = []string{
	`
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL DEFAULT '',
  avatar        TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin','user')),
  disabled      INTEGER NOT NULL DEFAULT 0,
  pw_ver        INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  last_login_at INTEGER
);

CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  user_agent TEXT NOT NULL DEFAULT '',
  ip         TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expires ON sessions(expires_at);

CREATE TABLE passkey_credentials (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL DEFAULT '',
  credential_id BLOB NOT NULL UNIQUE,
  public_key    BLOB NOT NULL,
  sign_count    INTEGER NOT NULL DEFAULT 0,
  transports    TEXT NOT NULL DEFAULT '[]',
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER
);
CREATE INDEX passkeys_user ON passkey_credentials(user_id);

CREATE TABLE totp_config (
  user_id         TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_enc      TEXT NOT NULL,
  recovery_hashes TEXT NOT NULL DEFAULT '[]',
  enabled_at      INTEGER NOT NULL
);

CREATE TABLE audit_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor      TEXT NOT NULL DEFAULT '',
  action     TEXT NOT NULL,
  target     TEXT NOT NULL DEFAULT '',
  ip         TEXT NOT NULL DEFAULT '',
  detail     TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX audit_logs_time ON audit_logs(created_at DESC);

CREATE TABLE repos (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon        TEXT NOT NULL DEFAULT '',
  home_doc_id TEXT,
  sort        REAL NOT NULL DEFAULT 0,
  tree_ver    INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE INDEX repos_owner ON repos(owner_id, sort);

CREATE TABLE repo_members (
  repo_id    TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role       TEXT NOT NULL DEFAULT 'editor' CHECK(role IN ('editor','viewer')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, user_id)
) WITHOUT ROWID;
CREATE INDEX repo_members_user ON repo_members(user_id, repo_id);

CREATE TABLE nodes (
  _rowid              INTEGER PRIMARY KEY,
  id                  TEXT NOT NULL UNIQUE,
  repo_id             TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  parent_id           TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  type                TEXT NOT NULL CHECK(type IN ('doc','table','record_doc')),
  title               TEXT NOT NULL DEFAULT '',
  icon                TEXT NOT NULL DEFAULT '',
  properties          TEXT NOT NULL DEFAULT '{}',
  default_template_id TEXT,
  sort                REAL NOT NULL DEFAULT 0,
  rev                 INTEGER NOT NULL DEFAULT 1,
  clipped             INTEGER NOT NULL DEFAULT 0,
  source_url          TEXT NOT NULL DEFAULT '',
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  deleted_at          INTEGER,
  trash_root          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX nodes_repo_parent ON nodes(repo_id, parent_id, sort);
CREATE INDEX nodes_parent ON nodes(parent_id);
CREATE INDEX nodes_repo_type_alive ON nodes(repo_id, type) WHERE deleted_at IS NULL;
CREATE INDEX nodes_updated ON nodes(updated_at DESC);
CREATE INDEX nodes_trash ON nodes(trash_root, deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE node_members (
  node_id         TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            TEXT NOT NULL DEFAULT 'editor' CHECK(role IN ('editor','viewer')),
  include_subtree INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (node_id, user_id)
) WITHOUT ROWID;
CREATE INDEX node_members_user ON node_members(user_id, node_id);

CREATE TABLE node_tags (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  tag     TEXT NOT NULL,
  PRIMARY KEY (node_id, tag)
) WITHOUT ROWID;
CREATE INDEX node_tags_tag ON node_tags(tag, node_id);

CREATE TABLE pins (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  node_id    TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  sort       REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, node_id)
) WITHOUT ROWID;
CREATE INDEX pins_node ON pins(node_id);

CREATE TABLE doc_contents (
  node_id    TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  markdown   TEXT NOT NULL DEFAULT '',
  rev        INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE doc_versions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id    TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  title      TEXT NOT NULL DEFAULT '',
  markdown   TEXT NOT NULL,
  delta      INTEGER NOT NULL DEFAULT 0,
  size       INTEGER NOT NULL DEFAULT 0,
  hash       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX doc_versions_node ON doc_versions(node_id, id);

CREATE TABLE doc_links (
  src     TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  dst     TEXT NOT NULL,
  anchor  TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (src, dst, anchor)
) WITHOUT ROWID;
CREATE INDEX doc_links_dst ON doc_links(dst);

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
  type          TEXT NOT NULL CHECK(type IN ('grid','kanban','gallery','calendar','gantt','form','chart')),
  config        TEXT NOT NULL DEFAULT '{}',
  sort          REAL NOT NULL DEFAULT 0
);
CREATE INDEX bt_views_table ON bt_views(table_node_id, sort);

CREATE TABLE bt_records (
  _rowid        INTEGER PRIMARY KEY,
  id            TEXT NOT NULL UNIQUE,
  table_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  doc_id        TEXT UNIQUE REFERENCES nodes(id) ON DELETE SET NULL,
  seq           INTEGER NOT NULL,
  data          TEXT NOT NULL DEFAULT '{}',
  sort          REAL NOT NULL DEFAULT 0,
  rev           INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX bt_records_table ON bt_records(table_node_id, sort);
CREATE INDEX bt_records_table_seq ON bt_records(table_node_id, seq);

CREATE TABLE bt_record_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  table_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  record_id     TEXT NOT NULL,
  actor         TEXT NOT NULL DEFAULT 'admin',
  action        TEXT NOT NULL,
  changes       TEXT NOT NULL DEFAULT '[]',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX bt_record_history_rec ON bt_record_history(record_id, id);
CREATE INDEX bt_record_history_table_rec ON bt_record_history(table_node_id, record_id, id);

CREATE TABLE bt_forms (
  token         TEXT PRIMARY KEY,
  table_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  view_id       TEXT REFERENCES bt_views(id) ON DELETE CASCADE,
  title         TEXT NOT NULL DEFAULT '',
  description   TEXT NOT NULL DEFAULT '',
  config        TEXT NOT NULL DEFAULT '{}',
  enabled       INTEGER NOT NULL DEFAULT 1,
  submit_count  INTEGER NOT NULL DEFAULT 0,
  expires_at    INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX bt_forms_table ON bt_forms(table_node_id);
CREATE INDEX bt_forms_view ON bt_forms(view_id);
CREATE UNIQUE INDEX bt_forms_table_view ON bt_forms(table_node_id, view_id);

CREATE TABLE bt_record_dirty (
  table_node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  record_id     TEXT NOT NULL,
  PRIMARY KEY (table_node_id, record_id)
) WITHOUT ROWID;

CREATE VIRTUAL TABLE docs_fts USING fts5(
  title_seg,
  body_seg,
  content='',
  contentless_delete=1,
  tokenize = 'unicode61'
);

CREATE VIRTUAL TABLE records_fts USING fts5(
  title_seg,
  body_seg,
  content='',
  contentless_delete=1,
  tokenize = 'unicode61'
);

CREATE TRIGGER trg_nodes_fts_del AFTER DELETE ON nodes BEGIN
  DELETE FROM docs_fts WHERE rowid = OLD.rowid;
END;
CREATE TRIGGER trg_nodes_fts_softdel AFTER UPDATE OF deleted_at ON nodes
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL BEGIN
  DELETE FROM docs_fts WHERE rowid = OLD.rowid;
  DELETE FROM records_fts WHERE rowid IN (SELECT rowid FROM bt_records WHERE table_node_id = OLD.id);
  DELETE FROM bt_record_dirty WHERE table_node_id = OLD.id;
END;

CREATE TRIGGER trg_bt_rec_dirty_ins AFTER INSERT ON bt_records BEGIN
  INSERT OR IGNORE INTO bt_record_dirty(table_node_id, record_id)
  VALUES (NEW.table_node_id, NEW.id);
END;
CREATE TRIGGER trg_bt_rec_dirty_upd AFTER UPDATE OF seq, data ON bt_records
WHEN OLD.data IS NOT NEW.data OR OLD.seq IS NOT NEW.seq BEGIN
  INSERT OR IGNORE INTO bt_record_dirty(table_node_id, record_id)
  VALUES (NEW.table_node_id, NEW.id);
END;
CREATE TRIGGER trg_bt_rec_dirty_del AFTER DELETE ON bt_records BEGIN
  DELETE FROM bt_record_dirty WHERE table_node_id = OLD.table_node_id AND record_id = OLD.id;
  DELETE FROM records_fts WHERE rowid = OLD.rowid;
END;
CREATE TRIGGER trg_bt_field_dirty_upd AFTER UPDATE OF type, options ON bt_fields
WHEN OLD.type IS NOT NEW.type OR OLD.options IS NOT NEW.options BEGIN
  INSERT OR IGNORE INTO bt_record_dirty(table_node_id, record_id)
  SELECT NEW.table_node_id, id FROM bt_records WHERE table_node_id = NEW.table_node_id;
END;
CREATE TRIGGER trg_bt_field_dirty_del AFTER DELETE ON bt_fields BEGIN
  INSERT OR IGNORE INTO bt_record_dirty(table_node_id, record_id)
  SELECT OLD.table_node_id, id FROM bt_records WHERE table_node_id = OLD.table_node_id;
END;

CREATE TRIGGER trg_tree_ver_node_ins AFTER INSERT ON nodes BEGIN
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE id = NEW.repo_id;
END;
CREATE TRIGGER trg_tree_ver_node_upd AFTER UPDATE OF repo_id, parent_id, type, title, icon, default_template_id, sort, updated_at, deleted_at ON nodes BEGIN
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE id = NEW.repo_id;
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE OLD.repo_id != NEW.repo_id AND id = OLD.repo_id;
END;
CREATE TRIGGER trg_tree_ver_node_del AFTER DELETE ON nodes BEGIN
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE id = OLD.repo_id;
END;
CREATE TRIGGER trg_tree_ver_tag_ins AFTER INSERT ON node_tags BEGIN
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE id = (SELECT repo_id FROM nodes WHERE id = NEW.node_id);
END;
CREATE TRIGGER trg_tree_ver_tag_del AFTER DELETE ON node_tags BEGIN
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE id = (SELECT repo_id FROM nodes WHERE id = OLD.node_id);
END;
CREATE TRIGGER trg_tree_ver_rm_ins AFTER INSERT ON repo_members BEGIN
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE id = NEW.repo_id;
END;
CREATE TRIGGER trg_tree_ver_rm_upd AFTER UPDATE ON repo_members BEGIN
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE id = NEW.repo_id;
END;
CREATE TRIGGER trg_tree_ver_rm_del AFTER DELETE ON repo_members BEGIN
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE id = OLD.repo_id;
END;
CREATE TRIGGER trg_tree_ver_nm_ins AFTER INSERT ON node_members BEGIN
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE id = (SELECT repo_id FROM nodes WHERE id = NEW.node_id);
END;
CREATE TRIGGER trg_tree_ver_nm_upd AFTER UPDATE ON node_members BEGIN
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE id = (SELECT repo_id FROM nodes WHERE id = NEW.node_id);
END;
CREATE TRIGGER trg_tree_ver_nm_del AFTER DELETE ON node_members BEGIN
  UPDATE repos SET tree_ver = tree_ver + 1 WHERE id = (SELECT repo_id FROM nodes WHERE id = OLD.node_id);
END;

CREATE TABLE applied_batches (
  batch_id   TEXT PRIMARY KEY,
  target_id  TEXT NOT NULL,
  result_rev INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX applied_batches_created ON applied_batches(created_at);

CREATE TABLE fts_pending (
  node_id TEXT PRIMARY KEY,
  due_at  INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX fts_pending_due ON fts_pending(due_at, node_id);

CREATE TABLE attachments (
  id          TEXT PRIMARY KEY,
  sha256      TEXT NOT NULL,
  name        TEXT NOT NULL,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  uploader_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX attachments_sha ON attachments(sha256);
CREATE INDEX attachments_uploader ON attachments(uploader_id);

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

CREATE TRIGGER trg_att_repo_ins AFTER INSERT ON repos
WHEN instr(NEW.icon, '/files/') > 0 BEGIN
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id) VALUES ('repo', NEW.id);
END;
CREATE TRIGGER trg_att_repo_upd AFTER UPDATE OF icon ON repos
WHEN OLD.icon IS NOT NEW.icon BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'repo' AND source_id = OLD.id;
  DELETE FROM attachment_dirty WHERE source_kind = 'repo' AND source_id = OLD.id;
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id)
    SELECT 'repo', NEW.id WHERE instr(NEW.icon, '/files/') > 0;
END;
CREATE TRIGGER trg_att_repo_del AFTER DELETE ON repos BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'repo' AND source_id = OLD.id;
  DELETE FROM attachment_dirty WHERE source_kind = 'repo' AND source_id = OLD.id;
END;

CREATE TRIGGER trg_att_node_ins AFTER INSERT ON nodes
WHEN instr(NEW.icon, '/files/') > 0 BEGIN
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id) VALUES ('node', NEW.id);
END;
CREATE TRIGGER trg_att_node_upd AFTER UPDATE OF icon ON nodes
WHEN OLD.icon IS NOT NEW.icon BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'node' AND source_id = OLD.id;
  DELETE FROM attachment_dirty WHERE source_kind = 'node' AND source_id = OLD.id;
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id)
    SELECT 'node', NEW.id WHERE instr(NEW.icon, '/files/') > 0;
END;
CREATE TRIGGER trg_att_node_del AFTER DELETE ON nodes BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'node' AND source_id = OLD.id;
  DELETE FROM attachment_dirty WHERE source_kind = 'node' AND source_id = OLD.id;
END;

CREATE TRIGGER trg_att_doc_ins AFTER INSERT ON doc_contents
WHEN instr(NEW.markdown, '/files/') > 0 OR instr(NEW.markdown, '"scene"') > 0 OR instr(NEW.markdown, '"svg"') > 0 BEGIN
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id) VALUES ('doc', NEW.node_id);
END;
CREATE TRIGGER trg_att_doc_upd AFTER UPDATE OF markdown ON doc_contents
WHEN OLD.markdown IS NOT NEW.markdown BEGIN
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
CREATE TRIGGER trg_att_ver_upd AFTER UPDATE OF markdown ON doc_versions
WHEN OLD.markdown IS NOT NEW.markdown BEGIN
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
CREATE TRIGGER trg_att_rec_upd AFTER UPDATE OF data ON bt_records
WHEN OLD.data IS NOT NEW.data BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'rec' AND source_id = OLD.id;
  DELETE FROM attachment_dirty WHERE source_kind = 'rec' AND source_id = OLD.id;
  INSERT OR IGNORE INTO attachment_dirty(source_kind, source_id)
    SELECT 'rec', NEW.id WHERE instr(NEW.data, '/files/') > 0;
END;
CREATE TRIGGER trg_att_rec_del AFTER DELETE ON bt_records BEGIN
  DELETE FROM attachment_refs WHERE source_kind = 'rec' AND source_id = OLD.id;
  DELETE FROM attachment_dirty WHERE source_kind = 'rec' AND source_id = OLD.id;
END;

CREATE TABLE shares (
  token         TEXT PRIMARY KEY,
  slug          TEXT UNIQUE,
  target_type   TEXT NOT NULL,
  target_id     TEXT NOT NULL,
  view_id       TEXT,
  password_hash TEXT NOT NULL DEFAULT '',
  expires_at    INTEGER,
  enabled       INTEGER NOT NULL DEFAULT 1,
  options       TEXT NOT NULL DEFAULT '{}',
  view_count    INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX shares_target ON shares(target_type, target_id);
CREATE INDEX shares_creator ON shares(created_by);

CREATE TABLE templates (
  id          TEXT PRIMARY KEY,
  repo_id     TEXT REFERENCES repos(id) ON DELETE CASCADE,
  owner_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon        TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL DEFAULT 'doc' CHECK(kind IN ('doc','table','record_doc')),
  builtin     INTEGER NOT NULL DEFAULT 0,
  content     TEXT NOT NULL DEFAULT '',
  properties  TEXT NOT NULL DEFAULT '{}',
  sort        REAL NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX templates_repo ON templates(repo_id, sort);
CREATE INDEX templates_owner ON templates(owner_id);

CREATE TABLE mcp_grants (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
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
CREATE INDEX mcp_grants_user ON mcp_grants(user_id);
CREATE INDEX mcp_grants_refresh ON mcp_grants(refresh_hash);

CREATE TABLE mcp_oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE mcp_oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes         TEXT NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE INDEX mcp_oauth_codes_user ON mcp_oauth_codes(user_id);
CREATE INDEX mcp_oauth_codes_expires ON mcp_oauth_codes(expires_at);

CREATE TABLE backup_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL DEFAULT 'manual',
  target      TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL DEFAULT 0,
  detail      TEXT NOT NULL DEFAULT '',
  started_at  INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX backup_runs_time ON backup_runs(started_at DESC);
`,
}

// openDB opens the serialized write pool (MaxOpenConns=1, _txlock=immediate) and runs migrations.
func openDB(dataDir string) (*sql.DB, error) {
	path := filepath.ToSlash(filepath.Join(dataDir, "qingjian.db"))
	dsn := "file:" + path + "?_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=synchronous(NORMAL)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-2000)&_pragma=journal_size_limit(16777216)&_pragma=mmap_size(134217728)&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	if err := migrate(db); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// openDualDB opens both the serialized write pool and the concurrent query_only WAL read pool.
func openDualDB(dataDir string) (writeDB, readDB *sql.DB, err error) {
	writeDB, err = openDB(dataDir)
	if err != nil {
		return nil, nil, err
	}
	path := filepath.ToSlash(filepath.Join(dataDir, "qingjian.db"))
	readDSN := "file:" + path + "?_pragma=journal_mode(WAL)&_pragma=query_only(1)&_pragma=mmap_size(134217728)&_pragma=busy_timeout(5000)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-2000)"
	readDB, err = sql.Open("sqlite", readDSN)
	if err != nil {
		writeDB.Close()
		return nil, nil, err
	}
	readConns := min(8, max(2, runtime.NumCPU()))
	readDB.SetMaxOpenConns(readConns)
	readDB.SetMaxIdleConns(2)
	readDB.SetConnMaxIdleTime(30 * time.Second)
	if err := readDB.Ping(); err != nil {
		readDB.Close()
		writeDB.Close()
		return nil, nil, err
	}
	return writeDB, readDB, nil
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

func (s *Server) roDB() *sql.DB {
	if s.readDB != nil {
		return s.readDB
	}
	return s.db
}

func (s *Server) getSetting(key string) (string, bool) {
	var v string
	err := s.roDB().QueryRow(`SELECT value FROM settings WHERE key = ?`, key).Scan(&v)
	if err != nil {
		return "", false
	}
	return v, true
}

func (s *Server) setSetting(key, value string) error {
	_, err := s.db.Exec(`INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value)
	return err
}

func (s *Server) publicSiteIndexEnabled() bool {
	v, ok := s.getSetting("public_site_index")
	return ok && v == "1"
}

func (s *Server) allowRegisterEnabled() bool {
	if s.db != nil {
		if v, ok := s.getSetting("allow_register"); ok {
			return v == "1"
		}
	}
	if s.cfg.AllowRegister != nil {
		return *s.cfg.AllowRegister
	}
	return false
}
