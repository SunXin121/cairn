package server

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type testEnv struct {
	t     *testing.T
	srv   *Server
	ts    *httptest.Server
	admin *http.Client
}

func newEnv(t *testing.T, mut ...func(*Config)) *testEnv {
	t.Helper()
	cfg := Config{DataDir: t.TempDir(), AdminPassword: "pw", MaxUploadMB: 10, TrashDays: 30}
	for _, m := range mut {
		m(&cfg)
	}
	srv, err := New(cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		ts.Close()
		srv.Close()
	})
	e := &testEnv{t: t, srv: srv, ts: ts, admin: newClient()}
	if code, _ := e.do(e.admin, "POST", "/api/auth/login", map[string]string{"password": "pw"}); code != 200 {
		t.Fatalf("login: %d", code)
	}
	return e
}

func newClient() *http.Client {
	jar, _ := cookiejar.New(nil)
	return &http.Client{Jar: jar}
}

func (e *testEnv) do(c *http.Client, method, path string, body any) (int, map[string]any) {
	e.t.Helper()
	code, raw := e.raw(c, method, path, body)
	var m map[string]any
	json.Unmarshal(raw, &m)
	return code, m
}

func (e *testEnv) raw(c *http.Client, method, path string, body any) (int, []byte) {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, e.ts.URL+path, rd)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, data
}

func (e *testEnv) repoWithDoc(md string) (repoID, docID string) {
	e.t.Helper()
	_, r := e.do(e.admin, "POST", "/api/repos", map[string]string{"name": "R"})
	repoID = r["id"].(string)
	_, n := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repoID, "type": "doc", "title": "D", "markdown": md})
	return repoID, n["id"].(string)
}

