package server

import (
	"cmp"
	"database/sql"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type Config struct {
	Addr          string
	DataDir       string
	AdminUser     string
	AdminPassword string
	AllowRegister *bool
	MaxUploadMB   int64
	TrustProxy    bool
	TrashDays     int
	Version       string
	// draw.io editor: either a URL (default embed.diagrams.net) or a local directory with
	// the draw.io webapp, which is then served from /drawio/.
	DrawioURL string
	DrawioDir string
	// Excalidraw assets (fonts/CDN): either a CDN/base URL or a local directory served from /excalidraw-assets/.
	ExcalidrawURL string
	ExcalidrawDir string
}

type Server struct {
	cfg                 Config
	dbMu                sync.RWMutex // guards live SQLite dual-pool access against online hot restore swap
	db                  *sql.DB      // serialized write pool (MaxOpenConns=1, _txlock=immediate)
	readDB              *sql.DB      // concurrent read-only WAL pool (query_only=1)
	filesDir            string
	static              fs.FS
	cachedCSP           string
	authMu              sync.RWMutex
	secret              []byte
	defaultAdminUser    string
	bootstrapEnvAdminID string
	pwCache             sync.Map               // userID -> []byte keyed digest of verified (password_hash|pw)
	pwFingerprint       []byte                 // kept for bare unit-test Server instances
	storedHash          string                 // kept for bare unit-test Server instances
	pwVerified          atomic.Pointer[[]byte] // kept for bare unit-test Server instances
	sessionCache        shardedSessionCache
	mcpGrantCache       shardedMCPGrantCache
	treeCache           repoTreeCache
	limiter             *loginLimiter
	formLimiter         *formRateLimiter
	challenges          *challengeStore
	backupRunMu         sync.Mutex
	backupHTTPClient    *http.Client // optional custom HTTP client for S3/WebDAV tests
	events              *eventHub
	blobMu              sync.Mutex // serialises blob creation against attachment cleanup
	icons               iconSets
	stop                chan struct{}  // closed by Close: background workers return
	workers             sync.WaitGroup // workers that use the database (Close waits for them)
	indexDone           chan struct{}
}

func New(cfg Config, static fs.FS) (*Server, error) {
	if err := os.MkdirAll(cfg.DataDir, 0o755); err != nil {
		return nil, err
	}
	filesDir := filepath.Join(cfg.DataDir, "files")
	if err := os.MkdirAll(filepath.Join(filesDir, "tmp"), 0o755); err != nil {
		return nil, err
	}
	writeDB, readDB, err := openDualDB(cfg.DataDir)
	if err != nil {
		return nil, err
	}
	closeBoth := func() {
		readDB.Close()
		writeDB.Close()
	}
	s := &Server{
		cfg:         cfg,
		db:          writeDB,
		readDB:      readDB,
		filesDir:    filesDir,
		static:      static,
		limiter:     newLoginLimiter(),
		formLimiter: newFormRateLimiter(),
		challenges:  newChallengeStore(),
		events:      newEventHub(),
		stop:        make(chan struct{}),
		indexDone:   make(chan struct{}),
	}
	s.cachedCSP = s.buildPageCSP()
	if err := s.initAuth(); err != nil {
		closeBoth()
		return nil, err
	}
	if err := s.backfillLinks(); err != nil {
		closeBoth()
		return nil, err
	}
	if err := s.backfillTableIndex(); err != nil {
		closeBoth()
		return nil, err
	}
	if err := s.seedBuiltinTemplates(); err != nil {
		closeBoth()
		return nil, err
	}
	s.workers.Add(4)
	go func() {
		defer s.workers.Done()
		s.housekeeping()
	}()
	go func() {
		defer s.workers.Done()
		s.indexLoop()
	}()
	go func() {
		defer s.workers.Done()
		s.compactVersions()
	}()
	go func() {
		defer s.workers.Done()
		s.backupLoop()
	}()
	return s, nil
}

func (s *Server) clearAllCaches() {
	if s == nil {
		return
	}
	s.sessionCache.clear()
	s.mcpGrantCache.clear()
	s.treeCache.clear()
	if s.events != nil {
		s.events.clearACLCache()
	}
}

func (s *Server) invalidateRepoCaches(repoID string) {
	if s == nil {
		return
	}
	s.treeCache.invalidate(repoID)
	if s.events != nil {
		s.events.invalidateRepoACL(repoID)
	}
}

func (s *Server) Close() error {
	close(s.stop)
	if s.events != nil {
		s.events.closeAll()
	}
	s.workers.Wait()
	if s.db != nil {
		s.flushSessionTouches()
		s.flushMCPTouches()
		_, _ = s.db.Exec(`PRAGMA optimize`)
	}
	var err1, err2 error
	if s.readDB != nil {
		err1 = s.readDB.Close()
	}
	if s.db != nil {
		_, _ = s.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
		err2 = s.db.Close()
	}
	return cmp.Or(err1, err2)
}

func (s *Server) requireAuthNoOuterDBLock(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.dbMu.RLock()
		sid, u, ok := s.currentUserFromSession(r, true)
		s.dbMu.RUnlock()
		if !ok || u == nil || u.Disabled {
			httpError(w, http.StatusUnauthorized, "未登录")
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead && !s.sameOrigin(r) {
			httpError(w, http.StatusForbidden, "跨站请求被拒绝")
			return
		}
		h(w, s.withAuthContext(r, u, sid))
	})
}

