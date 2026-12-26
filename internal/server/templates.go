package server

import (
	"cmp"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
)

var validTemplateKinds = map[string]bool{
	"doc":        true,
	"table":      true,
	"record_doc": true,
}

type Template struct {
	ID          string  `json:"id"`
	RepoID      *string `json:"repo_id"`
	Kind        string  `json:"kind"`
	Title       string  `json:"title"`
	Description string  `json:"description"`
	Icon        string  `json:"icon"`
	Builtin     bool    `json:"builtin"`
	Sort        float64 `json:"sort,omitempty"`
	Payload     any     `json:"payload,omitempty"`
	CreatedAt   int64   `json:"created_at,omitempty"`
	UpdatedAt   int64   `json:"updated_at"`
}

type docTemplatePayload struct {
	Markdown   string         `json:"markdown"`
	Icon       string         `json:"icon,omitempty"`
	Tags       []string       `json:"tags,omitempty"`
	Properties map[string]any `json:"properties,omitempty"`
}

type tableTemplatePayload struct {
	Icon          string   `json:"icon,omitempty"`
	Fields        []Field  `json:"fields"`
	Views         []View   `json:"views"`
	SampleRecords []Record `json:"sample_records,omitempty"`
}

var chineseWeekdays = [...]string{"星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"}

// expandTemplateVars replaces {{date}}, {{time}}, {{datetime}}, {{weekday}}, and {{title}}.
func expandTemplateVars(text, title string) string {
	if !strings.Contains(text, "{{") {
		return text
	}
	tm := time.Now().In(time.Local)
	dateStr := tm.Format("2006-01-02")
	timeStr := tm.Format("15:04")
	dtStr := dateStr + " " + timeStr
	wdStr := chineseWeekdays[tm.Weekday()]
	return strings.NewReplacer(
		"{{date}}", dateStr,
		"{{time}}", timeStr,
		"{{datetime}}", dtStr,
		"{{weekday}}", wdStr,
		"{{title}}", title,
	).Replace(text)
}