func (e *testEnv) upload(name, content string) string {
	e.t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, _ := mw.CreateFormFile("file", name)
	fw.Write([]byte(content))
	mw.Close()
	req, _ := http.NewRequest("POST", e.ts.URL+"/api/files", &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := e.admin.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer resp.Body.Close()
	var att Attachment
	json.NewDecoder(resp.Body).Decode(&att)
	if resp.StatusCode != 201 {
		e.t.Fatalf("upload: %d", resp.StatusCode)
	}
	return att.ID
}

func TestShareDocWithPassword(t *testing.T) {
	e := newEnv(t)
	repoID, docID := e.repoWithDoc("# hello")
	_, other := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repoID, "type": "doc", "title": "secret"})

	code, sh := e.do(e.admin, "POST", "/api/shares", map[string]any{"target_type": "node", "target_id": docID, "password": "1234"})
	if code != 201 || sh["has_password"] != true || sh["password"] != "1234" {
		t.Fatalf("create share: %d %v", code, sh)
	}
	token := sh["token"].(string)
	_, listWithPw := e.raw(e.admin, "GET", "/api/shares?target_type=node&target_id="+docID, nil)
	if !strings.Contains(string(listWithPw), `"password":"1234"`) {
		t.Fatalf("list shares should return persisted password: %s", listWithPw)
	}
	visitor := newClient()

	if code, m := e.do(visitor, "GET", "/api/s/"+token, nil); code != 401 || m["need_password"] != true {
		t.Fatalf("expected password prompt, got %d %v", code, m)
	}
	if code, _ := e.do(visitor, "POST", "/api/s/"+token+"/auth", map[string]string{"password": "nope"}); code != 401 {
		t.Fatalf("wrong password accepted: %d", code)
	}
	if code, _ := e.do(visitor, "POST", "/api/s/"+token+"/auth", map[string]string{"password": "1234"}); code != 200 {
		t.Fatalf("auth: %d", code)
	}
	code, info := e.do(visitor, "GET", "/api/s/"+token, nil)
	if code != 200 || info["doc_id"] != docID {
		t.Fatalf("info: %d %v", code, info)
	}
	if _, leaked := info["password"]; leaked {
		t.Fatalf("visitor info must not expose password: %v", info)
	}
	if code, d := e.do(visitor, "GET", "/api/s/"+token+"/docs/"+docID, nil); code != 200 || d["markdown"] != "# hello" {
		t.Fatalf("doc: %d %v", code, d)
	}
	// other docs in the same repo stay private
	if code, _ := e.do(visitor, "GET", "/api/s/"+token+"/docs/"+other["id"].(string), nil); code != 404 {
		t.Fatalf("leaked sibling doc: %d", code)
	}
	if code, _ := e.do(visitor, "GET", "/api/s/"+token+"/tree", nil); code != 404 {
		t.Fatalf("doc share exposes tree: %d", code)
	}
	// admin APIs remain closed to visitors
	if code, _ := e.do(visitor, "GET", "/api/docs/"+docID, nil); code != 401 {
		t.Fatalf("visitor reached admin API: %d", code)
	}

	// changing the password invalidates the visitor's cookie and updates the persisted password
	code, upd := e.do(e.admin, "PATCH", "/api/shares/"+token, map[string]any{"password": "5678"})
	if code != 200 || upd["password"] != "5678" || upd["has_password"] != true {
		t.Fatalf("update password: %d %v", code, upd)
	}
	if code, _ := e.do(visitor, "GET", "/api/s/"+token, nil); code != 401 {
		t.Fatalf("old cookie still valid after password change: %d", code)
	}
	// regenerating keeps the password intact
	code, rePw := e.do(e.admin, "POST", "/api/shares/"+token+"/regenerate", nil)
	if code != 200 || rePw["password"] != "5678" || rePw["has_password"] != true {
		t.Fatalf("regenerate share should preserve password: %d %v", code, rePw)
	}
	token = rePw["token"].(string)
	// removing the password opens it up and clears stored password
	code, clr := e.do(e.admin, "PATCH", "/api/shares/"+token, map[string]any{"password": ""})
	if code != 200 || clr["has_password"] != false || clr["password"] != nil {
		t.Fatalf("clear password: %d %v", code, clr)
	}
	if code, _ := e.do(newClient(), "GET", "/api/s/"+token, nil); code != 200 {
		t.Fatalf("passwordless share: %d", code)
	}

	// disable → 404, expire → 410
	e.do(e.admin, "PATCH", "/api/shares/"+token, map[string]any{"enabled": false})
	if code, _ := e.do(visitor, "GET", "/api/s/"+token, nil); code != 404 {
		t.Fatalf("disabled share: %d", code)
	}
	past := time.Now().Add(-time.Minute).UnixMilli()
	e.do(e.admin, "PATCH", "/api/shares/"+token, map[string]any{"enabled": true, "expires_at": past})
	if code, _ := e.do(visitor, "GET", "/api/s/"+token, nil); code != 410 {
		t.Fatalf("expired share: %d", code)
	}
	e.do(e.admin, "PATCH", "/api/shares/"+token, map[string]any{"expires_at": nil})

	// regenerate kills the old token
	_, re := e.do(e.admin, "POST", "/api/shares/"+token+"/regenerate", nil)
	if code, _ := e.do(visitor, "GET", "/api/s/"+token, nil); code != 404 {
		t.Fatalf("old token alive after regenerate: %d", code)
	}
	newToken := re["token"].(string)
	if code, _ := e.do(visitor, "GET", "/api/s/"+newToken, nil); code != 200 {
		t.Fatalf("new token: %d", code)
	}

	// deleting the doc takes the share down
	e.do(e.admin, "DELETE", "/api/nodes/"+docID, nil)
	if code, _ := e.do(visitor, "GET", "/api/s/"+newToken, nil); code != 404 {
		t.Fatalf("share of deleted doc: %d", code)
	}
	_, list := e.raw(e.admin, "GET", "/api/shares", nil)
	if !strings.Contains(string(list), `"target_alive":false`) {
		t.Fatalf("share list should mark dead target: %s", list)
	}
}

