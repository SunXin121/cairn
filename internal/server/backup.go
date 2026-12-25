package server

import (
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	backupSettingKey    = "backup_config"
	defaultBackupPrefix = "cairn"
	defaultRetainCount  = 14
)

type storedBackupConfig struct {
	Enabled               bool   `json:"enabled"`
	Target                string `json:"target"` // "none" | "s3" | "webdav" | "local"
	Prefix                string `json:"prefix"`
	Schedule              string `json:"schedule"` // "manual" | "6h" | "daily" | "weekly"
	RetainCount           int    `json:"retain_count"`
	S3Endpoint            string `json:"s3_endpoint"`
	S3Region              string `json:"s3_region"`
	S3Bucket              string `json:"s3_bucket"`
	S3AccessKey           string `json:"s3_access_key"`
	S3SecretEnc           string `json:"s3_secret_enc,omitempty"`
	S3ForcePathStyle      bool   `json:"s3_force_path_style"`
	WebDAVURL             string `json:"webdav_url"`
	WebDAVUsername        string `json:"webdav_username"`
	WebDAVPasswordEnc     string `json:"webdav_password_enc,omitempty"`
	LocalDir              string `json:"local_dir"`
	EncryptionEnabled     bool   `json:"encryption_enabled"`
	EncryptionPasswordEnc string `json:"encryption_password_enc,omitempty"`

	// Runtime decrypted secrets (never serialized directly to settings)
	s3Secret           string
	webdavPassword     string
	encryptionPassword string
}

type BackupConfigView struct {
	Enabled               bool   `json:"enabled"`
	Target                string `json:"target"`
	Prefix                string `json:"prefix"`
	Schedule              string `json:"schedule"`
	RetainCount           int    `json:"retain_count"`
	S3Endpoint            string `json:"s3_endpoint"`
	S3Region              string `json:"s3_region"`
	S3Bucket              string `json:"s3_bucket"`
	S3AccessKey           string `json:"s3_access_key"`
	HasS3Secret           bool   `json:"has_s3_secret"`
	S3ForcePathStyle      bool   `json:"s3_force_path_style"`
	WebDAVURL             string `json:"webdav_url"`
	WebDAVUsername        string `json:"webdav_username"`
	HasWebDAVPassword     bool   `json:"has_webdav_password"`
	LocalDir              string `json:"local_dir"`
	EncryptionEnabled     bool   `json:"encryption_enabled"`
	HasEncryptionPassword bool   `json:"has_encryption_password"`
}

func (c *storedBackupConfig) toView() BackupConfigView {
	target := c.Target
	if target == "" {
		target = "none"
	}
	sched := c.Schedule
	if sched == "" {
		sched = "manual"
	}
	retain := c.RetainCount
	if retain <= 0 {
		retain = defaultRetainCount
	}
	prefix := c.Prefix
	if prefix == "" {
		prefix = defaultBackupPrefix
	}
	return BackupConfigView{
		Enabled:               c.Enabled && target != "none",
		Target:                target,
		Prefix:                prefix,
		Schedule:              sched,
		RetainCount:           retain,
		S3Endpoint:            c.S3Endpoint,
		S3Region:              c.S3Region,
		S3Bucket:              c.S3Bucket,
		S3AccessKey:           c.S3AccessKey,
		HasS3Secret:           c.s3Secret != "" || c.S3SecretEnc != "",
		S3ForcePathStyle:      c.S3ForcePathStyle,
		WebDAVURL:             c.WebDAVURL,
		WebDAVUsername:        c.WebDAVUsername,
		HasWebDAVPassword:     c.webdavPassword != "" || c.WebDAVPasswordEnc != "",
		LocalDir:              c.LocalDir,
		EncryptionEnabled:     c.EncryptionEnabled,
		HasEncryptionPassword: c.encryptionPassword != "" || c.EncryptionPasswordEnc != "",
	}
}

type backupConfigInput struct {
	Enabled            *bool   `json:"enabled"`
	Target             *string `json:"target"`
	Prefix             *string `json:"prefix"`
	Schedule           *string `json:"schedule"`
	RetainCount        *int    `json:"retain_count"`
	S3Endpoint         *string `json:"s3_endpoint"`
	S3Region           *string `json:"s3_region"`
	S3Bucket           *string `json:"s3_bucket"`
	S3AccessKey        *string `json:"s3_access_key"`
	S3SecretKey        *string `json:"s3_secret_key"`
	S3ForcePathStyle   *bool   `json:"s3_force_path_style"`
	WebDAVURL          *string `json:"webdav_url"`
	WebDAVUsername     *string `json:"webdav_username"`
	WebDAVPassword     *string `json:"webdav_password"`
	LocalDir           *string `json:"local_dir"`
	EncryptionEnabled  *bool   `json:"encryption_enabled"`
	EncryptionPassword *string `json:"encryption_password"`
}

func (s *Server) loadBackupConfig() storedBackupConfig {
	cfg := storedBackupConfig{
		Target:      "none",
		Prefix:      defaultBackupPrefix,
		Schedule:    "manual",
		RetainCount: defaultRetainCount,
	}
	raw, ok := s.getSetting(backupSettingKey)
	if !ok || strings.TrimSpace(raw) == "" {
		return cfg
	}
	_ = json.Unmarshal([]byte(raw), &cfg)
	if cfg.Target == "" {
		cfg.Target = "none"
	}
	if cfg.Prefix == "" {
		cfg.Prefix = defaultBackupPrefix
	}
	if cfg.Schedule == "" {
		cfg.Schedule = "manual"
	}
	if cfg.RetainCount <= 0 {
		cfg.RetainCount = defaultRetainCount
	}
	cfg.s3Secret = s.decryptSharePassword(cfg.S3SecretEnc)
	cfg.webdavPassword = s.decryptSharePassword(cfg.WebDAVPasswordEnc)
	cfg.encryptionPassword = s.decryptSharePassword(cfg.EncryptionPasswordEnc)
	return cfg
}

