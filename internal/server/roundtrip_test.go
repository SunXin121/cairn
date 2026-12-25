package server

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

func TestWave2DocMetadataTagsAndHomeDoc(t *testing.T) {
	e := newEnv(t)
	repo, docID := e.repoWithDoc("initial content")

	// 1. Default GET /api/docs/{id} fields
	code, doc := e.do(e.admin, "GET", "/api/docs/"+docID, nil)
	if code != 200 {
		t.Fatalf("GET doc: %d", code)
	}
	if doc["icon"] != "" {
		t.Fatalf("expected default empty icon, got %v", doc["icon"])
	}
	if tags, ok := doc["tags"].([]any); !ok || len(tags) != 0 {
		t.Fatalf("expected empty tags slice, got %T %v", doc["tags"], doc["tags"])
	}
	if props, ok := doc["properties"].(map[string]any); !ok || len(props) != 0 {
		t.Fatalf("expected empty properties object, got %T %v", doc["properties"], doc["properties"])
	}
	origUpdatedAt := int64(doc["content_updated_at"].(float64))

	// 2. Metadata-only PUT /api/docs/{id} with custom uploaded icon, tags, and typed properties
	iconAttID := e.upload("doc-icon.png", "PNG-ICON-BYTES")
	iconURL := "/files/" + iconAttID + "/doc-icon.png"
	code, saveRes := e.do(e.admin, "PUT", "/api/docs/"+docID, map[string]any{
		"icon": iconURL,
		"tags": []string{" #架构 ", "Go", "架构", "", "#后端"},
		"properties": map[string]any{
			"author":   "sun",
			"priority": 1,
			"reviewed": true,
			"modules":  []any{"fts", "archive"},
		},
	})
	if code != 200 {
		t.Fatalf("metadata-only PUT: %d %v", code, saveRes)
	}
	if int64(saveRes["updated_at"].(float64)) != origUpdatedAt {
		t.Fatalf("metadata-only PUT must preserve content_updated_at (%d), got %v", origUpdatedAt, saveRes["updated_at"])
	}

	// Concurrent editor autosave using prior base_updated_at must succeed without 409 conflict
	code, saveRes2 := e.do(e.admin, "PUT", "/api/docs/"+docID, map[string]any{
		"markdown":        "updated content after metadata change",
		"base_updated_at": origUpdatedAt,
	})
	if code != 200 {
		t.Fatalf("autosave PUT after metadata update failed (%d): %v", code, saveRes2)
	}

	_, docAfter := e.do(e.admin, "GET", "/api/docs/"+docID, nil)
	if docAfter["icon"] != iconURL || docAfter["markdown"] != "updated content after metadata change" {
		t.Fatalf("unexpected doc after autosave: %v", docAfter)
	}
	wantTags := []any{"Go", "后端", "架构"}
	if !reflect.DeepEqual(docAfter["tags"], wantTags) {
		t.Fatalf("tags mismatch: got %v, want %v", docAfter["tags"], wantTags)
	}
	gotProps, _ := docAfter["properties"].(map[string]any)
	if gotProps["author"] != "sun" || gotProps["priority"] != float64(1) || gotProps["reviewed"] != true {
		t.Fatalf("properties mismatch: %v", gotProps)
	}

	// Custom uploaded node icon must be tracked in attachment_refs and survive orphan GC even past grace period
	if _, err := e.srv.db.Exec(`UPDATE attachments SET created_at = 0 WHERE id = ?`, iconAttID); err != nil {
		t.Fatal(err)
	}
	if removed, _, err := e.srv.cleanupAttachments(); err != nil || removed != 0 {
		t.Fatalf("cleanupAttachments should remove 0 referenced node icon attachments, got removed=%d err=%v", removed, err)
	}
	attCode, iconBytes := e.raw(e.admin, "GET", iconURL, nil)
	if attCode != 200 || string(iconBytes) != "PNG-ICON-BYTES" {
		t.Fatalf("custom node icon attachment should survive orphan GC: %d %q", attCode, iconBytes)
	}

	// 3. GET /api/repos/{id}/tree exposes icon and tags
	_, rawTree := e.raw(e.admin, "GET", "/api/repos/"+repo+"/tree", nil)
	var treeNodes []map[string]any
	if err := json.Unmarshal(rawTree, &treeNodes); err != nil || len(treeNodes) != 1 {
		t.Fatalf("tree: %v %s", err, rawTree)
	}
	if treeNodes[0]["icon"] != iconURL || !reflect.DeepEqual(treeNodes[0]["tags"], wantTags) {
		t.Fatalf("tree node should carry icon and tags: %v", treeNodes[0])
	}

	// 4. GET /api/tags & repo_id filter & trash exclusion
	_, doc2 := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id": repo, "type": "doc", "title": "D2", "tags": []string{"架构", "检索"},
	})
	doc2ID := doc2["id"].(string)
	repo2, _ := e.repoWithDoc("other")
	_, _ = e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id": repo2, "type": "doc", "title": "OtherDoc", "tags": []string{"外部标签"},
	})

	code, allTagsRes := e.do(e.admin, "GET", "/api/tags", nil)
	if code != 200 {
		t.Fatalf("GET /api/tags: %d", code)
	}
	code, repoTagsRes := e.do(e.admin, "GET", "/api/tags?repo_id="+repo, nil)
	if code != 200 {
		t.Fatalf("GET /api/tags?repo_id: %d", code)
	}
	repoTags, _ := repoTagsRes["tags"].([]any)
	if len(repoTags) != 4 {
		t.Fatalf("expected 4 distinct tags in repo1, got %v (all=%v)", repoTags, allTagsRes)
	}
	firstTag := repoTags[0].(map[string]any)
	if firstTag["tag"] != "架构" || int(firstTag["count"].(float64)) != 2 {
		t.Fatalf("expected top tag 架构 with count 2, got %v", firstTag)
	}

	// 5. Repo.home_doc_id validation & lifecycle
	_, tblNode := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repo, "type": "table", "title": "T1"})
	tblID := tblNode["id"].(string)
	if c, _ := e.do(e.admin, "PATCH", "/api/repos/"+repo, map[string]any{"home_doc_id": tblID}); c != 400 {
		t.Fatalf("setting table as home_doc_id should return 400, got %d", c)
	}
	if c, _ := e.do(e.admin, "PATCH", "/api/repos/"+repo, map[string]any{"home_doc_id": "nonexistent"}); c != 400 {
		t.Fatalf("setting nonexistent home_doc_id should return 400, got %d", c)
	}
	code, patchedRepo := e.do(e.admin, "PATCH", "/api/repos/"+repo, map[string]any{"home_doc_id": doc2ID})
	if code != 200 || patchedRepo["home_doc_id"] != doc2ID {
		t.Fatalf("PATCH home_doc_id failed: %d %v", code, patchedRepo)
	}
	_, gotRepo := e.do(e.admin, "GET", "/api/repos/"+repo, nil)
	if gotRepo["home_doc_id"] != doc2ID {
		t.Fatalf("GET repo home_doc_id: %v", gotRepo)
	}
	// Soft-deleting home doc automatically hides stale home_doc_id and excludes its tags
	e.do(e.admin, "DELETE", "/api/nodes/"+doc2ID, nil)
	_, gotRepoAfterDel := e.do(e.admin, "GET", "/api/repos/"+repo, nil)
	if gotRepoAfterDel["home_doc_id"] != "" {
		t.Fatalf("deleted home doc should resolve to empty home_doc_id, got %v", gotRepoAfterDel["home_doc_id"])
	}
	_, repoTagsAfterDel := e.do(e.admin, "GET", "/api/tags?repo_id="+repo, nil)
	if len(repoTagsAfterDel["tags"].([]any)) != 3 {
		t.Fatalf("deleted doc tags must be excluded: %v", repoTagsAfterDel)
	}
}