func TestShareRepo(t *testing.T) {
	e := newEnv(t)
	repoID, docID := e.repoWithDoc("a")
	otherRepo, otherDoc := e.repoWithDoc("b")
	_ = otherRepo
	_, sh := e.do(e.admin, "POST", "/api/shares", map[string]any{"target_type": "repo", "target_id": repoID})
	token := sh["token"].(string)
	v := newClient()
	code, info := e.do(v, "GET", "/api/s/"+token, nil)
	if code != 200 || info["type"] != "repo" {
		t.Fatalf("info: %d %v", code, info)
	}
	code, tree := e.raw(v, "GET", "/api/s/"+token+"/tree", nil)
	if code != 200 || !strings.Contains(string(tree), docID) {
		t.Fatalf("tree: %d %s", code, tree)
	}
	if code, _ := e.do(v, "GET", "/api/s/"+token+"/docs/"+docID, nil); code != 200 {
		t.Fatalf("doc in repo: %d", code)
	}
	if code, _ := e.do(v, "GET", "/api/s/"+token+"/docs/"+otherDoc, nil); code != 404 {
		t.Fatalf("doc from another repo leaked: %d", code)
	}
	// view counter
	_, list := e.raw(e.admin, "GET", "/api/shares?target_type=repo&target_id="+repoID, nil)
	if !strings.Contains(string(list), `"view_count":1`) {
		t.Fatalf("view count: %s", list)
	}
	// purging the repo from trash removes its shares
	e.do(e.admin, "DELETE", "/api/repos/"+repoID, nil)
	e.do(e.admin, "DELETE", "/api/trash/repo/"+repoID, nil)
	_, list = e.raw(e.admin, "GET", "/api/shares", nil)
	if strings.Contains(string(list), token) {
		t.Fatalf("share survived purge: %s", list)
	}
}

func TestShareFolder(t *testing.T) {
	e := newEnv(t)
	repoID, outside := e.repoWithDoc("outside")
	mk := func(parent any, typ, title, md string) string {
		_, n := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repoID, "parent_id": parent, "type": typ, "title": title, "markdown": md})
		return n["id"].(string)
	}
	folder := mk(nil, "doc", "F", "Parent overview")
	inDoc := mk(folder, "doc", "in", "```mermaid\ngraph TD;\nA-->B;\n```")
	sub := mk(folder, "doc", "S", "")
	deep := mk(sub, "doc", "deep", "deep content")
	table := mk(sub, "table", "T", "")

	_, sh := e.do(e.admin, "POST", "/api/shares", map[string]any{"target_type": "node", "target_id": folder})
	token, _ := sh["token"].(string)
	if token == "" || sh["node_type"] != "doc" {
		t.Fatalf("create parent doc share: %v", sh)
	}
	v := newClient()
	code, info := e.do(v, "GET", "/api/s/"+token, nil)
	if code != 200 || info["node_type"] != "doc" || info["doc_id"] != folder || info["has_children"] != true || info["title"] != "F" {
		t.Fatalf("info: %d %v", code, info)
	}
	_, raw := e.raw(v, "GET", "/api/s/"+token+"/tree", nil)
	var tree []publicNode
	json.Unmarshal(raw, &tree)
	parents := map[string]*string{}
	for _, n := range tree {
		parents[n.ID] = n.ParentID
	}
	if len(tree) != 4 || parents[inDoc] != nil || parents[sub] != nil || parents[deep] == nil || *parents[deep] != sub {
		t.Fatalf("tree: %s", raw)
	}
	for _, id := range []string{folder, inDoc, sub, deep} {
		if code, _ := e.do(v, "GET", "/api/s/"+token+"/docs/"+id, nil); code != 200 {
			t.Fatalf("doc in parent share (%s): %d", id, code)
		}
	}
	if code, _ := e.do(v, "GET", "/api/s/"+token+"/tables/"+table, nil); code != 200 {
		t.Fatalf("table in parent share: %d", code)
	}
	if code, _ := e.do(v, "GET", "/api/s/"+token+"/docs/"+outside, nil); code != 404 {
		t.Fatalf("doc outside the parent share leaked: %d", code)
	}
	// moving a doc out of the parent subtree takes it out of the share
	e.do(e.admin, "POST", "/api/nodes/"+deep+"/move", map[string]any{"parent_id": nil, "sort": 99})
	if code, _ := e.do(v, "GET", "/api/s/"+token+"/docs/"+deep, nil); code != 404 {
		t.Fatalf("moved-out doc still shared: %d", code)
	}
	// disabling share_subtree restricts share to the root doc alone
	e.do(e.admin, "PATCH", "/api/shares/"+token, map[string]any{"share_subtree": false})
	if code, _ := e.do(v, "GET", "/api/s/"+token+"/tree", nil); code != 404 {
		t.Fatalf("single-doc mode still exposes tree: %d", code)
	}
	if code, _ := e.do(v, "GET", "/api/s/"+token+"/docs/"+inDoc, nil); code != 404 {
		t.Fatalf("single-doc mode still exposes child doc: %d", code)
	}
	if code, _ := e.do(v, "GET", "/api/s/"+token+"/docs/"+folder, nil); code != 200 {
		t.Fatalf("single-doc mode broke root doc: %d", code)
	}
	// deleting the parent doc takes the share down
	e.do(e.admin, "DELETE", "/api/nodes/"+folder, nil)
	if code, _ := e.do(v, "GET", "/api/s/"+token, nil); code != 404 {
		t.Fatalf("share of deleted parent doc: %d", code)
	}
}