func (s *Server) mergeBackupConfig(base storedBackupConfig, in backupConfigInput) (storedBackupConfig, error) {
	cfg := base
	if in.Target != nil {
		t := strings.ToLower(strings.TrimSpace(*in.Target))
		switch t {
		case "", "none", "disabled", "off":
			cfg.Target = "none"
		case "s3", "webdav", "local":
			cfg.Target = t
		default:
			return cfg, errStatus(http.StatusBadRequest, "不支持的备份存储目标类型")
		}
	}
	if in.Enabled != nil {
		cfg.Enabled = *in.Enabled && cfg.Target != "none"
	} else if in.Target != nil {
		cfg.Enabled = cfg.Target != "none"
	}
	if cfg.Target == "none" {
		cfg.Enabled = false
	}

	if in.Prefix != nil {
		p := strings.Trim(strings.ReplaceAll(strings.TrimSpace(*in.Prefix), "\\", "/"), "/")
		if strings.Contains(p, "..") {
			return cfg, errStatus(http.StatusBadRequest, "备份路径前缀不能包含 ..")
		}
		if p == "" {
			p = defaultBackupPrefix
		}
		cfg.Prefix = p
	}
	if in.Schedule != nil {
		sc := strings.ToLower(strings.TrimSpace(*in.Schedule))
		switch sc {
		case "", "manual", "off", "none":
			cfg.Schedule = "manual"
		case "6h", "daily", "weekly":
			cfg.Schedule = sc
		default:
			return cfg, errStatus(http.StatusBadRequest, "不支持的自动备份计划频率")
		}
	}
	if in.RetainCount != nil {
		r := *in.RetainCount
		if r < 1 {
			r = 1
		} else if r > 365 {
			r = 365
		}
		cfg.RetainCount = r
	}
	if in.S3Endpoint != nil {
		cfg.S3Endpoint = strings.TrimSpace(*in.S3Endpoint)
	}
	if in.S3Region != nil {
		cfg.S3Region = strings.TrimSpace(*in.S3Region)
	}
	if in.S3Bucket != nil {
		cfg.S3Bucket = strings.TrimSpace(*in.S3Bucket)
	}
	if in.S3AccessKey != nil {
		cfg.S3AccessKey = strings.TrimSpace(*in.S3AccessKey)
	}
	if in.S3ForcePathStyle != nil {
		cfg.S3ForcePathStyle = *in.S3ForcePathStyle
	}
	if in.S3SecretKey != nil && strings.TrimSpace(*in.S3SecretKey) != "" {
		sec := strings.TrimSpace(*in.S3SecretKey)
		enc, err := s.encryptSharePassword(sec)
		if err != nil {
			return cfg, err
		}
		cfg.s3Secret = sec
		cfg.S3SecretEnc = enc
	}
	if in.WebDAVURL != nil {
		cfg.WebDAVURL = strings.TrimSpace(*in.WebDAVURL)
	}
	if in.WebDAVUsername != nil {
		cfg.WebDAVUsername = strings.TrimSpace(*in.WebDAVUsername)
	}
	if in.WebDAVPassword != nil && *in.WebDAVPassword != "" {
		pw := *in.WebDAVPassword
		enc, err := s.encryptSharePassword(pw)
		if err != nil {
			return cfg, err
		}
		cfg.webdavPassword = pw
		cfg.WebDAVPasswordEnc = enc
	}
	if in.LocalDir != nil {
		cfg.LocalDir = strings.TrimSpace(*in.LocalDir)
	}
	if in.EncryptionEnabled != nil {
		cfg.EncryptionEnabled = *in.EncryptionEnabled
	}
	if in.EncryptionPassword != nil && *in.EncryptionPassword != "" {
		pw := *in.EncryptionPassword
		enc, err := s.encryptSharePassword(pw)
		if err != nil {
			return cfg, err
		}
		cfg.encryptionPassword = pw
		cfg.EncryptionPasswordEnc = enc
	}
	if cfg.EncryptionEnabled && cfg.encryptionPassword == "" {
		return cfg, errStatus(http.StatusBadRequest, "开启端到端加密时需设置备份加密密码")
	}
	return cfg, nil
}

func (s *Server) buildBackupTarget(cfg storedBackupConfig) (BackupTarget, error) {
	switch cfg.Target {
	case "s3":
		return newS3BackupTarget(cfg.S3Endpoint, cfg.S3Region, cfg.S3Bucket, cfg.S3AccessKey, cfg.s3Secret, cfg.S3ForcePathStyle, s.backupHTTPClient)
	case "webdav":
		return newWebDAVBackupTarget(cfg.WebDAVURL, cfg.WebDAVUsername, cfg.webdavPassword, s.backupHTTPClient)
	case "local":
		return newLocalBackupTarget(cfg.LocalDir)
	default:
		return nil, errStatus(http.StatusBadRequest, "尚未配置备份存储目标")
	}
}

type BackupSnapshotMeta struct {
	ID         string   `json:"id"`
	CreatedAt  int64    `json:"created_at"`
	DBKey      string   `json:"db_key"`
	DBBytes    int64    `json:"db_bytes"`
	BlobsTotal int      `json:"blobs_total"`
	Encrypted  bool     `json:"encrypted"`
	Version    string   `json:"version"`
	Blobs      []string `json:"blobs"`
}

type backupRunDetail struct {
	SnapshotID    string `json:"snapshot_id,omitempty"`
	DBBytes       int64  `json:"db_bytes"`
	BlobsTotal    int    `json:"blobs_total"`
	BlobsUploaded int    `json:"blobs_uploaded"`
	Encrypted     bool   `json:"encrypted"`
	DurationMs    int64  `json:"duration_ms"`
	Error         string `json:"error,omitempty"`
}

