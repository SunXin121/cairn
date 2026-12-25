package server

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestThreeKindTemplateCenterAndDefaultRecordDocTemplate(t *testing.T) {
	e := newEnv(t)
	repoID := e.newRepo()

	// 1. Verify all 7 built-in templates are seeded (4 doc, 2 table, 1 record_doc)
	listTpls := func(query string) []map[string]any {
		t.Helper()
		code, raw := e.raw(e.admin, "GET", "/api/templates"+query, nil)
		if code != 200 {
			t.Fatalf("GET /api/templates%s -> %d %s", query, code, raw)
		}
		var out []map[string]any
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("unmarshal templates: %v (%s)", err, raw)
		}
		return out
	}

	allBuiltins := listTpls("")
	if len(allBuiltins) != 7 {
		t.Fatalf("expected 7 built-in templates, got %d: %v", len(allBuiltins), allBuiltins)
	}
	if got := listTpls("?kind=doc"); len(got) != 4 {
		t.Fatalf("expected 4 doc built-in templates, got %d", len(got))
	}
	if got := listTpls("?kind=table"); len(got) != 2 {
		t.Fatalf("expected 2 table built-in templates, got %d", len(got))
	}
	if got := listTpls("?kind=record_doc"); len(got) != 1 {
		t.Fatalf("expected 1 record_doc built-in template, got %d", len(got))
	}

	// Built-in templates cannot be deleted or modified
	if c, _ := e.do(e.admin, "DELETE", "/api/templates/tpl_builtin_meeting", nil); c != 400 {
		t.Fatalf("deleting built-in template must return 400, got %d", c)
	}
	if c, _ := e.do(e.admin, "PATCH", "/api/templates/tpl_builtin_meeting", map[string]any{"title": "x"}); c != 400 {
		t.Fatalf("patching built-in template must return 400, got %d", c)
	}

	// Preview GET /api/templates/{id} includes full parsed payload
	code, rfcPreview := e.do(e.admin, "GET", "/api/templates/tpl_builtin_rfc", nil)
	if code != 200 || rfcPreview["payload"] == nil {
		t.Fatalf("GET /api/templates/tpl_builtin_rfc missing payload: %d %v", code, rfcPreview)
	}

	// 2. Apply doc template onto an existing empty doc (Case A: target_doc_id)
	_, emptyDocNode := e.do(e.admin, "POST", "/api/nodes", map[string]any{
		"repo_id": repoID, "type": "doc", "title": "架构评审周会", "markdown": "",
	})
	emptyDocID := emptyDocNode["id"].(string)
	code, applyExisting := e.do(e.admin, "POST", "/api/templates/tpl_builtin_meeting/apply", map[string]any{
		"target_doc_id": emptyDocID,
	})
	if code != 200 {
		t.Fatalf("apply template onto target_doc_id failed: %d %v", code, applyExisting)
	}
	appliedDoc := applyExisting["doc"].(map[string]any)
	appliedMD := appliedDoc["markdown"].(string)
	if !strings.Contains(appliedMD, "行动项") || strings.Contains(appliedMD, "{{date}}") || strings.Contains(appliedMD, "{{weekday}}") {
		t.Fatalf("template variables not expanded on target_doc_id: %q", appliedMD)
	}
	if appliedDoc["icon"] != "lucide:users" {
		t.Fatalf("expected template icon applied to empty-icon doc, got %v", appliedDoc["icon"])
	}

	// 3. Apply doc template & both built-in table templates to create brand-new nodes (Case B)
	code, newDocFromTpl := e.do(e.admin, "POST", "/api/templates/tpl_builtin_rfc/apply", map[string]any{
		"repo_id": repoID, "title": "存储引擎 RFC ({{date}})",
	})
	if code != 201 {
		t.Fatalf("create new doc from template failed: %d %v", code, newDocFromTpl)
	}
	createdRFCID := newDocFromTpl["node"].(map[string]any)["id"].(string)
	_, createdRFCDoc := e.do(e.admin, "GET", "/api/docs/"+createdRFCID, nil)
	if strings.Contains(createdRFCDoc["title"].(string), "{{date}}") || !strings.Contains(createdRFCDoc["markdown"].(string), "```mermaid") {
		t.Fatalf("unexpected new RFC doc: %v", createdRFCDoc)
	}

	// Apply 项目排期与任务管理 table template -> verify remapped formula & chart/gantt/kanban views & starter rows
	code, projApply := e.do(e.admin, "POST", "/api/templates/tpl_builtin_project/apply", map[string]any{
		"repo_id": repoID,
	})
	if code != 201 {
		t.Fatalf("apply project table template failed: %d %v", code, projApply)
	}
	projTblID := projApply["node"].(map[string]any)["id"].(string)
	_, projTbl := e.table("/api/tables/" + projTblID)
	if len(projTbl.Fields) != 7 || len(projTbl.Views) != 4 || len(projTbl.Records) != 3 {
		t.Fatalf("unexpected project table structure: fields=%d views=%d recs=%d", len(projTbl.Fields), len(projTbl.Views), len(projTbl.Records))
	}
	// Query via POST /api/tables/{id}/query to verify DAYS({#remappedDueId}, TODAY()) compiles and evaluates!
	qCode, qOut := e.do(e.admin, "POST", "/api/tables/"+projTblID+"/query", map[string]any{})
	if qCode != 200 || int(qOut["total"].(float64)) != 3 {
		t.Fatalf("query instantiated project table failed: %d %v", qCode, qOut)
	}

	// Apply 个人收支与预算台账 table template -> verify form view can be published right away!
	code, finApply := e.do(e.admin, "POST", "/api/templates/tpl_builtin_finance/apply", map[string]any{
		"repo_id": repoID,
	})
	if code != 201 {
		t.Fatalf("apply finance table template failed: %d %v", code, finApply)
	}
	finTblID := finApply["node"].(map[string]any)["id"].(string)
	_, finTbl := e.table("/api/tables/" + finTblID)
	var finFormVID string
	for _, v := range finTbl.Views {
		if v.Type == "form" {
			finFormVID = v.ID
		}
	}
	if finFormVID == "" {
		t.Fatalf("expected form view in finance table template: %+v", finTbl.Views)
	}
	if pubCode, pubRes := e.do(e.admin, "PUT", "/api/tables/"+finTblID+"/views/"+finFormVID+"/form", map[string]any{"enabled": true}); pubCode != 200 {
		t.Fatalf("publish form view from finance template failed: %d %v", pubCode, pubRes)
	}

	// 4. Save custom templates from existing doc & table (from_node_id), update, apply, and delete
	code, savedTblTpl := e.do(e.admin, "POST", "/api/templates", map[string]any{
		"from_node_id": projTblID,
		"title":        "团队定制排期模板",
		"description":  "从现有多维表格沉淀",
	})
	if code != 201 || savedTblTpl["kind"] != "table" || savedTblTpl["builtin"] != false {
		t.Fatalf("save table as template failed: %d %v", code, savedTblTpl)
	}
	customTblTplID := savedTblTpl["id"].(string)

	code, savedDocTpl := e.do(e.admin, "POST", "/api/templates", map[string]any{
		"kind":  "record_doc",
		"title": "工单排查清单",
		"icon":  "lucide:wrench",
		"payload": map[string]any{
			"markdown": "# {{title}}\n\n排查时间：{{date}}\n\n- [ ] 检查日志",
			"tags":     []string{"排查"},
		},
	})
	if code != 201 {
		t.Fatalf("create custom record_doc template failed: %d %v", code, savedDocTpl)
	}
	customRecTplID := savedDocTpl["id"].(string)

	// 5. Wire default_template_id onto projTblID and verify new record_doc auto-populates!
	if c, _ := e.do(e.admin, "PATCH", "/api/nodes/"+projTblID, map[string]any{"default_template_id": customTblTplID}); c != 400 {
		t.Fatalf("setting a table-kind template as default_template_id must return 400, got %d", c)
	}
	code, patchedNode := e.do(e.admin, "PATCH", "/api/nodes/"+projTblID, map[string]any{"default_template_id": customRecTplID})
	if code != 200 || patchedNode["default_template_id"] != customRecTplID {
		t.Fatalf("set default_template_id failed: %d %v", code, patchedNode)
	}
	_, projTblMeta := e.do(e.admin, "GET", "/api/tables/"+projTblID, nil)
	if projTblMeta["default_template_id"] != customRecTplID {
		t.Fatalf("GET /api/tables/{id} missing default_template_id: %v", projTblMeta)
	}

	firstRecID := projTbl.Records[0].ID
	code, autoRecDoc := e.do(e.admin, "POST", "/api/tables/"+projTblID+"/records/"+firstRecID+"/doc", nil)
	if code != 200 {
		t.Fatalf("initRecordDoc with default_template_id failed: %d %v", code, autoRecDoc)
	}
	autoMD := autoRecDoc["markdown"].(string)
	if !strings.Contains(autoMD, "# 核心架构方案评审") || !strings.Contains(autoMD, "检查日志") || strings.Contains(autoMD, "{{date}}") {
		t.Fatalf("default_template_id did not expand {{title}} / {{date}} into record_doc: %q", autoMD)
	}

	// Deleting custom template clears stale default_template_id cleanly
	if c, _ := e.do(e.admin, "DELETE", "/api/templates/"+customRecTplID, nil); c != 200 {
		t.Fatalf("delete custom template failed: %d", c)
	}
	_, projTblAfterDel := e.do(e.admin, "GET", "/api/tables/"+projTblID, nil)
	if projTblAfterDel["default_template_id"] != nil && projTblAfterDel["default_template_id"] != "" {
		t.Fatalf("expected default_template_id cleared when template deleted, got %v", projTblAfterDel["default_template_id"])
	}
}