func TestAttachmentCleanup(t *testing.T) {
	e := newEnv(t)
	used := e.upload("a.png", "image-a")
	scene := e.upload("scene.excalidraw", "scene")
	svg := e.upload("drawing.svg", "<svg/>")
	orphan := e.upload("b.txt", "orphan")
	dupOrphan := e.upload("c.txt", "image-a") // same blob as `used`
	inVersion := e.upload("v.txt", "old")

	md := "![](/files/" + used + "/a.png)\n\n```excalidraw\n{\"scene\":\"" + scene + "\",\"svg\":\"" + svg + "\"}\n```"
	_, docID := e.repoWithDoc(md)
	// a reference that only survives in history must keep the file
	e.srv.db.Exec(`INSERT INTO doc_versions(node_id, title, markdown, created_at) VALUES(?,?,?,?)`, docID, "", "[x](/files/"+inVersion+"/v.txt)", now())

	// everything is inside the grace period: nothing to clean yet
	if n, _, _ := e.srv.cleanupAttachments(); n != 0 {
		t.Fatalf("cleaned %d files inside grace period", n)
	}
	old := time.Now().Add(-48 * time.Hour).UnixMilli()
	e.srv.db.Exec(`UPDATE attachments SET created_at = ?`, old)

	_, stats := e.do(e.admin, "GET", "/api/files/stats", nil)
	if stats["unreferenced"].(float64) != 2 {
		t.Fatalf("stats: %v", stats)
	}
	code, res := e.do(e.admin, "POST", "/api/files/cleanup", nil)
	if code != 200 || res["removed"].(float64) != 2 || res["freed_bytes"].(float64) != float64(len("orphan")) {
		t.Fatalf("cleanup: %d %v", code, res)
	}
	for _, id := range []string{used, scene, svg, inVersion} {
		if code, _ := e.raw(newClient(), "GET", "/files/"+id+"/x", nil); code != 403 {
			t.Fatalf("private file %s should return 403 anonymously, got %d", id, code)
		}
		if code, _ := e.raw(e.admin, "GET", "/files/"+id+"/x", nil); code != 200 {
			t.Fatalf("referenced file %s gone: %d", id, code)
		}
	}
	for _, id := range []string{orphan, dupOrphan} {
		if code, _ := e.raw(e.admin, "GET", "/files/"+id+"/x", nil); code != 404 {
			t.Fatalf("orphan %s still served: %d", id, code)
		}
	}
}