type BackupRun struct {
	ID            int64  `json:"id"`
	Kind          string `json:"kind"`
	Target        string `json:"target"`
	Status        string `json:"status"`
	SnapshotID    string `json:"snapshot_id,omitempty"`
	SizeBytes     int64  `json:"size_bytes"`
	DBBytes       int64  `json:"db_bytes"`
	BlobsTotal    int    `json:"blobs_total"`
	BlobsUploaded int    `json:"blobs_uploaded"`
	Encrypted     bool   `json:"encrypted"`
	DurationMs    int64  `json:"duration_ms"`
	Error         string `json:"error,omitempty"`
	Detail        string `json:"detail,omitempty"`
	StartedAt     int64  `json:"started_at"`
	FinishedAt    *int64 `json:"finished_at"`
}

func scanBackupRunRow(row rowScanner) (BackupRun, error) {
	var r BackupRun
	var rawDetail string
	err := row.Scan(&r.ID, &r.Kind, &r.Target, &r.Status, &r.SizeBytes, &rawDetail, &r.StartedAt, &r.FinishedAt)
	if err != nil {
		return r, err
	}
	r.Detail = rawDetail
	var det backupRunDetail
	if json.Unmarshal([]byte(rawDetail), &det) == nil {
		r.SnapshotID = det.SnapshotID
		r.DBBytes = det.DBBytes
		r.BlobsTotal = det.BlobsTotal
		r.BlobsUploaded = det.BlobsUploaded
		r.Encrypted = det.Encrypted
		r.DurationMs = det.DurationMs
		r.Error = det.Error
	} else if r.Status == "error" && rawDetail != "" {
		r.Error = rawDetail
	}
	return r, nil
}

// vacuumInto creates an online transactionally consistent SQLite snapshot without pausing live traffic.
func (s *Server) vacuumInto(dstPath string) error {
	escaped := strings.ReplaceAll(filepath.ToSlash(dstPath), "'", "''")
	_, err := s.db.Exec(fmt.Sprintf("VACUUM INTO '%s'", escaped))
	return err
}

func writeCompressedSnapshotFile(dstPath, srcPath string, encrypt bool, password string) (int64, error) {
	src, err := os.Open(srcPath)
	if err != nil {
		return 0, err
	}
	defer src.Close()

	out, err := os.Create(dstPath)
	if err != nil {
		return 0, err
	}
	defer out.Close()

	if !encrypt {
		gz := gzip.NewWriter(out)
		if _, err := io.Copy(gz, src); err != nil {
			gz.Close()
			return 0, err
		}
		if err := gz.Close(); err != nil {
			return 0, err
		}
	} else {
		pr, pw := io.Pipe()
		errCh := make(chan error, 1)
		go func() {
			gz := gzip.NewWriter(pw)
			_, cerr := io.Copy(gz, src)
			if cerr == nil {
				cerr = gz.Close()
			}
			pw.CloseWithError(cerr)
			errCh <- cerr
		}()
		encErr := encryptCairnStream(out, pr, password)
		gzErr := <-errCh
		if encErr != nil {
			return 0, encErr
		}
		if gzErr != nil {
			return 0, gzErr
		}
	}

	if err := out.Sync(); err != nil {
		return 0, err
	}
	st, err := out.Stat()
	if err != nil {
		return 0, err
	}
	return st.Size(), nil
}

func remoteBlobKey(prefix, sha string, encrypted bool) string {
	ext := ".blob"
	if encrypted {
		ext = ".blob.enc"
	}
	return joinBackupKey(prefix, "blobs", sha[:2], sha+ext)
}

