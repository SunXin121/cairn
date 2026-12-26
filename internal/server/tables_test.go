package server

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"
)

type tableResp struct {
	ID      string   `json:"id"`
	RepoID  string   `json:"repo_id"`
	Fields  []Field  `json:"fields"`
	Views   []View   `json:"views"`
	Records []Record `json:"records"`
}

func (e *testEnv) table(path string) (int, tableResp) {
	e.t.Helper()
	code, raw := e.raw(e.admin, "GET", path, nil)
	var t tableResp
	json.Unmarshal(raw, &t)
	return code, t
}

func (e *testEnv) newTable(title string) (repoID, tableID string) {
	e.t.Helper()
	_, r := e.do(e.admin, "POST", "/api/repos", map[string]string{"name": "R"})
	repoID = r["id"].(string)
	code, n := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repoID, "type": "table", "title": title})
	if code != 201 {
		e.t.Fatalf("create table: %d %v", code, n)
	}
	return repoID, n["id"].(string)
}

func (e *testEnv) ops(tableID string, ops ...map[string]any) (int, map[string]any) {
	e.t.Helper()
	return e.do(e.admin, "POST", "/api/tables/"+tableID+"/ops", map[string]any{"ops": ops})
}

func TestTableLifecycle(t *testing.T) {
	e := newEnv(t)
	_, id := e.newTable("任务")
	code, tb := e.table("/api/tables/" + id)
	if code != 200 || len(tb.Fields) != 3 || len(tb.Views) != 1 || len(tb.Records) != 3 {
		t.Fatalf("defaults: %d %+v", code, tb)
	}
	primary := tb.Fields[0].ID
	if tb.Records[2].Seq != 3 {
		t.Fatalf("seq: %+v", tb.Records)
	}

	code, m := e.ops(id,
		map[string]any{"op": "field.create", "id": "fnum000001", "name": "数量", "type": "number", "options": map[string]any{"precision": 1}, "sort": 10},
		map[string]any{"op": "record.create", "id": "rec0000001", "data": map[string]any{primary: "苹果", "fnum000001": 3}, "sort": 10},
		map[string]any{"op": "record.update", "id": "rec0000001", "data": map[string]any{"fnum000001": 4.5}},
	)
	if code != 200 {
		t.Fatalf("ops: %d %v", code, m)
	}
	_, tb = e.table("/api/tables/" + id)
	last := tb.Records[len(tb.Records)-1]
	var data map[string]any
	json.Unmarshal(last.Data, &data)
	if last.ID != "rec0000001" || last.Seq != 4 || data[primary] != "苹果" || data["fnum000001"] != 4.5 {
		t.Fatalf("record: %+v %v", last, data)
	}

	// null in a patch removes the value, deleting a field strips it from records
	e.ops(id, map[string]any{"op": "record.update", "id": "rec0000001", "data": map[string]any{primary: nil}})
	e.ops(id, map[string]any{"op": "field.delete", "id": "fnum000001"})
	_, tb = e.table("/api/tables/" + id)
	if got := string(tb.Records[len(tb.Records)-1].Data); got != "{}" {
		t.Fatalf("data after removals: %s", got)
	}
	if code, _ := e.ops(id, map[string]any{"op": "field.delete", "id": primary}); code != 400 {
		t.Fatalf("primary field deleted: %d", code)
	}
	if code, _ := e.ops(id, map[string]any{"op": "view.delete", "id": tb.Views[0].ID}); code != 400 {
		t.Fatalf("last view deleted: %d", code)
	}
	// a failing op rolls back the whole batch
	e.ops(id,
		map[string]any{"op": "record.delete", "id": tb.Records[0].ID},
		map[string]any{"op": "field.create", "id": "bad", "type": "nope"},
	)
	if _, tb2 := e.table("/api/tables/" + id); len(tb2.Records) != len(tb.Records) {
		t.Fatalf("batch not atomic")
	}
	// ops on a doc are rejected
	_, docID := e.repoWithDoc("x")
	if code, _ := e.ops(docID, map[string]any{"op": "record.delete", "id": "abcdefgh"}); code != 404 {
		t.Fatalf("ops on doc: %d", code)
	}
}