func TestPortableMarkdown(t *testing.T) {
	e := newEnv(t)
	svg := e.upload("diagram.svg", "<svg/>")
	md := "a\n\n```drawio\n{\"scene\":\"x\",\"svg\":\"" + svg + "\"}\n```\n\n```excalidraw\n{\"new\":\"1\"}\n```"
	out := e.srv.portableMarkdown(md)
	if !strings.Contains(out, "![流程图](/files/"+svg+"/diagram.svg)") {
		t.Fatalf("drawio not converted: %s", out)
	}
	if strings.Contains(out, "excalidraw") || strings.Contains(out, "\"new\"") {
		t.Fatalf("empty excalidraw block should be dropped: %s", out)
	}
}

func TestPortableMarkdownEmptyParagraphs(t *testing.T) {
	s := &Server{}
	for _, tc := range []struct {
		name, markdown, want string
	}{
		{"empty paragraphs", "before\n\n<br />\n\n<br />\n\nafter\n", "before\n\n\n\n\n\nafter\n"},
		{"variants and CRLF", "<br>\r\n<BR/>\r\n  <br />  \r\n", "\r\n\r\n\r\n"},
		{"only placeholder", "<br />", ""},
		{"blockquote", "> before\n>\n> <br />\n>\n> after", "> before\n>\n> \n>\n> after"},
		{"inline HTML", "before<br />after", "before<br />after"},
		{"inline code", "`<br />`", "`<br />`"},
		{"indented code", "    <br />\n\t<br />", "    <br />\n\t<br />"},
		{"backtick fence", "```html\n<br />\n```\n\n<br />", "```html\n<br />\n```\n\n"},
		{"long fence", "````markdown\n```html\n<br />\n```\n````\n<br />", "````markdown\n```html\n<br />\n```\n````\n"},
		{"tilde fence", "~~~html\n<br />\n~~~\n<br />", "~~~html\n<br />\n~~~\n"},
		{"quoted fence", "> ```html\n> <br />\n> ```\n> <br />", "> ```html\n> <br />\n> ```\n> "},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := s.portableMarkdown(tc.markdown); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestExportEmptyParagraphs(t *testing.T) {
	e := newEnv(t)
	repoID, docID := e.repoWithDoc("before\n\n<br />\n\nafter\n")
	for _, endpoint := range []string{"/api/docs/" + docID + "/export", "/api/repos/" + repoID + "/export"} {
		code, data := e.raw(e.admin, "GET", endpoint, nil)
		if code != 200 {
			t.Fatalf("export %s: %d", endpoint, code)
		}
		if got := readZip(t, data)["D.md"]; got != "before\n\n\n\nafter\n" {
			t.Fatalf("export %s: %q", endpoint, got)
		}
	}
	if d, err := e.srv.loadDoc(docID); err != nil || d.Markdown != "before\n\n<br />\n\nafter\n" {
		t.Fatalf("export changed stored document: %+v, %v", d, err)
	}
}

func readZip(t *testing.T, data []byte) map[string]string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatalf("not a zip: %v", err)
	}
	files := map[string]string{}
	for _, f := range zr.File {
		rc, _ := f.Open()
		b, _ := io.ReadAll(rc)
		rc.Close()
		files[f.Name] = string(b)
	}
	return files
}