func (s *Server) requireSysAdminNoOuterDBLock(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.dbMu.RLock()
		sid, u, ok := s.currentUserFromSession(r, true)
		s.dbMu.RUnlock()
		if !ok || u == nil || u.Disabled {
			httpError(w, http.StatusUnauthorized, "未登录")
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead && !s.sameOrigin(r) {
			httpError(w, http.StatusForbidden, "跨站请求被拒绝")
			return
		}
		if u.Role != "admin" {
			httpError(w, http.StatusForbidden, "需要管理员权限")
			return
		}
		h(w, s.withAuthContext(r, u, sid))
	})
}

func (s *Server) withDBReadLock(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/events", "/api/backup/run", "/api/backup/restore", "/api/auth/login":
			h.ServeHTTP(w, r)
			return
		}
		s.dbMu.RLock()
		defer s.dbMu.RUnlock()
		h.ServeHTTP(w, r)
	})
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	a := s.requireAuth
	aNoLock := s.requireAuthNoOuterDBLock
	adm := s.requireSysAdmin
	admNoLock := s.requireSysAdminNoOuterDBLock
	s.registerClipper(mux)

	mux.HandleFunc("POST /api/auth/login", s.handleLogin)
	mux.HandleFunc("POST /api/auth/register", s.handleRegister)
	mux.HandleFunc("POST /api/auth/logout", s.handleLogout)
	mux.HandleFunc("GET /api/auth/me", s.handleMe)
	mux.Handle("PATCH /api/auth/profile", a(s.handleUpdateProfile))
	mux.Handle("POST /api/auth/password", a(s.handleChangePassword))
	mux.Handle("GET /api/auth/sessions", a(s.listSessions))
	mux.Handle("DELETE /api/auth/sessions/{id}", a(s.revokeSession))
	mux.Handle("POST /api/auth/sessions/revoke-others", a(s.revokeOtherSessions))
	mux.Handle("POST /api/auth/totp/setup", a(s.handleTOTPSetup))
	mux.Handle("POST /api/auth/totp/enable", a(s.handleTOTPEnable))
	mux.Handle("POST /api/auth/totp/disable", a(s.handleTOTPDisable))
	mux.Handle("GET /api/auth/passkeys", a(s.listPasskeys))
	mux.Handle("POST /api/auth/passkeys/register/begin", a(s.beginPasskeyRegister))
	mux.Handle("POST /api/auth/passkeys/register/finish", a(s.finishPasskeyRegister))
	mux.Handle("DELETE /api/auth/passkeys/{id}", a(s.deletePasskey))
	mux.HandleFunc("POST /api/auth/passkeys/login/begin", s.beginPasskeyLogin)
	mux.HandleFunc("POST /api/auth/passkeys/login/finish", s.finishPasskeyLogin)

	mux.Handle("GET /api/admin/users", adm(s.adminListUsers))
	mux.Handle("POST /api/admin/users", adm(s.adminCreateUser))
	mux.Handle("PATCH /api/admin/users/{id}", adm(s.adminUpdateUser))
	mux.Handle("DELETE /api/admin/users/{id}", adm(s.adminDeleteUser))
	mux.Handle("GET /api/audit-logs", adm(s.listAuditLogs))
	mux.Handle("PATCH /api/settings", adm(s.updateSettings))
	mux.Handle("GET /api/users/lookup", a(s.lookupUsers))

	mux.Handle("GET /api/repos", a(s.listRepos))
	mux.Handle("POST /api/repos", a(s.createRepo))
	mux.Handle("GET /api/repos/{id}", a(s.getRepo))
	mux.Handle("PATCH /api/repos/{id}", a(s.updateRepo))
	mux.Handle("DELETE /api/repos/{id}", a(s.deleteRepo))
	mux.Handle("GET /api/repos/{id}/tree", a(s.repoTree))
	mux.Handle("GET /api/repos/{id}/export", a(s.exportRepo))
	mux.Handle("POST /api/repos/{id}/import", a(s.importDocs))
	mux.Handle("GET /api/repos/{id}/members", a(s.listRepoMembers))
	mux.Handle("POST /api/repos/{id}/members", a(s.addRepoMember))
	mux.Handle("PATCH /api/repos/{id}/members/{uid}", a(s.updateRepoMember))
	mux.Handle("DELETE /api/repos/{id}/members/{uid}", a(s.removeRepoMember))

	mux.Handle("POST /api/nodes", a(s.createNode))
	mux.Handle("PATCH /api/nodes/{id}", a(s.updateNode))
	mux.Handle("POST /api/nodes/{id}/move", a(s.moveNode))
	mux.Handle("POST /api/nodes/{id}/duplicate", a(s.duplicateNode))
	mux.Handle("DELETE /api/nodes/{id}", a(s.deleteNode))
	mux.Handle("GET /api/nodes/{id}/backlinks", a(s.backlinks))
	mux.Handle("GET /api/nodes/{id}/members", a(s.listNodeMembers))
	mux.Handle("POST /api/nodes/{id}/members", a(s.addNodeMember))
	mux.Handle("PATCH /api/nodes/{id}/members/{uid}", a(s.updateNodeMember))
	mux.Handle("DELETE /api/nodes/{id}/members/{uid}", a(s.removeNodeMember))
	mux.Handle("GET /api/nodes/find", a(s.findNodes))
	mux.Handle("GET /api/shared-with-me", a(s.listSharedWithMe))

	mux.Handle("GET /api/pins", a(s.listPins))
	mux.Handle("PUT /api/pins/{id}", a(s.addPin))
	mux.Handle("DELETE /api/pins/{id}", a(s.removePin))
	mux.Handle("GET /api/tags", a(s.listTags))

	mux.Handle("GET /api/docs/{id}", a(s.getDoc))
	mux.Handle("PUT /api/docs/{id}", a(s.saveDoc))
	mux.Handle("GET /api/docs/{id}/export", a(s.exportDoc))
	mux.Handle("GET /api/docs/{id}/versions", a(s.listVersions))
	mux.Handle("GET /api/versions/{vid}", a(s.getVersion))
	mux.Handle("POST /api/versions/{vid}/restore", a(s.restoreVersion))

	mux.Handle("GET /api/tables", a(s.listTables))
	mux.Handle("GET /api/tables/{id}", a(s.getTable))
	mux.Handle("GET /api/tables/{id}/export", a(s.exportTable))
	mux.Handle("POST /api/tables/{id}/ops", a(s.tableOps))
	mux.Handle("POST /api/tables/{id}/query", a(s.queryTableHandler))
	mux.Handle("GET /api/tables/{id}/records/{rid}/history", a(s.recordHistory))
	mux.Handle("POST /api/tables/{id}/records/{rid}/doc", a(s.initRecordDoc))
	mux.Handle("GET /api/tables/{id}/views/{vid}/form", a(s.getFormPublish))
	mux.Handle("PUT /api/tables/{id}/views/{vid}/form", a(s.saveFormPublish))
	mux.Handle("POST /api/tables/{id}/views/{vid}/form/regenerate", a(s.regenerateFormToken))

	mux.Handle("GET /api/templates", a(s.listTemplates))
	mux.Handle("POST /api/templates", a(s.createTemplate))
	mux.Handle("GET /api/templates/{id}", a(s.getTemplate))
	mux.Handle("PATCH /api/templates/{id}", a(s.updateTemplate))
	mux.Handle("DELETE /api/templates/{id}", a(s.deleteTemplate))
	mux.Handle("POST /api/templates/{id}/apply", a(s.applyTemplate))

	mux.Handle("GET /api/events", aNoLock(s.serveEvents))
	mux.Handle("GET /api/backup/config", adm(s.getBackupConfig))
	mux.Handle("PUT /api/backup/config", adm(s.saveBackupConfig))
	mux.Handle("POST /api/backup/test", adm(s.testBackupTarget))
	mux.Handle("POST /api/backup/run", admNoLock(s.runBackupHandler))
	mux.Handle("GET /api/backup/runs", adm(s.listBackupRuns))
	mux.Handle("GET /api/backup/snapshots", adm(s.listBackupSnapshots))
	mux.Handle("POST /api/backup/restore", admNoLock(s.restoreBackupHandler))
	mux.Handle("GET /api/backup/download-db", adm(s.downloadDBSnapshot))
	mux.Handle("GET /api/recent", a(s.recentDocs))
	mux.Handle("GET /api/search", a(s.search))

	mux.Handle("GET /api/trash", a(s.listTrash))
	mux.Handle("POST /api/trash/{kind}/{id}/restore", a(s.restoreTrash))
	mux.Handle("DELETE /api/trash", a(s.emptyTrash))
	mux.Handle("DELETE /api/trash/{kind}/{id}", a(s.purgeTrash))

	mux.Handle("POST /api/files", a(s.uploadFile))
	mux.Handle("GET /api/files/stats", adm(s.storageStats))
	mux.Handle("POST /api/files/cleanup", adm(s.cleanupFiles))
	mux.HandleFunc("GET /files/{id}/{name...}", s.serveFile)
	mux.HandleFunc("GET /icons/{set}/{name}", s.serveIcon)

	mux.Handle("GET /api/shares", a(s.listShares))
	mux.Handle("POST /api/shares", a(s.createShare))
	mux.Handle("PATCH /api/shares/{token}", a(s.updateShare))
	mux.Handle("POST /api/shares/{token}/regenerate", a(s.regenerateShare))
	mux.Handle("DELETE /api/shares/{token}", a(s.deleteShare))

	// visitor endpoints: no admin session, guarded per share
	mux.HandleFunc("GET /api/s/{token}", s.shareInfo)
	mux.HandleFunc("POST /api/s/{token}/auth", s.shareAuth)
	mux.HandleFunc("GET /api/s/{token}/tree", s.shareTree)
	mux.HandleFunc("GET /api/s/{token}/docs/{id}", s.shareDoc)
	mux.HandleFunc("GET /api/s/{token}/tables/{id}", s.shareTable)
	mux.HandleFunc("GET /api/s/{token}/search", s.shareSearch)
	mux.HandleFunc("GET /api/s/{token}/llms.txt", s.shareLLMsTxt)
	mux.HandleFunc("GET /api/s/{token}/llms-full.txt", s.shareLLMsFullTxt)

	// write-only public form collection endpoints & SPA entry
	mux.HandleFunc("GET /api/f/{token}", s.getPublicForm)
	mux.HandleFunc("POST /api/f/{token}/auth", s.authPublicForm)
	mux.HandleFunc("POST /api/f/{token}/upload", s.uploadPublicFormFile)
	mux.HandleFunc("POST /api/f/{token}/submit", s.submitPublicForm)
	mux.HandleFunc("GET /f/{token}", s.serveFormHTML)

	// SEO & public share discovery endpoints
	mux.HandleFunc("GET /robots.txt", s.serveRobotsTxt)
	mux.HandleFunc("GET /sitemap.xml", s.serveSitemapXML)
	mux.HandleFunc("GET /llms.txt", s.serveRootLLMsTxt)

	// Private remote MCP server (Streamable HTTP) + OAuth 2.1 with PKCE + revocable qj_... API keys
	mux.HandleFunc("/mcp", s.handleMCP)
	mux.HandleFunc("/.well-known/oauth-protected-resource", s.serveOAuthProtectedResource)
	mux.HandleFunc("/.well-known/oauth-protected-resource/mcp", s.serveOAuthProtectedResource)
	mux.HandleFunc("/.well-known/oauth-authorization-server", s.serveOAuthAuthorizationServer)
	mux.HandleFunc("/oauth/register", s.handleOAuthRegister)
	mux.HandleFunc("/oauth/token", s.handleOAuthToken)
	mux.HandleFunc("/oauth/revoke", s.handleOAuthRevoke)
	mux.Handle("GET /api/mcp/grants", a(s.listMCPGrants))
	mux.Handle("POST /api/mcp/keys", a(s.createMCPKey))
	mux.Handle("DELETE /api/mcp/grants/{id}", a(s.revokeMCPGrant))
	mux.Handle("GET /api/mcp/oauth/authorize-info", a(s.getOAuthAuthorizeInfo))
	mux.Handle("POST /api/mcp/oauth/approve", a(s.approveOAuthAuthorize))

	// public share pages: content negotiation (text/markdown / .md / llms.txt) + dynamic SEO/OG HTML
	mux.HandleFunc("GET /s/{rest...}", s.serveShareRoute)

	mux.Handle("GET /api/config", a(s.clientConfig))

	if s.cfg.DrawioDir != "" {
		mux.Handle("GET /drawio/", http.StripPrefix("/drawio/", http.FileServer(http.Dir(s.cfg.DrawioDir))))
	}
	if s.cfg.ExcalidrawDir != "" {
		mux.Handle("GET /excalidraw-assets/", http.StripPrefix("/excalidraw-assets/", http.FileServer(http.Dir(s.cfg.ExcalidrawDir))))
	}

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) { httpError(w, http.StatusNotFound, "not found") })
	mux.HandleFunc("/", s.serveStatic)

	return securityHeaders(gzipJSON(s.withDBReadLock(mux)))
}