func TestWave2CJKBigramAndRecordFTSSearch(t *testing.T) {
	// 1. Pre-tokenizer & safe query builder unit checks
	if got := tokenizeForFTS("网关架构"); got != "网 网关 关 关架 架 架构 构" {
		t.Fatalf("tokenizeForFTS CJK mismatch: got %q", got)
	}
	if got := tokenizeForFTS("Cairn MCP 知识库 v2"); got != "cairn mcp 知 知识 识 识库 库 v2" {
		t.Fatalf("tokenizeForFTS mixed mismatch: got %q", got)
	}
	expr, hl := buildFTSQuery(`"foo" (bar)* + - : ^ NEAR AND OR NOT ??? 知识库`)
	if expr == "" || len(hl) == 0 {
		t.Fatalf("buildFTSQuery returned empty on punctuation stress input: expr=%q hl=%v", expr, hl)
	}

	e := newEnv(t)
	repo := e.newRepo()

	_, d1 := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id":  repo,
		"type":     "doc",
		"title":    "边缘网关架构指南",
		"icon":     "lucide:network",
		"tags":     []string{"架构", "网关"},
		"markdown": "本文介绍零信任边缘网关与 MCPServer 鉴权设计细节。",
	})
	d1ID := d1["id"].(string)

	_, _ = e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id":  repo,
		"type":     "doc",
		"title":    "前端编辑器笔记",
		"tags":     []string{"前端"},
		"markdown": "网速优化与虚拟列表渲染方案。",
	})

	searchHits := func(query string) []map[string]any {
		t.Helper()
		code, raw := e.raw(e.admin, "GET", "/api/search?"+query, nil)
		if code != 200 {
			t.Fatalf("GET /api/search?%s -> %d %s", query, code, raw)
		}
		var out []map[string]any
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("unmarshal search hits: %v (%s)", err, raw)
		}
		return out
	}

	// Adversarial punctuation must never 500
	_ = searchHits("q=" + url.QueryEscape(`"unclosed (paren * + - NEAR OR NOT : ^ ??? 网关`))

	// 1-char CJK search ("网") matches both docs, with d1 ranked higher due to title weight (10.0 vs 1.0)
	hits1 := searchHits("q=" + url.QueryEscape("网"))
	if len(hits1) != 2 || hits1[0]["id"] != d1ID {
		t.Fatalf("1-char CJK search hits: %v", hits1)
	}
	if snip := hits1[0]["snippet"].(string); !strings.Contains(snip, "\x01网\x02") || strings.Contains(snip, "网 关") {
		t.Fatalf("snippet must highlight raw text without segmented spaces: %q", snip)
	}

	// 2-char & 4-char CJK + ASCII prefix search ("mcp 边缘网关")
	hitsMixed := searchHits("q=" + url.QueryEscape("mcp 边缘网关"))
	if len(hitsMixed) != 1 || hitsMixed[0]["id"] != d1ID {
		t.Fatalf("mixed CJK + ASCII prefix search hits: %v", hitsMixed)
	}
	snipMixed := hitsMixed[0]["snippet"].(string)
	if !strings.Contains(snipMixed, "\x01边缘网关\x02") || !strings.Contains(snipMixed, "\x01MCP\x02") {
		t.Fatalf("multi-term snippet should highlight both CJK and case-folded ASCII terms: %q", snipMixed)
	}
	if hitsMixed[0]["icon"] != "lucide:network" {
		t.Fatalf("expected icon on SearchHit: %v", hitsMixed[0])
	}

	// Tag filter with query & tag-only listing without query
	if got := searchHits("q=" + url.QueryEscape("网") + "&tag=" + url.QueryEscape("架构")); len(got) != 1 || got[0]["id"] != d1ID {
		t.Fatalf("q+tag intersection failed: %v", got)
	}
	if got := searchHits("tag=" + url.QueryEscape("#架构")); len(got) != 1 || got[0]["id"] != d1ID {
		t.Fatalf("tag-only search failed: %v", got)
	}

	// 2. Row-level Bitable search via records_fts
	_, tblResp := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id": repo, "type": "table", "title": "服务治理台账", "tags": []string{"台账"},
	})
	tblID := tblResp["id"].(string)
	_, tblData := e.do(e.admin, "GET", "/api/tables/"+tblID, nil)
	fields := tblData["fields"].([]any)
	fNameID := fields[0].(map[string]any)["id"].(string)
	fStatus := fields[1].(map[string]any)
	fStatusID := fStatus["id"].(string)
	var optChoices struct {
		Choices []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"choices"`
	}
	optBytes, _ := json.Marshal(fStatus["options"])
	_ = json.Unmarshal(optBytes, &optChoices)
	inProgressChoice := optChoices.Choices[1].ID // "进行中"

	noteFieldID := "fldnote01"
	ops := []map[string]any{
		{"op": "field.create", "id": noteFieldID, "name": "技术备注", "type": "longtext", "sort": 4},
	}
	for _, r := range tblData["records"].([]any) {
		ops = append(ops, map[string]any{"op": "record.delete", "id": r.(map[string]any)["id"].(string)})
	}
	ops = append(ops,
		map[string]any{"op": "record.create", "id": "recrow001", "sort": 1, "data": map[string]any{
			fNameID: "订单支付网关", fStatusID: inProgressChoice, noteFieldID: "支持国密加签校验与熔断策略",
		}},
		map[string]any{"op": "record.create", "id": "recrow002", "sort": 2, "data": map[string]any{
			fNameID: "账户中心集群", noteFieldID: "统一熔断限流配置",
		}},
		map[string]any{"op": "record.create", "id": "recrow003", "sort": 3, "data": map[string]any{
			fNameID: "库存同步节点", noteFieldID: "异地多活熔断保护",
		}},
		map[string]any{"op": "record.create", "id": "recrow004", "sort": 4, "data": map[string]any{
			fNameID: "物流调度服务", noteFieldID: "超时重试与熔断降级",
		}},
	)
	if c, res := e.do(e.admin, "POST", "/api/tables/"+tblID+"/ops", map[string]any{"ops": ops}); c != 200 {
		t.Fatalf("table ops: %d %v", c, res)
	}
	e.srv.indexPending(now() + 10000)

	// Match by longtext + select choice display text
	rowHits := searchHits("q=" + url.QueryEscape("加签校验 进行中"))
	if len(rowHits) != 1 {
		t.Fatalf("expected 1 bitable row hit, got %v", rowHits)
	}
	if rowHits[0]["id"] != tblID || rowHits[0]["type"] != "table" || rowHits[0]["record_id"] != "recrow001" || rowHits[0]["record_title"] != "订单支付网关" {
		t.Fatalf("unexpected bitable row hit metadata: %v", rowHits[0])
	}
	if !strings.Contains(rowHits[0]["snippet"].(string), "\x01加签校验\x02") {
		t.Fatalf("expected highlighted row snippet: %q", rowHits[0]["snippet"])
	}

	// Per-table row cap (4 rows match "熔断", capped at maxRowsPerTableHit = 3)
	capHits := searchHits("q=" + url.QueryEscape("熔断"))
	if len(capHits) != 3 {
		t.Fatalf("expected per-table row cap of 3, got %d (%v)", len(capHits), capHits)
	}

	// MCP search tool verification (supports tag filter & row-level record_id / ?record= deep link)
	_, tokRes := e.do(e.admin, "POST", "/api/mcp/keys", map[string]any{
		"name": "test-mcp", "scopes": []string{"mcp:read"},
	})
	mcpToken := tokRes["token"].(string)
	mcpCallSearch := func(args map[string]any) string {
		t.Helper()
		body, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call",
			"params": map[string]any{"name": "search", "arguments": args},
		})
		req, _ := http.NewRequest("POST", e.ts.URL+"/mcp", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+mcpToken)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != 200 {
			t.Fatalf("MCP search status %d: %s", resp.StatusCode, b)
		}
		return string(b)
	}
	mcpRowOut := mcpCallSearch(map[string]any{"query": "加签校验"})
	if !strings.Contains(mcpRowOut, "recrow001") || !strings.Contains(mcpRowOut, "?record=recrow001") {
		t.Fatalf("MCP search missing record_id / deep-link URL: %s", mcpRowOut)
	}
	mcpTagOut := mcpCallSearch(map[string]any{"query": "", "tag": "架构"})
	if !strings.Contains(mcpTagOut, d1ID) {
		t.Fatalf("MCP tag-only search failed: %s", mcpTagOut)
	}

	// Immediate cleanup on record.delete without waiting for background indexer
	e.do(e.admin, "POST", "/api/tables/"+tblID+"/ops", map[string]any{
		"ops": []map[string]any{{"op": "record.delete", "id": "recrow001"}},
	})
	if afterDel := searchHits("q=" + url.QueryEscape("加签校验")); len(afterDel) != 0 {
		t.Fatalf("deleted record must vanish immediately from records_fts: %v", afterDel)
	}
}

func TestWave2PublicShareSlugHomeDocAndScopedSearch(t *testing.T) {
	e := newEnv(t)
	repo := e.newRepo()

	_, homeDoc := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id": repo, "type": "doc", "title": "公开导读首页", "markdown": "欢迎查阅边缘计算白皮书。",
	})
	homeID := homeDoc["id"].(string)
	e.do(e.admin, "PATCH", "/api/repos/"+repo, map[string]any{"home_doc_id": homeID})

	// Secret doc in a separate unshared repo
	secretRepo := e.newRepo()
	e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id": secretRepo, "type": "doc", "title": "核心机密", "markdown": "绝密口令998877",
	})

	// 1. Slug validation (reserved words, bad format, conflict 409)
	for _, bad := range []string{"api", "login", "settings", "shares", "trash", "files", "icons", "mcp", "oauth", "ab", "-bad", "bad-", "UpperCase", "bad_slug"} {
		if c, _ := e.do(e.admin, "POST", "/api/shares", map[string]any{"target_type": "repo", "target_id": repo, "slug": bad}); c != 400 {
			t.Fatalf("slug %q should be rejected with 400, got %d", bad, c)
		}
	}

	code, sh1 := e.do(e.admin, "POST", "/api/shares", map[string]any{
		"target_type": "repo", "target_id": repo, "slug": "edge-handbook",
	})
	if code != 201 || sh1["slug"] != "edge-handbook" {
		t.Fatalf("create share with slug: %d %v", code, sh1)
	}
	if c, dupErr := e.do(e.admin, "POST", "/api/shares", map[string]any{
		"target_type": "node", "target_id": homeID, "slug": "edge-handbook",
	}); c != 409 {
		t.Fatalf("duplicate slug should return 409, got %d %v", c, dupErr)
	}

	// 2. Slug resolution across /api/s/{slug}, /s/{slug}.md, /s/{slug}/llms.txt & home_doc_id
	anon := newClient()
	code, info := e.do(anon, "GET", "/api/s/edge-handbook", nil)
	if code != 200 || info["home_doc_id"] != homeID || info["slug"] != "edge-handbook" {
		t.Fatalf("GET /api/s/edge-handbook: %d %v", code, info)
	}
	if c, mdRaw := e.raw(anon, "GET", "/s/edge-handbook.md", nil); c != 200 || !strings.Contains(string(mdRaw), "公开导读首页") {
		t.Fatalf("GET /s/edge-handbook.md: %d %s", c, mdRaw)
	}
	if c, llmsRaw := e.raw(anon, "GET", "/s/edge-handbook/llms.txt", nil); c != 200 || !strings.Contains(string(llmsRaw), "edge-handbook") {
		t.Fatalf("GET /s/edge-handbook/llms.txt: %d %s", c, llmsRaw)
	}

	// Password-protected slug share auth cookie unlocks both /s/{slug}.md and /api/s/{slug}/search
	_, pwShare := e.do(e.admin, "POST", "/api/shares", map[string]any{
		"target_type": "node", "target_id": homeID, "slug": "vip-handbook", "password": "secret-pw",
	})
	if pwShare["slug"] != "vip-handbook" {
		t.Fatalf("create pw slug share: %v", pwShare)
	}
	pwVisitor := newClient()
	if c, _ := e.raw(pwVisitor, "GET", "/api/s/vip-handbook/search?q="+url.QueryEscape("白皮书"), nil); c != 401 {
		t.Fatalf("unauthenticated pw share search should return 401, got %d", c)
	}
	authReq, _ := http.NewRequest("POST", e.ts.URL+"/api/s/vip-handbook/auth", strings.NewReader(`{"password":"secret-pw"}`))
	authReq.Header.Set("Content-Type", "application/json")
	authReq.Header.Set("Origin", e.ts.URL)
	authResp, err := pwVisitor.Do(authReq)
	if err != nil || authResp.StatusCode != 200 {
		t.Fatalf("POST /api/s/vip-handbook/auth failed: %v %v", err, authResp)
	}
	authResp.Body.Close()
	if c, raw := e.raw(pwVisitor, "GET", "/s/vip-handbook.md", nil); c != 200 || !strings.Contains(string(raw), "白皮书") {
		t.Fatalf("authenticated /s/vip-handbook.md failed: %d %s", c, raw)
	}
	if c, raw := e.raw(pwVisitor, "GET", "/api/s/vip-handbook/search?q="+url.QueryEscape("白皮书"), nil); c != 200 || !strings.Contains(string(raw), homeID) {
		t.Fatalf("authenticated /api/s/vip-handbook/search failed: %d %s", c, raw)
	}

	// Scoped repo share search finds covered doc and never leaks secretRepo
	code, rawHits := e.raw(anon, "GET", "/api/s/edge-handbook/search?q="+url.QueryEscape("白皮书"), nil)
	if code != 200 || !strings.Contains(string(rawHits), homeID) {
		t.Fatalf("share search should find covered doc: %d %s", code, rawHits)
	}
	_, leakHits := e.raw(anon, "GET", "/api/s/edge-handbook/search?q="+url.QueryEscape("绝密口令"), nil)
	if strings.TrimSpace(string(leakHits)) != "[]" {
		t.Fatalf("share search leaked unshared repo doc: %s", leakHits)
	}

	// 3. View-locked & embedded Bitable share search security boundary
	_, tblNode := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id": secretRepo, "type": "table", "title": "产品报价表",
	})
	tblID := tblNode["id"].(string)
	_, tblData := e.do(e.admin, "GET", "/api/tables/"+tblID, nil)
	tFields := tblData["fields"].([]any)
	fTitle := tFields[0].(map[string]any)["id"].(string)
	fPublic := "fldpub001"
	fSecret := "fldsec001"
	fPubFlag := "fldchk001"
	lockedViewID := "viwpub001"

	var ops []map[string]any
	for _, r := range tblData["records"].([]any) {
		ops = append(ops, map[string]any{"op": "record.delete", "id": r.(map[string]any)["id"].(string)})
	}
	ops = append(ops,
		map[string]any{"op": "field.create", "id": fPublic, "name": "公开特性", "type": "text", "sort": 10},
		map[string]any{"op": "field.create", "id": fSecret, "name": "内部底价", "type": "text", "sort": 11},
		map[string]any{"op": "field.create", "id": fPubFlag, "name": "已对外发布", "type": "checkbox", "sort": 12},
		map[string]any{"op": "view.create", "id": lockedViewID, "name": "对外公开视图", "type": "grid", "sort": 2, "config": map[string]any{
			"hidden": []string{fSecret, fPubFlag},
			"filter": map[string]any{
				"conj": "and",
				"conds": []map[string]any{
					{"field": fPubFlag, "op": "is", "value": true},
				},
			},
		}},
		map[string]any{"op": "record.create", "id": "recpub001", "sort": 1, "data": map[string]any{
			fTitle: "标准版网关硬件", fPublic: "支持千兆光纤接入", fSecret: "底价机密五折优惠", fPubFlag: true,
		}},
		map[string]any{"op": "record.create", "id": "recdraft1", "sort": 2, "data": map[string]any{
			fTitle: "未发布量子芯片", fPublic: "实验室原型阶段", fSecret: "严禁外传", fPubFlag: false,
		}},
	)
	if c, res := e.do(e.admin, "POST", "/api/tables/"+tblID+"/ops", map[string]any{"ops": ops}); c != 200 {
		t.Fatalf("setup restricted table: %d %v", c, res)
	}
	e.srv.indexPending(now() + 10000)

	// Embed lockedViewID inside homeDoc AND create a direct view-locked share on tblID
	embedMD := "欢迎查阅边缘计算白皮书。\n\n```table\n{\"table\":\"" + tblID + "\",\"view\":\"" + lockedViewID + "\"}\n```\n"
	e.do(e.admin, "PUT", "/api/docs/"+homeID, map[string]any{"markdown": embedMD, "force": true})

	code, lockedShare := e.do(e.admin, "POST", "/api/shares", map[string]any{
		"target_type": "node", "target_id": tblID, "view_id": lockedViewID, "slug": "public-pricing",
	})
	if code != 201 {
		t.Fatalf("create locked table share: %d %v", code, lockedShare)
	}

	for _, slug := range []string{"public-pricing", "edge-handbook"} {
		// Visible column on published row MUST match, and snippet must NOT contain hidden column value
		c, raw := e.raw(anon, "GET", "/api/s/"+slug+"/search?q="+url.QueryEscape("千兆光纤"), nil)
		if c != 200 || !strings.Contains(string(raw), "recpub001") || strings.Contains(string(raw), "底价机密") {
			t.Fatalf("[%s] expected visible row match without hidden column leak: %d %s", slug, c, raw)
		}
		// Hidden column query MUST return zero hits
		_, hiddenRaw := e.raw(anon, "GET", "/api/s/"+slug+"/search?q="+url.QueryEscape("底价机密"), nil)
		if strings.TrimSpace(string(hiddenRaw)) != "[]" {
			t.Fatalf("[%s] hidden column value leaked in share search: %s", slug, hiddenRaw)
		}
		// Filtered-out row query MUST return zero hits
		_, draftRaw := e.raw(anon, "GET", "/api/s/"+slug+"/search?q="+url.QueryEscape("量子芯片"), nil)
		if strings.TrimSpace(string(draftRaw)) != "[]" {
			t.Fatalf("[%s] filtered-out draft row leaked in share search: %s", slug, draftRaw)
		}
	}
}

func TestLosslessRepoArchiveRoundTrip(t *testing.T) {
	e := newEnv(t)
	srcRepo := e.newRepo()

	// Upload custom attachments: doc icon, doc binary attachment, table cell attachment, draw.io scene+svg, Excalidraw scene+svg
	docIconAtt := e.upload("handbook-icon.png", "\x89PNG-CUSTOM-DOC-ICON")
	docIconURL := "/files/" + docIconAtt + "/handbook-icon.png"

	pdfPayload := "%PDF-1.7-architecture-spec-payload"
	pdfAtt := e.upload("spec.pdf", pdfPayload)
	pdfURL := "/files/" + pdfAtt + "/spec.pdf"

	cellFilePayload := "contract-attachment-bytes-2026"
	cellAtt := e.upload("contract.txt", cellFilePayload)
	cellAttURL := "/files/" + cellAtt + "/contract.txt"

	drawioSceneXML := "<mxfile host=\"embed.diagrams.net\" version=\"24.0.0\">\n  <diagram id=\"d1\" name=\"架构图 &amp; 拓扑\">\n    <mxGraphModel dx=\"1200\" dy=\"800\"><root><mxCell id=\"0\"/><mxCell id=\"1\" parent=\"0\" value=\"网关 &quot;v2&quot;\"/></root></mxGraphModel>\n  </diagram>\n</mxfile>"
	drawioPreviewSVG := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120"><rect width="240" height="120" fill="#fff"/><text x="20" y="60">网关 v2</text></svg>`
	drawioSceneAtt := e.upload("topology.drawio", drawioSceneXML)
	drawioSvgAtt := e.upload("topology.svg", drawioPreviewSVG)

	excalidrawSceneJSON := `{"type":"excalidraw","version":2,"source":"https://cairn.local","elements":[{"id":"box1","type":"rectangle","x":10,"y":20,"width":180,"height":90},{"id":"txt1","type":"text","text":"核心白板草图"}]}`
	excalidrawPreviewSVG := `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="160" viewBox="0 0 300 160"><g><text x="16" y="48">核心白板草图</text></g></svg>`
	excalidrawSceneAtt := e.upload("whiteboard.excalidraw", excalidrawSceneJSON)
	excalidrawSvgAtt := e.upload("whiteboard.svg", excalidrawPreviewSVG)

	// Build two bi-directionally linked Bitables covering all 20 field types, formulas, lookups, rollups, and custom views
	_, projNode := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id":    srcRepo,
		"type":       "table",
		"title":      "项目主台账",
		"icon":       "lucide:table",
		"tags":       []string{"台账", "核心"},
		"properties": map[string]any{"department": "infra"},
	})
	projTableID := projNode["id"].(string)

	_, taskNode := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id": srcRepo,
		"type":    "table",
		"title":   "关联任务表",
		"tags":    []string{"任务"},
	})
	taskTableID := taskNode["id"].(string)

	_, taskInit := e.do(e.admin, "GET", "/api/tables/"+taskTableID, nil)
	taskPrimaryID := taskInit["fields"].([]any)[0].(map[string]any)["id"].(string)
	var taskOps []map[string]any
	for _, r := range taskInit["records"].([]any) {
		taskOps = append(taskOps, map[string]any{"op": "record.delete", "id": r.(map[string]any)["id"].(string)})
	}
	fTaskHours := "fldthours1"
	taskOps = append(taskOps,
		map[string]any{"op": "field.create", "id": fTaskHours, "name": "工时", "type": "number", "sort": 10},
		map[string]any{"op": "record.create", "id": "rectask01", "sort": 1, "data": map[string]any{
			taskPrimaryID: "完成 FTS5 双字分词", fTaskHours: 16,
		}},
		map[string]any{"op": "record.create", "id": "rectask02", "sort": 2, "data": map[string]any{
			taskPrimaryID: "完成无损归档引擎", fTaskHours: 24,
		}},
	)
	if c, res := e.do(e.admin, "POST", "/api/tables/"+taskTableID+"/ops", map[string]any{"ops": taskOps}); c != 200 {
		t.Fatalf("setup taskTable: %d %v", c, res)
	}

	_, projInit := e.do(e.admin, "GET", "/api/tables/"+projTableID, nil)
	projFields := projInit["fields"].([]any)
	fProjName := projFields[0].(map[string]any)["id"].(string)   // text
	fProjStatus := projFields[1].(map[string]any)["id"].(string) // select
	fProjDate := projFields[2].(map[string]any)["id"].(string)   // date

	var projStatusChoices struct {
		Choices []struct {
			ID string `json:"id"`
		} `json:"choices"`
	}
	rawChoiceBytes, _ := json.Marshal(projFields[1].(map[string]any)["options"])
	_ = json.Unmarshal(rawChoiceBytes, &projStatusChoices)
	statusChoiceID := projStatusChoices.Choices[1].ID

	var projOps []map[string]any
	for _, r := range projInit["records"].([]any) {
		projOps = append(projOps, map[string]any{"op": "record.delete", "id": r.(map[string]any)["id"].(string)})
	}

	// Add remaining field types to cover all 20 Bitable field types + two-way link + lookup + rollup + formula
	fLong := "fldlong01"
	fNum := "fldnum001"
	fMulti := "fldmult01"
	fCheck := "fldchk002"
	fURL := "fldurl001"
	fAtt := "fldatt001"
	fAuto := "fldauto01"
	fCtime := "fldctim01"
	fMtime := "fldmtim01"
	fRate := "fldrate01"
	fProg := "fldprog01"
	fPhone := "fldphon01"
	fEmail := "fldmail01"
	fFormula := "fldform01"
	fLink := "fldlink01"
	fLookup := "fldlook01"
	fRollup := "fldroll01"
	vKanban := "viwkanb01"
	vForm := "viwform02"
	vChart := "viwchar02"

	projOps = append(projOps,
		map[string]any{"op": "field.create", "id": fLong, "name": "详情", "type": "longtext", "sort": 4},
		map[string]any{"op": "field.create", "id": fNum, "name": "预算系数", "type": "number", "sort": 5},
		map[string]any{"op": "field.create", "id": fMulti, "name": "模块标签", "type": "multiselect", "sort": 6, "options": map[string]any{
			"choices": []map[string]any{{"id": "chm1", "name": "存储", "color": 1}, {"id": "chm2", "name": "检索", "color": 2}},
		}},
		map[string]any{"op": "field.create", "id": fCheck, "name": "已验收", "type": "checkbox", "sort": 7},
		map[string]any{"op": "field.create", "id": fURL, "name": "仓库地址", "type": "url", "sort": 8},
		map[string]any{"op": "field.create", "id": fAtt, "name": "合同附件", "type": "attachment", "sort": 9},
		map[string]any{"op": "field.create", "id": fAuto, "name": "编号", "type": "autonumber", "sort": 10},
		map[string]any{"op": "field.create", "id": fCtime, "name": "创建于", "type": "created_time", "sort": 11},
		map[string]any{"op": "field.create", "id": fMtime, "name": "更新于", "type": "modified_time", "sort": 12},
		map[string]any{"op": "field.create", "id": fRate, "name": "优先级星级", "type": "rating", "sort": 13},
		map[string]any{"op": "field.create", "id": fProg, "name": "完成率", "type": "progress", "sort": 14},
		map[string]any{"op": "field.create", "id": fPhone, "name": "联系电话", "type": "phone", "sort": 15},
		map[string]any{"op": "field.create", "id": fEmail, "name": "负责人邮箱", "type": "email", "sort": 16},
		map[string]any{"op": "field.create", "id": fFormula, "name": "预算总额", "type": "formula", "sort": 17, "options": map[string]any{
			"expr": "{#" + fNum + "} * 100",
		}},
		map[string]any{"op": "field.create", "id": fLink, "name": "子任务", "type": "link", "sort": 18, "options": map[string]any{
			"table": taskTableID, "pair": "fldpair01", "pairName": "所属项目",
		}},
		map[string]any{"op": "field.create", "id": fLookup, "name": "任务名称汇总", "type": "lookup", "sort": 19, "options": map[string]any{
			"link": fLink, "target": taskPrimaryID,
		}},
		map[string]any{"op": "field.create", "id": fRollup, "name": "总工时", "type": "rollup", "sort": 20, "options": map[string]any{
			"link": fLink, "target": fTaskHours, "agg": "sum",
		}},
		map[string]any{"op": "view.create", "id": vKanban, "name": "看板视图", "type": "kanban", "sort": 2, "config": map[string]any{
			"groupField": fProjStatus,
			"hidden":     []string{fPhone, fEmail},
			"sort":       []map[string]any{{"field": fNum, "dir": "desc"}},
			"filter": map[string]any{
				"conj":  "and",
				"conds": []map[string]any{{"field": fCheck, "op": "is", "value": true}},
			},
		}},
		map[string]any{"op": "view.create", "id": vForm, "name": "项目收集单", "type": "form", "sort": 3, "config": map[string]any{
			"form": map[string]any{
				"title": "新项目提报",
				"fields": []map[string]any{
					{"field_id": fProjName, "visible": true, "required": true},
					{"field_id": fNum, "visible": true, "required": false, "show_if": map[string]any{
						"conj": "and", "conds": []map[string]any{{"field": fCheck, "op": "is", "value": true}},
					}},
				},
			},
		}},
		map[string]any{"op": "view.create", "id": vChart, "name": "项目统计图", "type": "chart", "sort": 4, "config": map[string]any{
			"charts": []map[string]any{
				{"id": "chw1", "kind": "bar", "title": "预算统计", "agg": "sum", "group_field": fProjStatus, "value_field": fNum, "span": 12},
			},
		}},
		map[string]any{"op": "record.create", "id": "recproj01", "sort": 1, "data": map[string]any{
			fProjName:   "Cairn v2 内核升级",
			fProjStatus: statusChoiceID,
			fProjDate:   "2026-12-25",
			fLong:       "全链路无损导入导出与双字分词",
			fNum:        15,
			fMulti:      []string{"chm1", "chm2"},
			fCheck:      true,
			fURL:        "https://example.com/cairn",
			fAtt: []map[string]any{
				{"id": cellAtt, "name": "contract.txt", "url": cellAttURL, "size": len(cellFilePayload), "mime": "text/plain"},
			},
			fRate:  5,
			fProg:  0.85,
			fPhone: "13800138000",
			fEmail: "arch@cairn.local",
			fLink:  []string{"rectask01", "rectask02"},
		}},
	)
	if c, res := e.do(e.admin, "POST", "/api/tables/"+projTableID+"/ops", map[string]any{"ops": projOps}); c != 200 {
		t.Fatalf("setup projTable: %d %v", c, res)
	}

	// Create hierarchical documents (homeDoc -> childDoc -> grandChildDoc)
	_, homeDoc := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id": srcRepo,
		"type":    "doc",
		"title":   "架构总览导读",
		"icon":    docIconURL,
		"tags":    []string{"导读", "架构"},
		"properties": map[string]any{
			"owner":    "sun",
			"revision": 2.5,
			"approved": true,
			"pillars":  []any{"editor", "fts5", "archive"},
			"meta":     map[string]any{"tier": "p0"},
		},
	})
	homeDocID := homeDoc["id"].(string)

	drawioBlockJSON, _ := json.Marshal(drawingRef{Scene: drawioSceneAtt, SVG: drawioSvgAtt})
	excalidrawBlockJSON, _ := json.Marshal(drawingRef{Scene: excalidrawSceneAtt, SVG: excalidrawSvgAtt})
	childMD := "## 核心设计\n\n下面是可编辑流程图与手绘白板：\n\n```drawio\n" + string(drawioBlockJSON) + "\n```\n\n```excalidraw\n" + string(excalidrawBlockJSON) + "\n```\n\n```mermaid\ngraph TD\n  A[\"Client\"] --> B[\"SQLite WAL\"]\n```\n"
	_, childDoc := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id":    srcRepo,
		"parent_id":  homeDocID,
		"type":       "doc",
		"title":      "图形与存储引擎",
		"icon":       "lucide:cpu",
		"tags":       []string{"绘图", "存储"},
		"properties": map[string]any{"vector": true},
		"markdown":   childMD,
	})
	childDocID := childDoc["id"].(string)

	_, grandChild := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id":   srcRepo,
		"parent_id": childDocID,
		"type":      "doc",
		"title":     "深层附录",
		"markdown":  "回链至首页：[架构总览导读](/r/" + srcRepo + "/d/" + homeDocID + ")",
	})
	_ = grandChild

	homeMD := strings.Join([]string{
		"欢迎阅读总览！请参阅 [图形子章节](/r/" + srcRepo + "/d/" + childDocID + "#核心设计) 以及台账 [项目主台账](/r/" + srcRepo + "/t/" + projTableID + "?record=recproj01)。",
		"",
		"附件下载：[架构规范 PDF](" + pdfURL + ")",
		"",
		"```table",
		`{"table":"` + projTableID + `","view":"` + vKanban + `"}`,
		"```",
		"",
	}, "\n")
	e.do(e.admin, "PUT", "/api/docs/"+homeDocID, map[string]any{"markdown": homeMD, "force": true})

	// Attach a rich record_doc sub-document (with editable Excalidraw block, tags, properties, and link back to homeDoc) on recproj01
	_, recDocInit := e.do(e.admin, "POST", "/api/tables/"+projTableID+"/records/recproj01/doc", nil)
	srcRecDocID := recDocInit["id"].(string)
	recDocMD := "记录专属正文，回链 [架构总览导读](/r/" + srcRepo + "/d/" + homeDocID + ")。\n\n```excalidraw\n" + string(excalidrawBlockJSON) + "\n```\n"
	e.do(e.admin, "PUT", "/api/docs/"+srcRecDocID, map[string]any{
		"markdown":   recDocMD,
		"tags":       []string{"记录子文档"},
		"properties": map[string]any{"stage": "ga"},
		"force":      true,
	})

	// Pin homeDoc and projTable, and set repo metadata + home_doc_id
	e.do(e.admin, "PUT", "/api/pins/"+homeDocID, nil)
	e.do(e.admin, "PUT", "/api/pins/"+projTableID, nil)
	e.do(e.admin, "PATCH", "/api/repos/"+srcRepo, map[string]any{
		"name":        "Cairn 核心知识库",
		"description": "端到端无损归档验证库",
		"icon":        "lucide:compass",
		"home_doc_id": homeDocID,
	})

	// ---- PART A: Verify Exported ZIP Structure ----
	expCode, zipBytes := e.raw(e.admin, "GET", "/api/repos/"+srcRepo+"/export", nil)
	if expCode != 200 {
		t.Fatalf("exportRepo failed: %d", expCode)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		t.Fatalf("open exported zip: %v", err)
	}
	zipEntries := map[string]string{}
	var hasDrawioSVG, hasExcalidrawSVG bool
	for _, zf := range zr.File {
		rc, err := zf.Open()
		if err != nil {
			t.Fatalf("open zip entry %s: %v", zf.Name, err)
		}
		b, _ := io.ReadAll(rc)
		rc.Close()
		zipEntries[zf.Name] = string(b)
		if strings.HasPrefix(zf.Name, "assets/") && strings.HasSuffix(zf.Name, ".drawio.svg") {
			hasDrawioSVG = true
			if !strings.Contains(string(b), `content="&lt;mxfile`) {
				t.Fatalf("drawio.svg missing embedded mxfile content attr: %s", string(b))
			}
		}
		if strings.HasPrefix(zf.Name, "assets/") && strings.HasSuffix(zf.Name, ".excalidraw.svg") {
			hasExcalidrawSVG = true
			if !strings.Contains(string(b), `data-cairn-excalidraw="`) {
				t.Fatalf("excalidraw.svg missing embedded scene metadata: %s", string(b))
			}
		}
	}
	if !hasDrawioSVG || !hasExcalidrawSVG {
		t.Fatalf("expected both .drawio.svg (%v) and .excalidraw.svg (%v) in zip", hasDrawioSVG, hasExcalidrawSVG)
	}
	if zipEntries[".cairn/manifest.json"] == "" ||
		zipEntries[".cairn/tables/"+projTableID+".json"] == "" ||
		zipEntries[".cairn/tables/"+taskTableID+".json"] == "" {
		t.Fatalf("missing .cairn sidecars in exported zip")
	}
	if !strings.Contains(zipEntries["项目主台账.csv"], "Cairn v2 内核升级") || !strings.Contains(zipEntries["项目主台账.csv"], "40") {
		t.Fatalf("human-readable CSV should include record & rollup sum (16+24=40): %q", zipEntries["项目主台账.csv"])
	}
	if !strings.HasPrefix(zipEntries["架构总览导读.md"], "---\n") || !strings.Contains(zipEntries["架构总览导读.md"], "pinned: true") {
		t.Fatalf("exported markdown should carry YAML Front-matter: %q", zipEntries["架构总览导读.md"])
	}

	// ---- PART B: Import Archive into Fresh Target Repo (while srcRepo still exists!) ----
	_, dstRepoObj := e.do(e.admin, "POST", "/api/repos", map[string]string{"name": "TargetRepo"})
	dstRepo := dstRepoObj["id"].(string)

	impCode, impRes, impBody := e.importFiles(dstRepo, "", importPart{"archive.zip", string(zipBytes)})
	if impCode != 201 {
		t.Fatalf("import archive failed: %d %s", impCode, impBody)
	}
	if impRes.Docs != 3 || impRes.Tables != 2 || len(impRes.Missing) != 0 {
		t.Fatalf("unexpected import counts/missing: %+v (%s)", impRes, impBody)
	}

	dstTree := e.treeByPath(dstRepo)
	newHomeNode := dstTree["架构总览导读"]
	newChildNode := dstTree["架构总览导读/图形与存储引擎"]
	newGrandNode := dstTree["架构总览导读/图形与存储引擎/深层附录"]
	newProjNode := dstTree["项目主台账"]
	newTaskNode := dstTree["关联任务表"]
	if newHomeNode == nil || newChildNode == nil || newGrandNode == nil || newProjNode == nil || newTaskNode == nil {
		t.Fatalf("restored tree incomplete: %v", dstTree)
	}
	newHomeID := newHomeNode["id"].(string)
	newChildID := newChildNode["id"].(string)
	newProjID := newProjNode["id"].(string)
	newTaskID := newTaskNode["id"].(string)
	if newHomeID == homeDocID || newProjID == projTableID {
		t.Fatalf("imported IDs must be freshly remapped to avoid collisions")
	}

	// Verify repo home_doc_id, description, icon
	_, dstRepoMeta := e.do(e.admin, "GET", "/api/repos/"+dstRepo, nil)
	if dstRepoMeta["home_doc_id"] != newHomeID || dstRepoMeta["description"] != "端到端无损归档验证库" || dstRepoMeta["icon"] != "lucide:compass" {
		t.Fatalf("restored repo metadata mismatch: %v", dstRepoMeta)
	}

	// Verify pins restored for both homeDoc and projTable
	_, pinsRaw := e.raw(e.admin, "GET", "/api/pins", nil)
	if !strings.Contains(string(pinsRaw), newHomeID) || !strings.Contains(string(pinsRaw), newProjID) {
		t.Fatalf("pins not restored: %s", pinsRaw)
	}

	// Verify homeDoc metadata, custom icon attachment, links (with #核心设计 anchor!), PDF attachment, and remapped ```table block
	_, restoredHome := e.do(e.admin, "GET", "/api/docs/"+newHomeID, nil)
	restoredIcon, _ := restoredHome["icon"].(string)
	if !strings.HasPrefix(restoredIcon, "/files/") {
		t.Fatalf("expected restored custom doc icon /files/..., got %q", restoredIcon)
	}
	if c, b := e.raw(e.admin, "GET", restoredIcon, nil); c != 200 || string(b) != "\x89PNG-CUSTOM-DOC-ICON" {
		t.Fatalf("restored doc icon payload mismatch: %d %q", c, b)
	}
	if !reflect.DeepEqual(restoredHome["tags"], []any{"导读", "架构"}) {
		t.Fatalf("restored home tags mismatch: %v", restoredHome["tags"])
	}
	wantHomeProps := map[string]any{
		"owner":    "sun",
		"revision": 2.5,
		"approved": true,
		"pillars":  []any{"editor", "fts5", "archive"},
		"meta":     map[string]any{"tier": "p0"},
	}
	if !reflect.DeepEqual(restoredHome["properties"], wantHomeProps) {
		t.Fatalf("restored home properties mismatch: got %#v, want %#v", restoredHome["properties"], wantHomeProps)
	}
	restoredHomeMD := restoredHome["markdown"].(string)
	if strings.Contains(restoredHomeMD, "```yaml") || strings.Contains(restoredHomeMD, "cairn:table") {
		t.Fatalf("front-matter or cairn comment leaked into restored markdown: %q", restoredHomeMD)
	}
	if !strings.Contains(restoredHomeMD, "[图形子章节](/r/"+dstRepo+"/d/"+newChildID+"#核心设计)") {
		t.Fatalf("doc link with #核心设计 anchor not remapped: %q", restoredHomeMD)
	}
	if !strings.Contains(restoredHomeMD, "[项目主台账](/r/"+dstRepo+"/t/"+newProjID+"?record=") || strings.Contains(restoredHomeMD, "recproj01") {
		t.Fatalf("table record deep-link (?record=) not remapped: %q", restoredHomeMD)
	}
	pdfMatch := regexp.MustCompile(`\[架构规范 PDF\]\((/files/[0-9a-z]{20}/spec\.pdf)\)`).FindStringSubmatch(restoredHomeMD)
	if pdfMatch == nil {
		t.Fatalf("PDF attachment link not restored: %q", restoredHomeMD)
	}
	if c, b := e.raw(e.admin, "GET", pdfMatch[1], nil); c != 200 || string(b) != pdfPayload {
		t.Fatalf("PDF payload mismatch: %d %q", c, b)
	}

	// Verify backlinks recorded on restored docs
	_, blRaw := e.raw(e.admin, "GET", "/api/nodes/"+newChildID+"/backlinks", nil)
	if !strings.Contains(string(blRaw), newHomeID) {
		t.Fatalf("expected backlink from newHomeID to newChildID: %s", blRaw)
	}

	// Verify childDoc editable drawio + excalidraw reconstruction + Mermaid preservation
	_, restoredChild := e.do(e.admin, "GET", "/api/docs/"+newChildID, nil)
	restoredChildMD := restoredChild["markdown"].(string)
	if !strings.Contains(restoredChildMD, "```mermaid\ngraph TD\n  A[\"Client\"] --> B[\"SQLite WAL\"]\n```") {
		t.Fatalf("mermaid block altered: %q", restoredChildMD)
	}
	drawings := reDrawing.FindAllStringSubmatch(restoredChildMD, -1)
	if len(drawings) != 2 {
		t.Fatalf("expected 2 reconstructed drawing blocks (drawio + excalidraw), got %d in %q", len(drawings), restoredChildMD)
	}
	for _, m := range drawings {
		kind := m[1]
		var ref drawingRef
		if err := json.Unmarshal([]byte(strings.TrimSpace(m[2])), &ref); err != nil {
			t.Fatalf("unmarshal reconstructed %s ref: %v", kind, err)
		}
		sceneAtt, err1 := e.srv.loadAttachment(ref.Scene)
		svgAtt, err2 := e.srv.loadAttachment(ref.SVG)
		if err1 != nil || err2 != nil {
			t.Fatalf("load reconstructed %s attachments: %v / %v", kind, err1, err2)
		}
		_, sceneBytes := e.raw(e.admin, "GET", sceneAtt.URL, nil)
		_, svgBytes := e.raw(e.admin, "GET", svgAtt.URL, nil)
		switch kind {
		case "drawio":
			if string(sceneBytes) != drawioSceneXML {
				t.Fatalf("drawio scene XML not byte-identical!\ngot:  %q\nwant: %q", string(sceneBytes), drawioSceneXML)
			}
			if strings.Contains(string(svgBytes), "content=") || !strings.Contains(string(svgBytes), "网关 v2") {
				t.Fatalf("drawio preview SVG should be clean: %q", string(svgBytes))
			}
		case "excalidraw":
			if string(sceneBytes) != excalidrawSceneJSON {
				t.Fatalf("excalidraw scene JSON not byte-identical!\ngot:  %q\nwant: %q", string(sceneBytes), excalidrawSceneJSON)
			}
			if strings.Contains(string(svgBytes), "data-cairn-excalidraw") || !strings.Contains(string(svgBytes), "核心白板草图") {
				t.Fatalf("excalidraw preview SVG should be clean: %q", string(svgBytes))
			}
		}
	}

	// Verify restored Bitables: 20 field types, formula {#newFieldId}, views, attachment cell, and live two-way link pairing!
	_, newProjTable := e.do(e.admin, "GET", "/api/tables/"+newProjID, nil)
	_, newTaskTable := e.do(e.admin, "GET", "/api/tables/"+newTaskID, nil)
	newProjFields := newProjTable["fields"].([]any)
	if len(newProjFields) != 20 {
		t.Fatalf("expected all 20 field types in restored projTable, got %d", len(newProjFields))
	}

	newFieldByName := map[string]map[string]any{}
	for _, rf := range newProjFields {
		fm := rf.(map[string]any)
		newFieldByName[fm["name"].(string)] = fm
	}
	newNumID := newFieldByName["预算系数"]["id"].(string)
	formulaOpts := newFieldByName["预算总额"]["options"].(map[string]any)
	if formulaOpts["expr"] != "{#"+newNumID+"} * 100" {
		t.Fatalf("formula expression not remapped to new field ID: got %v, want {#%s} * 100", formulaOpts["expr"], newNumID)
	}

	linkOpts := newFieldByName["子任务"]["options"].(map[string]any)
	newLinkFieldID := newFieldByName["子任务"]["id"].(string)
	newPairFieldID, _ := linkOpts["pair"].(string)
	if linkOpts["table"] != newTaskID || newPairFieldID == "" {
		t.Fatalf("two-way link options not remapped: %v", linkOpts)
	}

	// Verify embedded ```table block in homeDoc points to newProjID and remapped kanban view ID,
	// AND verify form + chart view configs remapped all field IDs cleanly!
	var newKanbanViewID string
	var sawRemappedForm, sawRemappedChart bool
	for _, rv := range newProjTable["views"].([]any) {
		vm := rv.(map[string]any)
		switch vm["name"] {
		case "看板视图":
			newKanbanViewID = vm["id"].(string)
			cfg := vm["config"].(map[string]any)
			if cfg["groupField"] != newFieldByName["状态"]["id"].(string) {
				t.Fatalf("kanban view groupField not remapped: %v", cfg)
			}
		case "项目收集单":
			rawCfg, _ := json.Marshal(vm["config"])
			if strings.Contains(string(rawCfg), newNumID) && !strings.Contains(string(rawCfg), fNum) {
				sawRemappedForm = true
			}
		case "项目统计图":
			rawCfg, _ := json.Marshal(vm["config"])
			if strings.Contains(string(rawCfg), newNumID) && strings.Contains(string(rawCfg), newFieldByName["状态"]["id"].(string)) {
				sawRemappedChart = true
			}
		}
	}
	if !sawRemappedForm || !sawRemappedChart {
		t.Fatalf("form (%v) or chart (%v) view configs did not remap field IDs", sawRemappedForm, sawRemappedChart)
	}
	if newKanbanViewID == "" || !strings.Contains(restoredHomeMD, `"table":"`+newProjID+`"`) || !strings.Contains(restoredHomeMD, `"view":"`+newKanbanViewID+`"`) {
		t.Fatalf("embedded table block not remapped to (%s, %s): %q", newProjID, newKanbanViewID, restoredHomeMD)
	}

	// Verify restored record attachment cell & linked record IDs
	newProjRecs := newProjTable["records"].([]any)
	if len(newProjRecs) != 1 {
		t.Fatalf("expected 1 record in restored projTable, got %d", len(newProjRecs))
	}
	newProjRecID := newProjRecs[0].(map[string]any)["id"].(string)
	newRecDocID, _ := newProjRecs[0].(map[string]any)["doc_id"].(string)
	if newRecDocID == "" || newRecDocID == srcRecDocID {
		t.Fatalf("expected restored Record.doc_id to be freshly remapped, got %q", newRecDocID)
	}
	_, restoredRecDoc := e.do(e.admin, "GET", "/api/docs/"+newRecDocID, nil)
	if !reflect.DeepEqual(restoredRecDoc["tags"], []any{"记录子文档"}) ||
		!reflect.DeepEqual(restoredRecDoc["properties"], map[string]any{"stage": "ga"}) {
		t.Fatalf("restored record_doc metadata mismatch: %v", restoredRecDoc)
	}
	restoredRecDocMD := restoredRecDoc["markdown"].(string)
	if !strings.Contains(restoredRecDocMD, "[架构总览导读](/r/"+dstRepo+"/d/"+newHomeID+")") ||
		len(reDrawing.FindAllString(restoredRecDocMD, -1)) != 1 {
		t.Fatalf("restored record_doc links or excalidraw block not reconstructed: %q", restoredRecDocMD)
	}
	_, homeBL := e.raw(e.admin, "GET", "/api/nodes/"+newHomeID+"/backlinks", nil)
	if !strings.Contains(string(homeBL), newRecDocID) {
		t.Fatalf("expected backlink from restored record_doc to restored homeDoc: %s", homeBL)
	}
	recData := newProjRecs[0].(map[string]any)["data"].(map[string]any)
	attItems := recData[newFieldByName["合同附件"]["id"].(string)].([]any)
	restoredCellAttURL := attItems[0].(map[string]any)["url"].(string)
	if c, b := e.raw(e.admin, "GET", restoredCellAttURL, nil); c != 200 || string(b) != cellFilePayload {
		t.Fatalf("restored table attachment cell payload mismatch: %d %q", c, b)
	}

	// Verify reverse link on newTaskTable points back to newProjRecID, AND live two-way link mutation still mirrors!
	for _, tr := range newTaskTable["records"].([]any) {
		tdata := tr.(map[string]any)["data"].(map[string]any)
		backLinks, _ := tdata[newPairFieldID].([]any)
		if len(backLinks) != 1 || backLinks[0] != newProjRecID {
			t.Fatalf("restored task record missing back-link to %s via %s: %v", newProjRecID, newPairFieldID, tdata)
		}
	}
	// Add a 3rd task in newTaskTable linked via newPairFieldID -> must mirror into newProjRecID's newLinkFieldID!
	newTaskPrimaryID := newTaskTable["fields"].([]any)[0].(map[string]any)["id"].(string)
	if c, res := e.do(e.admin, "POST", "/api/tables/"+newTaskID+"/ops", map[string]any{
		"ops": []map[string]any{{
			"op": "record.create", "id": "rectask03", "sort": 3,
			"data": map[string]any{newTaskPrimaryID: "增量双向同步校验", newPairFieldID: []string{newProjRecID}},
		}},
	}); c != 200 {
		t.Fatalf("live mutation on restored linked table failed: %d %v", c, res)
	}
	_, newProjAfterMut := e.do(e.admin, "GET", "/api/tables/"+newProjID, nil)
	updatedLinks := newProjAfterMut["records"].([]any)[0].(map[string]any)["data"].(map[string]any)[newLinkFieldID].([]any)
	if len(updatedLinks) != 3 {
		t.Fatalf("live two-way link sync failed after restore: expected 3 linked tasks, got %v", updatedLinks)
	}

	// Verify immediate searchability of both restored docs and restored Bitable records in dstRepo
	_, dstDocSearch := e.raw(e.admin, "GET", "/api/search?repo_id="+dstRepo+"&q="+url.QueryEscape("手绘白板"), nil)
	if !strings.Contains(string(dstDocSearch), newChildID) {
		t.Fatalf("restored doc not immediately searchable in docs_fts: %s", dstDocSearch)
	}
	_, dstRecSearch := e.raw(e.admin, "GET", "/api/search?repo_id="+dstRepo+"&q="+url.QueryEscape("内核升级"), nil)
	if !strings.Contains(string(dstRecSearch), newProjID) || !strings.Contains(string(dstRecSearch), newProjRecID) {
		t.Fatalf("restored table row not immediately searchable in records_fts: %s", dstRecSearch)
	}

	// ---- PART C: Single-Doc Export -> Non-Manifest Folder/Zip Import Path ----
	_, singleDocZip := e.raw(e.admin, "GET", "/api/docs/"+childDocID+"/export", nil)
	plainRepo := e.newRepo()
	sCode, sRes, sBody := e.importFiles(plainRepo, "", importPart{"single-doc.zip", string(singleDocZip)})
	if sCode != 201 || sRes.Docs != 1 {
		t.Fatalf("single-doc zip import failed: %d %+v %s", sCode, sRes, sBody)
	}
	_, plainDoc := e.do(e.admin, "GET", "/api/docs/"+sRes.First.ID, nil)
	if plainDoc["icon"] != "lucide:cpu" || !reflect.DeepEqual(plainDoc["tags"], []any{"存储", "绘图"}) {
		t.Fatalf("single-doc YAML front-matter metadata not restored: %v", plainDoc)
	}
	if len(reDrawing.FindAllString(plainDoc["markdown"].(string), -1)) != 2 {
		t.Fatalf("single-doc editable vector SVGs not reconstructed into drawing blocks: %q", plainDoc["markdown"])
	}
}