func TestTableShareAndEmbed(t *testing.T) {
	e := newEnv(t)
	repoID, id := e.newTable("T")
	_, tb := e.table("/api/tables/" + id)
	e.ops(id, map[string]any{"op": "view.create", "id": "view000002", "name": "看板", "type": "kanban", "sort": 2})

	_, sh := e.do(e.admin, "POST", "/api/shares", map[string]any{"target_type": "node", "target_id": id, "view_id": "view000002"})
	token := sh["token"].(string)
	visitor := newClient()
	if _, info := e.do(visitor, "GET", "/api/s/"+token, nil); info["node_type"] != "table" {
		t.Fatalf("info: %v", info)
	}
	code, raw := e.raw(visitor, "GET", "/api/s/"+token+"/tables/"+id, nil)
	var pub tableResp
	json.Unmarshal(raw, &pub)
	if code != 200 || len(pub.Views) != 1 || pub.Views[0].ID != "view000002" || len(pub.Records) != 3 {
		t.Fatalf("public table: %d %s", code, raw)
	}

	// a shared doc exposes the tables it embeds, and nothing else
	_, other := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repoID, "type": "table", "title": "secret"})
	md := "intro\n\n```table\n{\"table\":\"" + id + "\",\"view\":\"" + tb.Views[0].ID + "\"}\n```\n"
	_, doc := e.do(e.admin, "POST", "/api/nodes", map[string]any{"repo_id": repoID, "type": "doc", "title": "D", "markdown": md})
	_, dsh := e.do(e.admin, "POST", "/api/shares", map[string]any{"target_type": "node", "target_id": doc["id"]})
	dt := dsh["token"].(string)
	if code, _ := e.raw(visitor, "GET", "/api/s/"+dt+"/tables/"+id, nil); code != 200 {
		t.Fatalf("embedded table: %d", code)
	}
	if code, _ := e.raw(visitor, "GET", "/api/s/"+dt+"/tables/"+other["id"].(string), nil); code != 404 {
		t.Fatalf("unrelated table leaked: %d", code)
	}
}

func TestTableExport(t *testing.T) {
	e := newEnv(t)
	repoID, id := e.newTable("清单")
	_, tb := e.table("/api/tables/" + id)
	f := tb.Fields
	var opts struct {
		Choices []struct{ ID string } `json:"choices"`
	}
	json.Unmarshal(f[1].Options, &opts)
	e.ops(id,
		map[string]any{"op": "record.update", "id": tb.Records[0].ID, "data": map[string]any{f[0].ID: "a|b", f[1].ID: opts.Choices[1].ID, f[2].ID: "2026-11-10"}},
		map[string]any{"op": "view.update", "id": tb.Views[0].ID, "config": map[string]any{"hidden": []string{f[2].ID}}},
	)
	md := "```table\n{\"table\":\"" + id + "\",\"view\":\"" + tb.Views[0].ID + "\"}\n```"
	got := e.srv.portableMarkdown(md)
	if !strings.Contains(got, "| 名称 | 状态 |\n| --- | --- |\n| a\\|b | 进行中 |") || strings.Contains(got, "日期") {
		t.Fatalf("embed markdown:\n%s", got)
	}

	code, data := e.raw(e.admin, "GET", "/api/repos/"+repoID+"/export", nil)
	if code != 200 {
		t.Fatalf("export: %d", code)
	}
	csv := readZip(t, data)["清单.csv"]
	if !strings.HasPrefix(csv, "\uFEFF名称,状态,日期\r\na|b,进行中,2026-11-10\r\n") {
		t.Fatalf("csv: %q", csv)
	}
}

