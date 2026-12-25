package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestWave3RecordDocLifecycleAndPublicShareBoundary(t *testing.T) {
	e := newEnv(t)
	repoID, tblID := e.newTable("需求追踪表")
	_, tb := e.table("/api/tables/" + tblID)
	fTitle := tb.Fields[0].ID
	recPub := tb.Records[0].ID
	recDraft := tb.Records[1].ID

	fPubCheck := "fldpubchk1"
	vLocked := "viwlocked1"
	e.ops(tblID,
		map[string]any{"op": "field.create", "id": fPubCheck, "name": "公开", "type": "checkbox", "sort": 10},
		map[string]any{"op": "record.update", "id": recPub, "data": map[string]any{fTitle: "支持离线同步队列", fPubCheck: true}},
		map[string]any{"op": "record.update", "id": recDraft, "data": map[string]any{fTitle: "内部机密排期", fPubCheck: false}},
		map[string]any{"op": "view.create", "id": vLocked, "name": "对外路线图", "type": "grid", "sort": 2, "config": map[string]any{
			"hidden": []string{fPubCheck},
			"filter": map[string]any{
				"conj":  "and",
				"conds": []map[string]any{{"field": fPubCheck, "op": "is", "value": true}},
			},
		}},
	)

	// 1. Initialize record_doc on recPub (inherits primary field title; idempotent on second POST)
	code, doc1 := e.do(e.admin, "POST", "/api/tables/"+tblID+"/records/"+recPub+"/doc", nil)
	if code != 200 || doc1["title"] != "支持离线同步队列" || doc1["table_id"] != tblID || doc1["record_id"] != recPub {
		t.Fatalf("initRecordDoc failed: %d %v", code, doc1)
	}
	docPubID := doc1["id"].(string)

	code2, doc1Again := e.do(e.admin, "POST", "/api/tables/"+tblID+"/records/"+recPub+"/doc", nil)
	if code2 != 200 || doc1Again["id"] != docPubID {
		t.Fatalf("initRecordDoc must be idempotent: %d %v", code2, doc1Again)
	}

	// Verify GET /api/tables/{id} exposes doc_id on Record, while sidebar tree hides record_doc
	_, tbAfter := e.table("/api/tables/" + tblID)
	if tbAfter.Records[0].DocID != docPubID {
		t.Fatalf("expected Record.DocID=%s, got %q", docPubID, tbAfter.Records[0].DocID)
	}
	_, treeRaw := e.raw(e.admin, "GET", "/api/repos/"+repoID+"/tree", nil)
	if strings.Contains(string(treeRaw), docPubID) {
		t.Fatalf("record_doc must stay hidden from sidebar tree: %s", treeRaw)
	}

	// 2. Edit record_doc via PUT /api/docs/{docId} with link to another doc, verify backlinks & search
	_, refDoc := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id": repoID, "type": "doc", "title": "同步协议规范", "markdown": "协议正文",
	})
	refDocID := refDoc["id"].(string)

	code, _ = e.do(e.admin, "PUT", "/api/docs/"+docPubID, map[string]any{
		"markdown": "详见 [同步协议规范](/r/" + repoID + "/d/" + refDocID + ")，采用 IndexedDB 幂等队列。",
		"tags":     []string{"离线"},
		"snapshot": true,
	})
	if code != 200 {
		t.Fatalf("PUT record_doc failed: %d", code)
	}

	// Backlinks on refDoc must include docPubID with table_id & record_id
	_, blRaw := e.raw(e.admin, "GET", "/api/nodes/"+refDocID+"/backlinks", nil)
	if !strings.Contains(string(blRaw), docPubID) || !strings.Contains(string(blRaw), `"table_id":"`+tblID+`"`) || !strings.Contains(string(blRaw), `"record_id":"`+recPub+`"`) {
		t.Fatalf("backlinks should include record_doc table_id & record_id: %s", blRaw)
	}

	// Full-text search finds record_doc prose and attaches table_id & record_id
	_, searchRaw := e.raw(e.admin, "GET", "/api/search?q="+url.QueryEscape("幂等队列"), nil)
	if !strings.Contains(string(searchRaw), `"table_id":"`+tblID+`"`) || !strings.Contains(string(searchRaw), `"record_id":"`+recPub+`"`) {
		t.Fatalf("search should return table_id & record_id for record_doc: %s", searchRaw)
	}

	// 3. Also attach a private record_doc to filtered-out recDraft and verify view-locked public share boundary!
	_, docDraft := e.do(e.admin, "POST", "/api/tables/"+tblID+"/records/"+recDraft+"/doc", map[string]any{
		"markdown": "绝密内部排期细节9000",
	})
	docDraftID := docDraft["id"].(string)

	_, sh := e.do(e.admin, "POST", "/api/shares", map[string]any{
		"target_type": "node", "target_id": tblID, "view_id": vLocked, "slug": "roadmap-v3",
	})
	_ = sh
	visitor := newClient()
	// Visible record's sub-doc is readable on the share
	if c, raw := e.raw(visitor, "GET", "/api/s/roadmap-v3/docs/"+docPubID, nil); c != 200 || !strings.Contains(string(raw), "幂等队列") {
		t.Fatalf("visible record_doc should be readable via public share: %d %s", c, raw)
	}
	// Filtered-out record's sub-doc MUST return 404 and MUST NOT leak in /api/s/{slug}/search!
	if c, _ := e.raw(visitor, "GET", "/api/s/roadmap-v3/docs/"+docDraftID, nil); c != 404 {
		t.Fatalf("filtered-out record_doc must return 404 on view-locked share, got %d", c)
	}
	if _, leak := e.raw(visitor, "GET", "/api/s/roadmap-v3/search?q="+url.QueryEscape("绝密内部排期"), nil); strings.TrimSpace(string(leak)) != "[]" {
		t.Fatalf("filtered-out record_doc leaked in share search: %s", leak)
	}
	if c, okSearch := e.raw(visitor, "GET", "/api/s/roadmap-v3/search?q="+url.QueryEscape("幂等队列"), nil); c != 200 || !strings.Contains(string(okSearch), recPub) {
		t.Fatalf("visible record_doc should appear in share search: %d %s", c, okSearch)
	}

	// 4. Deleting record cleans its record_doc from search
	e.ops(tblID, map[string]any{"op": "record.delete", "id": recPub})
	if _, afterDel := e.raw(e.admin, "GET", "/api/search?q="+url.QueryEscape("幂等队列"), nil); strings.TrimSpace(string(afterDel)) != "[]" {
		t.Fatalf("deleted record's record_doc should vanish from search: %s", afterDel)
	}
}