func securityHeaders(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hd := w.Header()
		hd.Set("X-Content-Type-Options", "nosniff")
		hd.Set("Referrer-Policy", "same-origin")
		hd.Set("X-Frame-Options", "SAMEORIGIN")
		// a personal knowledge base (and its share links) should never end up in search engines
		hd.Set("X-Robots-Tag", "noindex, nofollow")
		h.ServeHTTP(w, r)
	})
}

// serveStatic serves the embedded SPA, falling back to index.html for client routes.
func (s *Server) serveStatic(w http.ResponseWriter, r *http.Request) {
	if s.static == nil {
		http.NotFound(w, r)
		return
	}
	p := strings.TrimPrefix(path.Clean(r.URL.Path), "/")
	if p != "" {
		if hasStaticFile(s.static, p) {
			if strings.HasPrefix(p, "assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			} else if strings.HasPrefix(p, "icons/") {
				w.Header().Set("Cache-Control", "public, max-age=86400")
			}
			serveStaticFile(w, r, s.static, p)
			return
		}
		if strings.HasPrefix(p, "assets/") {
			http.NotFound(w, r)
			return
		}
	}
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Security-Policy", s.pageCSP())
	serveStaticFile(w, r, s.static, "index.html")
}

// pageCSP returns the pre-computed Content-Security-Policy for the SPA & share/form HTML pages.
func (s *Server) pageCSP() string {
	if s.cachedCSP != "" {
		return s.cachedCSP
	}
	return s.buildPageCSP()
}