func TestExportDocZip(t *testing.T) {
	e := newEnv(t)
	svg1 := e.upload("diagram.svg", "<svg id=\"1\"/>")
	svg2 := e.upload("diagram.svg", "<svg id=\"2\"/>")
	img := e.upload("my photo (1).png", "PNG")
	md := "```drawio\r\n{\"scene\":\"x\",\"svg\":\"" + svg1 + "\"}\r\n```\n\n" +
		"```excalidraw \n{\"svg\":\"" + svg2 + "\"}\n```\n\n" +
		"![p](/files/" + img + "/my%20photo%20(1).png) and [again](http://example.com/files/" + img + "/x.png)\n\n" +
		"```drawio\n{\"new\":\"1\"}\n```\n"
	_, docID := e.repoWithDoc(md)
	code, data := e.raw(e.admin, "GET", "/api/docs/"+docID+"/export", nil)
	if code != 200 {
		t.Fatalf("export: %d", code)
	}
	files := readZip(t, data)
	out, ok := files["D.md"]
	if !ok {
		t.Fatalf("missing D.md: %v", files)
	}
	for _, want := range []string{
		"![流程图](assets/diagram.svg)",
		"![画板](assets/diagram-2.svg)",
		"![p](assets/my%20photo%20%281%29.png)",
		"[again](assets/my%20photo%20%281%29.png)",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in:\n%s", want, out)
		}
	}
	if strings.Contains(out, "/files/") || strings.Contains(out, "\"new\"") {
		t.Fatalf("server links or editor blocks left:\n%s", out)
	}
	if files["assets/diagram.svg"] != "<svg id=\"1\"/>" || files["assets/diagram-2.svg"] != "<svg id=\"2\"/>" || files["assets/my photo (1).png"] != "PNG" {
		t.Fatalf("assets: %v", files)
	}
}

func TestExportRepoZip(t *testing.T) {
	e := newEnv(t)
	svg := e.upload("diagram.svg", "<svg/>")
	repoID, docID := e.repoWithDoc("```drawio\n{\"svg\":\"" + svg + "\"}\n```")
	e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repoID, "parent_id": docID, "type": "doc", "title": "Child", "markdown": "![x](/files/" + svg + "/diagram.svg)"})
	code, data := e.raw(e.admin, "GET", "/api/repos/"+repoID+"/export", nil)
	if code != 200 {
		t.Fatalf("export: %d", code)
	}
	files := readZip(t, data)
	if !strings.Contains(files["D.md"], "](assets/diagram.svg)") {
		t.Fatalf("root doc: %v", files)
	}
	if !strings.Contains(files["D/Child.md"], "](../assets/diagram.svg)") {
		t.Fatalf("child doc: %v", files)
	}
	if files["assets/diagram.svg"] != "<svg/>" {
		t.Fatalf("asset missing: %v", files)
	}
}

func TestDualPoolWALAndBaselineSchema(t *testing.T) {
	e := newEnv(t)
	var userVer int
	if err := e.srv.roDB().QueryRow(`PRAGMA user_version`).Scan(&userVer); err != nil || userVer != len(migrations) {
		t.Fatalf("expected user_version=%d, got %d (%v)", len(migrations), userVer, err)
	}
	var journalMode string
	if err := e.srv.roDB().QueryRow(`PRAGMA journal_mode`).Scan(&journalMode); err != nil || !strings.EqualFold(journalMode, "wal") {
		t.Fatalf("expected WAL journal_mode, got %q (%v)", journalMode, err)
	}
	// readDB must strictly enforce query_only=1
	if _, err := e.srv.readDB.Exec(`INSERT INTO settings(key, value) VALUES('ro_test', '1')`); err == nil {
		t.Fatal("readDB permitted a write query despite query_only(1)")
	}
	// Verify all required foundation tables exist
	for _, tbl := range []string{
		"settings", "sessions", "passkey_credentials", "totp_config", "audit_logs",
		"repos", "repo_members", "nodes", "node_members", "node_tags", "pins", "doc_contents", "doc_versions", "doc_links",
		"bt_fields", "bt_views", "bt_records", "bt_record_history", "bt_forms", "bt_record_dirty",
		"applied_batches", "docs_fts", "records_fts", "fts_pending", "attachments", "attachment_refs", "attachment_dirty",
		"shares", "templates", "mcp_grants", "mcp_oauth_clients", "mcp_oauth_codes", "backup_runs",
	} {
		var cnt int
		if err := e.srv.roDB().QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name = ?`, tbl).Scan(&cnt); err != nil || cnt == 0 {
			t.Fatalf("missing required v1 baseline table %q (%v)", tbl, err)
		}
	}
	// Verify pruned legacy tables do NOT exist
	for _, gone := range []string{"clipper_memos", "clipper_resources", "clipper_edit_sessions", "imgbed_uploads", "backup_blobs", "bt_record_search"} {
		var cnt int
		if err := e.srv.roDB().QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name = ?`, gone).Scan(&cnt); err != nil || cnt != 0 {
			t.Fatalf("legacy table %q still present", gone)
		}
	}

	// Client config exposes public_site_index (default false) and omits removed legacy keys
	code, cfg := e.do(e.admin, "GET", "/api/config", nil)
	if code != 200 || cfg["public_site_index"] != false {
		t.Fatalf("config: %d %v", code, cfg)
	}
	for _, removedKey := range []string{"imgbed", "plantuml"} {
		if _, exists := cfg[removedKey]; exists {
			t.Fatalf("removed key %q still in /api/config: %v", removedKey, cfg)
		}
	}
	if csp := e.srv.pageCSP(); !strings.Contains(csp, "https://esm.sh") || !strings.Contains(csp, "https://cdn.jsdelivr.net") {
		t.Fatalf("expected pageCSP to allow external Excalidraw CDN origins, got: %s", csp)
	}
}