func distinctBlobsFromSnapshot(snapPath string) ([]string, error) {
	dsn := "file:" + filepath.ToSlash(snapPath) + "?_pragma=query_only(1)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	defer db.Close()

	rows, err := db.Query(`SELECT DISTINCT sha256 FROM attachments ORDER BY sha256`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	blobs := []string{}
	for rows.Next() {
		var sha string
		if err := rows.Scan(&sha); err != nil {
			return nil, err
		}
		if len(sha) == 64 {
			blobs = append(blobs, sha)
		}
	}
	return blobs, rows.Err()
}

func (s *Server) listRemoteSnapshots(ctx context.Context, target BackupTarget, prefix string) ([]BackupSnapshotMeta, error) {
	snapPrefix := joinBackupKey(prefix, "snapshots") + "/"
	objs, err := target.List(ctx, snapPrefix)
	if err != nil {
		return nil, err
	}
	snapshots := []BackupSnapshotMeta{}
	for _, obj := range objs {
		if !strings.HasSuffix(obj.Key, ".meta.json") {
			continue
		}
		rc, gerr := target.Get(ctx, obj.Key)
		if gerr != nil {
			continue
		}
		raw, rerr := io.ReadAll(io.LimitReader(rc, 4<<20))
		rc.Close()
		if rerr != nil {
			continue
		}
		var meta BackupSnapshotMeta
		if json.Unmarshal(raw, &meta) == nil && meta.ID != "" {
			if meta.Blobs == nil {
				meta.Blobs = []string{}
			}
			snapshots = append(snapshots, meta)
		}
	}
	slices.SortFunc(snapshots, func(a, b BackupSnapshotMeta) int {
		if c := cmp.Compare(b.CreatedAt, a.CreatedAt); c != 0 {
			return c
		}
		return strings.Compare(b.ID, a.ID)
	})
	return snapshots, nil
}

// executeBackup runs an online hot backup (Step A: VACUUM INTO + gzip/CAIRNENC1, Step B: incremental SHA-256 blob dedup, Step C: meta.json + retain_count pruning).
func (s *Server) executeBackup(ctx context.Context, kind string) (*BackupRun, error) {
	s.backupRunMu.Lock()
	defer s.backupRunMu.Unlock()

	s.dbMu.RLock()
	cfg := s.loadBackupConfig()
	s.dbMu.RUnlock()

	target, err := s.buildBackupTarget(cfg)
	if err != nil {
		return nil, err
	}
	if cfg.EncryptionEnabled && cfg.encryptionPassword == "" {
		return nil, errStatus(http.StatusBadRequest, "备份已开启加密但未配置加密密码")
	}

	startedAt := now()
	var runID int64
	s.dbMu.RLock()
	res, ierr := s.db.Exec(`INSERT INTO backup_runs(kind, target, status, size_bytes, detail, started_at)
VALUES(?, ?, 'running', 0, '{}', ?)`, kind, cfg.Target, startedAt)
	if ierr == nil {
		runID, _ = res.LastInsertId()
	}
	s.dbMu.RUnlock()
	if ierr != nil {
		return nil, ierr
	}

	var (
		det       = backupRunDetail{Encrypted: cfg.EncryptionEnabled}
		totalSize int64
	)

	runErr := func() error {
		tmpDir, err := os.MkdirTemp("", "cairn-backup-*")
		if err != nil {
			return err
		}
		defer os.RemoveAll(tmpDir)

		// Step A: Online consistent SQLite snapshot via VACUUM INTO
		rawSnapPath := filepath.Join(tmpDir, "snap.db")
		s.dbMu.RLock()
		vacErr := s.vacuumInto(rawSnapPath)
		s.dbMu.RUnlock()
		if vacErr != nil {
			return fmt.Errorf("生成在线一致性数据库快照失败: %w", vacErr)
		}

		blobs, err := distinctBlobsFromSnapshot(rawSnapPath)
		if err != nil {
			return err
		}
		det.BlobsTotal = len(blobs)

		tsTag := time.UnixMilli(startedAt).UTC().Format("20060102T150405Z")
		snapID := tsTag + "-" + randString(8)
		det.SnapshotID = snapID

		dbUploadPath := filepath.Join(tmpDir, "snap.upload")
		dbSize, err := writeCompressedSnapshotFile(dbUploadPath, rawSnapPath, cfg.EncryptionEnabled, cfg.encryptionPassword)
		if err != nil {
			return err
		}
		det.DBBytes = dbSize
		totalSize += dbSize

		dbExt := ".db.gz"
		if cfg.EncryptionEnabled {
			dbExt = ".db.gz.enc"
		}
		dbKey := joinBackupKey(cfg.Prefix, "snapshots", snapID+dbExt)
		dbFile, err := os.Open(dbUploadPath)
		if err != nil {
			return err
		}
		putErr := target.Put(ctx, dbKey, dbFile, dbSize, "application/octet-stream")
		dbFile.Close()
		if putErr != nil {
			return putErr
		}

		// Step B: Incremental SHA-256 blob deduplication — upload ONLY missing blobs
		existingKeys := map[string]bool{}
		if cfg.Target != "webdav" {
			if listed, lerr := target.List(ctx, joinBackupKey(cfg.Prefix, "blobs")+"/"); lerr == nil {
				for _, obj := range listed {
					existingKeys[obj.Key] = true
				}
			}
		}

		for _, sha := range blobs {
			bKey := remoteBlobKey(cfg.Prefix, sha, cfg.EncryptionEnabled)
			if existingKeys[bKey] {
				continue
			}
			exists, eerr := target.Exists(ctx, bKey)
			if eerr == nil && exists {
				existingKeys[bKey] = true
				continue
			}

			localBlob := s.blobPath(sha)
			if !cfg.EncryptionEnabled {
				bf, oerr := os.Open(localBlob)
				if oerr != nil {
					return fmt.Errorf("读取本地附件 %s 失败: %w", sha[:12], oerr)
				}
				st, serr := bf.Stat()
				if serr != nil {
					bf.Close()
					return serr
				}
				perr := target.Put(ctx, bKey, bf, st.Size(), "application/octet-stream")
				bf.Close()
				if perr != nil {
					return perr
				}
				totalSize += st.Size()
			} else {
				encBlobPath := filepath.Join(tmpDir, "blob.upload")
				encSize, cerr := writeCompressedSnapshotFile(encBlobPath, localBlob, true, cfg.encryptionPassword)
				if cerr != nil {
					return fmt.Errorf("加密附件 %s 失败: %w", sha[:12], cerr)
				}
				ef, oerr := os.Open(encBlobPath)
				if oerr != nil {
					return oerr
				}
				perr := target.Put(ctx, bKey, ef, encSize, "application/octet-stream")
				ef.Close()
				_ = os.Remove(encBlobPath)
				if perr != nil {
					return perr
				}
				totalSize += encSize
			}
			existingKeys[bKey] = true
			det.BlobsUploaded++
		}

		// Step C: Upload .meta.json last (commits the snapshot atomically) & prune old snapshots beyond retain_count
		meta := BackupSnapshotMeta{
			ID:         snapID,
			CreatedAt:  startedAt,
			DBKey:      dbKey,
			DBBytes:    dbSize,
			BlobsTotal: len(blobs),
			Encrypted:  cfg.EncryptionEnabled,
			Version:    nonEmpty(s.cfg.Version, "v2"),
			Blobs:      blobs,
		}
		metaBytes, _ := json.MarshalIndent(meta, "", "  ")
		metaKey := joinBackupKey(cfg.Prefix, "snapshots", snapID+".meta.json")
		if err := target.Put(ctx, metaKey, bytes.NewReader(metaBytes), int64(len(metaBytes)), "application/json"); err != nil {
			return err
		}

		if cfg.RetainCount >= 1 {
			if allSnaps, lerr := s.listRemoteSnapshots(ctx, target, cfg.Prefix); lerr == nil && len(allSnaps) > cfg.RetainCount {
				keep := allSnaps[:cfg.RetainCount]
				prune := allSnaps[cfg.RetainCount:]
				keptBlobKeys := map[string]bool{}
				for _, ks := range keep {
					for _, bsha := range ks.Blobs {
						if len(bsha) == 64 {
							keptBlobKeys[remoteBlobKey(cfg.Prefix, bsha, ks.Encrypted)] = true
						}
					}
				}
				for _, old := range prune {
					oldMetaKey := joinBackupKey(cfg.Prefix, "snapshots", old.ID+".meta.json")
					_ = target.Delete(ctx, oldMetaKey)
					oldDBKey := old.DBKey
					if oldDBKey == "" {
						ext := ".db.gz"
						if old.Encrypted {
							ext = ".db.gz.enc"
						}
						oldDBKey = joinBackupKey(cfg.Prefix, "snapshots", old.ID+ext)
					}
					_ = target.Delete(ctx, oldDBKey)
					for _, bsha := range old.Blobs {
						if len(bsha) == 64 {
							bk := remoteBlobKey(cfg.Prefix, bsha, old.Encrypted)
							if !keptBlobKeys[bk] {
								_ = target.Delete(ctx, bk)
							}
						}
					}
				}
			}
		}
		return nil
	}()

	finishedAt := now()
	det.DurationMs = max(1, finishedAt-startedAt)
	status := "success"
	if runErr != nil {
		status = "error"
		det.Error = runErr.Error()
	}
	detBytes, _ := json.Marshal(det)

	var out BackupRun
	s.dbMu.RLock()
	_, _ = s.db.Exec(`UPDATE backup_runs SET status = ?, size_bytes = ?, detail = ?, finished_at = ? WHERE id = ?`,
		status, totalSize, string(detBytes), finishedAt, runID)
	out, _ = scanBackupRunRow(s.roDB().QueryRow(`SELECT id, kind, target, status, size_bytes, detail, started_at, finished_at
FROM backup_runs WHERE id = ?`, runID))
	s.dbMu.RUnlock()

	if runErr != nil {
		return &out, runErr
	}
	return &out, nil
}

// ---------- Background 15-Minute Scheduler ----------

func scheduleDuration(sched string) (time.Duration, bool) {
	switch sched {
	case "6h":
		return 6 * time.Hour, true
	case "daily":
		return 24 * time.Hour, true
	case "weekly":
		return 7 * 24 * time.Hour, true
	default:
		return 0, false
	}
}

func (s *Server) checkScheduledBackup(ctx context.Context, nowMs int64) (bool, error) {
	s.dbMu.RLock()
	cfg := s.loadBackupConfig()
	if !cfg.Enabled || cfg.Target == "none" {
		s.dbMu.RUnlock()
		return false, nil
	}
	interval, ok := scheduleDuration(cfg.Schedule)
	if !ok {
		s.dbMu.RUnlock()
		return false, nil
	}
	var lastSuccess int64
	_ = s.roDB().QueryRow(`SELECT COALESCE(MAX(started_at), 0) FROM backup_runs WHERE status = 'success'`).Scan(&lastSuccess)
	s.dbMu.RUnlock()

	if lastSuccess > 0 && nowMs-lastSuccess < interval.Milliseconds() {
		return false, nil
	}
	run, err := s.executeBackup(ctx, "scheduled")
	if err != nil {
		s.dbMu.RLock()
		s.audit("system", "backup.scheduled.fail", cfg.Target, "", map[string]any{"error": err.Error()})
		s.dbMu.RUnlock()
		return true, err
	}
	s.dbMu.RLock()
	s.audit("system", "backup.run", run.SnapshotID, "", map[string]any{
		"kind":           "scheduled",
		"target":         cfg.Target,
		"db_bytes":       run.DBBytes,
		"blobs_uploaded": run.BlobsUploaded,
	})
	s.dbMu.RUnlock()
	return true, nil
}

func (s *Server) backupLoop() {
	t := time.NewTicker(15 * time.Minute)
	defer t.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-t.C:
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
			if _, err := s.checkScheduledBackup(ctx, now()); err != nil {
				log.Printf("scheduled backup failed: %v", err)
			}
			cancel()
		}
	}
}

