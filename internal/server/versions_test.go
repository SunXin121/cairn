package server

import (
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"strings"
	"testing"
	"time"
)

func randomDoc(rng *rand.Rand, paras int) string {
	words := []string{"青简", "知识库", "文档", "版本", "增量", "the", "quick", "fox", "```", "", "- item", "# 标题", "| a | b |"}
	var b strings.Builder
	for i := 0; i < paras; i++ {
		n := 1 + rng.Intn(12)
		for j := 0; j < n; j++ {
			b.WriteString(words[rng.Intn(len(words))])
			b.WriteByte(' ')
		}
		b.WriteString("\n")
		if rng.Intn(3) == 0 {
			b.WriteString("\n")
		}
	}
	return b.String()
}

// mutate applies a few random line edits, inserts, deletes and block moves.
func mutate(rng *rand.Rand, s string) string {
	ls := strings.SplitAfter(s, "\n")
	for k := rng.Intn(6); k >= 0; k-- {
		if len(ls) == 0 {
			ls = append(ls, "new\n")
			continue
		}
		i := rng.Intn(len(ls))
		switch rng.Intn(4) {
		case 0:
			ls[i] = fmt.Sprintf("edited %d\n", rng.Int())
		case 1:
			ls = append(ls[:i], append([]string{"inserted line\n"}, ls[i:]...)...)
		case 2:
			ls = append(ls[:i], ls[i+1:]...)
		case 3:
			j := min(len(ls), i+1+rng.Intn(5))
			block := append([]string{}, ls[i:j]...)
			rest := append(append([]string{}, ls[:i]...), ls[j:]...)
			p := rng.Intn(len(rest) + 1)
			ls = append(rest[:p], append(block, rest[p:]...)...)
		}
	}
	out := strings.Join(ls, "")
	if rng.Intn(4) == 0 {
		out = strings.TrimSuffix(out, "\n") // no trailing newline
	}
	return out
}

func TestDeltaRoundTrip(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	cases := [][2]string{{"", ""}, {"", "a"}, {"a", ""}, {"a\nb\n", "a\nb"}, {"x\n\n\n", "\n\nx\n"}}
	doc := randomDoc(rng, 200)
	for i := 0; i < 300; i++ {
		next := mutate(rng, doc)
		cases = append(cases, [2]string{doc, next})
		doc = next
	}
	for i, c := range cases {
		// 1. HTTP client line-delta compatibility
		d := makeDelta(c[0], c[1])
		got, err := applyDelta(c[0], d)
		if err != nil || got != c[1] {
			t.Fatalf("line delta case %d: err=%v\nbase=%q\nwant=%q\ngot =%q\ndelta=%s", i, err, c[0], c[1], got, d)
		}
		// 2. Reverse binary varint byte-offset delta (c[1] -> c[0])
		bd := makeBinaryDelta(c[1], c[0])
		revGot, berr := applyBinaryDelta(c[1], bd)
		if berr != nil || revGot != c[0] {
			t.Fatalf("binary delta case %d: err=%v\nsrc=%q\nwant=%q\ngot =%q\ndelta=%s", i, berr, c[1], c[0], revGot, bd)
		}
	}
	if _, err := applyDelta("a\n", `[[0,5]]`); err == nil {
		t.Fatal("out of range copy accepted")
	}
	if _, err := applyBinaryDelta("abc", "BDR1:invalid!!!"); err == nil {
		t.Fatal("corrupt binary delta accepted")
	}
}

func TestDeltaIsSmallForSmallEdits(t *testing.T) {
	rng := rand.New(rand.NewSource(2))
	base := randomDoc(rng, 20000) // ~ 1 MB
	next := strings.Replace(base, "\n", "\nan edit in the middle\n", 1)
	next = next[:len(next)/2] + "\nanother edit\n" + next[len(next)/2:]
	start := time.Now()
	d := makeDelta(base, next)
	if el := time.Since(start); el > 2*time.Second {
		t.Fatalf("delta of a 1 MB document took %v", el)
	}
	if len(d) > 2000 {
		t.Fatalf("delta for two small edits is %d bytes (doc %d bytes)", len(d), len(base))
	}

	bStart := time.Now()
	bd := makeBinaryDelta(next, base)
	if el := time.Since(bStart); el > 500*time.Millisecond {
		t.Fatalf("binary delta of a 1 MB document took %v", el)
	}
	if len(bd) > 500 {
		t.Fatalf("binary reverse delta for two small edits is %d bytes (doc %d bytes)", len(bd), len(base))
	}
	gotBase, err := applyBinaryDelta(next, bd)
	if err != nil || gotBase != base {
		t.Fatalf("binary reverse delta failed on 1 MB doc: %v", err)
	}
}