// seedBuiltinTemplates populates the 7 high-craft built-in templates idempotently on startup.
func (s *Server) seedBuiltinTemplates() error {
	if v, ok := s.getSetting("builtin_templates_v1"); ok && v == "1" {
		return nil
	}

	type seedDef struct {
		id      string
		kind    string
		title   string
		desc    string
		icon    string
		sort    float64
		payload any
	}

	// Built-in Table #5: 项目排期与任务管理
	projTablePayload := tableTemplatePayload{
		Icon: "lucide:kanban",
		Fields: []Field{
			{ID: "ptf_name", Name: "任务名称", Type: "text", Options: json.RawMessage(`{}`), Sort: 1},
			{ID: "ptf_status", Name: "状态", Type: "select", Options: json.RawMessage(`{"choices":[` +
				`{"id":"pts_todo","name":"待办","color":0},` +
				`{"id":"pts_doing","name":"进行中","color":1},` +
				`{"id":"pts_block","name":"阻塞","color":3},` +
				`{"id":"pts_done","name":"已完成","color":2}]}`), Sort: 2},
			{ID: "ptf_prio", Name: "优先级", Type: "select", Options: json.RawMessage(`{"choices":[` +
				`{"id":"ptp_p0","name":"P0","color":3},` +
				`{"id":"ptp_p1","name":"P1","color":4},` +
				`{"id":"ptp_p2","name":"P2","color":1}]}`), Sort: 3},
			{ID: "ptf_prog", Name: "进度", Type: "progress", Options: json.RawMessage(`{"precision":0}`), Sort: 4},
			{ID: "ptf_start", Name: "开始日期", Type: "date", Options: json.RawMessage(`{}`), Sort: 5},
			{ID: "ptf_due", Name: "截止日期", Type: "date", Options: json.RawMessage(`{}`), Sort: 6},
			{ID: "ptf_left", Name: "剩余天数", Type: "formula", Options: json.RawMessage(`{"expr":"DAYS({#ptf_due}, TODAY())"}`), Sort: 7},
		},
		Views: []View{
			{ID: "ptv_grid", Name: "全部任务", Type: "grid", Config: json.RawMessage(`{}`), Sort: 1},
			{ID: "ptv_kanban", Name: "状态看板", Type: "kanban", Config: json.RawMessage(`{"kanbanField":"ptf_status"}`), Sort: 2},
			{ID: "ptv_gantt", Name: "排期甘特图", Type: "gantt", Config: json.RawMessage(`{"dateField":"ptf_start","endField":"ptf_due","colorField":"ptf_prio","progressField":"ptf_prog","ganttScale":"day"}`), Sort: 3},
			{ID: "ptv_chart", Name: "项目仪表盘", Type: "chart", Config: json.RawMessage(`{"charts":[` +
				`{"id":"ptc_kpi","kind":"kpi","title":"任务总数","subtitle":"当前里程碑全部工作项","agg":"count","span":6},` +
				`{"id":"ptc_donut","kind":"donut","title":"任务状态分布","agg":"count","field":"ptf_status","group_field":"ptf_status","category_field":"ptf_status","x_field":"ptf_status","span":6},` +
				`{"id":"ptc_bar","kind":"bar","title":"各优先级任务量","agg":"count","field":"ptf_prio","group_field":"ptf_prio","category_field":"ptf_prio","x_field":"ptf_prio","span":12}` +
				`]}`), Sort: 4},
		},
		SampleRecords: []Record{
			{ID: "ptr_0001", Seq: 1, Sort: 1, Data: json.RawMessage(`{"ptf_name":"核心架构方案评审","ptf_status":"pts_done","ptf_prio":"ptp_p0","ptf_prog":1,"ptf_start":"2026-12-20","ptf_due":"2026-12-24"}`)},
			{ID: "ptr_0002", Seq: 2, Sort: 2, Data: json.RawMessage(`{"ptf_name":"前后端接口联调与压测","ptf_status":"pts_doing","ptf_prio":"ptp_p0","ptf_prog":0.6,"ptf_start":"2026-12-24","ptf_due":"2026-12-29"}`)},
			{ID: "ptr_0003", Seq: 3, Sort: 3, Data: json.RawMessage(`{"ptf_name":"编写运维部署手册","ptf_status":"pts_todo","ptf_prio":"ptp_p1","ptf_prog":0,"ptf_start":"2026-12-28","ptf_due":"2026-12-31"}`)},
		},
	}

	// Built-in Table #6: 个人收支与预算台账
	finTablePayload := tableTemplatePayload{
		Icon: "lucide:wallet",
		Fields: []Field{
			{ID: "fnf_item", Name: "事项", Type: "text", Options: json.RawMessage(`{}`), Sort: 1},
			{ID: "fnf_cat", Name: "分类", Type: "select", Options: json.RawMessage(`{"choices":[` +
				`{"id":"fnc_food","name":"餐饮","color":4},` +
				`{"id":"fnc_trans","name":"交通","color":1},` +
				`{"id":"fnc_tech","name":"数码","color":5},` +
				`{"id":"fnc_home","name":"居住","color":6},` +
				`{"id":"fnc_inc","name":"收入","color":2}]}`), Sort: 2},
			{ID: "fnf_amt", Name: "金额", Type: "number", Options: json.RawMessage(`{"precision":2,"thousands":true}`), Sort: 3},
			{ID: "fnf_date", Name: "日期", Type: "date", Options: json.RawMessage(`{}`), Sort: 4},
			{ID: "fnf_note", Name: "备注", Type: "longtext", Options: json.RawMessage(`{}`), Sort: 5},
		},
		Views: []View{
			{ID: "fnv_grid", Name: "明细账单", Type: "grid", Config: json.RawMessage(`{}`), Sort: 1},
			{ID: "fnv_form", Name: "快速记账单", Type: "form", Config: json.RawMessage(`{"form":{` +
				`"title":"快速记账单","description":"随时记录每一笔日常收支明细","submit_text":"记一笔","thank_you_text":"已记入账本！","allow_resubmit":true,` +
				`"fields":[` +
				`{"field_id":"fnf_item","visible":true,"required":true,"label":"消费/收入事项"},` +
				`{"field_id":"fnf_cat","visible":true,"required":true,"label":"收支分类"},` +
				`{"field_id":"fnf_amt","visible":true,"required":true,"label":"金额（元）"},` +
				`{"field_id":"fnf_date","visible":true,"required":true,"label":"发生日期"},` +
				`{"field_id":"fnf_note","visible":true,"required":false,"label":"补充备注"}` +
				`]}}`), Sort: 2},
			{ID: "fnv_chart", Name: "收支统计图表", Type: "chart", Config: json.RawMessage(`{"charts":[` +
				`{"id":"fnc_kpi","kind":"kpi","title":"账单总额","subtitle":"累计发生金额汇总","agg":"sum","field":"fnf_amt","value_field":"fnf_amt","metric_field":"fnf_amt","span":6},` +
				`{"id":"fnc_donut","kind":"donut","title":"分类金额占比","agg":"sum","field":"fnf_cat","group_field":"fnf_cat","category_field":"fnf_cat","x_field":"fnf_cat","value_field":"fnf_amt","y_field":"fnf_amt","metric_field":"fnf_amt","span":6},` +
				`{"id":"fnc_bar","kind":"bar","title":"各分类金额对比","agg":"sum","field":"fnf_cat","group_field":"fnf_cat","category_field":"fnf_cat","x_field":"fnf_cat","value_field":"fnf_amt","y_field":"fnf_amt","metric_field":"fnf_amt","span":12}` +
				`]}`), Sort: 3},
		},
		SampleRecords: []Record{
			{ID: "fnr_0001", Seq: 1, Sort: 1, Data: json.RawMessage(`{"fnf_item":"团队午餐与咖啡","fnf_cat":"fnc_food","fnf_amt":128.5,"fnf_date":"2026-12-24","fnf_note":"周会聚餐"}`)},
			{ID: "fnr_0002", Seq: 2, Sort: 2, Data: json.RawMessage(`{"fnf_item":"云服务器续费","fnf_cat":"fnc_tech","fnf_amt":399,"fnf_date":"2026-12-25","fnf_note":"自托管知识库节点"}`)},
		},
	}

	seeds := []seedDef{
		{
			id:    "tpl_builtin_meeting",
			kind:  "doc",
			title: "会议纪要",
			desc:  "包含参会人、会议目标、核心决议与可追踪待办项的标准纪要模板",
			icon:  "lucide:users",
			sort:  1,
			payload: docTemplatePayload{
				Icon: "lucide:users",
				Tags: []string{"会议纪要"},
				Markdown: strings.Join([]string{
					"> **时间**：{{date}}（{{weekday}}）{{time}}  ",
					"> **参会人**：@  ",
					"> **主持人 / 记录人**：@",
					"",
					"## 一、会议背景与目标",
					"",
					"- ",
					"",
					"## 二、讨论要点与核心结论",
					"",
					"1. **议题一**：",
					"   - 结论：",
					"2. **议题二**：",
					"   - 结论：",
					"",
					"## 三、行动项（Action Items）",
					"",
					"- [ ] 待办事项 1（负责人：@ ，截止日期：{{date}}）",
					"- [ ] 待办事项 2（负责人：@ ，截止日期：）",
					"",
				}, "\n"),
			},
		},
		{
			id:    "tpl_builtin_rfc",
			kind:  "doc",
			title: "技术设计方案 (RFC)",
			desc:  "涵盖背景痛点、目标边界、Mermaid 系统架构图、数据模型与上线计划的工程方案模板",
			icon:  "lucide:cpu",
			sort:  2,
			payload: docTemplatePayload{
				Icon:       "lucide:cpu",
				Tags:       []string{"RFC", "架构设计"},
				Properties: map[string]any{"status": "Draft"},
				Markdown: strings.Join([]string{
					"> [!NOTE]",
					"> **文档状态**：草案（Draft） · **创建日期**：{{date}} · **作者**：",
					"",
					"## 1. 背景与问题定义",
					"",
					"阐述当前系统面临的核心痛点、业务上下文以及为什么现在需要解决该问题。",
					"",
					"## 2. 目标与非目标（Goals & Non-Goals）",
					"",
					"- **核心目标**：",
					"  - ",
					"- **明确非目标**：",
					"  - ",
					"",
					"## 3. 总体架构设计",
					"",
					"```mermaid",
					"flowchart LR",
					"  Client[\"客户端 / 浏览器\"] --> API[\"Go 服务网关\"]",
					"  API --> WAL[(\"SQLite WAL 双连接池\")]",
					"  API --> FTS[\"FTS5 全文检索引擎\"]",
					"```",
					"",
					"## 4. 数据模型与接口契约",
					"",
					"| 字段 / 接口 | 类型 | 说明 |",
					"| --- | --- | --- |",
					"| `id` | `string` | 唯一主键 |",
					"",
					"## 5. 验证、灰度与回滚方案",
					"",
					"- [ ] 单元测试与边界压测通过",
					"- [ ] 数据备份与一键回滚预案验证",
					"",
				}, "\n"),
			},
		},
		{
			id:    "tpl_builtin_weekly",
			kind:  "doc",
			title: "周报与复盘",
			desc:  "聚焦核心产出、关键指标变化、阻塞风险与下周优先级计划的周期复盘模板",
			icon:  "lucide:calendar-check",
			sort:  3,
			payload: docTemplatePayload{
				Icon: "lucide:calendar-check",
				Tags: []string{"周报", "复盘"},
				Markdown: strings.Join([]string{
					"## 本周核心产出（{{date}}）",
					"",
					"- **重点交付 1**：",
					"- **重点交付 2**：",
					"",
					"## 关键数据与指标",
					"",
					"| 指标项 | 上周 | 本周 | 变化趋势 |",
					"| --- | --- | --- | --- |",
					"| 核心指标 A | - | - | - |",
					"",
					"## 风险、阻塞与思考复盘",
					"",
					"> [!WARNING]",
					"> 记录当前遇到的跨团队依赖或技术风险，以及需要协调的资源。",
					"",
					"- **做得好的（Keep）**：",
					"- **待改进的（Improve）**：",
					"",
					"## 下周优先级计划",
					"",
					"- [ ] P0：",
					"- [ ] P1：",
					"",
				}, "\n"),
			},
		},
		{
			id:    "tpl_builtin_reading",
			kind:  "doc",
			title: "读书与论文笔记",
			desc:  "提炼核心论点、原文金句摘录、底层思维模型与可落地行动启示的深度阅读模板",
			icon:  "lucide:book-open",
			sort:  4,
			payload: docTemplatePayload{
				Icon:       "lucide:book-open",
				Tags:       []string{"阅读笔记"},
				Properties: map[string]any{"author": "", "rating": "★★★★★"},
				Markdown: strings.Join([]string{
					"## 一句话核心主旨",
					"",
					"用自己的话概括本书 / 论文试图回答的核心问题与最终结论。",
					"",
					"## 关键摘录与批注",
					"",
					"> [!NOTE]",
					"> 「在此记录触动你的原文段落……」",
					"",
					"- **我的思考**：",
					"",
					"## 核心思维模型与论证脉络",
					"",
					"1. ",
					"2. ",
					"",
					"## 可落地的行动清单",
					"",
					"- [ ] 将某个观点应用到当前工作 / 生活中的具体行动：",
					"",
				}, "\n"),
			},
		},
		{
			id:      "tpl_builtin_project",
			kind:    "table",
			title:   "项目排期与任务管理",
			desc:    "预置任务表格、状态看板、排期甘特图、剩余天数自动公式与项目仪表盘图表",
			icon:    "lucide:kanban",
			sort:    5,
			payload: projTablePayload,
		},
		{
			id:      "tpl_builtin_finance",
			kind:    "table",
			title:   "个人收支与预算台账",
			desc:    "预置账单明细表、一键公开收集的快速记账表单与分类收支统计仪表盘",
			icon:    "lucide:wallet",
			sort:    6,
			payload: finTablePayload,
		},
		{
			id:    "tpl_builtin_record_exec",
			kind:  "record_doc",
			title: "任务执行方案与复盘",
			desc:  "多维表格记录专属正文模板：结构化记录验收标准、分步执行日志与复盘总结",
			icon:  "lucide:file-check",
			sort:  7,
			payload: docTemplatePayload{
				Icon:     "lucide:file-check",
				Markdown: "## 目标与验收标准\n\n- [ ] \n\n## 执行记录 ({{date}})\n\n- \n\n## 复盘与沉淀\n\n- \n",
			},
		},
	}

	ts := now()
	err := s.withTx(func(tx *sql.Tx) error {
		for _, sd := range seeds {
			rawPayload, err := json.Marshal(sd.payload)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT INTO templates(id, repo_id, name, description, icon, kind, builtin, content, properties, sort, created_at, updated_at)
VALUES(?, NULL, ?, ?, ?, ?, 1, ?, '{}', ?, ?, ?)
ON CONFLICT(id) DO NOTHING`,
				sd.id, sd.title, sd.desc, sd.icon, sd.kind, string(rawPayload), sd.sort, ts, ts); err != nil {
				return err
			}
		}
		_, err := tx.Exec(`INSERT INTO settings(key, value) VALUES('builtin_templates_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`)
		return err
	})
	return err
}

func decodeTemplatePayload(kind, rawContent string) any {
	switch kind {
	case "table":
		var p tableTemplatePayload
		if json.Unmarshal([]byte(rawContent), &p) == nil {
			if p.Fields == nil {
				p.Fields = []Field{}
			}
			if p.Views == nil {
				p.Views = []View{}
			}
			return p
		}
		return tableTemplatePayload{Fields: []Field{}, Views: []View{}}
	default:
		var p docTemplatePayload
		if json.Unmarshal([]byte(rawContent), &p) == nil {
			return p
		}
		// Fallback if content was stored as raw markdown text
		return docTemplatePayload{Markdown: rawContent}
	}
}

func loadDocTemplatePayloadQ(q querier, tplID string) (*docTemplatePayload, bool) {
	if strings.TrimSpace(tplID) == "" {
		return nil, false
	}
	var kind, rawContent string
	err := q.QueryRow(`SELECT kind, content FROM templates WHERE id = ?`, tplID).Scan(&kind, &rawContent)
	if err != nil || (kind != "doc" && kind != "record_doc") {
		return nil, false
	}
	var p docTemplatePayload
	if json.Unmarshal([]byte(rawContent), &p) != nil {
		p.Markdown = rawContent
	}
	return &p, true
}

func scanTemplateRow(row rowScanner, withPayload bool) (*Template, error) {
	var (
		t          Template
		builtinInt int
		rawContent string
	)
	if err := row.Scan(&t.ID, &t.RepoID, &t.Kind, &t.Title, &t.Description, &t.Icon, &builtinInt, &t.Sort, &rawContent, &t.CreatedAt, &t.UpdatedAt); err != nil {
		return nil, err
	}
	t.Builtin = builtinInt == 1
	if withPayload {
		t.Payload = decodeTemplatePayload(t.Kind, rawContent)
	}
	return &t, nil
}

const templateSelectCols = `SELECT id, repo_id, kind, name, description, icon, builtin, sort, content, created_at, updated_at FROM templates`

func (s *Server) canUserReadTemplateKind(q querier, tplID, userID string) (string, bool) {
	if strings.TrimSpace(tplID) == "" {
		return "", false
	}
	var (
		kind       string
		builtinInt int
		repoID     sql.NullString
		ownerID    sql.NullString
	)
	err := q.QueryRow(`SELECT kind, builtin, repo_id, owner_id FROM templates WHERE id = ?`, tplID).
		Scan(&kind, &builtinInt, &repoID, &ownerID)
	if err != nil {
		return "", false
	}
	if builtinInt == 1 {
		return kind, true
	}
	if repoID.Valid && repoID.String != "" {
		return kind, s.repoRoleAlive(q, repoID.String, userID).CanRead()
	}
	if ownerID.Valid && ownerID.String != "" {
		return kind, ownerID.String == userID
	}
	return "", false
}

func (s *Server) requireTemplateEdit(q querier, tplID, userID, builtinErrMsg string) error {
	var (
		builtinInt int
		repoID     sql.NullString
		ownerID    sql.NullString
	)
	err := q.QueryRow(`SELECT builtin, repo_id, owner_id FROM templates WHERE id = ?`, tplID).
		Scan(&builtinInt, &repoID, &ownerID)
	if errors.Is(err, sql.ErrNoRows) {
		return errStatus(http.StatusNotFound, "模板不存在")
	} else if err != nil {
		return err
	}
	if builtinInt == 1 {
		return errStatus(http.StatusBadRequest, builtinErrMsg)
	}
	if repoID.Valid && repoID.String != "" {
		_, rerr := s.requireRepoEdit(q, repoID.String, userID, "模板不存在")
		return rerr
	}
	if ownerID.Valid && ownerID.String == userID {
		return nil
	}
	return errStatus(http.StatusNotFound, "模板不存在")
}

// GET /api/templates?kind=&repo_id=
func (s *Server) listTemplates(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	kind := strings.TrimSpace(r.URL.Query().Get("kind"))
	repoID := strings.TrimSpace(r.URL.Query().Get("repo_id"))

	where := ` WHERE 1=1`
	var args []any
	if kind != "" {
		if !validTemplateKinds[kind] {
			writeJSON(w, http.StatusOK, []*Template{})
			return
		}
		where += ` AND kind = ?`
		args = append(args, kind)
	}
	if repoID != "" {
		where += ` AND (builtin = 1 OR (repo_id IS NULL AND owner_id = ?) OR (repo_id = ? AND EXISTS(SELECT 1 FROM repos rp WHERE rp.id = templates.repo_id AND rp.deleted_at IS NULL AND ` + repoReadableSQL("rp") + `)))`
		args = append(args, cur.ID, repoID, cur.ID, cur.ID)
	} else {
		where += ` AND (builtin = 1 OR (repo_id IS NULL AND owner_id = ?) OR (repo_id IS NOT NULL AND EXISTS(SELECT 1 FROM repos rp WHERE rp.id = templates.repo_id AND rp.deleted_at IS NULL AND ` + repoReadableSQL("rp") + `)))`
		args = append(args, cur.ID, cur.ID, cur.ID)
	}

	rows, err := s.roDB().Query(templateSelectCols+where+` ORDER BY builtin DESC, sort ASC, updated_at DESC`, args...)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()

	out := []*Template{}
	for rows.Next() {
		t, err := scanTemplateRow(rows, false)
		if err != nil {
			serverError(w, r, err)
			return
		}
		out = append(out, t)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// GET /api/templates/{id}
func (s *Server) getTemplate(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	if _, ok := s.canUserReadTemplateKind(s.roDB(), id, cur.ID); !ok {
		httpError(w, http.StatusNotFound, "模板不存在")
		return
	}
	t, err := scanTemplateRow(s.roDB().QueryRow(templateSelectCols+` WHERE id = ?`, id), true)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "模板不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, t)
}

// POST /api/templates
func (s *Server) createTemplate(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	var in struct {
		FromNodeID  string          `json:"from_node_id"`
		RepoID      *string         `json:"repo_id"`
		Kind        string          `json:"kind"`
		Title       string          `json:"title"`
		Name        string          `json:"name"`
		Description string          `json:"description"`
		Icon        string          `json:"icon"`
		Payload     json.RawMessage `json:"payload"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if in.RepoID != nil && strings.TrimSpace(*in.RepoID) == "" {
		in.RepoID = nil
	}
	if in.RepoID != nil {
		rid := strings.TrimSpace(*in.RepoID)
		in.RepoID = &rid
		if _, err := s.requireRepoEdit(s.roDB(), rid, cur.ID, "知识库不存在"); err != nil {
			writeError(w, err, r)
			return
		}
	}

	title := strings.TrimSpace(cmp.Or(in.Title, in.Name))
	kind := strings.TrimSpace(in.Kind)
	icon := strings.TrimSpace(in.Icon)
	var contentJSON string

	if fromID := strings.TrimSpace(in.FromNodeID); fromID != "" {
		n, err := s.loadNode(s.roDB(), fromID)
		if err != nil || !s.nodeRoleAlive(s.roDB(), n.ID, cur.ID).CanRead() {
			httpError(w, http.StatusNotFound, "源节点不存在")
			return
		}
		switch n.Type {
		case "doc", "record_doc":
			d, err := s.loadDoc(fromID)
			if err != nil {
				httpError(w, http.StatusNotFound, "源文档不存在")
				return
			}
			if kind == "" {
				kind = n.Type
			}
			if kind != "doc" && kind != "record_doc" {
				httpError(w, http.StatusBadRequest, "文档只能保存为 doc 或 record_doc 模板")
				return
			}
			if title == "" {
				title = nonEmpty(d.Title, "未命名文档模板")
			}
			if icon == "" {
				icon = nonEmpty(d.Icon, "lucide:file-text")
			}
			p := docTemplatePayload{
				Markdown:   d.Markdown,
				Icon:       d.Icon,
				Tags:       d.Tags,
				Properties: d.Properties,
			}
			b, _ := json.Marshal(p)
			contentJSON = string(b)

		case "table":
			tbl, err := s.loadTableData(s.roDB(), fromID)
			if err != nil {
				httpError(w, http.StatusNotFound, "源多维表格不存在")
				return
			}
			if kind == "" {
				kind = "table"
			}
			if kind != "table" {
				httpError(w, http.StatusBadRequest, "多维表格只能保存为 table 模板")
				return
			}
			if title == "" {
				title = nonEmpty(tbl.Title, "未命名表格模板")
			}
			if icon == "" {
				icon = nonEmpty(tbl.Icon, "lucide:table")
			}
			// Clean external two-way link pair bindings so instantiating this template won't mutate another table
			cleanFields := make([]Field, len(tbl.Fields))
			for i, f := range tbl.Fields {
				cleanFields[i] = f
				if f.Type == "link" {
					cleanFields[i].Options = json.RawMessage(setOptKeys(f.Options, map[string]any{"pair": nil, "pairName": nil}))
				}
			}
			maxSamples := min(20, len(tbl.Records))
			samples := make([]Record, maxSamples)
			for i := 0; i < maxSamples; i++ {
				samples[i] = tbl.Records[i]
				samples[i].DocID = ""
			}
			p := tableTemplatePayload{
				Icon:          tbl.Icon,
				Fields:        cleanFields,
				Views:         tbl.Views,
				SampleRecords: samples,
			}
			b, _ := json.Marshal(p)
			contentJSON = string(b)

		default:
			httpError(w, http.StatusBadRequest, "不支持的源节点类型")
			return
		}
	} else {
		if kind == "" {
			kind = "doc"
		}
		if !validTemplateKinds[kind] {
			httpError(w, http.StatusBadRequest, "不支持的模板类型")
			return
		}
		if title == "" {
			httpError(w, http.StatusBadRequest, "请填写模板标题")
			return
		}
		if len(in.Payload) == 0 || string(in.Payload) == "null" {
			if kind == "table" {
				b, _ := json.Marshal(tableTemplatePayload{Fields: []Field{}, Views: []View{}})
				contentJSON = string(b)
			} else {
				b, _ := json.Marshal(docTemplatePayload{})
				contentJSON = string(b)
			}
		} else {
			if kind == "table" {
				var p tableTemplatePayload
				if json.Unmarshal(in.Payload, &p) != nil {
					httpError(w, http.StatusBadRequest, "表格模板 payload 格式错误")
					return
				}
				b, _ := json.Marshal(p)
				contentJSON = string(b)
			} else {
				var p docTemplatePayload
				if json.Unmarshal(in.Payload, &p) != nil {
					httpError(w, http.StatusBadRequest, "文档模板 payload 格式错误")
					return
				}
				b, _ := json.Marshal(p)
				contentJSON = string(b)
			}
		}
	}

	id := newID()
	ts := now()
	var sortVal float64
	_ = s.roDB().QueryRow(`SELECT COALESCE(MAX(sort), 0) + 1 FROM templates WHERE builtin = 0`).Scan(&sortVal)
	if _, err := s.db.Exec(`INSERT INTO templates(id, repo_id, owner_id, name, description, icon, kind, builtin, content, properties, sort, created_at, updated_at)
VALUES(?, ?, ?, ?, ?, ?, ?, 0, ?, '{}', ?, ?, ?)`,
		id, in.RepoID, cur.ID, title, strings.TrimSpace(in.Description), icon, kind, contentJSON, sortVal, ts, ts); err != nil {
		serverError(w, r, err)
		return
	}

	created, err := scanTemplateRow(s.roDB().QueryRow(templateSelectCols+` WHERE id = ?`, id), true)
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, created)
}

// PATCH /api/templates/{id}
func (s *Server) updateTemplate(w http.ResponseWriter, r *http.Request) {
	curUser := s.currentUser(r)
	id := r.PathValue("id")
	if err := s.requireTemplateEdit(s.roDB(), id, curUser.ID, "系统内置模板不可修改"); err != nil {
		writeError(w, err, r)
		return
	}
	cur, err := scanTemplateRow(s.roDB().QueryRow(templateSelectCols+` WHERE id = ?`, id), true)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "模板不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}

	var in struct {
		Title       *string         `json:"title"`
		Name        *string         `json:"name"`
		Description *string         `json:"description"`
		Icon        *string         `json:"icon"`
		Payload     json.RawMessage `json:"payload"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}

	title := cur.Title
	if in.Title != nil && strings.TrimSpace(*in.Title) != "" {
		title = strings.TrimSpace(*in.Title)
	} else if in.Name != nil && strings.TrimSpace(*in.Name) != "" {
		title = strings.TrimSpace(*in.Name)
	}
	desc := cur.Description
	if in.Description != nil {
		desc = strings.TrimSpace(*in.Description)
	}
	icon := cur.Icon
	if in.Icon != nil {
		icon = strings.TrimSpace(*in.Icon)
	}

	var contentBytes []byte
	if len(in.Payload) > 0 && string(in.Payload) != "null" {
		if cur.Kind == "table" {
			var p tableTemplatePayload
			if json.Unmarshal(in.Payload, &p) != nil {
				httpError(w, http.StatusBadRequest, "表格模板 payload 格式错误")
				return
			}
			contentBytes, _ = json.Marshal(p)
		} else {
			var p docTemplatePayload
			if json.Unmarshal(in.Payload, &p) != nil {
				httpError(w, http.StatusBadRequest, "文档模板 payload 格式错误")
				return
			}
			contentBytes, _ = json.Marshal(p)
		}
	} else {
		contentBytes, _ = json.Marshal(cur.Payload)
	}

	ts := now()
	if _, err := s.db.Exec(`UPDATE templates SET name = ?, description = ?, icon = ?, content = ?, updated_at = ? WHERE id = ?`,
		title, desc, icon, string(contentBytes), ts, id); err != nil {
		serverError(w, r, err)
		return
	}
	updated, err := scanTemplateRow(s.roDB().QueryRow(templateSelectCols+` WHERE id = ?`, id), true)
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

// DELETE /api/templates/{id}
func (s *Server) deleteTemplate(w http.ResponseWriter, r *http.Request) {
	curUser := s.currentUser(r)
	id := r.PathValue("id")
	if err := s.requireTemplateEdit(s.roDB(), id, curUser.ID, "系统内置模板不能删除"); err != nil {
		writeError(w, err, r)
		return
	}
	err := s.withTx(func(tx *sql.Tx) error {
		if _, err := tx.Exec(`UPDATE nodes SET default_template_id = NULL WHERE default_template_id = ?`, id); err != nil {
			return err
		}
		_, err := tx.Exec(`DELETE FROM templates WHERE id = ? AND builtin = 0`, id)
		return err
	})
	if err != nil {
		serverError(w, r, err)
		return
	}
	ok(w)
}

// POST /api/templates/{id}/apply
func (s *Server) applyTemplate(w http.ResponseWriter, r *http.Request) {
	curUser := s.currentUser(r)
	tplID := r.PathValue("id")
	if _, ok := s.canUserReadTemplateKind(s.roDB(), tplID, curUser.ID); !ok {
		httpError(w, http.StatusNotFound, "模板不存在")
		return
	}
	tpl, err := scanTemplateRow(s.roDB().QueryRow(templateSelectCols+` WHERE id = ?`, tplID), true)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "模板不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}

	var in struct {
		RepoID      string  `json:"repo_id"`
		ParentID    *string `json:"parent_id"`
		TargetDocID string  `json:"target_doc_id"`
		Title       string  `json:"title"`
	}
	if r.ContentLength != 0 {
		if err := readJSON(r, &in); err != nil {
			httpError(w, http.StatusBadRequest, "请求格式错误")
			return
		}
	}
	if in.ParentID != nil && strings.TrimSpace(*in.ParentID) == "" {
		in.ParentID = nil
	}
	cid := s.clientID(r, "")

	// Case A: Apply doc or record_doc template directly onto an existing target_doc_id
	if targetDocID := strings.TrimSpace(in.TargetDocID); targetDocID != "" {
		if tpl.Kind != "doc" && tpl.Kind != "record_doc" {
			httpError(w, http.StatusBadRequest, "多维表格模板不能应用到现有文档")
			return
		}
		payload, _ := tpl.Payload.(docTemplatePayload)
		var (
			nodeOut    *Node
			newRev     int64
			updatedAt  int64
			treeChange bool
		)
		err := s.withTx(func(tx *sql.Tx) error {
			var rawProps string
			var n Node
			if err := tx.QueryRow(`SELECT id, repo_id, parent_id, type, title, icon, properties, sort, created_at, updated_at
FROM nodes WHERE id = ? AND deleted_at IS NULL`, targetDocID).
				Scan(&n.ID, &n.RepoID, &n.ParentID, &n.Type, &n.Title, &n.Icon, &rawProps, &n.Sort, &n.CreatedAt, &n.UpdatedAt); err != nil || !isDocLikeType(n.Type) {
				return errStatus(http.StatusNotFound, "目标文档不存在")
			}
			if _, err := s.requireNodeEdit(tx, n.ID, curUser.ID, "目标文档不存在"); err != nil {
				return err
			}

			var curMD string
			var curRev, curUpdated int64
			if err := tx.QueryRow(`SELECT markdown, rev, updated_at FROM doc_contents WHERE node_id = ?`, targetDocID).
				Scan(&curMD, &curRev, &curUpdated); err != nil {
				return err
			}

			if strings.TrimSpace(in.Title) != "" {
				newTitle := expandTemplateVars(strings.TrimSpace(in.Title), strings.TrimSpace(in.Title))
				if newTitle != n.Title {
					if err := renameLinks(tx, targetDocID, n.Type, n.Title, newTitle); err != nil {
						return err
					}
					n.Title = newTitle
					if n.Type == "doc" {
						treeChange = true
					}
				}
			}
			docTitle := nonEmpty(n.Title, tpl.Title)
			expandedMD := expandTemplateVars(payload.Markdown, docTitle)

			finalIcon := n.Icon
			if finalIcon == "" {
				finalIcon = cmp.Or(payload.Icon, tpl.Icon)
				if finalIcon != "" && n.Type == "doc" {
					treeChange = true
				}
			}
			n.Icon = finalIcon

			curProps := parseNodeProperties(rawProps)
			if len(curProps) == 0 && len(payload.Properties) > 0 {
				curProps = payload.Properties
			}
			propsBytes, _ := json.Marshal(curProps)

			existingTags, err := loadNodeTags(tx, targetDocID)
			if err != nil {
				return err
			}
			if len(existingTags) == 0 && len(payload.Tags) > 0 {
				normTags, _ := normalizeNodeTags(payload.Tags)
				if err := replaceNodeTagsTx(tx, targetDocID, normTags); err != nil {
					return err
				}
				existingTags = normTags
			}
			n.Tags = existingTags

			updatedAt = now()
			if updatedAt <= curUpdated {
				updatedAt = curUpdated + 1
			}
			newRev = curRev + 1
			n.UpdatedAt = updatedAt

			if _, err := tx.Exec(`UPDATE nodes SET title = ?, icon = ?, properties = ?, rev = rev + 1, updated_at = ? WHERE id = ?`,
				n.Title, finalIcon, string(propsBytes), updatedAt, targetDocID); err != nil {
				return err
			}
			if _, err := tx.Exec(`UPDATE doc_contents SET markdown = ?, rev = ?, updated_at = ? WHERE node_id = ?`,
				expandedMD, newRev, updatedAt, targetDocID); err != nil {
				return err
			}
			if err := indexDoc(tx, targetDocID, n.Title, expandedMD, updatedAt); err != nil {
				return err
			}
			if err := addVersion(tx, targetDocID, n.Title, expandedMD, updatedAt); err != nil {
				return err
			}
			nodeOut = &n
			return touchRepo(tx, n.RepoID, updatedAt)
		})
		if err != nil {
			writeError(w, err, r)
			return
		}
		docOut, err := s.loadDoc(targetDocID)
		if err != nil {
			serverError(w, r, err)
			return
		}
		s.emitDocUpdated(targetDocID, nodeOut.RepoID, nodeOut.Title, updatedAt, newRev, cid)
		if treeChange {
			s.emitTreeChanged(nodeOut.RepoID, cid)
		}
		writeJSON(w, http.StatusOK, map[string]any{"node": nodeOut, "doc": docOut})
		return
	}

	// Case B: Create a brand-new doc or table node in repo_id / parent_id
	repoID := strings.TrimSpace(in.RepoID)
	if repoID == "" {
		httpError(w, http.StatusBadRequest, "请指定目标知识库 repo_id")
		return
	}
	if in.ParentID != nil && strings.TrimSpace(*in.ParentID) == "" {
		in.ParentID = nil
	}
	if err := s.requireCreateNode(s.roDB(), repoID, in.ParentID, curUser.ID, "知识库不存在"); err != nil {
		writeError(w, err, r)
		return
	}

	rawTitle := strings.TrimSpace(in.Title)
	if rawTitle == "" {
		rawTitle = tpl.Title
	}
	finalTitle := expandTemplateVars(rawTitle, rawTitle)
	ts := now()

	switch tpl.Kind {
	case "doc", "record_doc":
		payload, _ := tpl.Payload.(docTemplatePayload)
		expandedMD := expandTemplateVars(payload.Markdown, finalTitle)
		icon := cmp.Or(payload.Icon, tpl.Icon)
		tags, _ := normalizeNodeTags(payload.Tags)
		propsJSON := "{}"
		if len(payload.Properties) > 0 {
			if b, merr := json.Marshal(payload.Properties); merr == nil {
				propsJSON = string(b)
			}
		}
		n := Node{
			ID:        newID(),
			RepoID:    repoID,
			ParentID:  in.ParentID,
			Type:      "doc",
			Title:     finalTitle,
			Icon:      icon,
			Tags:      tags,
			CreatedAt: ts,
			UpdatedAt: ts,
		}
		err := s.withTx(func(tx *sql.Tx) error {
			if in.ParentID != nil {
				p, err := s.loadNode(tx, *in.ParentID)
				if err != nil || p.RepoID != repoID || !nodeTypes[p.Type] {
					return errStatus(http.StatusBadRequest, "父节点不存在")
				}
			}
			if err := tx.QueryRow(`SELECT COALESCE(MAX(sort), 0) + 1 FROM nodes WHERE repo_id = ? AND parent_id IS ?`, repoID, in.ParentID).Scan(&n.Sort); err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT INTO nodes(id, repo_id, parent_id, type, title, icon, properties, sort, created_at, updated_at)
VALUES(?,?,?,?,?,?,?,?,?,?)`,
				n.ID, n.RepoID, n.ParentID, n.Type, n.Title, n.Icon, propsJSON, n.Sort, n.CreatedAt, n.UpdatedAt); err != nil {
				return err
			}
			if len(tags) > 0 {
				if err := replaceNodeTagsTx(tx, n.ID, tags); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(`INSERT INTO doc_contents(node_id, markdown, rev, updated_at) VALUES(?,?,1,?)`, n.ID, expandedMD, ts); err != nil {
				return err
			}
			if err := indexDoc(tx, n.ID, n.Title, expandedMD, ts); err != nil {
				return err
			}
			if expandedMD != "" {
				if err := addVersion(tx, n.ID, n.Title, expandedMD, ts); err != nil {
					return err
				}
			}
			return touchRepo(tx, repoID, ts)
		})
		if err != nil {
			writeError(w, err, r)
			return
		}
		s.emitTreeChanged(repoID, cid)
		writeJSON(w, http.StatusCreated, map[string]any{"node": n})

	case "table":
		payload, _ := tpl.Payload.(tableTemplatePayload)
		newTableID := newID()
		icon := cmp.Or(payload.Icon, tpl.Icon)

		// Build ID remapping maps for all fields, choices (preserving choice IDs or remapping cleanly), views, and records
		fieldIDMap := map[string]string{}
		allIDMap := map[string]string{}
		for _, f := range payload.Fields {
			nf := newID()
			fieldIDMap[f.ID] = nf
			allIDMap[f.ID] = nf
		}
		for _, v := range payload.Views {
			nv := newID()
			allIDMap[v.ID] = nv
		}
		for _, rec := range payload.SampleRecords {
			nr := newID()
			allIDMap[rec.ID] = nr
		}

		n := Node{
			ID:        newTableID,
			RepoID:    repoID,
			ParentID:  in.ParentID,
			Type:      "table",
			Title:     finalTitle,
			Icon:      icon,
			CreatedAt: ts,
			UpdatedAt: ts,
		}

		err := s.withTx(func(tx *sql.Tx) error {
			if in.ParentID != nil {
				p, err := s.loadNode(tx, *in.ParentID)
				if err != nil || p.RepoID != repoID || !nodeTypes[p.Type] {
					return errStatus(http.StatusBadRequest, "父节点不存在")
				}
			}
			if err := tx.QueryRow(`SELECT COALESCE(MAX(sort), 0) + 1 FROM nodes WHERE repo_id = ? AND parent_id IS ?`, repoID, in.ParentID).Scan(&n.Sort); err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT INTO nodes(id, repo_id, parent_id, type, title, icon, sort, created_at, updated_at)
VALUES(?,?,?,?,?,?,?,?,?)`,
				n.ID, n.RepoID, n.ParentID, n.Type, n.Title, n.Icon, n.Sort, n.CreatedAt, n.UpdatedAt); err != nil {
				return err
			}

			if len(payload.Fields) == 0 {
				if err := initTable(tx, n.ID, ts); err != nil {
					return err
				}
			} else {
				stmtField, err := tx.Prepare(`INSERT INTO bt_fields(id, table_node_id, name, type, options, sort) VALUES(?,?,?,?,?,?)`)
				if err != nil {
					return err
				}
				defer stmtField.Close()
				for idx, f := range payload.Fields {
					var optVal any
					optJSON := `{}`
					if json.Unmarshal(f.Options, &optVal) == nil && optVal != nil {
						optVal = remapArbitraryJSONValue(optVal, allIDMap, fieldIDMap)
						if b, merr := json.Marshal(optVal); merr == nil {
							optJSON = string(b)
						}
					}
					fSort := f.Sort
					if fSort == 0 {
						fSort = float64(idx + 1)
					}
					if _, err := stmtField.Exec(fieldIDMap[f.ID], n.ID, f.Name, f.Type, optJSON, fSort); err != nil {
						return err
					}
				}
				stmtView, err := tx.Prepare(`INSERT INTO bt_views(id, table_node_id, name, type, config, sort) VALUES(?,?,?,?,?,?)`)
				if err != nil {
					return err
				}
				defer stmtView.Close()
				if len(payload.Views) == 0 {
					if _, err := stmtView.Exec(newID(), n.ID, "表格视图", "grid", `{}`, 1); err != nil {
						return err
					}
				} else {
					for idx, v := range payload.Views {
						vType := v.Type
						if !viewTypes[vType] {
							vType = "grid"
						}
						cfgJSON := `{}`
						var cfgVal any
						if json.Unmarshal(v.Config, &cfgVal) == nil && cfgVal != nil {
							cfgVal = remapArbitraryJSONValue(cfgVal, allIDMap, fieldIDMap)
							if b, merr := json.Marshal(cfgVal); merr == nil {
								cfgJSON = string(b)
							}
						}
						vSort := v.Sort
						if vSort == 0 {
							vSort = float64(idx + 1)
						}
						if _, err := stmtView.Exec(allIDMap[v.ID], n.ID, v.Name, vType, cfgJSON, vSort); err != nil {
							return err
						}
					}
				}
				if len(payload.SampleRecords) > 0 {
					stmtRec, err := tx.Prepare(`INSERT INTO bt_records(id, table_node_id, seq, data, sort, created_at, updated_at) VALUES(?,?,?,?,?,?,?)`)
					if err != nil {
						return err
					}
					defer stmtRec.Close()
					for idx, rec := range payload.SampleRecords {
						var rawMap map[string]any
						newData := map[string]any{}
						if json.Unmarshal(rec.Data, &rawMap) == nil {
							for oldFID, val := range rawMap {
								if newFID, ok := fieldIDMap[oldFID]; ok {
									newData[newFID] = remapArbitraryJSONValue(val, allIDMap, fieldIDMap)
								}
							}
						}
						dataBytes, _ := json.Marshal(newData)
						seq := rec.Seq
						if seq <= 0 {
							seq = int64(idx + 1)
						}
						rSort := rec.Sort
						if rSort == 0 {
							rSort = float64(idx + 1)
						}
						if _, err := stmtRec.Exec(allIDMap[rec.ID], n.ID, seq, string(dataBytes), rSort, ts, ts); err != nil {
							return err
						}
					}
				}
			}

			if err := upsertDocFTS(tx, n.ID, tokenizeForFTS(n.Title), ""); err != nil {
				return err
			}
			if err := indexTableRecords(tx, n.ID); err != nil {
				return err
			}
			return touchRepo(tx, repoID, ts)
		})
		if err != nil {
			writeError(w, err, r)
			return
		}
		s.emitTreeChanged(repoID, cid)
		writeJSON(w, http.StatusCreated, map[string]any{"node": n})
	}
}