func (s *Server) buildPageCSP() string {
	frames := "'self' blob:"
	if s.cfg.DrawioDir == "" {
		drawio := s.cfg.DrawioURL
		if drawio == "" {
			drawio = "https://embed.diagrams.net/"
		}
		if u, err := url.Parse(drawio); err == nil && u.Host != "" && (u.Scheme == "https" || u.Scheme == "http") {
			frames += " " + u.Scheme + "://" + u.Host
		}
	}

	cdnOrigins := "https://esm.sh https://cdn.jsdelivr.net"
	if s.cfg.ExcalidrawDir == "" && s.cfg.ExcalidrawURL != "" {
		if u, err := url.Parse(s.cfg.ExcalidrawURL); err == nil && u.Host != "" && (u.Scheme == "https" || u.Scheme == "http") {
			orig := u.Scheme + "://" + u.Host
			if orig != "https://esm.sh" && orig != "https://cdn.jsdelivr.net" {
				cdnOrigins += " " + orig
			}
		}
	}

	return strings.Join([]string{
		"default-src 'self'",
		// Cloudflare Web Analytics + on-demand Excalidraw ESM CDN modules
		"script-src 'self' 'wasm-unsafe-eval' blob: https://static.cloudflareinsights.com " + cdnOrigins,
		"style-src 'self' 'unsafe-inline' " + cdnOrigins,
		"img-src 'self' data: blob: https: http:",
		"media-src 'self' data: blob: https: http:",
		// esm.sh & jsdelivr (+ custom ExcalidrawURL): Excalidraw assets and handwriting font chunks
		"font-src 'self' data: " + cdnOrigins,
		"connect-src 'self' data: blob: https://cloudflareinsights.com " + cdnOrigins,
		"worker-src 'self' blob:",
		"frame-src " + frames,
		"object-src 'none'",
		"base-uri 'self'",
		"form-action 'self'",
		"frame-ancestors 'self'",
	}, "; ")
}

