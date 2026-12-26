package server

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestClientIPUsesLastForwardedEntry(t *testing.T) {
	s := &Server{cfg: Config{TrustProxy: true}}
	r := httptest.NewRequest("GET", "/", nil)
	r.RemoteAddr = "10.0.0.1:1234"
	// the first entry is whatever the client sent; the proxy appended the real address
	r.Header.Set("X-Forwarded-For", "1.2.3.4, 203.0.113.9")
	if ip := s.clientIP(r); ip != "203.0.113.9" {
		t.Fatalf("ip = %q", ip)
	}
	s.cfg.TrustProxy = false
	if ip := s.clientIP(r); ip != "10.0.0.1" {
		t.Fatalf("untrusted proxy: ip = %q", ip)
	}
}

func TestIndexFold(t *testing.T) {
	// "İ" lower-cases to a different byte length, which used to shift the offset
	body := "İİİ Hello 世界"
	i := indexFold(body, "hello")
	if i < 0 || body[i:i+5] != "Hello" {
		t.Fatalf("indexFold = %d", i)
	}
	if s := makeSnippet(body, "hello"); !strings.Contains(s, "\x01Hello\x02") {
		t.Fatalf("snippet = %q", s)
	}
	if indexFold(body, "nope") != -1 {
		t.Fatal("unexpected match")
	}
}

func TestSearchFindsTableRecords(t *testing.T) {
	e := newEnv(t)
	_, id := e.newTable("任务")
	_, tb := e.table("/api/tables/" + id)
	primary := tb.Fields[0].ID
	code, m := e.ops(id,
		map[string]any{"op": "field.create", "id": "fsel000001", "name": "状态", "type": "select",
			"options": map[string]any{"choices": []map[string]any{{"id": "cho0000001", "name": "进行中的事项", "color": 0}}}, "sort": 10},
		map[string]any{"op": "record.create", "id": "rec0000001", "data": map[string]any{primary: "采购云服务器", "fsel000001": "cho0000001"}, "sort": 10},
	)
	if code != 200 {
		t.Fatalf("ops: %d %v", code, m)
	}
	e.srv.indexPending(now() + tableIndexDelay.Milliseconds() + 1)
	for _, q := range []string{"云服务器", "进行中的事项", "云服"} {
		code, raw := e.raw(e.admin, "GET", "/api/search?q="+q, nil)
		if code != 200 || !strings.Contains(string(raw), id) {
			t.Fatalf("search %q: %d %s", q, code, raw)
		}
	}

	// Verify transient dirty queue: steady-state row count is 0; editing 1 record inserts 1 dirty key, cleared after indexing
	var dirtyBefore int
	e.srv.db.QueryRow(`SELECT COUNT(*) FROM bt_record_dirty WHERE table_node_id = ?`, id).Scan(&dirtyBefore)
	if dirtyBefore != 0 {
		t.Fatalf("expected 0 dirty rows after indexing, got %d", dirtyBefore)
	}
	e.ops(id, map[string]any{"op": "record.update", "id": "rec0000001", "data": map[string]any{primary: "采购边缘网关"}})
	var dirtyAfter int
	e.srv.db.QueryRow(`SELECT COUNT(*) FROM bt_record_dirty WHERE table_node_id = ?`, id).Scan(&dirtyAfter)
	if dirtyAfter != 1 {
		t.Fatalf("expected only 1 dirty row after single-cell edit, got %d", dirtyAfter)
	}
	e.srv.indexPending(now() + tableIndexDelay.Milliseconds() + 1)
	var dirtyCleared int
	e.srv.db.QueryRow(`SELECT COUNT(*) FROM bt_record_dirty WHERE table_node_id = ?`, id).Scan(&dirtyCleared)
	if dirtyCleared != 0 {
		t.Fatalf("expected bt_record_dirty cleared back to 0 after indexPending, got %d", dirtyCleared)
	}
	// Mixed query combining >=3-char FTS term ("边缘网关") with 2-char CJK term ("进行")
	code, raw := e.raw(e.admin, "GET", "/api/search?q=边缘网关+进行", nil)
	if code != 200 || !strings.Contains(string(raw), id) {
		t.Fatalf("mixed FTS+LIKE search failed: %d %s", code, raw)
	}

	// Deleting the record automatically removes its records_fts row via trg_bt_rec_dirty_del
	var recRowID int64
	if err := e.srv.roDB().QueryRow(`SELECT rowid FROM bt_records WHERE id = 'rec0000001'`).Scan(&recRowID); err != nil || recRowID == 0 {
		t.Fatalf("bt_records rowid lookup failed: %d %v", recRowID, err)
	}
	if code, m := e.ops(id, map[string]any{"op": "record.delete", "id": "rec0000001"}); code != 200 {
		t.Fatalf("record.delete: %d %v", code, m)
	}
	var recFTSCount int
	if err := e.srv.roDB().QueryRow(`SELECT COUNT(*) FROM records_fts WHERE rowid = ?`, recRowID).Scan(&recFTSCount); err != nil || recFTSCount != 0 {
		t.Fatalf("expected 0 records_fts rows after record.delete trigger, got %d (%v)", recFTSCount, err)
	}
}

