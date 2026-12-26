package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func TestPublicFormLifecycleSecurityAndWriteOnlyInvariant(t *testing.T) {
	e := newEnv(t)
	_, tblID := e.newTable("客户反馈收集表")
	_, tb := e.table("/api/tables/" + tblID)
	fName := tb.Fields[0].ID   // text: 名称
	fStatus := tb.Fields[1].ID // select: 状态
	fDate := tb.Fields[2].ID   // date: 日期

	var statusOpts struct {
		Choices []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"choices"`
	}
	_ = json.Unmarshal(tb.Fields[1].Options, &statusOpts)
	choiceBug := statusOpts.Choices[0].ID     // 待开始 -> used as condition trigger
	choiceFeature := statusOpts.Choices[1].ID // 进行中

	fBugDetail := "fldbugdet1"
	fAtt := "fldformatt"
	fHiddenSecret := "fldsecret1"
	fFormula := "fldformul1"
	vForm := "viwform001"

	// Seed a private existing record that MUST NEVER leak through any /api/f/{token}* response
	code, res := e.ops(tblID,
		map[string]any{"op": "field.create", "id": fBugDetail, "name": "故障复现步骤", "type": "longtext", "sort": 10},
		map[string]any{"op": "field.create", "id": fAtt, "name": "截图附件", "type": "attachment", "sort": 11},
		map[string]any{"op": "field.create", "id": fHiddenSecret, "name": "内部跟进人", "type": "text", "sort": 12},
		map[string]any{"op": "field.create", "id": fFormula, "name": "计算列", "type": "formula", "sort": 13, "options": map[string]any{"expr": `"INTERNAL_FORMULA"`}},
		map[string]any{"op": "record.update", "id": tb.Records[0].ID, "data": map[string]any{
			fName:         "TOPSECRET_EXISTING_RECORD_999",
			fHiddenSecret: "ADMIN_PRIVATE_NOTE_888",
		}},
		map[string]any{"op": "view.create", "id": vForm, "name": "外部问题提报单", "type": "form", "sort": 2, "config": map[string]any{
			"form": map[string]any{
				"title":          "产品问题与建议反馈",
				"description":    "请填写以下信息",
				"cover_color":    "#3b82f6",
				"submit_text":    "立即提交",
				"thank_you_text": "感谢您的反馈！",
				"allow_resubmit": true,
				"fields": []map[string]any{
					{"field_id": fName, "visible": true, "required": true, "label": "您的称呼"},
					{"field_id": fStatus, "visible": true, "required": true, "label": "反馈类型"},
					{
						"field_id": fBugDetail, "visible": true, "required": true, "label": "故障复现步骤",
						"show_if": map[string]any{
							"conj":  "and",
							"conds": []map[string]any{{"field": fStatus, "op": "is", "value": choiceBug}},
						},
					},
					{"field_id": fAtt, "visible": true, "required": false, "label": "现场截图"},
					{"field_id": fDate, "visible": false, "required": false},
					{"field_id": fHiddenSecret, "visible": false, "required": true},
					{"field_id": fFormula, "visible": true, "required": false}, // computed field must be stripped automatically!
				},
			},
		}},
	)
	if code != 200 {
		t.Fatalf("setup form view failed: %d %v", code, res)
	}

	// Configure default_template_id on the table so every form submission automatically gets a record_doc!
	code, _ = e.do(e.admin, "PATCH", "/api/nodes/"+tblID, map[string]any{
		"default_template_id": "tpl_builtin_record_exec",
	})
	if code != 200 {
		t.Fatalf("set default_template_id failed: %d", code)
	}

	// 1. Admin GET before publishing
	code, info0 := e.do(e.admin, "GET", "/api/tables/"+tblID+"/views/"+vForm+"/form", nil)
	if code != 200 || info0["exists"] != false || info0["enabled"] != false {
		t.Fatalf("initial form info: %d %v", code, info0)
	}

	// 2. Admin PUT publish with password + max_submissions=2 + rate_limit_min=10
	code, pubInfo := e.do(e.admin, "PUT", "/api/tables/"+tblID+"/views/"+vForm+"/form", map[string]any{
		"enabled":         true,
		"password":        "collect-2026",
		"max_submissions": 2,
		"rate_limit_min":  10,
	})
	if code != 200 || pubInfo["exists"] != true || pubInfo["has_password"] != true || pubInfo["password"] != "collect-2026" {
		t.Fatalf("publish form failed: %d %v", code, pubInfo)
	}
	token := pubInfo["token"].(string)
	if len(token) != 20 || pubInfo["url"] != "/f/"+token {
		t.Fatalf("unexpected form token/url: %v", pubInfo)
	}

	// 3. Visitor password gate & write-only zero-leak check
	visitor := newClient()
	code, unauthRaw := e.raw(visitor, "GET", "/api/f/"+token, nil)
	if code != 401 || !strings.Contains(string(unauthRaw), `"password_required"`) || strings.Contains(string(unauthRaw), "TOPSECRET_EXISTING_RECORD_999") {
		t.Fatalf("expected 401 password_required without data leak: %d %s", code, unauthRaw)
	}

	postVisitor := func(method, path string, payload any) (int, []byte) {
		t.Helper()
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(method, e.ts.URL+path, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", e.ts.URL)
		resp, err := visitor.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, out
	}

	if c, _ := postVisitor("POST", "/api/f/"+token+"/auth", map[string]any{"password": "wrong"}); c != 401 {
		t.Fatalf("wrong password should 401, got %d", c)
	}
	if c, _ := postVisitor("POST", "/api/f/"+token+"/auth", map[string]any{"password": "collect-2026"}); c != 200 {
		t.Fatalf("correct password should 200, got %d", c)
	}

	code, pubFormRaw := e.raw(visitor, "GET", "/api/f/"+token, nil)
	if code != 200 ||
		strings.Contains(string(pubFormRaw), "TOPSECRET_EXISTING_RECORD_999") ||
		strings.Contains(string(pubFormRaw), "ADMIN_PRIVATE_NOTE_888") ||
		strings.Contains(string(pubFormRaw), fHiddenSecret) ||
		strings.Contains(string(pubFormRaw), fFormula) {
		t.Fatalf("public form schema leaked private rows or hidden/computed fields: %d %s", code, pubFormRaw)
	}

	// 4. Conditional show_if validation:
	// (a) When fStatus == choiceFeature, fBugDetail's show_if is FALSE -> required skipped AND injected value stripped!
	c, raw := postVisitor("POST", "/api/f/"+token+"/submit", map[string]any{
		"data": map[string]any{
			fName:         "访客甲",
			fStatus:       choiceFeature,
			fBugDetail:    "不应该被保存的隐藏题内容",
			fHiddenSecret: "恶意注入隐藏字段",
		},
	})
	if c != 201 {
		t.Fatalf("submit with inactive show_if should succeed (201), got %d %s", c, raw)
	}

	// (b) When fStatus == choiceBug, fBugDetail's show_if is TRUE -> omitting it MUST return 400!
	c, raw = postVisitor("POST", "/api/f/"+token+"/submit", map[string]any{
		"data": map[string]any{
			fName:   "访客乙",
			fStatus: choiceBug,
		},
	})
	if c != 400 || !strings.Contains(string(raw), "请填写必填项：故障复现步骤") {
		t.Fatalf("active show_if required check failed: %d %s", c, raw)
	}

	// 5. Attachment HMAC upload ticket check + SSE broadcast + default record_doc creation!
	privateAdminAtt := e.upload("private.txt", "SECRET-ADMIN-FILE")
	c, raw = postVisitor("POST", "/api/f/"+token+"/submit", map[string]any{
		"data": map[string]any{
			fName:   "攻击者",
			fStatus: choiceFeature,
			fAtt:    []map[string]any{{"id": privateAdminAtt}},
		},
		"tickets": map[string]string{privateAdminAtt: "forged-ticket"},
	})
	if c != 400 || !strings.Contains(string(raw), "未经授权的附件凭证") {
		t.Fatalf("forged attachment ticket must be rejected with 400: %d %s", c, raw)
	}

	// Valid public form upload
	var upBuf bytes.Buffer
	mw := multipart.NewWriter(&upBuf)
	fw, _ := mw.CreateFormFile("file", "screenshot.png")
	fw.Write([]byte("PNG-SCREENSHOT"))
	mw.Close()
	upReq, _ := http.NewRequest("POST", e.ts.URL+"/api/f/"+token+"/upload", &upBuf)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upReq.Header.Set("Origin", e.ts.URL)
	upResp, err := visitor.Do(upReq)
	if err != nil || upResp.StatusCode != 201 {
		t.Fatalf("form upload failed: %v %v", err, upResp)
	}
	var upBody struct {
		Attachment map[string]any `json:"attachment"`
	}
	json.NewDecoder(upResp.Body).Decode(&upBody)
	upResp.Body.Close()
	attID := upBody.Attachment["id"].(string)
	attTicket := upBody.Attachment["ticket"].(string)

	// Subscribe to /api/events on admin to assert live SSE table.ops broadcast on form submit
	sseCtx, sseCancel := context.WithCancel(context.Background())
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, "GET", e.ts.URL+"/api/events", nil)
	sseResp, err := e.admin.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseResp.Body.Close()
	sseCh := make(chan string, 16)
	sseReady := make(chan struct{}, 1)
	go func() {
		sc := bufio.NewScanner(sseResp.Body)
		for sc.Scan() {
			ln := sc.Text()
			if ln == ": connected" {
				select {
				case sseReady <- struct{}{}:
				default:
				}
			} else if strings.HasPrefix(ln, "data: ") {
				sseCh <- strings.TrimPrefix(ln, "data: ")
			}
		}
	}()
	<-sseReady

	// Honeypot check: _hp != "" pretends 201 without consuming the 2nd quota slot!
	c, _ = postVisitor("POST", "/api/f/"+token+"/submit", map[string]any{
		"_hp":  "spam-bot",
		"data": map[string]any{fName: "机器人", fStatus: choiceFeature},
	})
	if c != 201 {
		t.Fatalf("honeypot should pretend 201, got %d", c)
	}

	// Real 2nd submission (with active show_if field + valid uploaded attachment)
	c, raw = postVisitor("POST", "/api/f/"+token+"/submit", map[string]any{
		"data": map[string]any{
			fName:      "访客乙",
			fStatus:    choiceBug,
			fBugDetail: "弱网切换时偶发重试延迟",
			fAtt:       []map[string]any{upBody.Attachment},
		},
		"tickets": map[string]string{attID: attTicket},
	})
	if c != 201 {
		t.Fatalf("2nd valid submit failed: %d %s", c, raw)
	}

	select {
	case evtJSON := <-sseCh:
		if !strings.Contains(evtJSON, `"type":"table.ops"`) || !strings.Contains(evtJSON, `"client_id":"form"`) {
			t.Fatalf("unexpected SSE event on form submit: %s", evtJSON)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for table.ops SSE on form submit")
	}

	// 6. Quota reached (submit_count == 2 == max_submissions)
	_, closedInfo := e.do(visitor, "GET", "/api/f/"+token, nil)
	if closedInfo["accepting"] != false || closedInfo["closed_reason"] != "表单收集份数已达上限" {
		t.Fatalf("expected quota-full closed state, got %v", closedInfo)
	}
	if c, _ := postVisitor("POST", "/api/f/"+token+"/submit", map[string]any{
		"data": map[string]any{fName: "超额访客", fStatus: choiceFeature},
	}); c != 400 {
		t.Fatalf("submit past max_submissions must fail with 400, got %d", c)
	}

	// Verify stored records: hidden/inactive fields stripped, default record_doc initialized, audit_logs & history written
	_, tbFinal := e.table("/api/tables/" + tblID)
	if len(tbFinal.Records) != 5 { // 3 starter + 2 real submissions (honeypot ignored)
		t.Fatalf("expected 5 records, got %d", len(tbFinal.Records))
	}
	rec1 := tbFinal.Records[3]
	if strings.Contains(string(rec1.Data), "不应该被保存") || strings.Contains(string(rec1.Data), "恶意注入") {
		t.Fatalf("inactive show_if or hidden field leaked into stored record: %s", rec1.Data)
	}
	rec2 := tbFinal.Records[4]
	if rec2.DocID == "" {
		t.Fatalf("expected form submission on table with default_template_id to auto-create record_doc")
	}
	_, rec2Doc := e.do(e.admin, "GET", "/api/docs/"+rec2.DocID, nil)
	if !strings.Contains(rec2Doc["markdown"].(string), "目标与验收标准") || strings.Contains(rec2Doc["markdown"].(string), "{{date}}") {
		t.Fatalf("default record_doc template variables not expanded: %q", rec2Doc["markdown"])
	}
	var auditCnt int
	_ = e.srv.roDB().QueryRow(`SELECT COUNT(*) FROM audit_logs WHERE actor = 'form' AND action = 'form.submit' AND target = ?`, tblID).Scan(&auditCnt)
	if auditCnt != 2 {
		t.Fatalf("expected 2 form.submit audit_logs rows, got %d", auditCnt)
	}

	// 7. Expiry check, rate limit, token regeneration & /f/{token} HTML noindex check
	past := now() - 60_000
	e.do(e.admin, "PUT", "/api/tables/"+tblID+"/views/"+vForm+"/form", map[string]any{
		"max_submissions": 50,
		"expires_at":      past,
	})
	_, expInfo := e.do(visitor, "GET", "/api/f/"+token, nil)
	if expInfo["accepting"] != false || expInfo["closed_reason"] != "表单已截止收集" {
		t.Fatalf("expected expired closed state, got %v", expInfo)
	}
	e.do(e.admin, "PUT", "/api/tables/"+tblID+"/views/"+vForm+"/form", map[string]any{
		"expires_at":     nil,
		"rate_limit_min": 1,
	})
	code, regenInfo := e.do(e.admin, "POST", "/api/tables/"+tblID+"/views/"+vForm+"/form/regenerate", nil)
	newToken := regenInfo["token"].(string)
	if code != 200 || newToken == token {
		t.Fatalf("regenerate token failed: %d %v", code, regenInfo)
	}
	if c, _ := e.raw(visitor, "GET", "/api/f/"+token, nil); c != 404 {
		t.Fatalf("old rotated form token must 404, got %d", c)
	}
	// Clear password and test 1/min rate limit on newToken
	e.do(e.admin, "PUT", "/api/tables/"+tblID+"/views/"+vForm+"/form", map[string]any{"clear_password": true})
	if c, _ := postVisitor("POST", "/api/f/"+newToken+"/submit", map[string]any{"data": map[string]any{fName: "限流1", fStatus: choiceFeature}}); c != 201 {
		t.Fatalf("first submit under 1/min should succeed, got %d", c)
	}
	if c, _ := postVisitor("POST", "/api/f/"+newToken+"/submit", map[string]any{"data": map[string]any{fName: "限流2", fStatus: choiceFeature}}); c != 429 {
		t.Fatalf("second rapid submit under 1/min should return 429, got %d", c)
	}

	// Verify GET /f/{token} SPA route serves index.html with noindex, nofollow
	staticSrv, err := New(Config{DataDir: t.TempDir(), AdminPassword: "pw", MaxUploadMB: 10}, fstest.MapFS{
		"index.html": {Data: []byte(`<!doctype html><html><head><title>Cairn</title></head><body><div id="root"></div></body></html>`)},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer staticSrv.Close()
	recW := httptest.NewRecorder()
	reqHTML := httptest.NewRequest("GET", "/f/"+newToken, nil)
	staticSrv.Handler().ServeHTTP(recW, reqHTML)
	if recW.Code != 200 || !strings.Contains(recW.Body.String(), `noindex, nofollow`) || recW.Header().Get("X-Robots-Tag") != "noindex, nofollow" {
		t.Fatalf("GET /f/{token} HTML response missing noindex: %d %v %s", recW.Code, recW.Header(), recW.Body.String())
	}
}

func TestFormRateLimiterBoundedO1LRU(t *testing.T) {
	lim := newFormRateLimiter()
	baseNow := int64(1_700_000_000_000)

	// Hot key hits twice under limit=2, 3rd must be blocked
	if !lim.allowAt("hot-key", 2, baseNow) || !lim.allowAt("hot-key", 2, baseNow+100) {
		t.Fatal("expected first two hits on hot-key to be allowed")
	}
	if lim.allowAt("hot-key", 2, baseNow+200) {
		t.Fatal("expected 3rd hit within 60s on hot-key to be rate-limited")
	}

	// Flood 25,000 unique spoofed keys while touching hot-key periodically so hot-key stays MRU
	for i := 0; i < 25000; i++ {
		if i%4000 == 0 {
			_ = lim.allowAt("hot-key", 2, baseNow+300)
		}
		if !lim.allowAt(fmt.Sprintf("spoof-ip-%d", i), 5, baseNow+300) {
			t.Fatalf("first hit for spoof-ip-%d should succeed", i)
		}
	}

	if got := lim.len(); got != maxFormRateEntries {
		t.Fatalf("expected formRateLimiter strictly capped at %d slots, got %d", maxFormRateEntries, got)
	}
	// hot-key remained MRU and must still be rate-limited within the 60s window
	if lim.allowAt("hot-key", 2, baseNow+500) {
		t.Fatal("expected hot-key to remain active in LRU and rate-limited within 60s")
	}
	// After 60s window expires, hot-key is allowed again
	if !lim.allowAt("hot-key", 2, baseNow+61_000) {
		t.Fatal("expected hot-key to be allowed after 60s sliding window")
	}
}
