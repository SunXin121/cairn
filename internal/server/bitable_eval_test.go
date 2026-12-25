package server

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

type conformanceSuite struct {
	Tables struct {
		Main  TableData `json:"main"`
		Tasks TableData `json:"tasks"`
	} `json:"tables"`
	FormulaCases []struct {
		Name         string `json:"name"`
		RecordID     string `json:"record_id"`
		Expr         string `json:"expr"`
		Expected     any    `json:"expected"`
		ExpectedKind string `json:"expected_kind"`
	} `json:"formula_cases"`
	Cases []struct {
		Name     string                `json:"name"`
		Expr     string                `json:"expr"`
		Fields   []Field               `json:"fields"`
		Record   json.RawMessage       `json:"record"`
		Linked   map[string]*TableData `json:"linked"`
		Expected any                   `json:"expected"`
	} `json:"cases"`
	RollupCases []struct {
		RecordID string `json:"record_id"`
		FieldID  string `json:"field_id"`
		Expected any    `json:"expected"`
	} `json:"rollup_cases"`
	CycleCase struct {
		Table       TableData `json:"table"`
		ExpectError string    `json:"expect_error"`
	} `json:"cycle_case"`
	FilterCases []struct {
		Name              string         `json:"name"`
		Filter            viewFilterSpec `json:"filter"`
		ExpectedRecordIDs []string       `json:"expected_record_ids"`
	} `json:"filter_cases"`
}

func approxEqualVal(got, want any) bool {
	if got == nil && want == nil {
		return true
	}
	gf, gok := got.(float64)
	wf, wok := want.(float64)
	if gok && wok {
		return math.Abs(gf-wf) <= 1e-9
	}
	ga, gaOk := got.([]any)
	wa, waOk := want.([]any)
	if gaOk && waOk {
		if len(ga) != len(wa) {
			return false
		}
		for i := range ga {
			if !approxEqualVal(ga[i], wa[i]) {
				return false
			}
		}
		return true
	}
	return reflect.DeepEqual(got, want)
}

func TestBitableFormulaConformanceSuite(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "formula_conformance.json"))
	if err != nil {
		t.Fatalf("read formula_conformance.json: %v", err)
	}
	var suite conformanceSuite
	if err := json.Unmarshal(raw, &suite); err != nil {
		t.Fatalf("parse formula_conformance.json: %v", err)
	}
	if len(suite.FormulaCases) < 50 || len(suite.Cases) != len(suite.FormulaCases) {
		t.Fatalf("expected 50+ formula conformance cases (and matching standalone cases[]), got %d / %d", len(suite.FormulaCases), len(suite.Cases))
	}

	mainTbl := suite.Tables.Main
	tasksTbl := suite.Tables.Tasks
	mainTbl.Linked = map[string]*TableData{tasksTbl.ID: &tasksTbl}

	dt := deriveTable(&mainTbl)

	// 1. Rollup, lookup, and chained formula column derivation
	for _, rc := range suite.RollupCases {
		er := dt.ctx.recByID[rc.RecordID]
		if er == nil {
			t.Fatalf("missing record %s", rc.RecordID)
		}
		got := er.data[rc.FieldID]
		if !approxEqualVal(got, rc.Expected) {
			t.Errorf("rollup case (%s, %s): got %#v, want %#v", rc.RecordID, rc.FieldID, got, rc.Expected)
		}
	}

	// 2. All 53+ formula cases
	for _, fc := range suite.FormulaCases {
		t.Run(fc.Name, func(t *testing.T) {
			er := dt.ctx.recByID[fc.RecordID]
			if er == nil {
				t.Fatalf("missing record %s", fc.RecordID)
			}
			compiled, err := compileEvalExpr(dt.ctx.fields, fc.Expr, nil)
			if err != nil {
				t.Fatalf("compile %q failed: %v", fc.Expr, err)
			}
			val, kind, hasVal := toCellValue(compiled(er))
			if !hasVal {
				val = nil
			}
			if !approxEqualVal(val, fc.Expected) {
				t.Fatalf("expr %q on %s: got %#v, want %#v", fc.Expr, fc.RecordID, val, fc.Expected)
			}
			if fc.ExpectedKind != "" && kind != fc.ExpectedKind {
				t.Fatalf("expr %q kind: got %q, want %q", fc.Expr, kind, fc.ExpectedKind)
			}
		})
	}

	// 3. Circular dependency detection
	cycleTbl := suite.CycleCase.Table
	cycleDT := deriveTable(&cycleTbl)
	foundCycleErr := false
	for _, ef := range cycleDT.ctx.fields {
		if ef.rtError == suite.CycleCase.ExpectError {
			foundCycleErr = true
		}
	}
	if !foundCycleErr {
		t.Fatalf("expected circular reference error %q on cyclic fields", suite.CycleCase.ExpectError)
	}

	// 4. Filter cases over derived columns and formula expressions
	for _, flt := range suite.FilterCases {
		t.Run(flt.Name, func(t *testing.T) {
			fCopy := flt.Filter
			matcher, err := dt.buildFilterMatcher(&fCopy, true)
			if err != nil {
				t.Fatalf("buildFilterMatcher: %v", err)
			}
			var gotIDs []string
			for _, er := range dt.ctx.records {
				if matcher(er) {
					gotIDs = append(gotIDs, er.rec.ID)
				}
			}
			if !reflect.DeepEqual(gotIDs, flt.ExpectedRecordIDs) {
				t.Fatalf("filter %s: got %v, want %v", flt.Name, gotIDs, flt.ExpectedRecordIDs)
			}
		})
	}

	// 5. Bidirectional stored <-> display expression rewriting & volatile functions (TODAY / NOW)
	stored := toStoredExpr(mainTbl.Fields, `{单价} * 数量 + IF(TODAY() <= NOW(), 1, 0)`)
	if !strings.Contains(stored, "{#f_price}") || !strings.Contains(stored, "{#f_qty}") {
		t.Fatalf("toStoredExpr failed: %q", stored)
	}
	disp := toDisplayExpr(mainTbl.Fields, stored)
	if !strings.Contains(disp, "{单价}") || !strings.Contains(disp, "{数量}") {
		t.Fatalf("toDisplayExpr failed: %q", disp)
	}
	volFn, err := compileEvalExpr(dt.ctx.fields, "TODAY() <= NOW()", nil)
	if err != nil || volFn(dt.ctx.records[0]) != true {
		t.Fatalf("TODAY() <= NOW() failed: err=%v", err)
	}
}