func TestRecordHistory(t *testing.T) {
	e := newEnv(t)
	_, id := e.newTable("T")
	_, tb := e.table("/api/tables/" + id)
	name, status := tb.Fields[0].ID, tb.Fields[1].ID
	rec := tb.Records[0]
	history := func() []historyEntry {
		t.Helper()
		code, raw := e.raw(e.admin, "GET", "/api/tables/"+id+"/records/"+rec.ID+"/history", nil)
		var out struct{ Entries []historyEntry }
		json.Unmarshal(raw, &out)
		if code != 200 {
			t.Fatalf("history: %d %s", code, raw)
		}
		return out.Entries
	}

	// successive edits of one field merge into a single entry
	e.ops(id, map[string]any{"op": "record.update", "id": rec.ID, "data": map[string]any{name: "a"}})
	e.ops(id, map[string]any{"op": "record.update", "id": rec.ID, "data": map[string]any{name: "ab"}})
	h := history()
	if len(h) != 1 || h[0].Action != "update" || len(h[0].Changes) != 1 || string(h[0].Changes[0].New) != `"ab"` || h[0].Changes[0].Old != nil || h[0].Changes[0].Name != "名称" {
		t.Fatalf("merged edit: %+v", h)
	}
	// another field gets its own entry; undoing it removes the entry again
	e.ops(id, map[string]any{"op": "record.update", "id": rec.ID, "data": map[string]any{status: "x1"}})
	if h = history(); len(h) != 2 || h[0].Changes[0].Field != status {
		t.Fatalf("second field: %+v", h)
	}
	e.ops(id, map[string]any{"op": "record.update", "id": rec.ID, "data": map[string]any{status: nil}})
	if h = history(); len(h) != 1 {
		t.Fatalf("undone edit kept: %+v", h)
	}
	// unchanged values and moves are not logged, and moves keep the modified time
	_, tb = e.table("/api/tables/" + id)
	before := tb.Records[0].UpdatedAt
	e.ops(id, map[string]any{"op": "record.update", "id": rec.ID, "data": map[string]any{name: "ab"}, "sort": 99})
	_, tb = e.table("/api/tables/" + id)
	moved := tb.Records[len(tb.Records)-1]
	if moved.ID != rec.ID || moved.UpdatedAt != before || len(history()) != 1 {
		t.Fatalf("move: %+v %+v", moved, history())
	}

	// delete, then restore (undo) the record
	e.ops(id, map[string]any{"op": "record.delete", "id": rec.ID})
	e.ops(id, map[string]any{"op": "record.create", "id": rec.ID, "data": map[string]any{name: "ab"}, "sort": 1, "seq": rec.Seq})
	if h = history(); len(h) != 3 || h[0].Action != "restore" || h[1].Action != "delete" {
		t.Fatalf("delete / restore: %+v", h)
	}
	// a new record logs its initial values
	e.ops(id, map[string]any{"op": "record.create", "id": "newrec0001", "data": map[string]any{name: "n"}, "sort": 50})
	code, raw := e.raw(e.admin, "GET", "/api/tables/"+id+"/records/newrec0001/history", nil)
	if code != 200 || !strings.Contains(string(raw), `"action":"create"`) || !strings.Contains(string(raw), `"new":"n"`) {
		t.Fatalf("create: %d %s", code, raw)
	}

	// history of records deleted long ago goes with the trash cleanup
	e.ops(id, map[string]any{"op": "record.delete", "id": "newrec0001"})
	e.srv.db.Exec(`UPDATE bt_record_history SET created_at = 1, updated_at = 1 WHERE record_id = 'newrec0001'`)
	if _, err := e.srv.purgeExpiredTrash(time.Hour); err != nil {
		t.Fatal(err)
	}
	var n int
	e.srv.db.QueryRow(`SELECT COUNT(*) FROM bt_record_history WHERE record_id = 'newrec0001'`).Scan(&n)
	if n != 0 || len(history()) != 3 {
		t.Fatalf("purge: %d left, %d for live record", n, len(history()))
	}
}