func (e *testEnv) newDoc(md string) string {
	e.t.Helper()
	_, r := e.do(e.admin, "POST", "/api/repos", map[string]string{"name": "R"})
	code, n := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": r["id"], "type": "doc", "markdown": md})
	if code != 201 {
		e.t.Fatalf("create doc: %d", code)
	}
	return n["id"].(string)
}

func (e *testEnv) saveDoc(id, md string) {
	e.t.Helper()
	if code, r := e.do(e.admin, "PUT", "/api/docs/"+id, map[string]any{"markdown": md, "snapshot": true}); code != 200 {
		e.t.Fatalf("save: %d %v", code, r)
	}
}

func TestVersionsStoredAsDeltas(t *testing.T) {
	e := newEnv(t)
	rng := rand.New(rand.NewSource(3))
	doc := randomDoc(rng, 400)
	id := e.newDoc(doc)
	saved := []string{}
	var rawTotalBytes int
	for i := 0; i < maxVersions+40; i++ {
		doc = mutate(rng, doc) + fmt.Sprintf("v%d\n", i) // always different
		e.saveDoc(id, doc)
		saved = append(saved, doc)
		if i >= 40 {
			rawTotalBytes += len(doc)
		}
	}
	// Reverse binary deltas: newest kept version (HEAD) is a compressed keyframe (delta=0),
	// >=95% of versions are reverse binary deltas (delta=1), and total count is capped at maxVersions.
	var total, deltas, newestDelta, storedBytes int
	e.srv.db.QueryRow(`SELECT COUNT(*), SUM(delta), SUM(LENGTH(markdown)) FROM doc_versions WHERE node_id = ?`, id).Scan(&total, &deltas, &storedBytes)
	e.srv.db.QueryRow(`SELECT delta FROM doc_versions WHERE node_id = ? ORDER BY id DESC LIMIT 1`, id).Scan(&newestDelta)
	if total != maxVersions || newestDelta != 0 || deltas < total*95/100 {
		t.Fatalf("total=%d deltas=%d newestDelta=%d", total, deltas, newestDelta)
	}
	if storedBytes >= rawTotalBytes/10 {
		t.Fatalf("expected >10x storage compression across 300 versions: stored=%d raw=%d", storedBytes, rawTotalBytes)
	}
	// every listed version rebuilds to exactly what was saved
	var list []Version
	code, raw := e.raw(e.admin, "GET", "/api/docs/"+id+"/versions", nil)
	if code != 200 {
		t.Fatal(code)
	}
	mustJSON(t, raw, &list)
	for i, v := range list {
		want := saved[len(saved)-1-i]
		var got Version
		_, raw := e.raw(e.admin, "GET", fmt.Sprintf("/api/versions/%d", v.ID), nil)
		mustJSON(t, raw, &got)
		if got.Markdown != want || v.Size != len([]rune(want)) {
			t.Fatalf("version %d (#%d) differs: size %d", v.ID, i, v.Size)
		}
	}
	// restoring an old version (a reverse delta) works and is itself undoable
	old := list[len(list)-1]
	if code, _ := e.do(e.admin, "POST", fmt.Sprintf("/api/versions/%d/restore", old.ID), nil); code != 200 {
		t.Fatal(code)
	}
	_, d := e.do(e.admin, "GET", "/api/docs/"+id, nil)
	if d["markdown"] != saved[len(saved)-maxVersions] {
		t.Fatal("restore produced different content")
	}
}

func TestCompactLegacyVersions(t *testing.T) {
	e := newEnv(t)
	rng := rand.New(rand.NewSource(4))
	doc := randomDoc(rng, 300)
	id := e.newDoc("")
	var want []string
	// history written the old way: every version a full copy
	for i := 0; i < 120; i++ {
		doc = mutate(rng, doc) + fmt.Sprintf("v%d\n", i)
		want = append(want, doc)
		e.srv.db.Exec(`INSERT INTO doc_versions(node_id, title, markdown, created_at, size) VALUES(?,?,?,?,?)`, id, "", doc, int64(i+1), len([]rune(doc)))
	}
	e.srv.setSetting("versions_compacted_v2", "")
	e.srv.compactVersions()
	var deltas int
	e.srv.db.QueryRow(`SELECT SUM(delta) FROM doc_versions WHERE node_id = ?`, id).Scan(&deltas)
	if deltas < 100 {
		t.Fatalf("only %d of 120 versions compacted", deltas)
	}
	rows, _ := e.srv.db.Query(`SELECT id FROM doc_versions WHERE node_id = ? ORDER BY id`, id)
	var ids []int64
	for rows.Next() {
		var x int64
		rows.Scan(&x)
		ids = append(ids, x)
	}
	rows.Close()
	for i, vid := range ids {
		got, err := versionText(e.srv.db, vid)
		if err != nil || got != want[i] {
			t.Fatalf("version %d after compaction: %v", i, err)
		}
	}
}