// ---------- Admin Backup HTTP Endpoints ----------

// GET /api/backup/config
func (s *Server) getBackupConfig(w http.ResponseWriter, r *http.Request) {
	cfg := s.loadBackupConfig()
	writeJSON(w, http.StatusOK, cfg.toView())
}

// PUT /api/backup/config
func (s *Server) saveBackupConfig(w http.ResponseWriter, r *http.Request) {
	var in backupConfigInput
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	merged, err := s.mergeBackupConfig(s.loadBackupConfig(), in)
	if err != nil {
		writeError(w, err, r)
		return
	}
	raw, err := json.Marshal(merged)
	if err != nil {
		serverError(w, r, err)
		return
	}
	if err := s.setSetting(backupSettingKey, string(raw)); err != nil {
		serverError(w, r, err)
		return
	}
	s.audit("admin", "backup.config.update", merged.Target, s.clientIP(r), map[string]any{
		"enabled":   merged.Enabled,
		"target":    merged.Target,
		"schedule":  merged.Schedule,
		"encrypted": merged.EncryptionEnabled,
	})
	writeJSON(w, http.StatusOK, merged.toView())
}

// POST /api/backup/test
func (s *Server) testBackupTarget(w http.ResponseWriter, r *http.Request) {
	cfg := s.loadBackupConfig()
	if r.ContentLength != 0 && r.Body != nil {
		bodyBytes, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if trimmed := strings.TrimSpace(string(bodyBytes)); trimmed != "" && trimmed != "{}" {
			var in backupConfigInput
			if err := json.Unmarshal(bodyBytes, &in); err != nil {
				httpError(w, http.StatusBadRequest, "请求格式错误")
				return
			}
			var merr error
			cfg, merr = s.mergeBackupConfig(cfg, in)
			if merr != nil {
				writeError(w, merr, r)
				return
			}
		}
	}

	target, err := s.buildBackupTarget(cfg)
	if err != nil {
		writeError(w, err, r)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	start := time.Now()
	probeKey := joinBackupKey(cfg.Prefix, ".cairn-probe")
	probePayload := []byte("cairn-probe-" + randString(16))
	if err := target.Put(ctx, probeKey, bytes.NewReader(probePayload), int64(len(probePayload)), "text/plain"); err != nil {
		httpError(w, http.StatusBadGateway, "写入测试失败："+err.Error())
		return
	}
	rc, err := target.Get(ctx, probeKey)
	if err != nil {
		_ = target.Delete(ctx, probeKey)
		httpError(w, http.StatusBadGateway, "读取测试失败："+err.Error())
		return
	}
	got, rerr := io.ReadAll(io.LimitReader(rc, 1024))
	rc.Close()
	if rerr != nil || !bytes.Equal(got, probePayload) {
		_ = target.Delete(ctx, probeKey)
		httpError(w, http.StatusBadGateway, "校验探针内容不一致")
		return
	}
	if err := target.Delete(ctx, probeKey); err != nil {
		httpError(w, http.StatusBadGateway, "清理由探针文件失败："+err.Error())
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"latency_ms": max(1, time.Since(start).Milliseconds()),
	})
}