func TestTableSchemaOnlyWindowedAndStreamingExport(t *testing.T) {
	e := newEnv(t)
	_, targetID := e.newTable("关联项目表")
	_, targetTB := e.table("/api/tables/" + targetID)
	tName := targetTB.Fields[0].ID
	e.ops(targetID,
		map[string]any{"op": "record.update", "id": targetTB.Records[0].ID, "data": map[string]any{tName: "核心底座"}},
		map[string]any{"op": "record.update", "id": targetTB.Records[1].ID, "data": map[string]any{tName: "边缘网关"}},
	)

	_, tblID := e.newTable("导出与分页测试")
	_, tb := e.table("/api/tables/" + tblID)
	fName, fStatus, fDate := tb.Fields[0].ID, tb.Fields[1].ID, tb.Fields[2].ID
	var opts struct {
		Choices []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"choices"`
	}
	_ = json.Unmarshal(tb.Fields[1].Options, &opts)
	cDoing := opts.Choices[1].ID // 进行中

	code, res := e.ops(tblID,
		map[string]any{"op": "field.create", "id": "fldamt001", "name": "金额", "type": "number", "sort": 10},
		map[string]any{"op": "field.create", "id": "fldtax001", "name": "含税额", "type": "formula", "sort": 11, "options": map[string]any{"expr": "{#fldamt001} * 1.5"}},
		map[string]any{"op": "field.create", "id": "fldlnk001", "name": "所属项目", "type": "link", "sort": 12, "options": map[string]any{"table": targetID, "multiple": false}},
		map[string]any{"op": "record.update", "id": tb.Records[0].ID, "data": map[string]any{
			fName: "订单A", fStatus: cDoing, fDate: "2026-05-20", "fldamt001": 200, "fldlnk001": []string{targetTB.Records[0].ID},
		}},
		map[string]any{"op": "record.update", "id": tb.Records[1].ID, "data": map[string]any{
			fName: "订单B", fStatus: cDoing, fDate: "2026-05-21", "fldamt001": 400, "fldlnk001": []string{targetTB.Records[1].ID},
		}},
		map[string]any{"op": "record.create", "id": "recpage04", "sort": 4, "data": map[string]any{
			fName: "订单D", "fldamt001": 800,
		}},
	)
	if code != 200 {
		t.Fatalf("setup ops failed: %d %v", code, res)
	}

	// 1. ?records=0 returns schema + views + total_records + schema-only linked without hydrating rows
	code, raw0 := e.raw(e.admin, "GET", "/api/tables/"+tblID+"?records=0", nil)
	if code != 200 {
		t.Fatalf("GET ?records=0 failed: %d %s", code, raw0)
	}
	var resp0 struct {
		Fields       []Field              `json:"fields"`
		Views        []View               `json:"views"`
		Records      []Record             `json:"records"`
		TotalRecords *int                 `json:"total_records"`
		Linked       map[string]tableResp `json:"linked"`
	}
	if err := json.Unmarshal(raw0, &resp0); err != nil {
		t.Fatal(err)
	}
	if len(resp0.Records) != 0 || resp0.TotalRecords == nil || *resp0.TotalRecords != 4 || len(resp0.Fields) != 6 || len(resp0.Views) != 1 {
		t.Fatalf("unexpected ?records=0 payload: %s", raw0)
	}
	if len(resp0.Linked[targetID].Fields) == 0 || len(resp0.Linked[targetID].Records) != 0 {
		t.Fatalf("expected schema-only linked table on ?records=0, got %+v", resp0.Linked[targetID])
	}

	// 2. ?limit=2&offset=1 returns exact 2-row page and trims linked records to that page
	code, rawPage := e.raw(e.admin, "GET", "/api/tables/"+tblID+"?limit=2&offset=1", nil)
	if code != 200 {
		t.Fatalf("GET ?limit=2&offset=1 failed: %d %s", code, rawPage)
	}
	var respPage struct {
		Records      []Record             `json:"records"`
		TotalRecords *int                 `json:"total_records"`
		Linked       map[string]tableResp `json:"linked"`
	}
	if err := json.Unmarshal(rawPage, &respPage); err != nil {
		t.Fatal(err)
	}
	if len(respPage.Records) != 2 || respPage.Records[0].ID != tb.Records[1].ID || respPage.TotalRecords == nil || *respPage.TotalRecords != 4 {
		t.Fatalf("unexpected ?limit=2&offset=1 payload: %s", rawPage)
	}
	if len(respPage.Linked[targetID].Records) != 1 || respPage.Linked[targetID].Records[0].ID != targetTB.Records[1].ID {
		t.Fatalf("expected trimmed linked records for page, got %+v", respPage.Linked[targetID].Records)
	}

	// 3. Streaming ?format=csv export includes choice label, formula value (300, 600, 1200), and linked title
	code, csvBytes := e.raw(e.admin, "GET", "/api/tables/"+tblID+"?format=csv", nil)
	if code != 200 {
		t.Fatalf("GET ?format=csv failed: %d %s", code, csvBytes)
	}
	csvStr := string(csvBytes)
	if !strings.HasPrefix(csvStr, "\uFEFF名称,状态,日期,金额,含税额,所属项目\r\n") ||
		!strings.Contains(csvStr, "订单A,进行中,2026-05-20,200,300,核心底座\r\n") ||
		!strings.Contains(csvStr, "订单B,进行中,2026-05-21,400,600,边缘网关\r\n") {
		t.Fatalf("unexpected streaming CSV output:\n%s", csvStr)
	}

	// 4. Streaming ?format=xlsx export produces valid OOXML zip with sharedStrings + numeric formula values + Excel serial dates
	code, xlsxBytes := e.raw(e.admin, "GET", "/api/tables/"+tblID+"?format=xlsx", nil)
	if code != 200 {
		t.Fatalf("GET ?format=xlsx failed: %d", code)
	}
	zr, err := zip.NewReader(bytes.NewReader(xlsxBytes), int64(len(xlsxBytes)))
	if err != nil {
		t.Fatalf("invalid xlsx zip archive: %v", err)
	}
	xlsxFiles := map[string]string{}
	for _, zf := range zr.File {
		rc, err := zf.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		rc.Close()
		xlsxFiles[zf.Name] = string(b)
	}
	sst := xlsxFiles["xl/sharedStrings.xml"]
	sheet := xlsxFiles["xl/worksheets/sheet1.xml"]
	if !strings.Contains(sst, "订单A") || !strings.Contains(sst, "进行中") || !strings.Contains(sst, "核心底座") {
		t.Fatalf("xl/sharedStrings.xml missing expected cell strings:\n%s", sst)
	}
	// Formula results 300, 600, 1200 and Excel serial date 46162 (2026-05-20)
	if !strings.Contains(sheet, "<v>300</v>") || !strings.Contains(sheet, "<v>600</v>") || !strings.Contains(sheet, "<v>1200</v>") || !strings.Contains(sheet, "<v>46162</v>") {
		t.Fatalf("xl/worksheets/sheet1.xml missing numeric/date values:\n%s", sheet)
	}
}

func TestRecordHistoryIncrementalLiveCap(t *testing.T) {
	e := newEnv(t)
	_, tblID := e.newTable("历史上限测试")
	_, tb := e.table("/api/tables/" + tblID)
	f1 := tb.Fields[0].ID
	code, res := e.ops(tblID, map[string]any{"op": "field.create", "id": "fldhist02", "name": "备注", "type": "text", "sort": 10})
	if code != 200 {
		t.Fatalf("create field: %d %v", code, res)
	}
	recID := tb.Records[0].ID

	// Alternate edits across two distinct fields 215 times so entries do not merge within historyMergeWindow.
	for i := 1; i <= 215; i++ {
		fid := f1
		if i%2 == 0 {
			fid = "fldhist02"
		}
		c, r := e.ops(tblID, map[string]any{
			"op":   "record.update",
			"id":   recID,
			"data": map[string]any{fid: fmt.Sprintf("v-%d", i)},
		})
		if c != 200 {
			t.Fatalf("iter %d failed: %d %v", i, c, r)
		}
	}

	var count int
	if err := e.srv.roDB().QueryRow(`SELECT COUNT(*) FROM bt_record_history WHERE table_node_id = ? AND record_id = ?`, tblID, recID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != maxLiveRecordHistory {
		t.Fatalf("expected bt_record_history incrementally capped at %d, got %d", maxLiveRecordHistory, count)
	}
}
