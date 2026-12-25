package server

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestPinsDuplicateCrossRepoMoveAndPaths(t *testing.T) {
	e := newEnv(t)
	_, r1 := e.do(e.admin, "POST", "/api/repos", map[string]string{"name": "产品库"})
	repo1 := r1["id"].(string)
	_, r2 := e.do(e.admin, "POST", "/api/repos", map[string]string{"name": "归档库"})
	repo2 := r2["id"].(string)

	_, p1 := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repo1, "type": "doc", "title": "系统设计"})
	parentID := p1["id"].(string)
	_, d1 := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id":   repo1,
		"parent_id": parentID,
		"type":      "doc",
		"title":     "架构方案",
		"markdown":  "核心数据流架构说明",
	})
	docID := d1["id"].(string)

	// Invalid legacy node types are rejected; record_doc stays hidden from sidebar tree
	if badCode, _ := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repo1, "type": "other", "title": "X"}); badCode != 400 {
		t.Fatalf("expected 400 for unsupported node type, got %d", badCode)
	}
	if _, err := e.srv.db.Exec(`INSERT INTO nodes(id, repo_id, type, title, sort, created_at, updated_at) VALUES('recdoc000001', ?, 'record_doc', '行详情', 99, 1, 1)`, repo1); err != nil {
		t.Fatalf("insert record_doc: %v", err)
	}
	_, treeRaw := e.raw(e.admin, "GET", "/api/repos/"+repo1+"/tree", nil)
	if strings.Contains(string(treeRaw), "recdoc000001") {
		t.Fatalf("record_doc leaked into sidebar tree: %s", treeRaw)
	}

	// Linking doc in repo1 pointing to docID
	_, linker := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id":  repo1,
		"type":     "doc",
		"title":    "总索引",
		"markdown": "参见 [架构方案](/r/" + repo1 + "/d/" + docID + ")",
	})
	linkerID := linker["id"].(string)

	// 1. Search returns parent directory path and supports repo_id/type filters
	code, raw := e.raw(e.admin, "GET", "/api/search?q=核心数据流&repo_id="+repo1+"&type=doc", nil)
	if code != 200 {
		t.Fatalf("search status = %d", code)
	}
	var hits []SearchHit
	if err := json.Unmarshal(raw, &hits); err != nil || len(hits) != 1 {
		t.Fatalf("hits = %v, err = %v", hits, err)
	}
	if hits[0].Path != "系统设计" {
		t.Fatalf("expected path '系统设计', got %q", hits[0].Path)
	}

	// 2. Pin & list pins preserves order and resolves parent path
	if code, _ := e.do(e.admin, "PUT", "/api/pins/"+docID, nil); code != 200 {
		t.Fatalf("pin failed: %d", code)
	}
	code, raw = e.raw(e.admin, "GET", "/api/pins", nil)
	if code != 200 {
		t.Fatalf("list pins: %d", code)
	}
	var pins []RecentDoc
	if err := json.Unmarshal(raw, &pins); err != nil || len(pins) != 1 || pins[0].ID != docID || pins[0].Path != "系统设计" {
		t.Fatalf("unexpected pins: %+v %v", pins, err)
	}

	// 3. Duplicate document & duplicate table
	code, dupDoc := e.do(e.admin, "POST", "/api/nodes/"+docID+"/duplicate", nil)
	if code != 201 || !strings.Contains(dupDoc["title"].(string), "(副本)") {
		t.Fatalf("duplicate doc: %d %v", code, dupDoc)
	}
	_, tblNode := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repo1, "parent_id": parentID, "type": "table", "title": "里程碑"})
	tblID := tblNode["id"].(string)
	code, dupTbl := e.do(e.admin, "POST", "/api/nodes/"+tblID+"/duplicate", nil)
	if code != 201 || dupTbl["type"] != "table" {
		t.Fatalf("duplicate table: %d %v", code, dupTbl)
	}

	// 4. Cross-repo move updates subtree repo_id and rewrites incoming markdown links
	code, _ = e.do(e.admin, "POST", "/api/nodes/"+parentID+"/move", map[string]any{"repo_id": repo2, "parent_id": nil})
	if code != 200 {
		t.Fatalf("cross-repo move: %d", code)
	}
	movedDoc, err := e.srv.loadDoc(docID)
	if err != nil || movedDoc.RepoID != repo2 {
		t.Fatalf("doc repo_id not updated: %+v %v", movedDoc, err)
	}
	updatedLinker, err := e.srv.loadDoc(linkerID)
	if err != nil || !strings.Contains(updatedLinker.Markdown, "/r/"+repo2+"/d/"+docID) {
		t.Fatalf("incoming link repo not rewritten: %q %v", updatedLinker.Markdown, err)
	}

	// 5. Trash item carries original parent path
	if code, _ := e.do(e.admin, "DELETE", "/api/nodes/"+docID, nil); code != 200 {
		t.Fatalf("delete doc: %d", code)
	}
	code, raw = e.raw(e.admin, "GET", "/api/trash", nil)
	var trash []TrashItem
	if err := json.Unmarshal(raw, &trash); err != nil || len(trash) == 0 || trash[0].Path != "系统设计" {
		t.Fatalf("trash path missing: %+v %v", trash, err)
	}
}

func TestDedicatedClipperAPIKey(t *testing.T) {
	e := newEnv(t)
	e.repoWithDoc("hello")

	// Read-only MCP key must NOT be accepted by clipper endpoints
	_, roRes := e.do(e.admin, "POST", "/api/mcp/keys", map[string]any{"name": "RO", "scopes": []string{"mcp:read"}})
	roTok := roRes["token"].(string)
	clipReq(t, e, "Bearer "+roTok, "GET", "/api/clip/targets", nil, 401)

	// Dedicated clipper:write key IS accepted by clipper endpoints and rejected once revoked
	_, clipRes := e.do(e.admin, "POST", "/api/mcp/keys", map[string]any{"name": "Edge Clipper", "scopes": []string{"clipper:write"}})
	clipTok := clipRes["token"].(string)
	grantID := clipRes["grant"].(map[string]any)["id"].(string)
	clipReq(t, e, "Bearer "+clipTok, "GET", "/api/clip/targets", nil, 200)

	if code, _ := e.do(e.admin, "DELETE", "/api/mcp/grants/"+grantID, nil); code != 200 {
		t.Fatalf("revoke clipper key: %d", code)
	}
	clipReq(t, e, "Bearer "+clipTok, "GET", "/api/clip/targets", nil, 401)
}