func TestZeroAllocSnippetAndShareScopedSearch(t *testing.T) {
	// 1. 1 MB document snippet extraction allocates <= 2 objects (only the output builder)
	bigDoc := strings.Repeat("alpha beta gamma delta epsilon\n", 18000) +
		"İİİ targetKeyword 分布式存储引擎优化\n" +
		strings.Repeat("omega sigma theta lambda\n", 18000)
	terms := []string{"targetkeyword", "存储引擎"}
	var snip string
	allocs := testing.AllocsPerRun(20, func() {
		snip = makeSnippetMulti(bigDoc, terms)
	})
	if !strings.Contains(snip, "\x01targetKeyword\x02") || !strings.Contains(snip, "\x01存储引擎\x02") {
		t.Fatalf("unexpected snippet: %q", snip)
	}
	if allocs > 3 {
		t.Fatalf("expected near-zero allocs for makeSnippetMulti on 1MB doc, got %.1f", allocs)
	}

	tokIn := "Hello 世界 Cairn2026 高性能搜索引擎"
	tokAllocs := testing.AllocsPerRun(20, func() {
		_ = tokenizeForFTS(tokIn)
	})
	if tokAllocs > 1 {
		t.Fatalf("expected <=1 alloc for tokenizeForFTS, got %.1f", tokAllocs)
	}

	// 2. Scoped shareSearch: 90 noise docs in unshared repoB must NOT starve 1 hit in shared repoA
	e := newEnv(t)
	_, rA := e.do(e.admin, "POST", "/api/repos", map[string]string{"name": "SharedRepoA"})
	repoA := rA["id"].(string)
	_, rB := e.do(e.admin, "POST", "/api/repos", map[string]string{"name": "PrivateRepoB"})
	repoB := rB["id"].(string)

	_, dA := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id":  repoA,
		"type":     "doc",
		"title":    "UniqueShareTarget",
		"markdown": "contains quantumfluxkeyword once in body",
	})
	docAID := dA["id"].(string)

	for i := 0; i < 90; i++ {
		e.do(e.admin, "POST", "/api/nodes", map[string]any{
			"repo_id":  repoB,
			"type":     "doc",
			"title":    fmt.Sprintf("quantumfluxkeyword noise %d", i),
			"markdown": strings.Repeat("quantumfluxkeyword ", 12),
		})
	}

	// Global search truncates at maxSearchHits (50) while ranking high-BM25 matches
	code, globalRaw := e.raw(e.admin, "GET", "/api/search?q=quantumfluxkeyword", nil)
	if code != 200 {
		t.Fatalf("global search: %d %s", code, globalRaw)
	}
	var globalHits []SearchHit
	if err := json.Unmarshal(globalRaw, &globalHits); err != nil || len(globalHits) != maxSearchHits {
		t.Fatalf("expected %d truncated hits, got %d (%v)", maxSearchHits, len(globalHits), err)
	}

	// Share scoped strictly to repoA must still find docAID despite 90 higher-BM25 docs in repoB
	shCode, shRes := e.do(e.admin, "POST", "/api/shares", map[string]any{"target_type": "repo", "target_id": repoA})
	if shCode != 201 {
		t.Fatalf("create share: %d %v", shCode, shRes)
	}
	tok := shRes["token"].(string)
	code, shareRaw := e.raw(newClient(), "GET", "/api/s/"+tok+"/search?q=quantumfluxkeyword", nil)
	if code != 200 || !strings.Contains(string(shareRaw), docAID) {
		t.Fatalf("scoped shareSearch missed repoA doc due to cross-repo FTS starvation: %d %s", code, shareRaw)
	}
}