func TestWave3SSEEventsAndIdempotentTableBatches(t *testing.T) {
	e := newEnv(t)

	// Open live SSE connection to GET /api/events
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sseReq, _ := http.NewRequestWithContext(ctx, "GET", e.ts.URL+"/api/events", nil)
	sseResp, err := e.admin.Do(sseReq)
	if err != nil {
		t.Fatalf("connect /api/events: %v", err)
	}
	defer sseResp.Body.Close()
	if !strings.HasPrefix(sseResp.Header.Get("Content-Type"), "text/event-stream") || sseResp.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("unexpected SSE headers: %v", sseResp.Header)
	}

	eventsCh := make(chan map[string]any, 32)
	connectedCh := make(chan struct{}, 1)
	go func() {
		sc := bufio.NewScanner(sseResp.Body)
		for sc.Scan() {
			line := sc.Text()
			if line == ": connected" {
				select {
				case connectedCh <- struct{}{}:
				default:
				}
			} else if strings.HasPrefix(line, "data: ") {
				var evt map[string]any
				if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &evt) == nil {
					eventsCh <- evt
				}
			}
		}
	}()

	select {
	case <-connectedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for SSE : connected handshake")
	}

	waitForEvent := func(wantType string) map[string]any {
		t.Helper()
		deadline := time.After(2 * time.Second)
		for {
			select {
			case evt := <-eventsCh:
				if evt["type"] == wantType {
					return evt
				}
			case <-deadline:
				t.Fatalf("timed out waiting for SSE event %q", wantType)
				return nil
			}
		}
	}

	// 1. Create doc & table with X-Client-ID -> verify tree.changed & doc.updated
	repoID := e.newRepo()
	doWithClient := func(method, path, clientID string, body any) (int, map[string]any) {
		t.Helper()
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(method, e.ts.URL+path, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		if clientID != "" {
			req.Header.Set("X-Client-ID", clientID)
		}
		resp, err := e.admin.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	code, docNode := doWithClient("POST", "/api/nodes", "tab-alpha", map[string]any{
		"repo_id": repoID, "type": "doc", "title": "实时协作笔记", "markdown": "v1",
	})
	if code != 201 {
		t.Fatalf("create doc: %d", code)
	}
	treeEvt := waitForEvent("tree.changed")
	if treeEvt["repo_id"] != repoID || treeEvt["client_id"] != "tab-alpha" {
		t.Fatalf("unexpected tree.changed event: %v", treeEvt)
	}

	docID := docNode["id"].(string)
	code, _ = doWithClient("PUT", "/api/docs/"+docID, "tab-beta", map[string]any{"markdown": "v2 live"})
	if code != 200 {
		t.Fatalf("saveDoc: %d", code)
	}
	docEvt := waitForEvent("doc.updated")
	if docEvt["doc_id"] != docID || docEvt["client_id"] != "tab-beta" {
		t.Fatalf("unexpected doc.updated event: %v", docEvt)
	}

	// 2. Table batch_id idempotency & raw JSON array support + table.ops SSE
	_, tblNode := doWithClient("POST", "/api/nodes", "tab-alpha", map[string]any{
		"repo_id": repoID, "type": "table", "title": "实时表格",
	})
	tblID := tblNode["id"].(string)
	_, tb := e.table("/api/tables/" + tblID)
	fPrimary := tb.Fields[0].ID

	batchPayload := map[string]any{
		"batch_id": "batch-offline-001",
		"base_rev": 1,
		"ops": []map[string]any{
			{"op": "record.create", "id": "recoff001", "sort": 10, "data": map[string]any{fPrimary: "离线首条"}},
		},
	}
	code, bRes1 := doWithClient("POST", "/api/tables/"+tblID+"/ops", "tab-offline", batchPayload)
	if code != 200 || bRes1["ok"] != true {
		t.Fatalf("first batch apply failed: %d %v", code, bRes1)
	}
	rev1 := int64(bRes1["rev"].(float64))
	tblEvt := waitForEvent("table.ops")
	if tblEvt["table_id"] != tblID || tblEvt["batch_id"] != "batch-offline-001" || tblEvt["client_id"] != "tab-offline" {
		t.Fatalf("unexpected table.ops event: %v", tblEvt)
	}

	// Re-sending identical batch_id must deduplicate without re-applying or incrementing rev
	code, bRes2 := doWithClient("POST", "/api/tables/"+tblID+"/ops", "tab-offline", batchPayload)
	if code != 200 || bRes2["dedup"] != true || int64(bRes2["rev"].(float64)) != rev1 {
		t.Fatalf("duplicate batch_id should return dedup=true & rev=%d, got %d %v", rev1, code, bRes2)
	}

	// Raw JSON array format [...] must also work
	rawArr := []map[string]any{
		{"op": "record.create", "id": "recoff002", "sort": 11, "data": map[string]any{fPrimary: "数组格式行"}},
	}
	code, arrRes := doWithClient("POST", "/api/tables/"+tblID+"/ops", "tab-array", rawArr)
	if code != 200 || int64(arrRes["rev"].(float64)) != rev1+1 {
		t.Fatalf("raw array ops failed: %d %v", code, arrRes)
	}
}

func TestWave3MCPBitableAndRecordDocTools(t *testing.T) {
	e := newEnv(t)
	_, tblID := e.newTable("AI 项目看板")
	_, tbInit := e.table("/api/tables/" + tblID)

	// Clear starter rows so counts/aggregations are deterministic
	var clearOps []map[string]any
	for _, r := range tbInit.Records {
		clearOps = append(clearOps, map[string]any{"op": "record.delete", "id": r.ID})
	}
	e.ops(tblID, clearOps...)

	// Create one write-only key (no mcp:trash) and one full key (read + write + trash)
	_, rwKeyRes := e.do(e.admin, "POST", "/api/mcp/keys", map[string]any{
		"name": "claude-rw", "scopes": []string{"mcp:read", "mcp:write"},
	})
	rwKey := rwKeyRes["token"].(string)

	_, fullKeyRes := e.do(e.admin, "POST", "/api/mcp/keys", map[string]any{
		"name": "claude-full", "scopes": []string{"mcp:read", "mcp:write", "mcp:trash"},
	})
	fullKey := fullKeyRes["token"].(string)

	callTool := func(token, toolName string, args map[string]any) (map[string]any, bool) {
		t.Helper()
		payload, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "tools/call",
			"params": map[string]any{"name": toolName, "arguments": args},
		})
		req, _ := http.NewRequest("POST", e.ts.URL+"/mcp", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != 200 {
			t.Fatalf("MCP HTTP %d: %s", resp.StatusCode, raw)
		}
		var rpc struct {
			Result struct {
				IsError           bool           `json:"isError"`
				StructuredContent map[string]any `json:"structuredContent"`
				Content           []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"result"`
		}
		if err := json.Unmarshal(raw, &rpc); err != nil {
			t.Fatalf("unmarshal MCP rpc: %v (%s)", err, raw)
		}
		if rpc.Result.IsError {
			msg := ""
			if len(rpc.Result.Content) > 0 {
				msg = rpc.Result.Content[0].Text
			}
			return map[string]any{"error": msg}, true
		}
		return rpc.Result.StructuredContent, false
	}

	// 1. manage_table_schema: add 单价, 数量, 优先级, and formula 总价 ({单价} * {数量} -> {#id} * {#id})
	schemaOut, isErr := callTool(rwKey, "manage_table_schema", map[string]any{
		"table_id": tblID,
		"operations": []map[string]any{
			{"op": "create_field", "name": "单价", "type": "number"},
			{"op": "create_field", "name": "数量", "type": "number"},
			{"op": "create_field", "name": "优先级", "type": "select", "options": map[string]any{"choices": []string{"P0", "P1"}}},
			{"op": "create_field", "name": "总价", "type": "formula", "options": map[string]any{"expr": "{单价} * {数量}"}},
			{"op": "create_view", "name": "P0视图", "type": "kanban", "config": map[string]any{"kanbanField": "优先级"}},
		},
	})
	if isErr {
		t.Fatalf("manage_table_schema failed: %v", schemaOut)
	}
	rawSchemaBytes, _ := json.Marshal(schemaOut["fields"])
	if !strings.Contains(string(rawSchemaBytes), "{#") || strings.Contains(string(rawSchemaBytes), "{单价}") {
		t.Fatalf("formula {单价} should be converted to stored {#fieldId}: %s", rawSchemaBytes)
	}

	// 2. create_table_records: human-readable field names + auto-created select option "P2" + inline record markdown
	createOut, isErr := callTool(rwKey, "create_table_records", map[string]any{
		"table_id": tblID,
		"records": []map[string]any{
			{"fields": map[string]any{"名称": "分布式网关", "单价": 300, "数量": 4, "优先级": "P0"}, "markdown": "## 网关实施方案\n第一阶段落地 WAL 双池。"},
			{"fields": map[string]any{"名称": "监控探针", "单价": 150, "数量": 2, "优先级": "P0"}},
			{"fields": map[string]any{"名称": "归档脚本", "单价": 80, "数量": 1, "优先级": "P2"}},
		},
	})
	if isErr || int(createOut["created_count"].(float64)) != 3 {
		t.Fatalf("create_table_records failed: %v", createOut)
	}
	createdRecs := createOut["records"].([]any)
	rec1ID := createdRecs[0].(map[string]any)["record_id"].(string)
	rec1DocID := createdRecs[0].(map[string]any)["doc_id"].(string)
	rec3ID := createdRecs[2].(map[string]any)["record_id"].(string)
	if rec1DocID == "" {
		t.Fatalf("expected inline markdown to initialize record_doc: %v", createdRecs[0])
	}

	// Verify bt_record_history logged actor = "mcp:claude-rw"
	_, histRaw := e.raw(e.admin, "GET", "/api/tables/"+tblID+"/records/"+rec1ID+"/history", nil)
	if !strings.Contains(string(histRaw), `"actor":"mcp:claude-rw"`) {
		t.Fatalf("expected history actor mcp:claude-rw: %s", histRaw)
	}

	// 3. query_table_records: filter on computed formula + select choice name, sort desc, verify readable keys
	queryOut, isErr := callTool(rwKey, "query_table_records", map[string]any{
		"table_id":   tblID,
		"where_expr": `{优先级} = "P0" AND {总价} >= 200`,
		"sorts":      []map[string]any{{"field": "总价", "desc": true}},
		"fields":     []string{"名称", "优先级", "总价"},
	})
	if isErr || int(queryOut["total"].(float64)) != 2 {
		t.Fatalf("query_table_records failed: %v", queryOut)
	}
	qRows := queryOut["records"].([]any)
	topRow := qRows[0].(map[string]any)
	if topRow["_id"] != rec1ID || topRow["_doc_id"] != rec1DocID || topRow["优先级"] != "P0" || topRow["总价"] != float64(1200) {
		t.Fatalf("unexpected query_table_records top row: %v", topRow)
	}

	// 4. aggregate_table: group by "优先级", aggregate sum & avg of computed "总价"
	aggOut, isErr := callTool(rwKey, "aggregate_table", map[string]any{
		"table_id": tblID,
		"group_by": "优先级",
		"metrics": []map[string]any{
			{"agg": "count"},
			{"field": "总价", "agg": "sum"},
			{"field": "总价", "agg": "avg"},
		},
	})
	if isErr || int(aggOut["total_matched"].(float64)) != 3 {
		t.Fatalf("aggregate_table failed: %v", aggOut)
	}
	groups := aggOut["groups"].([]any)
	p0Group := groups[0].(map[string]any)
	if p0Group["group"] != "P0" || p0Group["总价_sum"] != float64(1500) || p0Group["总价_avg"] != float64(750) {
		t.Fatalf("unexpected P0 aggregation: %v", p0Group)
	}

	// 5. update_table_records: stale base_rev rejected, valid update succeeds
	curRev := int64(queryOut["rev"].(float64))
	if _, conflictErr := callTool(rwKey, "update_table_records", map[string]any{
		"table_id": tblID,
		"base_rev": curRev - 1,
		"updates":  []map[string]any{{"record_id": rec3ID, "fields": map[string]any{"数量": 5}}},
	}); !conflictErr {
		t.Fatal("stale base_rev should return conflict error")
	}
	updOut, isErr := callTool(rwKey, "update_table_records", map[string]any{
		"table_id": tblID,
		"base_rev": curRev,
		"updates":  []map[string]any{{"record_id": rec3ID, "fields": map[string]any{"数量": 5}}},
	})
	if isErr || int(updOut["updated_count"].(float64)) != 1 {
		t.Fatalf("update_table_records failed: %v", updOut)
	}

	// 6. read_record_doc & update_record_doc (append + optimistic concurrency check)
	readRD, isErr := callTool(rwKey, "read_record_doc", map[string]any{
		"table_id": tblID, "record_id": rec1ID,
	})
	if isErr || readRD["has_doc"] != true || !strings.Contains(readRD["markdown"].(string), "WAL 双池") {
		t.Fatalf("read_record_doc failed: %v", readRD)
	}
	baseTS := int64(readRD["base_updated_at"].(float64))

	updRD, isErr := callTool(rwKey, "update_record_doc", map[string]any{
		"table_id":        tblID,
		"record_id":       rec1ID,
		"append_markdown": "第二阶段上线离线同步。",
		"base_updated_at": baseTS,
	})
	if isErr {
		t.Fatalf("update_record_doc failed: %v", updRD)
	}
	if _, staleErr := callTool(rwKey, "update_record_doc", map[string]any{
		"table_id":        tblID,
		"record_id":       rec1ID,
		"append_markdown": "旧版本写入",
		"base_updated_at": baseTS,
	}); !staleErr {
		t.Fatal("stale base_updated_at on update_record_doc must fail with conflict")
	}

	// 7. delete_table_records requires mcp:trash scope
	if _, permErr := callTool(rwKey, "delete_table_records", map[string]any{
		"table_id": tblID, "record_ids": []string{rec3ID},
	}); !permErr {
		t.Fatal("delete_table_records without mcp:trash must be rejected")
	}
	delOut, isErr := callTool(fullKey, "delete_table_records", map[string]any{
		"table_id": tblID, "record_ids": []string{rec3ID},
	})
	if isErr || int(delOut["deleted_count"].(float64)) != 1 {
		t.Fatalf("delete_table_records with mcp:trash failed: %v", delOut)
	}
}