func TestDeferredIndexOfLongDocs(t *testing.T) {
	e := newEnv(t)
	short := e.newDoc("短文档里的独特词汇甲乙丙")
	long := e.newDoc(strings.Repeat("填充内容填充内容。\n", 10000))
	search := func(q string) int {
		var hits []SearchHit
		_, raw := e.raw(e.admin, "GET", "/api/search?q="+q, nil)
		mustJSON(t, raw, &hits)
		return len(hits)
	}
	if search("独特词汇甲乙丙") != 1 {
		t.Fatal("short document not indexed on create")
	}
	e.do(e.admin, "PUT", "/api/docs/"+long, map[string]any{"markdown": strings.Repeat("填充内容填充内容。\n", 10000) + "长文档末尾的标记丁戊己"})
	e.do(e.admin, "PUT", "/api/docs/"+short, map[string]any{"markdown": "改过的短文档庚辛壬"})
	if search("改过的短文档庚辛壬") != 1 {
		t.Fatal("short document not reindexed on save")
	}
	var pending int
	e.srv.db.QueryRow(`SELECT COUNT(*) FROM fts_pending WHERE node_id = ?`, long).Scan(&pending)
	if pending != 1 {
		t.Fatal("long document not queued")
	}
	e.srv.indexPending(now() + ftsQuietPeriod.Milliseconds() + 1)
	if search("长文档末尾的标记丁戊己") != 1 {
		t.Fatal("long document not indexed after the quiet period")
	}
	e.srv.db.QueryRow(`SELECT COUNT(*) FROM fts_pending`).Scan(&pending)
	if pending != 0 {
		t.Fatal("queue not drained")
	}
}

func TestAPIGzip(t *testing.T) {
	e := newEnv(t)
	docID := e.newDoc(strings.Repeat("内容", 5000))

	// 1. Small responses (< 1024 B) write raw with exact Content-Length without checking out a gzip.Writer
	smallReq, _ := http.NewRequest("GET", e.ts.URL+"/api/repos", nil)
	smallReq.Header.Set("Accept-Encoding", "gzip")
	smallResp, err := e.admin.Do(smallReq)
	if err != nil {
		t.Fatal(err)
	}
	smallBody, _ := io.ReadAll(smallResp.Body)
	smallResp.Body.Close()
	if smallResp.Header.Get("Content-Encoding") != "" || smallResp.ContentLength != int64(len(smallBody)) {
		t.Fatalf("expected small response (<1KB) to bypass gzip with exact Content-Length: enc=%q cl=%d len=%d",
			smallResp.Header.Get("Content-Encoding"), smallResp.ContentLength, len(smallBody))
	}

	// 2. Large responses (>= 1024 B) stream compressed with Content-Encoding: gzip
	req, _ := http.NewRequest("GET", e.ts.URL+"/api/docs/"+docID, nil)
	req.Header.Set("Accept-Encoding", "gzip")
	resp, err := e.admin.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("large api json (>=1KB) not compressed: %v", resp.Header)
	}
	// the normal client path still decodes it transparently
	if code, rawDoc := e.raw(e.admin, "GET", "/api/docs/"+docID, nil); code != 200 || !strings.Contains(string(rawDoc), "内容") {
		t.Fatalf("%d %s", code, rawDoc)
	}
}

func TestLineDeltaAutosave(t *testing.T) {
	e := newEnv(t)
	base := strings.Repeat("固定段落内容，用于验证按行增量自动保存。\n", 300)
	id := e.newDoc(base)
	_, d := e.do(e.admin, "GET", "/api/docs/"+id, nil)
	baseRev := int64(d["content_updated_at"].(float64))

	next := base + "新增的一行尾部笔记内容。\n"
	delta := makeDelta(base, next)
	if len(delta) >= 200 {
		t.Fatalf("expected tiny delta, got %d bytes", len(delta))
	}

	// Wrong delta_base_len fails closed with 412 so client falls back to full markdown
	code, _ := e.do(e.admin, "PUT", "/api/docs/"+id, map[string]any{
		"delta":            delta,
		"delta_base_len":   len(base) + 5,
		"delta_target_len": len(next),
		"base_updated_at":  baseRev,
	})
	if code != http.StatusPreconditionFailed {
		t.Fatalf("expected 412 on base length mismatch, got %d", code)
	}

	// Matching delta applies cleanly
	code, saved := e.do(e.admin, "PUT", "/api/docs/"+id, map[string]any{
		"delta":            delta,
		"delta_base_len":   len(base),
		"delta_target_len": len(next),
		"base_updated_at":  baseRev,
	})
	if code != http.StatusOK || int64(saved["updated_at"].(float64)) <= baseRev {
		t.Fatalf("delta save failed: %d %v", code, saved)
	}
	_, after := e.do(e.admin, "GET", "/api/docs/"+id, nil)
	if after["markdown"] != next {
		t.Fatalf("stored markdown mismatch after delta save")
	}
}

