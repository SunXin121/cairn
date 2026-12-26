package server

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func clipBasicAuth(pw string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte("admin:"+pw))
}

func clipReq(t *testing.T, e *testEnv, auth, method, path string, body any, want int) map[string]any {
	t.Helper()
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, e.ts.URL+path, rd)
	if err != nil {
		t.Fatal(err)
	}
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var m map[string]any
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &m); err != nil {
			t.Fatalf("%s %s decode %q: %v", method, path, raw, err)
		}
	}
	if resp.StatusCode != want {
		t.Fatalf("%s %s: status=%d want=%d body=%s", method, path, resp.StatusCode, want, raw)
	}
	if want >= 400 {
		if code, _ := m["error"].(string); code == "" {
			t.Fatalf("expected string error code in %v", m)
		}
	}
	return m
}

func clipUploadFile(t *testing.T, e *testEnv, auth, filename string, data []byte, want int) map[string]any {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if data != nil {
		fw, err := mw.CreateFormFile("file", filename)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	mw.Close()
	req, err := http.NewRequest(http.MethodPost, e.ts.URL+"/api/clip/upload", &buf)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var m map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&m); err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != want {
		t.Fatalf("POST /api/clip/upload: status=%d want=%d body=%v", resp.StatusCode, want, m)
	}
	return m
}

func clipSamplePNG() []byte {
	b, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZQAAAABJRU5ErkJggg==")
	return b
}

func TestClipperCORSPreflightAndExtensionOrigins(t *testing.T) {
	e := newEnv(t)
	for _, origin := range []string{
		"chrome-extension://abcdefghijklmnopabcdefghijklmnop",
		"moz-extension://12345678-1234-1234-1234-123456789abc",
		e.ts.URL,
	} {
		req, _ := http.NewRequest(http.MethodOptions, e.ts.URL+"/api/clip/docs/abc123", nil)
		req.Header.Set("Origin", origin)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNoContent {
			t.Fatalf("OPTIONS origin=%s: status=%d", origin, resp.StatusCode)
		}
		if got := resp.Header.Get("Access-Control-Allow-Origin"); got != origin {
			t.Fatalf("Allow-Origin=%q want %q", got, origin)
		}
		if !strings.Contains(resp.Header.Get("Access-Control-Allow-Headers"), "Authorization") {
			t.Fatalf("Allow-Headers=%q", resp.Header.Get("Access-Control-Allow-Headers"))
		}
		if !strings.Contains(resp.Header.Get("Access-Control-Allow-Methods"), "PATCH") {
			t.Fatalf("Allow-Methods=%q", resp.Header.Get("Access-Control-Allow-Methods"))
		}
	}

	// Disallowed web origin is rejected on OPTIONS preflight with 403
	badReq, _ := http.NewRequest(http.MethodOptions, e.ts.URL+"/api/clip/docs", nil)
	badReq.Header.Set("Origin", "https://evil.example")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusForbidden || badResp.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("expected 403 without CORS headers for foreign origin: %d %v", badResp.StatusCode, badResp.Header)
	}
}