// POST /api/backup/run (runs under requireAdminWithDBLock without outer dbMu.RLock)
func (s *Server) runBackupHandler(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Minute)
	defer cancel()

	run, err := s.executeBackup(ctx, "manual")
	if err != nil {
		s.dbMu.RLock()
		s.audit("admin", "backup.run.fail", "", s.clientIP(r), map[string]any{"error": err.Error()})
		s.dbMu.RUnlock()
		var ae *apiError
		if errors.As(err, &ae) {
			httpError(w, ae.status, ae.msg)
			return
		}
		writeJSON(w, http.StatusBadGateway, map[string]any{
			"error": "备份执行失败：" + err.Error(),
			"run":   run,
		})
		return
	}
	s.dbMu.RLock()
	s.audit("admin", "backup.run", run.SnapshotID, s.clientIP(r), map[string]any{
		"target":         run.Target,
		"db_bytes":       run.DBBytes,
		"blobs_total":    run.BlobsTotal,
		"blobs_uploaded": run.BlobsUploaded,
		"encrypted":      run.Encrypted,
	})
	s.dbMu.RUnlock()
	writeJSON(w, http.StatusOK, run)
}

// GET /api/backup/runs
func (s *Server) listBackupRuns(w http.ResponseWriter, r *http.Request) {
	rows, err := s.roDB().Query(`SELECT id, kind, target, status, size_bytes, detail, started_at, finished_at
FROM backup_runs ORDER BY id DESC LIMIT 50`)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	runs := []BackupRun{}
	for rows.Next() {
		item, serr := scanBackupRunRow(rows)
		if serr != nil {
			serverError(w, r, serr)
			return
		}
		runs = append(runs, item)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"runs": runs})
}