func mustJSON(t *testing.T, raw []byte, v any) {
	t.Helper()
	if err := json.Unmarshal(raw, v); err != nil {
		t.Fatalf("decode %q: %v", raw, err)
	}
}

func TestSingleRowShareAttachmentAuthAndMCPGzip(t *testing.T) {
	e := newEnv(t)
	_, tblID := e.newTable("GalleryShareTable")
	_, tb := e.table("/api/tables/" + tblID)
	fTitle := tb.Fields[0].ID

	attVis := e.upload("vis.png", "VISIBLE-ROW-IMAGE")
	attHidCol := e.upload("hidcol.png", "HIDDEN-COLUMN-IMAGE")
	attFilteredOut := e.upload("draft.png", "FILTERED-OUT-ROW-IMAGE")

	fPubAtt := "fldpubatt1"
	fSecAtt := "fldsecatt1"
	fPubChk := "fldpubchk9"
	vLocked := "viwgal001"

	e.ops(tblID,
		map[string]any{"op": "field.create", "id": fPubAtt, "name": "公开图", "type": "attachment", "sort": 10},
		map[string]any{"op": "field.create", "id": fSecAtt, "name": "内部图", "type": "attachment", "sort": 11},
		map[string]any{"op": "field.create", "id": fPubChk, "name": "已发布", "type": "checkbox", "sort": 12},
		map[string]any{"op": "view.create", "id": vLocked, "name": "公开画廊", "type": "gallery", "sort": 2, "config": map[string]any{
			"hidden": []string{fSecAtt, fPubChk},
			"filter": map[string]any{
				"conj":  "and",
				"conds": []map[string]any{{"field": fPubChk, "op": "is", "value": true}},
			},
		}},
		map[string]any{"op": "record.update", "id": tb.Records[0].ID, "data": map[string]any{
			fTitle:  "公开条目",
			fPubChk: true,
			fPubAtt: []map[string]any{{"id": attVis, "name": "vis.png", "url": "/files/" + attVis + "/vis.png"}},
			fSecAtt: []map[string]any{{"id": attHidCol, "name": "hidcol.png", "url": "/files/" + attHidCol + "/hidcol.png"}},
		}},
		map[string]any{"op": "record.update", "id": tb.Records[1].ID, "data": map[string]any{
			fTitle:  "草稿条目",
			fPubChk: false,
			fPubAtt: []map[string]any{{"id": attFilteredOut, "name": "draft.png", "url": "/files/" + attFilteredOut + "/draft.png"}},
		}},
	)

	code, sh := e.do(e.admin, "POST", "/api/shares", map[string]any{
		"target_type": "node", "target_id": tblID, "view_id": vLocked,
	})
	if code != 201 {
		t.Fatalf("create share: %d %v", code, sh)
	}
	tok := sh["token"].(string)
	visitor := newClient()

	// Allowed: visible column on matching row
	if c, body := e.raw(visitor, "GET", "/files/"+attVis+"/vis.png?share="+tok, nil); c != 200 || string(body) != "VISIBLE-ROW-IMAGE" {
		t.Fatalf("expected 200 for visible shared record attachment, got %d %q", c, body)
	}
	// Denied (403): hidden attachment column on matching row
	if c, _ := e.raw(visitor, "GET", "/files/"+attHidCol+"/hidcol.png?share="+tok, nil); c != 403 {
		t.Fatalf("expected 403 for hidden-column attachment on restricted share, got %d", c)
	}
	// Denied (403): visible column on filtered-out row
	if c, _ := e.raw(visitor, "GET", "/files/"+attFilteredOut+"/draft.png?share="+tok, nil); c != 403 {
		t.Fatalf("expected 403 for filtered-out row attachment on restricted share, got %d", c)
	}

	// Verify /mcp >= 1024 B dynamic gzip compression
	_, keyRes := e.do(e.admin, "POST", "/api/mcp/keys", map[string]any{"name": "gz-mcp", "scopes": []string{"mcp:read"}})
	mcpTok := keyRes["token"].(string)
	mcpReq, _ := http.NewRequest("POST", e.ts.URL+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	mcpReq.Header.Set("Content-Type", "application/json")
	mcpReq.Header.Set("Authorization", "Bearer "+mcpTok)
	mcpReq.Header.Set("Accept-Encoding", "gzip")
	mcpResp, err := http.DefaultClient.Do(mcpReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = mcpResp.Body.Close()
	if mcpResp.StatusCode != 200 || mcpResp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected /mcp tools/list (>=1KB JSON) to compress with gzip, got %d %v", mcpResp.StatusCode, mcpResp.Header)
	}
}