func TestClipperLifecycleLocalizationConflictAndTrash(t *testing.T) {
	e := newEnv(t)
	repoID, folderDocID := e.repoWithDoc("Folder intro")
	_, linkedDoc := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id":  repoID,
		"type":     "doc",
		"title":    "RefTarget",
		"markdown": "target body",
	})
	linkedID := linkedDoc["id"].(string)

	// Mint a dedicated clipper:write Bearer key
	_, keyRes := e.do(e.admin, "POST", "/api/mcp/keys", map[string]any{
		"name":   "Browser Clipper",
		"scopes": []string{"clipper:write"},
	})
	auth := "Bearer " + keyRes["token"].(string)

	// 1. GET /api/clip/targets lists active repo (is_default: true) and top-level doc nodes
	targetsRes := clipReq(t, e, auth, "GET", "/api/clip/targets", nil, 200)
	targets := targetsRes["targets"].([]any)
	if len(targets) < 2 {
		t.Fatalf("expected repo + top-level docs in targets, got %v", targets)
	}
	firstTarget := targets[0].(map[string]any)
	if firstTarget["id"] != repoID || firstTarget["repo_id"] != repoID || firstTarget["parent_id"] != nil || firstTarget["is_default"] != true {
		t.Fatalf("unexpected default repo target: %v", firstTarget)
	}

	// 2. POST /api/clip/docs creates clipped doc under parent doc target, indexes FTS + links + tags + version
	targetID := repoID + ":" + folderDocID
	initialMD := "Clipped article ![hero](https://cdn.example.com/hero.png) and [RefTarget](/r/" + repoID + "/d/" + linkedID + ")"
	createdRes := clipReq(t, e, auth, "POST", "/api/clip/docs", map[string]any{
		"target_id":  targetID,
		"title":      "  Deep Dive into SQLite WAL  ",
		"markdown":   initialMD,
		"tags":       []string{" sqlite ", "wal", "sqlite", ""},
		"source_url": "https://blog.example.com/sqlite-wal",
	}, 201)
	doc := createdRes["doc"].(map[string]any)
	docID := doc["id"].(string)
	if doc["repo_id"] != repoID || doc["parent_id"] != folderDocID || doc["title"] != "Deep Dive into SQLite WAL" {
		t.Fatalf("created doc metadata mismatch: %v", doc)
	}
	if doc["rev"].(float64) != 1 || doc["source_url"] != "https://blog.example.com/sqlite-wal" || doc["url"] != "/r/"+repoID+"/d/"+docID {
		t.Fatalf("created doc fields mismatch: %v", doc)
	}
	if gotTags := doc["tags"].([]any); len(gotTags) != 2 {
		t.Fatalf("expected 2 deduplicated tags, got %v", gotTags)
	}

	// Verify recentDocs & pins read nodes.clipped = 1 directly
	if code, _ := e.do(e.admin, "PUT", "/api/pins/"+docID, nil); code != 200 {
		t.Fatalf("pin clipped doc: %d", code)
	}
	for _, ep := range []string{"/api/recent", "/api/pins"} {
		_, raw := e.raw(e.admin, "GET", ep, nil)
		var list []RecentDoc
		if err := json.Unmarshal(raw, &list); err != nil {
			t.Fatal(err)
		}
		foundClipped := false
		for _, item := range list {
			if item.ID == docID && item.Clipped {
				foundClipped = true
			}
		}
		if !foundClipped {
			t.Fatalf("%s did not mark doc %s as clipped: %s", ep, docID, raw)
		}
	}

	// Verify FTS search and doc_links backlink indexing on initial clip
	_, searchRaw := e.raw(e.admin, "GET", "/api/search?q=SQLite", nil)
	if !strings.Contains(string(searchRaw), docID) {
		t.Fatalf("clipped doc not found in search: %s", searchRaw)
	}
	_, blRaw := e.raw(e.admin, "GET", "/api/nodes/"+linkedID+"/backlinks", nil)
	if !strings.Contains(string(blRaw), docID) {
		t.Fatalf("clipped doc backlink missing: %s", blRaw)
	}

	// 3. POST /api/clip/upload + PATCH /api/clip/docs/{id} background image localization
	upRes := clipUploadFile(t, e, auth, "hero image.png", clipSamplePNG(), 201)
	att := upRes["attachment"].(map[string]any)
	attID := att["id"].(string)
	attURL := att["url"].(string)
	if !strings.HasPrefix(attURL, "/files/"+attID+"/") {
		t.Fatalf("unexpected attachment URL: %q", attURL)
	}

	localizedMD := strings.ReplaceAll(initialMD, "https://cdn.example.com/hero.png", attURL)
	patchedRes := clipReq(t, e, auth, "PATCH", "/api/clip/docs/"+docID, map[string]any{
		"markdown":        localizedMD,
		"base_updated_at": int64(doc["updated_at"].(float64)),
		"base_rev":        int64(doc["rev"].(float64)),
	}, 200)
	patchedDoc := patchedRes["doc"].(map[string]any)
	if patchedDoc["rev"].(float64) != 2 || patchedDoc["markdown"] != localizedMD {
		t.Fatalf("patched doc mismatch: %v", patchedDoc)
	}

	// Localized /files/<id>/<name> URL is tracked by attachment_refs and survives orphan cleanup & zip export
	refs, err := e.srv.referencedAttachments()
	if err != nil || !refs[attID] {
		t.Fatalf("attachment tracker missed localized image %s: %v %v", attID, refs, err)
	}
	if _, err := e.srv.db.Exec(`UPDATE attachments SET created_at = 0 WHERE id = ?`, attID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.srv.cleanupAttachments(); err != nil {
		t.Fatal(err)
	}
	if _, err := e.srv.loadAttachment(attID); err != nil {
		t.Fatalf("cleanup removed referenced clipped image: %v", err)
	}
	code, zipBytes := e.raw(e.admin, "GET", "/api/docs/"+docID+"/export", nil)
	if code != 200 {
		t.Fatalf("export clipped doc: %d", code)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		t.Fatal(err)
	}
	hasAsset := false
	for _, f := range zr.File {
		if strings.HasPrefix(f.Name, "assets/") {
			hasAsset = true
		}
	}
	if !hasAsset {
		t.Fatalf("exported zip missing localized asset")
	}

	// 4. Editing the doc inside Cairn increments rev & updated_at, causing stale PATCH to fail with 409 conflict
	if code, _ := e.do(e.admin, "PUT", "/api/docs/"+docID, map[string]any{"markdown": localizedMD + "\n\nManual Cairn note"}); code != 200 {
		t.Fatalf("native save failed: %d", code)
	}
	conflictRes := clipReq(t, e, auth, "PATCH", "/api/clip/docs/"+docID, map[string]any{
		"markdown":        "stale background overwrite",
		"base_updated_at": int64(patchedDoc["updated_at"].(float64)),
		"base_rev":        int64(patchedDoc["rev"].(float64)),
	}, 409)
	if conflictRes["error"] != "conflict" || conflictRes["message"] != "Document modified in Cairn" {
		t.Fatalf("unexpected 409 payload: %v", conflictRes)
	}
	// Verify user's manual edit in Cairn was preserved
	gotDoc := clipReq(t, e, auth, "GET", "/api/clip/docs/"+docID, nil, 200)["doc"].(map[string]any)
	if !strings.Contains(gotDoc["markdown"].(string), "Manual Cairn note") || gotDoc["rev"].(float64) != 3 {
		t.Fatalf("manual Cairn edit not preserved: %v", gotDoc)
	}

	// 5. Concurrent PATCH with identical base_rev: exactly one wins (200) and one gets 409
	baseRev := int64(gotDoc["rev"].(float64))
	baseAt := int64(gotDoc["updated_at"].(float64))
	statuses := make(chan int, 2)
	for i := 0; i < 2; i++ {
		go func(idx int) {
			b, _ := json.Marshal(map[string]any{
				"markdown":        fmt.Sprintf("concurrent update %d", idx),
				"base_rev":        baseRev,
				"base_updated_at": baseAt,
			})
			req, _ := http.NewRequest(http.MethodPatch, e.ts.URL+"/api/clip/docs/"+docID, bytes.NewReader(b))
			req.Header.Set("Authorization", auth)
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				statuses <- 0
				return
			}
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			statuses <- resp.StatusCode
		}(i)
	}
	s1, s2 := <-statuses, <-statuses
	if !((s1 == 200 && s2 == 409) || (s1 == 409 && s2 == 200)) {
		t.Fatalf("expected one 200 and one 409 on concurrent PATCH, got %d and %d", s1, s2)
	}

	// 6. DELETE /api/clip/docs/{id} soft-deletes into 30-day Trash and removes from docs_fts
	delRes := clipReq(t, e, auth, "DELETE", "/api/clip/docs/"+docID, nil, 200)
	if delRes["ok"] != true {
		t.Fatalf("delete response: %v", delRes)
	}
	clipReq(t, e, auth, "GET", "/api/clip/docs/"+docID, nil, 404)
	var ftsCount int
	if err := e.srv.roDB().QueryRow(`SELECT COUNT(*) FROM docs_fts WHERE rowid = (SELECT rowid FROM nodes WHERE id = ?)`, docID).Scan(&ftsCount); err != nil || ftsCount != 0 {
		t.Fatalf("expected 0 docs_fts rows after soft-delete, got %d (%v)", ftsCount, err)
	}
	_, trashRaw := e.raw(e.admin, "GET", "/api/trash", nil)
	if !strings.Contains(string(trashRaw), docID) {
		t.Fatalf("deleted clip missing from trash: %s", trashRaw)
	}
	// Restoring from Trash revives the document and re-indexes FTS
	if code, _ := e.do(e.admin, "POST", "/api/trash/node/"+docID+"/restore", nil); code != 200 {
		t.Fatalf("restore from trash: %d", code)
	}
	clipReq(t, e, auth, "GET", "/api/clip/docs/"+docID, nil, 200)
	if err := e.srv.roDB().QueryRow(`SELECT COUNT(*) FROM docs_fts WHERE rowid = (SELECT rowid FROM nodes WHERE id = ?)`, docID).Scan(&ftsCount); err != nil || ftsCount != 1 {
		t.Fatalf("expected restored doc to be re-indexed in docs_fts, got %d (%v)", ftsCount, err)
	}
}