// clientConfig exposes the settings the frontend needs.
func (s *Server) clientConfig(w http.ResponseWriter, r *http.Request) {
	drawio := s.cfg.DrawioURL
	if s.cfg.DrawioDir != "" {
		drawio = "/drawio/"
	}
	if drawio == "" {
		drawio = "https://embed.diagrams.net/"
	}
	out := map[string]any{
		"version":           s.cfg.Version,
		"drawio_url":        drawio,
		"max_upload_mb":     s.cfg.MaxUploadMB,
		"trash_days":        s.cfg.TrashDays,
		"public_site_index": s.publicSiteIndexEnabled(),
		"allow_register":    s.allowRegisterEnabled(),
	}
	if s.cfg.ExcalidrawDir != "" {
		out["excalidraw_url"] = "/excalidraw-assets/"
	} else if s.cfg.ExcalidrawURL != "" {
		out["excalidraw_url"] = s.cfg.ExcalidrawURL
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) runDBMaintenance() {
	s.dbMu.RLock()
	defer s.dbMu.RUnlock()
	if s.db == nil {
		return
	}

	s.flushSessionTouches()
	s.flushMCPTouches()

	if s.cfg.TrashDays > 0 {
		n, err := s.purgeExpiredTrash(time.Duration(s.cfg.TrashDays) * 24 * time.Hour)
		if err != nil {
			log.Printf("trash cleanup: %v", err)
		} else if n > 0 {
			log.Printf("trash cleanup: purged %d items", n)
		}
	} else {
		// Even when trash auto-purge is disabled (TrashDays == 0), bound bt_record_history growth.
		historyCutoff := time.Now().Add(-30 * 24 * time.Hour).UnixMilli()
		_ = s.withTx(func(tx *sql.Tx) error {
			return purgeDeletedRecordHistory(tx, historyCutoff)
		})
	}

	nowMs := now()
	batchCutoff := time.Now().Add(-7 * 24 * time.Hour).UnixMilli()
	auditCutoff := time.Now().Add(-90 * 24 * time.Hour).UnixMilli()
	_ = s.withTx(func(tx *sql.Tx) error {
		_, _ = tx.Exec(`DELETE FROM applied_batches WHERE created_at < ?`, batchCutoff)
		_, _ = tx.Exec(`DELETE FROM audit_logs WHERE created_at < ?`, auditCutoff)
		_, _ = tx.Exec(`DELETE FROM sessions WHERE expires_at <= ?`, nowMs)
		_, _ = tx.Exec(`DELETE FROM mcp_oauth_codes WHERE expires_at <= ?`, nowMs)
		return nil
	})
	_, _ = s.db.Exec(`PRAGMA optimize`)
	_, _ = s.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
}

func (s *Server) housekeeping() {
	maintTicker := time.NewTicker(6 * time.Hour)
	touchTicker := time.NewTicker(60 * time.Second)
	defer maintTicker.Stop()
	defer touchTicker.Stop()

	s.runDBMaintenance()
	for {
		select {
		case <-s.stop:
			return
		case <-touchTicker.C:
			s.dbMu.RLock()
			s.flushSessionTouches()
			s.flushMCPTouches()
			s.dbMu.RUnlock()
		case <-maintTicker.C:
			s.runDBMaintenance()
		}
	}
}