func TestSSEResyncTreeCacheAndExcalidrawConfig(t *testing.T) {
	e := newEnv(t, func(cfg *Config) {
		cfg.ExcalidrawURL = "https://cdn.example-excalidraw.test/v1/"
	})
	if csp := e.srv.pageCSP(); !strings.Contains(csp, "https://cdn.example-excalidraw.test") {
		t.Fatalf("custom ExcalidrawURL origin missing from pageCSP: %s", csp)
	}
	code, cfg := e.do(e.admin, "GET", "/api/config", nil)
	if code != 200 || cfg["excalidraw_url"] != "https://cdn.example-excalidraw.test/v1/" {
		t.Fatalf("expected excalidraw_url in /api/config, got: %d %v", code, cfg)
	}

	// Verify repoTreeCache hit + immediate trigger-backed invalidation on tag update
	repoID, docID := e.repoWithDoc("hello tree cache")
	code, raw1 := e.raw(e.admin, "GET", "/api/repos/"+repoID+"/tree", nil)
	if code != 200 || strings.Contains(string(raw1), "perf-tag") {
		t.Fatalf("initial tree: %d %s", code, raw1)
	}
	code, _ = e.do(e.admin, "PUT", "/api/docs/"+docID, map[string]any{
		"title":    "D",
		"markdown": "hello tree cache",
		"tags":     []string{"perf-tag"},
	})
	if code != 200 {
		t.Fatalf("PUT doc tags: %d", code)
	}
	code, raw2 := e.raw(e.admin, "GET", "/api/repos/"+repoID+"/tree", nil)
	if code != 200 || !strings.Contains(string(raw2), "perf-tag") {
		t.Fatalf("tree cache stale after tag-only doc update: %d %s", code, raw2)
	}

	// Verify SSE user-indexed hub delivers table.resync when batch exceeds 100 ops
	var adminUID string
	_ = e.srv.roDB().QueryRow(`SELECT id FROM users WHERE username = 'admin'`).Scan(&adminUID)
	sub, ok := e.srv.events.subscribe(adminUID)
	if !ok {
		t.Fatal("events.subscribe failed")
	}
	defer e.srv.events.unsubscribe(sub)

	bigOps := make([]tableOp, 101)
	for i := range bigOps {
		bigOps[i] = tableOp{Op: "record.update", ID: "r"}
	}
	e.srv.emitTableOps("tbl1", repoID, 42, "b1", "c1", bigOps, nil)
	select {
	case frame := <-sub.ch:
		s := string(frame)
		if !strings.Contains(s, `"type":"table.resync"`) || !strings.Contains(s, `"rev":42`) {
			t.Fatalf("expected table.resync SSE frame, got: %s", s)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for table.resync SSE frame")
	}
}