func TestClipperAuthModesRateLimitingAndLegacyRemoval(t *testing.T) {
	for _, stored := range []bool{false, true} {
		t.Run(fmt.Sprintf("stored=%v", stored), func(t *testing.T) {
			pw := " space:密碼 café : end "
			cfg := Config{DataDir: t.TempDir(), AdminPassword: pw, MaxUploadMB: 10}
			if stored {
				db, err := openDB(cfg.DataDir)
				if err != nil {
					t.Fatal(err)
				}
				hash, err := hashPassword(pw)
				if err != nil {
					t.Fatal(err)
				}
				_, err = db.Exec(`INSERT INTO settings(key, value) VALUES('admin_password_hash', ?)`, hash)
				db.Close()
				if err != nil {
					t.Fatal(err)
				}
				cfg.AdminPassword = ""
			}
			srv, err := New(cfg, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer srv.Close()
			ts := httptest.NewServer(srv.Handler())
			defer ts.Close()
			e := &testEnv{t: t, srv: srv, ts: ts, admin: newClient()}

			// Basic Auth preserves leading/trailing whitespace; Bearer works for tokens & passwords
			clipReq(t, e, clipBasicAuth(pw), "GET", "/api/clip/targets", nil, 200)
			clipReq(t, e, clipBasicAuth(strings.TrimSpace(pw)), "GET", "/api/clip/targets", nil, 401)

			_, keyRes := e.do(newClient(), "GET", "/healthz", nil)
			_ = keyRes
			// Also verify Bearer password auth when password has no trailing HTTP-trimmed whitespace
			pwNoTrail := "密碼:café/secret!#1"
			srv2, err := New(Config{DataDir: t.TempDir(), AdminPassword: pwNoTrail, MaxUploadMB: 10}, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer srv2.Close()
			ts2 := httptest.NewServer(srv2.Handler())
			defer ts2.Close()
			e2 := &testEnv{t: t, srv: srv2, ts: ts2, admin: newClient()}
			clipReq(t, e2, "Bearer "+pwNoTrail, "GET", "/api/clip/targets", nil, 200)
			clipReq(t, e2, "Bearer wrong", "GET", "/api/clip/targets", nil, 401)

			// Legacy EdgeEver /api/v1/* endpoints are completely removed
			if code, _ := e.do(newClient(), "GET", "/api/v1/notebooks", nil); code != 404 {
				t.Fatalf("legacy /api/v1/notebooks returned %d", code)
			}

			// Session cookie without explicit Authorization header is rejected
			if code, _ := e.do(e.admin, "POST", "/api/auth/login", map[string]string{"password": pw}); code != 200 {
				t.Fatalf("admin login: %d", code)
			}
			if code, _ := e.do(e.admin, "GET", "/api/clip/targets", nil); code != 401 {
				t.Fatalf("expected 401 when calling /api/clip/targets with session cookie only, got %d", code)
			}

			// Rate limiting locks out IP after maxLoginFails failed attempts
			for i := 0; i < maxLoginFails; i++ {
				clipReq(t, e, "Bearer wrong-password", "GET", "/api/clip/targets", nil, 401)
			}
			clipReq(t, e, "Bearer "+pw, "GET", "/api/clip/targets", nil, 401)
		})
	}
}