func TestServerFormulaExportAndTableQueryEndpoint(t *testing.T) {
	e := newEnv(t)
	repoID, tblID := e.newTable("销售明细")
	_, tb := e.table("/api/tables/" + tblID)
	fName := tb.Fields[0].ID

	var ops []map[string]any
	for _, r := range tb.Records {
		ops = append(ops, map[string]any{"op": "record.delete", "id": r.ID})
	}
	ops = append(ops,
		map[string]any{"op": "field.create", "id": "fldprice1", "name": "单价", "type": "number", "sort": 10},
		map[string]any{"op": "field.create", "id": "fldcount1", "name": "数量", "type": "number", "sort": 11},
		map[string]any{"op": "field.create", "id": "fldtotal1", "name": "销售额", "type": "formula", "sort": 12, "options": map[string]any{
			"expr": "{#fldprice1} * {#fldcount1}",
		}},
		map[string]any{"op": "record.create", "id": "recsale01", "sort": 1, "data": map[string]any{fName: "网关标准版", "fldprice1": 250, "fldcount1": 4}},
		map[string]any{"op": "record.create", "id": "recsale02", "sort": 2, "data": map[string]any{fName: "网关企业版", "fldprice1": 800, "fldcount1": 3}},
		map[string]any{"op": "record.create", "id": "recsale03", "sort": 3, "data": map[string]any{fName: "轻量插件包", "fldprice1": 50, "fldcount1": 2}},
	)
	if c, res := e.ops(tblID, ops...); c != 200 {
		t.Fatalf("setup table: %d %v", c, res)
	}

	// 1. Verify CSV export & embedded Markdown include server-evaluated formula values (1000, 2400, 100)
	_, zipData := e.raw(e.admin, "GET", "/api/repos/"+repoID+"/export", nil)
	csvText := readZip(t, zipData)["销售明细.csv"]
	if !strings.Contains(csvText, "网关标准版") || !strings.Contains(csvText, ",1000\r\n") || !strings.Contains(csvText, ",2400\r\n") {
		t.Fatalf("CSV missing server-computed formula values:\n%s", csvText)
	}
	embedMD := e.srv.portableMarkdown("```table\n{\"table\":\"" + tblID + "\",\"view\":\"" + tb.Views[0].ID + "\"}\n```")
	if !strings.Contains(embedMD, "| 2400 |") || !strings.Contains(embedMD, "| 1000 |") {
		t.Fatalf("embedded markdown missing server-computed formula values:\n%s", embedMD)
	}

	// 2. Verify POST /api/tables/{id}/query with where_expr, sort on formula column, and pagination
	code, qRes := e.do(e.admin, "POST", "/api/tables/"+tblID+"/query", map[string]any{
		"where_expr": "{销售额} >= 500",
		"sorts":      []map[string]any{{"field": "fldtotal1", "desc": true}},
		"offset":     0,
		"limit":      1,
	})
	if code != 200 {
		t.Fatalf("POST /api/tables/{id}/query: %d %v", code, qRes)
	}
	if int(qRes["total"].(float64)) != 2 {
		t.Fatalf("expected total=2 matching rows, got %v", qRes["total"])
	}
	recs := qRes["records"].([]any)
	if len(recs) != 1 || recs[0].(map[string]any)["id"] != "recsale02" {
		t.Fatalf("expected top sorted record recsale02, got %v", recs)
	}
	comp := qRes["computed"].(map[string]any)["recsale02"].(map[string]any)
	if comp["fldtotal1"] != float64(2400) {
		t.Fatalf("expected computed fldtotal1=2400, got %v", comp)
	}
}