// GET /api/backup/snapshots
func (s *Server) listBackupSnapshots(w http.ResponseWriter, r *http.Request) {
	cfg := s.loadBackupConfig()
	if cfg.Target == "" || cfg.Target == "none" {
		writeJSON(w, http.StatusOK, map[string]any{"snapshots": []BackupSnapshotMeta{}})
		return
	}
	target, err := s.buildBackupTarget(cfg)
	if err != nil {
		writeError(w, err, r)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()

	snaps, err := s.listRemoteSnapshots(ctx, target, cfg.Prefix)
	if err != nil {
		httpError(w, http.StatusBadGateway, "读取远端快照列表失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"snapshots": snaps})
}

func decodeRemoteStreamToFile(dstPath string, src io.Reader, encrypted bool, password string, gunzip bool) (string, error) {
	out, err := os.Create(dstPath)
	if err != nil {
		return "", err
	}
	defer out.Close()

	var plainReader io.Reader = src
	var tmpPlainPath string
	if encrypted {
		tmpPlainPath = dstPath + ".dec"
		defer os.Remove(tmpPlainPath)
		decFile, cerr := os.Create(tmpPlainPath)
		if cerr != nil {
			return "", cerr
		}
		if derr := decryptCairnStream(decFile, src, password); derr != nil {
			decFile.Close()
			return "", derr
		}
		if _, serr := decFile.Seek(0, io.SeekStart); serr != nil {
			decFile.Close()
			return "", serr
		}
		defer decFile.Close()
		plainReader = decFile
	}

	h := sha256.New()
	if gunzip {
		gz, gerr := gzip.NewReader(plainReader)
		if gerr != nil {
			return "", fmt.Errorf("解压快照数据失败: %w", gerr)
		}
		defer gz.Close()
		if _, cerr := io.Copy(io.MultiWriter(out, h), gz); cerr != nil {
			return "", fmt.Errorf("解压读取失败: %w", cerr)
		}
	} else {
		if _, cerr := io.Copy(io.MultiWriter(out, h), plainReader); cerr != nil {
			return "", cerr
		}
	}
	if err := out.Sync(); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func verifyLocalBlobSHA(path, wantSHA string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return false
	}
	return strings.EqualFold(hex.EncodeToString(h.Sum(nil)), wantSHA)
}

func verifyStagingSQLiteDB(stagingPath string) error {
	dsn := "file:" + filepath.ToSlash(stagingPath) + "?_pragma=busy_timeout(5000)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return err
	}
	var integrity string
	qerr := db.QueryRow(`PRAGMA integrity_check`).Scan(&integrity)
	var hasNodes int
	_ = db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'nodes'`).Scan(&hasNodes)
	_ = db.Close()
	_ = os.Remove(stagingPath + "-wal")
	_ = os.Remove(stagingPath + "-shm")
	if qerr != nil {
		return fmt.Errorf("快照数据库完整性检查失败: %w", qerr)
	}
	if !strings.EqualFold(strings.TrimSpace(integrity), "ok") || hasNodes == 0 {
		return fmt.Errorf("快照数据库完整性校验未通过 (%s)", integrity)
	}
	return nil
}

func isValidHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

// POST /api/backup/restore (runs under requireAdminWithDBLock without outer dbMu.RLock)
func (s *Server) restoreBackupHandler(w http.ResponseWriter, r *http.Request) {
	var in struct {
		SnapshotID         string `json:"snapshot_id"`
		EncryptionPassword string `json:"encryption_password"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	snapID := strings.TrimSpace(in.SnapshotID)
	if snapID == "" || strings.ContainsAny(snapID, `/\`) || strings.Contains(snapID, "..") {
		httpError(w, http.StatusBadRequest, "无效的快照 ID")
		return
	}

	s.backupRunMu.Lock()
	defer s.backupRunMu.Unlock()

	s.dbMu.RLock()
	cfg := s.loadBackupConfig()
	savedBackupRaw, hasSavedBackup := s.getSetting(backupSettingKey)
	prevSecretHex, _ := s.getSetting("session_secret")
	var savedSession *struct {
		id, userID, tokenHash, ua, ip string
		createdAt, lastSeen           int64
		expiresAt                     int64
	}
	if sid, ok := s.currentSessionID(r); ok && sid != "" {
		var sr struct {
			id, userID, tokenHash, ua, ip string
			createdAt, lastSeen           int64
			expiresAt                     int64
		}
		if s.roDB().QueryRow(`SELECT id, user_id, token_hash, user_agent, ip, created_at, last_seen, expires_at FROM sessions WHERE id = ?`, sid).
			Scan(&sr.id, &sr.userID, &sr.tokenHash, &sr.ua, &sr.ip, &sr.createdAt, &sr.lastSeen, &sr.expiresAt) == nil {
			savedSession = &sr
		}
	}
	s.dbMu.RUnlock()

	target, err := s.buildBackupTarget(cfg)
	if err != nil {
		writeError(w, err, r)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Minute)
	defer cancel()

	// 1. Download snapshot .meta.json
	metaKey := joinBackupKey(cfg.Prefix, "snapshots", snapID+".meta.json")
	metaRC, err := target.Get(ctx, metaKey)
	if errors.Is(err, errBackupObjectNotFound) {
		httpError(w, http.StatusNotFound, "远端未找到指定快照")
		return
	} else if err != nil {
		httpError(w, http.StatusBadGateway, "下载快照元数据失败："+err.Error())
		return
	}
	metaRaw, merr := io.ReadAll(io.LimitReader(metaRC, 8<<20))
	metaRC.Close()
	if merr != nil {
		httpError(w, http.StatusBadGateway, "读取快照元数据失败")
		return
	}
	var meta BackupSnapshotMeta
	if err := json.Unmarshal(metaRaw, &meta); err != nil || meta.ID == "" {
		httpError(w, http.StatusBadGateway, "快照元数据格式无效")
		return
	}

	decPassword := strings.TrimSpace(in.EncryptionPassword)
	if decPassword == "" {
		decPassword = cfg.encryptionPassword
	}
	if meta.Encrypted && decPassword == "" {
		httpError(w, http.StatusBadRequest, "该快照已加密，请输入备份解密密码")
		return
	}

	// 2. Stage & verify SQLite database inside DataDir (same volume for atomic rename)
	stageDir, err := os.MkdirTemp(s.cfg.DataDir, ".restore-*")
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer os.RemoveAll(stageDir)

	dbKey := meta.DBKey
	if dbKey == "" {
		ext := ".db.gz"
		if meta.Encrypted {
			ext = ".db.gz.enc"
		}
		dbKey = joinBackupKey(cfg.Prefix, "snapshots", snapID+ext)
	}
	dbRC, err := target.Get(ctx, dbKey)
	if err != nil {
		httpError(w, http.StatusBadGateway, "下载快照数据库失败："+err.Error())
		return
	}
	stagingDBPath := filepath.Join(stageDir, "staging.db")
	_, decErr := decodeRemoteStreamToFile(stagingDBPath, dbRC, meta.Encrypted, decPassword, true)
	dbRC.Close()
	if decErr != nil {
		if errors.Is(decErr, errBackupDecryptFailed) {
			httpError(w, http.StatusBadRequest, decErr.Error())
			return
		}
		httpError(w, http.StatusBadRequest, "快照解密或解压失败："+decErr.Error())
		return
	}
	if err := verifyStagingSQLiteDB(stagingDBPath); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}

	// 3. Download and verify SHA-256 of any missing attachment blobs BEFORE touching live DB
	restoredBlobs := 0
	for _, sha := range meta.Blobs {
		sha = strings.ToLower(strings.TrimSpace(sha))
		if !isValidHex64(sha) {
			continue
		}
		dstBlob := s.blobPath(sha)
		if verifyLocalBlobSHA(dstBlob, sha) {
			continue
		}

		bKey := remoteBlobKey(cfg.Prefix, sha, meta.Encrypted)
		bRC, berr := target.Get(ctx, bKey)
		if berr != nil {
			httpError(w, http.StatusBadGateway, fmt.Sprintf("下载缺失附件 %s 失败: %v", sha[:12], berr))
			return
		}
		tmpBlob := filepath.Join(stageDir, "blob-"+sha)
		gotSHA, derr := decodeRemoteStreamToFile(tmpBlob, bRC, meta.Encrypted, decPassword, meta.Encrypted)
		bRC.Close()
		if derr != nil {
			httpError(w, http.StatusBadRequest, fmt.Sprintf("解密附件 %s 失败: %v", sha[:12], derr))
			return
		}
		if !strings.EqualFold(gotSHA, sha) {
			httpError(w, http.StatusBadGateway, fmt.Sprintf("附件 %s SHA-256 完整性校验不匹配", sha[:12]))
			return
		}

		s.blobMu.Lock()
		if err := os.MkdirAll(filepath.Dir(dstBlob), 0o755); err != nil {
			s.blobMu.Unlock()
			serverError(w, r, err)
			return
		}
		if err := os.Rename(tmpBlob, dstBlob); err != nil {
			s.blobMu.Unlock()
			serverError(w, r, err)
			return
		}
		s.blobMu.Unlock()
		restoredBlobs++
	}

	// 4. Exclusive DB swap lock: close dual pools, replace qingjian.db, remove stale -wal/-shm, reopen & migrate
	liveDBPath := filepath.Join(s.cfg.DataDir, "qingjian.db")
	backupLivePath := filepath.Join(stageDir, "pre-restore.db")

	s.dbMu.Lock()
	if s.readDB != nil {
		_ = s.readDB.Close()
		s.readDB = nil
	}
	if s.db != nil {
		_ = s.db.Close()
		s.db = nil
	}
	_ = os.Remove(liveDBPath + "-wal")
	_ = os.Remove(liveDBPath + "-shm")

	hadLive := false
	if _, serr := os.Stat(liveDBPath); serr == nil {
		if rerr := os.Rename(liveDBPath, backupLivePath); rerr != nil {
			// Fallback recover pools
			if wdb, rdb, oerr := openDualDB(s.cfg.DataDir); oerr == nil {
				s.db, s.readDB = wdb, rdb
			}
			s.dbMu.Unlock()
			serverError(w, r, fmt.Errorf("挂起旧数据库文件失败: %w", rerr))
			return
		}
		hadLive = true
	}

	swapErr := os.Rename(stagingDBPath, liveDBPath)
	var newWriteDB, newReadDB *sql.DB
	if swapErr == nil {
		newWriteDB, newReadDB, swapErr = openDualDB(s.cfg.DataDir)
	}
	if swapErr != nil {
		_ = os.Remove(liveDBPath)
		_ = os.Remove(liveDBPath + "-wal")
		_ = os.Remove(liveDBPath + "-shm")
		if hadLive {
			_ = os.Rename(backupLivePath, liveDBPath)
		}
		if wdb, rdb, oerr := openDualDB(s.cfg.DataDir); oerr == nil {
			s.db, s.readDB = wdb, rdb
		}
		s.dbMu.Unlock()
		serverError(w, r, fmt.Errorf("切换快照数据库失败: %w", swapErr))
		return
	}

	s.db = newWriteDB
	s.readDB = newReadDB

	// Clean up any in-flight 'running' backup_runs row captured inside VACUUM INTO
	_, _ = s.db.Exec(`UPDATE backup_runs SET status = 'success', finished_at = COALESCE(finished_at, started_at) WHERE status = 'running'`)
	if hasSavedBackup {
		_ = s.setSetting(backupSettingKey, savedBackupRaw)
	}
	_ = s.initAuth()

	newSecretHex, _ := s.getSetting("session_secret")
	sameAuthKey := newSecretHex == prevSecretHex
	restoredExistingSession := false
	if sameAuthKey && savedSession != nil && savedSession.userID != "" {
		var activeAdmin int
		_ = s.roDB().QueryRow(`SELECT COUNT(*) FROM users WHERE id = ? AND role = 'admin' AND disabled = 0`, savedSession.userID).Scan(&activeAdmin)
		if activeAdmin > 0 {
			if _, serr := s.db.Exec(`INSERT INTO sessions(id, user_id, token_hash, user_agent, ip, created_at, last_seen, expires_at)
VALUES(?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id, token_hash = excluded.token_hash, last_seen = excluded.last_seen, expires_at = excluded.expires_at`,
				savedSession.id, savedSession.userID, savedSession.tokenHash, savedSession.ua, savedSession.ip,
				savedSession.createdAt, now(), savedSession.expiresAt); serr == nil {
				restoredExistingSession = true
			}
		}
	}
	if !restoredExistingSession {
		var fallbackAdminID string
		_ = s.roDB().QueryRow(`SELECT id FROM users WHERE role = 'admin' AND disabled = 0 ORDER BY created_at ASC LIMIT 1`).Scan(&fallbackAdminID)
		if fallbackAdminID != "" {
			_, _ = s.issueSessionForUser(w, r, fallbackAdminID)
		}
	}

	actor := "admin"
	if cur := s.currentUser(r); cur != nil {
		actor = cur.Username
	}
	s.audit(actor, "backup.restore", meta.ID, s.clientIP(r), map[string]any{
		"restored_blobs": restoredBlobs,
		"encrypted":      meta.Encrypted,
	})
	s.dbMu.Unlock()

	if s.events != nil {
		s.events.publish(map[string]any{"type": "tree.changed", "client_id": "backup"})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"snapshot_id":    meta.ID,
		"restored_blobs": restoredBlobs,
	})
}

// GET /api/backup/download-db
func (s *Server) downloadDBSnapshot(w http.ResponseWriter, r *http.Request) {
	tmpDir, err := os.MkdirTemp("", "cairn-dl-*")
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer os.RemoveAll(tmpDir)

	snapPath := filepath.Join(tmpDir, "snapshot.db")
	if err := s.vacuumInto(snapPath); err != nil {
		serverError(w, r, err)
		return
	}
	f, err := os.Open(snapPath)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		serverError(w, r, err)
		return
	}

	filename := "cairn-snapshot-" + time.Now().Format("20060102") + ".db"
	s.audit("admin", "backup.download_db", filename, s.clientIP(r), map[string]any{"size_bytes": st.Size()})

	hd := w.Header()
	hd.Set("Content-Type", "application/octet-stream")
	hd.Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filename))
	hd.Set("Cache-Control", "no-store")
	http.ServeContent(w, r, filename, st.ModTime(), f)
}
