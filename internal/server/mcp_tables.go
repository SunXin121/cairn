package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"unicode"
)

func mcpTableToolCatalog() []mcpToolDef {
	ro := map[string]any{"readOnlyHint": true, "destructiveHint": false}
	rw := map[string]any{"readOnlyHint": false, "destructiveHint": false}
	tr := map[string]any{"readOnlyHint": false, "destructiveHint": true}

	return []mcpToolDef{
		{
			Name:        "query_table_records",
			Description: "按公式过滤条件（where_expr）、排序规则与字段投影查询多维表格记录，自动返回可读字段名键值与公式/查找引用/汇总计算结果。",
			Scope:       ScopeMCPRead,
			Annotations: ro,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"table_id":   map[string]any{"type": "string", "description": "多维表格 ID"},
					"where_expr": map[string]any{"type": "string", "description": "可选：公式过滤表达式，如 {状态} = \"进行中\" AND {工时} > 8"},
					"sorts": map[string]any{
						"type": "array",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"field": map[string]any{"type": "string", "description": "排序字段名、字段 ID 或公式表达式"},
								"desc":  map[string]any{"type": "boolean", "description": "是否降序"},
							},
							"required": []string{"field"},
						},
					},
					"fields": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "可选：仅返回的字段名或字段 ID 列表"},
					"offset": map[string]any{"type": "integer", "minimum": 0, "description": "起始偏移（默认 0）"},
					"limit":  map[string]any{"type": "integer", "minimum": 1, "maximum": 200, "description": "返回条数（默认 50，最大 200）"},
				},
				"required": []string{"table_id"},
			},
		},
		{
			Name:        "aggregate_table",
			Description: "对多维表格执行分组统计聚合（count / sum / avg / min / max），支持过滤表达式与公式/汇总计算列统计。",
			Scope:       ScopeMCPRead,
			Annotations: ro,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"table_id":   map[string]any{"type": "string", "description": "多维表格 ID"},
					"where_expr": map[string]any{"type": "string", "description": "可选：聚合前过滤公式表达式"},
					"group_by":   map[string]any{"type": "string", "description": "可选：分组字段名或字段 ID（不传则对全表匹配行做总计）"},
					"metrics": map[string]any{
						"type": "array",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"field": map[string]any{"type": "string", "description": "目标数值字段名或字段 ID（count 可省略）"},
								"agg":   map[string]any{"type": "string", "enum": []string{"count", "sum", "avg", "min", "max"}, "description": "聚合函数"},
							},
							"required": []string{"agg"},
						},
					},
				},
				"required": []string{"table_id"},
			},
		},
		{
			Name:        "create_table_records",
			Description: "批量向多维表格新增记录（1..500 条），支持直接使用字段名与单选/多选选项名称（可自动补全选项），并可同时为记录创建独立 Markdown 正文文档。",
			Scope:       ScopeMCPWrite,
			Annotations: rw,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"table_id": map[string]any{"type": "string", "description": "多维表格 ID"},
					"records": map[string]any{
						"type": "array",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"fields":   map[string]any{"type": "object", "description": "字段名（或字段 ID）到字段值的映射"},
								"markdown": map[string]any{"type": "string", "description": "可选：记录关联的独立 Markdown 文档正文"},
							},
						},
					},
					"auto_create_options": map[string]any{"type": "boolean", "description": "单选/多选遇到新选项名时是否自动创建选项（默认 true）"},
				},
				"required": []string{"table_id", "records"},
			},
		},
		{
			Name:        "update_table_records",
			Description: "批量更新多维表格记录字段（merge patch，传 null 清空字段），支持字段名与单选/多选选项名解析及 base_rev 乐观并发控制。",
			Scope:       ScopeMCPWrite,
			Annotations: rw,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"table_id": map[string]any{"type": "string", "description": "多维表格 ID"},
					"updates": map[string]any{
						"type": "array",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"record_id": map[string]any{"type": "string", "description": "记录 ID"},
								"fields":    map[string]any{"type": "object", "description": "要更新的字段名（或字段 ID）到新值的映射"},
							},
							"required": []string{"record_id", "fields"},
						},
					},
					"base_rev":            map[string]any{"type": "integer", "description": "可选：表格乐观锁版本号（来自 query_table_records / get_table）"},
					"auto_create_options": map[string]any{"type": "boolean", "description": "单选/多选遇到新选项名时是否自动创建选项（默认 true）"},
				},
				"required": []string{"table_id", "updates"},
			},
		},
		{
			Name:        "delete_table_records",
			Description: "按记录 ID 列表删除多维表格中的记录（需 mcp:trash 权限）。",
			Scope:       ScopeMCPTrash,
			Annotations: tr,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"table_id":   map[string]any{"type": "string", "description": "多维表格 ID"},
					"record_ids": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "要删除的记录 ID 列表"},
				},
				"required": []string{"table_id", "record_ids"},
			},
		},
		{
			Name:        "manage_table_schema",
			Description: "管理多维表格的字段（列）与视图结构（create_field / update_field / delete_field / create_view / update_view / delete_view），公式中的 {字段名} 会自动转换为持久化 {#fieldId}。",
			Scope:       ScopeMCPWrite,
			Annotations: rw,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"table_id": map[string]any{"type": "string", "description": "多维表格 ID"},
					"operations": map[string]any{
						"type": "array",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"op":      map[string]any{"type": "string", "enum": []string{"create_field", "update_field", "delete_field", "create_view", "update_view", "delete_view"}},
								"id":      map[string]any{"type": "string", "description": "目标字段/视图 ID（新建可省略；更新/删除也可传 name 匹配）"},
								"name":    map[string]any{"type": "string", "description": "字段或视图名称"},
								"type":    map[string]any{"type": "string", "description": "字段类型（20 种 Bitable 字段类型）或视图类型（grid/kanban/gallery/calendar/gantt）"},
								"options": map[string]any{"type": "object", "description": "字段配置（如 choices、expr、table、link、target、agg、precision）"},
								"config":  map[string]any{"type": "object", "description": "视图配置（如 hidden、filter、sorts、groups、kanbanField）"},
								"sort":    map[string]any{"type": "number", "description": "可选排序值"},
							},
							"required": []string{"op"},
						},
					},
				},
				"required": []string{"table_id", "operations"},
			},
		},
		{
			Name:        "read_record_doc",
			Description: "分段读取多维表格某条记录关联的独立 Markdown 正文文档（record_doc），返回 base_updated_at 版本戳。",
			Scope:       ScopeMCPRead,
			Annotations: ro,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"table_id":    map[string]any{"type": "string", "description": "多维表格 ID"},
					"record_id":   map[string]any{"type": "string", "description": "记录 ID"},
					"offset_line": map[string]any{"type": "integer", "minimum": 1, "description": "起始行号（默认 1）"},
					"max_lines":   map[string]any{"type": "integer", "minimum": 1, "maximum": 2000, "description": "最大读取行数（默认 400）"},
				},
				"required": []string{"table_id", "record_id"},
			},
		},
		{
			Name:        "update_record_doc",
			Description: "创建、替换或追加多维表格某条记录关联的独立 Markdown 正文文档（支持 base_updated_at 乐观并发保护）。",
			Scope:       ScopeMCPWrite,
			Annotations: rw,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"table_id":        map[string]any{"type": "string", "description": "多维表格 ID"},
					"record_id":       map[string]any{"type": "string", "description": "记录 ID"},
					"title":           map[string]any{"type": "string", "description": "可选：更新记录子文档标题"},
					"markdown":        map[string]any{"type": "string", "description": "可选：完整替换后的 Markdown 正文"},
					"append_markdown": map[string]any{"type": "string", "description": "可选：追加到末尾的 Markdown 段落（与 markdown 二选一）"},
					"base_updated_at": map[string]any{"type": "integer", "description": "可选：乐观锁版本戳（来自 read_record_doc）"},
					"snapshot":        map[string]any{"type": "boolean", "description": "是否强制生成历史版本快照"},
				},
				"required": []string{"table_id", "record_id"},
			},
		},
	}
}

func mcpActorName(grant *MCPGrant) string {
	if grant != nil && strings.TrimSpace(grant.Name) != "" {
		return "mcp:" + strings.TrimSpace(grant.Name)
	}
	return "mcp:agent"
}

func resolveFieldFromSlice(fields []Field, ref string) (int, *Field) {
	trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(ref), "#"))
	if trimmed == "" {
		return -1, nil
	}
	for i := range fields {
		if fields[i].ID == trimmed {
			return i, &fields[i]
		}
	}
	for i := range fields {
		if strings.TrimSpace(fields[i].Name) == trimmed {
			return i, &fields[i]
		}
	}
	for i := range fields {
		if strings.EqualFold(strings.TrimSpace(fields[i].Name), trimmed) {
			return i, &fields[i]
		}
	}
	return -1, nil
}

func formatFieldValForMCP(dt *derivedTable, ef *evalField, er *evalRecord) any {
	val := rawEvalCellValue(er, ef)
	if val == nil {
		return nil
	}
	switch ef.Type {
	case "autonumber":
		return er.rec.Seq
	case "created_time":
		return fmtBitableDateTime(er.rec.CreatedAt, true)
	case "modified_time":
		return fmtBitableDateTime(er.rec.UpdatedAt, true)
	case "select":
		if id, ok := val.(string); ok {
			if name, found := ef.choiceName(id); found {
				return name
			}
		}
		return nil
	case "multiselect":
		names := []string{}
		for _, id := range toStringListAny(val) {
			if name, found := ef.choiceName(id); found && name != "" {
				names = append(names, name)
			}
		}
		return names
	case "link":
		ids := toStringListAny(val)
		items := make([]map[string]string, 0, len(ids))
		for _, id := range ids {
			title := id
			if ef.rtTitles != nil {
				if t, ok := ef.rtTitles[id]; ok {
					title = t
				}
			}
			items = append(items, map[string]string{"id": id, "title": title})
		}
		return items
	default:
		_ = dt
		return val
	}
}

// mcpChoiceMutator tracks live select/multiselect choices across a batch of create/update records,
// emits field.update tableOps whenever new choices are auto-created, and lazily resolves link field
// record IDs / primary titles via targeted SQL only when input actually mutates a link column.
type mcpChoiceMutator struct {
	s                *Server
	userID           string
	fields           []Field
	autoCreate       bool
	choicesByFID     map[string][]evalChoice
	dirtyFIDs        []string
	dirtySet         map[string]bool
	linkedReadable   map[string]bool              // targetTableID -> checked readable
	linkedKnownIDs   map[string]map[string]bool   // targetTableID -> candidateToken -> existsInBTRecords
	linkedTitles     map[string]map[string]string // targetTableID -> lower(title) -> recordID ("" if absent)
	linkedFullLoaded map[string]bool              // targetTableID -> full title map populated
}

func newMCPChoiceMutator(s *Server, userID string, t *TableData, autoCreate bool) *mcpChoiceMutator {
	cm := &mcpChoiceMutator{
		s:                s,
		userID:           userID,
		fields:           slices.Clone(t.Fields),
		autoCreate:       autoCreate,
		choicesByFID:     map[string][]evalChoice{},
		dirtySet:         map[string]bool{},
		linkedReadable:   map[string]bool{},
		linkedKnownIDs:   map[string]map[string]bool{},
		linkedTitles:     map[string]map[string]string{},
		linkedFullLoaded: map[string]bool{},
	}
	for _, f := range t.Fields {
		if f.Type == "select" || f.Type == "multiselect" {
			var o evalFieldOpts
			_ = json.Unmarshal(f.Options, &o)
			cm.choicesByFID[f.ID] = slices.Clone(o.Choices)
		}
	}
	return cm
}

func isSQLiteLowerCompatible(s string) bool {
	for _, r := range s {
		if r >= 128 && unicode.SimpleFold(r) != r {
			return false
		}
	}
	return true
}

func (cm *mcpChoiceMutator) canReadLinkedTable(targetTableID string) bool {
	if targetTableID == "" || cm.s == nil {
		return false
	}
	if ok, seen := cm.linkedReadable[targetTableID]; seen {
		return ok
	}
	q := cm.s.roDB()
	var nodeType string
	if err := q.QueryRow(`SELECT type FROM nodes WHERE id = ? AND deleted_at IS NULL`, targetTableID).Scan(&nodeType); err != nil || nodeType != "table" {
		cm.linkedReadable[targetTableID] = false
		return false
	}
	readable := cm.userID == "" || cm.s.nodeRoleAlive(q, targetTableID, cm.userID).CanRead()
	cm.linkedReadable[targetTableID] = readable
	return readable
}

func (cm *mcpChoiceMutator) loadFullLinkedTitles(targetTableID string) {
	if cm.linkedFullLoaded[targetTableID] {
		return
	}
	cm.linkedFullLoaded[targetTableID] = true
	tMap := cm.linkedTitles[targetTableID]
	if tMap == nil {
		tMap = map[string]string{}
		cm.linkedTitles[targetTableID] = tMap
	}
	lb, _, err := cm.s.loadColumnarBaseTable(cm.s.roDB(), targetTableID)
	if err != nil || len(lb.table.Fields) == 0 {
		return
	}
	pf := parseEvalField(lb.table.Fields[0])
	if isDerivedFieldType(pf.Type) || pf.Type == "link" {
		return
	}
	ctx := buildEvalTableCtx(lb.table, lb.store)
	if len(ctx.fields) == 0 {
		return
	}
	pf = ctx.fields[0]
	for _, er := range ctx.records {
		title := strings.ToLower(strings.TrimSpace(evalDisplayText(pf, rawEvalCellValue(er, pf))))
		if title != "" && tMap[title] == "" {
			tMap[title] = er.rec.ID
		}
	}
}

func (cm *mcpChoiceMutator) resolveLinkTokens(targetTableID string, rawItems []string) []string {
	if len(rawItems) == 0 {
		return []string{}
	}
	if !cm.canReadLinkedTable(targetTableID) {
		resolved := make([]string, 0, len(rawItems))
		seen := make(map[string]bool, len(rawItems))
		for _, tok := range rawItems {
			if !seen[tok] {
				seen[tok] = true
				resolved = append(resolved, tok)
			}
		}
		return resolved
	}

	q := cm.s.roDB()
	knownIDs := cm.linkedKnownIDs[targetTableID]
	if knownIDs == nil {
		knownIDs = map[string]bool{}
		cm.linkedKnownIDs[targetTableID] = knownIDs
	}
	tMap := cm.linkedTitles[targetTableID]
	if tMap == nil {
		tMap = map[string]string{}
		cm.linkedTitles[targetTableID] = tMap
	}

	// Step 1: batch-check candidate tokens against bt_records.id via indexed PK/table lookup.
	var unchecked []string
	uncheckedSeen := map[string]bool{}
	for _, tok := range rawItems {
		if _, checked := knownIDs[tok]; !checked && !uncheckedSeen[tok] {
			uncheckedSeen[tok] = true
			unchecked = append(unchecked, tok)
		}
	}
	for start := 0; start < len(unchecked); start += 200 {
		chunk := unchecked[start:min(len(unchecked), start+200)]
		for _, tok := range chunk {
			knownIDs[tok] = false
		}
		ph := strings.TrimRight(strings.Repeat("?,", len(chunk)), ",")
		args := make([]any, 0, 1+len(chunk))
		args = append(args, targetTableID)
		for _, tok := range chunk {
			args = append(args, tok)
		}
		rows, err := q.Query(`SELECT id FROM bt_records WHERE table_node_id = ? AND id IN (`+ph+`)`, args...)
		if err == nil {
			for rows.Next() {
				var hitID string
				if rows.Scan(&hitID) == nil {
					knownIDs[hitID] = true
				}
			}
			rows.Close()
		}
	}

	// Step 2: for tokens that are not existing record IDs, resolve by primary field title lazily.
	var needTitle []string
	needTitleSeen := map[string]bool{}
	allSQLiteFold := true
	for _, tok := range rawItems {
		if knownIDs[tok] {
			continue
		}
		lw := strings.ToLower(strings.TrimSpace(tok))
		if lw == "" {
			continue
		}
		if _, cached := tMap[lw]; !cached && !cm.linkedFullLoaded[targetTableID] && !needTitleSeen[lw] {
			needTitleSeen[lw] = true
			needTitle = append(needTitle, lw)
			if !isSQLiteLowerCompatible(lw) {
				allSQLiteFold = false
			}
		}
	}

	if len(needTitle) > 0 {
		var pf Field
		var rawOpts string
		err := q.QueryRow(`SELECT id, name, type, options, sort FROM bt_fields WHERE table_node_id = ? ORDER BY sort, rowid LIMIT 1`, targetTableID).
			Scan(&pf.ID, &pf.Name, &pf.Type, &rawOpts, &pf.Sort)
		if err == nil {
			pf.Options = json.RawMessage(rawOpts)
			switch {
			case isDerivedFieldType(pf.Type) || pf.Type == "link":
				for _, lw := range needTitle {
					tMap[lw] = ""
				}
			case !cm.s.isTableSnapshotWarm(q, targetTableID) &&
				(pf.Type == "text" || pf.Type == "longtext" || pf.Type == "url" || pf.Type == "email" || pf.Type == "phone") &&
				isSafeBTFieldID(pf.ID) && allSQLiteFold:
				jpath := `$."` + pf.ID + `"`
				for start := 0; start < len(needTitle); start += 200 {
					chunk := needTitle[start:min(len(needTitle), start+200)]
					for _, lw := range chunk {
						tMap[lw] = ""
					}
					ph := strings.TrimRight(strings.Repeat("?,", len(chunk)), ",")
					qArgs := make([]any, 0, 4+len(chunk))
					qArgs = append(qArgs, jpath, targetTableID, jpath, jpath)
					for _, lw := range chunk {
						qArgs = append(qArgs, lw)
					}
					rows, qerr := q.Query(`SELECT id, LOWER(TRIM(json_extract(data, ?)))
FROM bt_records
WHERE table_node_id = ? AND typeof(json_extract(data, ?)) = 'text' AND LOWER(TRIM(json_extract(data, ?))) IN (`+ph+`)
ORDER BY sort, seq`, qArgs...)
					if qerr == nil {
						for rows.Next() {
							var rid, lwTitle string
							if rows.Scan(&rid, &lwTitle) == nil && lwTitle != "" && tMap[lwTitle] == "" {
								tMap[lwTitle] = rid
							}
						}
						rows.Close()
					}
				}
			default:
				cm.loadFullLinkedTitles(targetTableID)
			}
		}
	}

	resolved := make([]string, 0, len(rawItems))
	seen := make(map[string]bool, len(rawItems))
	for _, tok := range rawItems {
		rid := tok
		if !knownIDs[tok] {
			if byTitle := tMap[strings.ToLower(strings.TrimSpace(tok))]; byTitle != "" {
				rid = byTitle
			}
		}
		if !seen[rid] {
			seen[rid] = true
			resolved = append(resolved, rid)
		}
	}
	return resolved
}

func (cm *mcpChoiceMutator) resolveChoice(f *Field, token string) (string, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return "", nil
	}
	choices := cm.choicesByFID[f.ID]
	for _, c := range choices {
		if c.ID == token || c.Name == token {
			return c.ID, nil
		}
	}
	for _, c := range choices {
		if strings.EqualFold(c.Name, token) {
			return c.ID, nil
		}
	}
	if !cm.autoCreate {
		valid := make([]string, len(choices))
		for i, c := range choices {
			valid[i] = c.Name
		}
		return "", fmt.Errorf("字段「%s」不存在选项「%s」（可用选项：%s）", f.Name, token, strings.Join(valid, ", "))
	}
	nc := evalChoice{
		ID:    newID(),
		Name:  token,
		Color: len(choices) % 10,
	}
	cm.choicesByFID[f.ID] = append(choices, nc)
	if !cm.dirtySet[f.ID] {
		cm.dirtySet[f.ID] = true
		cm.dirtyFIDs = append(cm.dirtyFIDs, f.ID)
	}
	return nc.ID, nil
}

func (cm *mcpChoiceMutator) fieldUpdateOps() []tableOp {
	var ops []tableOp
	for _, fid := range cm.dirtyFIDs {
		_, f := resolveFieldFromSlice(cm.fields, fid)
		if f == nil {
			continue
		}
		var optMap map[string]any
		_ = json.Unmarshal(f.Options, &optMap)
		if optMap == nil {
			optMap = map[string]any{}
		}
		optMap["choices"] = cm.choicesByFID[fid]
		rawOpts, _ := json.Marshal(optMap)
		ops = append(ops, tableOp{
			Op:      "field.update",
			ID:      fid,
			Options: rawOpts,
		})
	}
	return ops
}

func (cm *mcpChoiceMutator) coerceInputFields(in map[string]any, forUpdate bool) (map[string]any, error) {
	out := map[string]any{}
	for rawKey, rawVal := range in {
		_, f := resolveFieldFromSlice(cm.fields, rawKey)
		if f == nil {
			return nil, fmt.Errorf("找不到字段「%s」", rawKey)
		}
		if isComputedFieldType(f.Type) {
			return nil, fmt.Errorf("字段「%s」(%s) 为只读计算字段，不能直接写入", f.Name, f.Type)
		}
		if rawVal == nil {
			if forUpdate {
				out[f.ID] = nil
			}
			continue
		}
		switch f.Type {
		case "select":
			s := strings.TrimSpace(fmt.Sprint(rawVal))
			if s == "" {
				if forUpdate {
					out[f.ID] = nil
				}
				continue
			}
			cid, err := cm.resolveChoice(f, s)
			if err != nil {
				return nil, err
			}
			out[f.ID] = cid

		case "multiselect":
			var tokens []string
			switch v := rawVal.(type) {
			case string:
				for _, p := range strings.FieldsFunc(v, func(r rune) bool {
					return r == ',' || r == '，' || r == ';' || r == '；' || r == '、'
				}) {
					if t := strings.TrimSpace(p); t != "" {
						tokens = append(tokens, t)
					}
				}
			case []any:
				for _, item := range v {
					if item != nil {
						if t := strings.TrimSpace(fmt.Sprint(item)); t != "" {
							tokens = append(tokens, t)
						}
					}
				}
			default:
				return nil, fmt.Errorf("多选字段「%s」需传入字符串数组", f.Name)
			}
			ids := make([]string, 0, len(tokens))
			seen := map[string]bool{}
			for _, tok := range tokens {
				cid, err := cm.resolveChoice(f, tok)
				if err != nil {
					return nil, err
				}
				if cid != "" && !seen[cid] {
					seen[cid] = true
					ids = append(ids, cid)
				}
			}
			out[f.ID] = ids

		case "number", "rating", "progress":
			var num float64
			switch v := rawVal.(type) {
			case float64:
				num = v
			case string:
				s := strings.TrimSpace(v)
				if s == "" {
					if forUpdate {
						out[f.ID] = nil
					}
					continue
				}
				isPct := strings.HasSuffix(s, "%")
				s = strings.TrimSuffix(reNumStrip.Replace(s), "%")
				parsed, err := strconv.ParseFloat(s, 64)
				if err != nil || math.IsNaN(parsed) || math.IsInf(parsed, 0) {
					return nil, fmt.Errorf("字段「%s」数值格式无效：%q", f.Name, v)
				}
				if isPct {
					parsed /= 100.0
				}
				num = parsed
			default:
				return nil, fmt.Errorf("字段「%s」需传入数字", f.Name)
			}
			out[f.ID] = num

		case "checkbox":
			switch v := rawVal.(type) {
			case bool:
				out[f.ID] = v
			case float64:
				out[f.ID] = v != 0
			case string:
				lw := strings.ToLower(strings.TrimSpace(v))
				out[f.ID] = lw == "true" || lw == "1" || lw == "yes" || lw == "是" || lw == "✓"
			default:
				return nil, fmt.Errorf("复选框字段「%s」需传入布尔值", f.Name)
			}

		case "date":
			var o evalFieldOpts
			_ = json.Unmarshal(f.Options, &o)
			switch v := rawVal.(type) {
			case float64:
				out[f.ID] = fmtBitableDateTime(int64(v), o.Time)
			case string:
				if strings.TrimSpace(v) == "" {
					if forUpdate {
						out[f.ID] = nil
					}
					continue
				}
				if formatted, ok := parseBitableDate(v, o.Time); ok {
					out[f.ID] = formatted
				} else {
					out[f.ID] = strings.TrimSpace(v)
				}
			default:
				return nil, fmt.Errorf("日期字段「%s」格式错误", f.Name)
			}

		case "link":
			var o evalFieldOpts
			_ = json.Unmarshal(f.Options, &o)
			var rawItems []string
			switch v := rawVal.(type) {
			case string:
				if strings.TrimSpace(v) != "" {
					rawItems = []string{strings.TrimSpace(v)}
				}
			case []any:
				for _, item := range v {
					if m, isMap := item.(map[string]any); isMap {
						if idStr, _ := m["id"].(string); idStr != "" {
							rawItems = append(rawItems, idStr)
							continue
						}
					}
					if s := strings.TrimSpace(fmt.Sprint(item)); s != "" && item != nil {
						rawItems = append(rawItems, s)
					}
				}
			default:
				return nil, fmt.Errorf("关联字段「%s」需传入记录 ID 或标题数组", f.Name)
			}
			resolved := cm.resolveLinkTokens(o.Table, rawItems)
			if o.Multiple != nil && !*o.Multiple && len(resolved) > 1 {
				resolved = resolved[:1]
			}
			out[f.ID] = resolved

		case "attachment":
			out[f.ID] = rawVal

		default:
			out[f.ID] = fmt.Sprint(rawVal)
		}
	}
	return out, nil
}

func resolveEvalFieldOrNameSlice(fields []*evalField, ref string) *evalField {
	trimmed := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(ref), "#"))
	if trimmed == "" {
		return nil
	}
	for _, f := range fields {
		if f.ID == trimmed {
			return f
		}
	}
	for _, f := range fields {
		if strings.TrimSpace(f.Name) == trimmed {
			return f
		}
	}
	for _, f := range fields {
		if strings.EqualFold(strings.TrimSpace(f.Name), trimmed) {
			return f
		}
	}
	return nil
}

// populatePageLinkTitles resolves primary titles ONLY for linked record IDs actually present
// in the returned page of rows during SQLite pushdown.
func (s *Server) populatePageLinkTitles(userID string, projFields []*evalField, pageRecs []*evalRecord) {
	q := s.roDB()
	for _, ef := range projFields {
		if ef.Type != "link" || ef.opts.Table == "" {
			continue
		}
		targetID := ef.opts.Table
		if !s.nodeRoleAlive(q, targetID, userID).CanRead() {
			continue
		}
		var ids []string
		seen := map[string]bool{}
		for _, er := range pageRecs {
			for _, id := range toStringListAny(rawEvalCellValue(er, ef)) {
				if id != "" && !seen[id] {
					seen[id] = true
					ids = append(ids, id)
				}
			}
		}
		if len(ids) == 0 {
			continue
		}
		ltSchema, err := s.loadTableSchema(q, targetID)
		if err != nil || len(ltSchema.Fields) == 0 {
			continue
		}
		pfRaw := ltSchema.Fields[0]
		if isDerivedFieldType(pfRaw.Type) || pfRaw.Type == "link" {
			if targetDT, derr := s.loadDerivedTableCached(q, targetID, userID); derr == nil && len(targetDT.ctx.fields) > 0 {
				tpf := targetDT.ctx.fields[0]
				titles := make(map[string]string, len(ids))
				for _, id := range ids {
					if ter := targetDT.ctx.recByID[id]; ter != nil {
						titles[id] = evalDisplayText(tpf, rawEvalCellValue(ter, tpf))
					}
				}
				ef.rtTitles = titles
			}
			continue
		}
		titles := make(map[string]string, len(ids))
		for start := 0; start < len(ids); start += 200 {
			chunk := ids[start:min(len(ids), start+200)]
			ph := strings.TrimRight(strings.Repeat("?,", len(chunk)), ",")
			args := make([]any, 0, 1+len(chunk))
			args = append(args, targetID)
			for _, id := range chunk {
				args = append(args, id)
			}
			rows, qerr := q.Query(`SELECT id, COALESCE(doc_id, ''), seq, data, sort, created_at, updated_at FROM bt_records WHERE table_node_id = ? AND id IN (`+ph+`)`, args...)
			if qerr != nil {
				continue
			}
			var subRecs []Record
			for rows.Next() {
				var rec Record
				var data string
				if rows.Scan(&rec.ID, &rec.DocID, &rec.Seq, &data, &rec.Sort, &rec.CreatedAt, &rec.UpdatedAt) == nil {
					rec.Data = json.RawMessage(data)
					subRecs = append(subRecs, rec)
				}
			}
			rows.Close()
			if len(subRecs) > 0 {
				subTable := &TableData{Fields: []Field{pfRaw}, Records: subRecs}
				subStore := newTableColumnStore(subTable.Fields, len(subRecs))
				for i := range subRecs {
					subStore.ingestRow(i, subRecs[i].Data)
				}
				subStore.seal()
				subCtx := buildEvalTableCtx(subTable, subStore)
				tpf := subCtx.fields[0]
				for _, er := range subCtx.records {
					titles[er.rec.ID] = evalDisplayText(tpf, rawEvalCellValue(er, tpf))
				}
			}
		}
		ef.rtTitles = titles
	}
}

func (s *Server) executeMCPTableTool(r *http.Request, grant *MCPGrant, name string, rawArgs json.RawMessage) (map[string]any, bool) {
	actor := mcpActorName(grant)
	cid := s.clientID(r, "mcp")

	switch name {
	case "query_table_records":
		var in struct {
			TableID   string `json:"table_id"`
			WhereExpr string `json:"where_expr"`
			Sorts     []struct {
				Field string `json:"field"`
				Desc  bool   `json:"desc"`
			} `json:"sorts"`
			Fields []string `json:"fields"`
			Offset int      `json:"offset"`
			Limit  int      `json:"limit"`
		}
		if json.Unmarshal(rawArgs, &in) != nil || strings.TrimSpace(in.TableID) == "" {
			return mcpToolError("请提供有效的 table_id"), true
		}
		tableID := strings.TrimSpace(in.TableID)
		if !s.nodeRoleAlive(s.roDB(), tableID, grant.UserID).CanRead() {
			return mcpToolError("多维表格不存在"), true
		}
		offset := max(0, in.Offset)
		limit := in.Limit
		if limit <= 0 {
			limit = 50
		} else if limit > 200 {
			limit = 200
		}

		// Fast-Path 1 (SQLite Query Pushdown): when snapshot is cold, where_expr is empty,
		// projected columns have no derived fields, and sorts can run directly in SQLite.
		if strings.TrimSpace(in.WhereExpr) == "" && !s.isTableSnapshotWarm(s.roDB(), tableID) {
			schema, serr := s.loadTableSchema(s.roDB(), tableID)
			if serr != nil {
				return mcpToolError("多维表格不存在"), true
			}
			schemaEvalFields := make([]*evalField, len(schema.Fields))
			for i, f := range schema.Fields {
				ef := parseEvalField(f)
				ef.colIdx = i
				schemaEvalFields[i] = ef
			}
			projFields := schemaEvalFields
			if len(in.Fields) > 0 {
				projFields = make([]*evalField, 0, len(in.Fields))
				seen := map[string]bool{}
				for _, fref := range in.Fields {
					ef := resolveEvalFieldOrNameSlice(schemaEvalFields, fref)
					if ef == nil {
						return mcpToolError(fmt.Sprintf("找不到投影字段「%s」", fref)), true
					}
					if !seen[ef.ID] {
						seen[ef.ID] = true
						projFields = append(projFields, ef)
					}
				}
			}
			projDerived := false
			for _, ef := range projFields {
				if isDerivedFieldType(ef.Type) {
					projDerived = true
					break
				}
			}
			if !projDerived {
				sortRules := make([]sortRuleSpec, 0, len(in.Sorts))
				sortsResolved := true
				for _, sr := range in.Sorts {
					if ef := resolveEvalFieldOrNameSlice(schemaEvalFields, sr.Field); ef != nil {
						sortRules = append(sortRules, sortRuleSpec{Field: ef.ID, Desc: sr.Desc})
					} else {
						sortsResolved = false
						break
					}
				}
				if sortsResolved {
					if orderBy, sOK := buildSQLiteSortPushdown(schema.Fields, sortRules); sOK {
						var total int
						if s.roDB().QueryRow(`SELECT COUNT(*) FROM bt_records WHERE table_node_id = ?`, tableID).Scan(&total) == nil {
							outRecs := []map[string]any{}
							pushed := true
							if offset < total {
								rows, qerr := s.roDB().Query(`SELECT id, COALESCE(doc_id, ''), seq, data, sort, created_at, updated_at FROM bt_records WHERE table_node_id = ? ORDER BY `+orderBy+` LIMIT ? OFFSET ?`,
									tableID, limit, offset)
								if qerr != nil {
									pushed = false
								} else {
									pageSlice := make([]Record, 0, min(limit, total-offset))
									for rows.Next() {
										var rec Record
										var data string
										if rows.Scan(&rec.ID, &rec.DocID, &rec.Seq, &data, &rec.Sort, &rec.CreatedAt, &rec.UpdatedAt) == nil {
											rec.Data = json.RawMessage(data)
											pageSlice = append(pageSlice, rec)
										}
									}
									rows.Close()
									pageTable := &TableData{Node: schema.Node, Rev: schema.Rev, Fields: schema.Fields, Records: pageSlice}
									pageStore := newTableColumnStore(schema.Fields, len(pageSlice))
									for i := range pageSlice {
										pageStore.ingestRow(i, pageSlice[i].Data)
									}
									pageStore.seal()
									pageCtx := buildEvalTableCtx(pageTable, pageStore)
									boundProj := make([]*evalField, len(projFields))
									for i, pf := range projFields {
										boundProj[i] = pageCtx.byID[pf.ID]
									}
									s.populatePageLinkTitles(grant.UserID, boundProj, pageCtx.records)
									outRecs = make([]map[string]any, 0, len(pageCtx.records))
									for _, er := range pageCtx.records {
										row := map[string]any{
											"_id":     er.rec.ID,
											"_seq":    er.rec.Seq,
											"_doc_id": er.rec.DocID,
										}
										for _, ef := range boundProj {
											row[ef.Name] = formatFieldValForMCP(nil, ef, er)
										}
										outRecs = append(outRecs, row)
									}
								}
							}
							if pushed {
								return mcpToolResult(map[string]any{
									"table_id": schema.ID,
									"title":    schema.Title,
									"rev":      schema.Rev,
									"total":    total,
									"offset":   offset,
									"limit":    limit,
									"has_more": offset+len(outRecs) < total,
									"records":  outRecs,
								}), true
							}
						}
					}
				}
			}
		}

		// Fast-Path 2 (rev-keyed Columnar & Derived Table Snapshot)
		dt, err := s.loadDerivedTableCached(s.roDB(), tableID, grant.UserID)
		if err != nil {
			return mcpToolError("多维表格不存在"), true
		}
		t := dt.raw

		var whereFn fastNodeFn
		if strings.TrimSpace(in.WhereExpr) != "" {
			fn, _, _, werr := compileFastEvalExpr(dt.ctx.fields, in.WhereExpr, nil)
			if werr != nil {
				return mcpToolError("where_expr 表达式错误：" + werr.Error()), true
			}
			whereFn = fn
		}

		sc := newBatchEvalScratch()
		var matched []*evalRecord
		for _, er := range dt.ctx.records {
			if whereFn != nil && !evalTruthy(whereFn(er, &sc)) {
				continue
			}
			matched = append(matched, er)
		}

		if len(in.Sorts) > 0 {
			rules := make([]sortRuleSpec, 0, len(in.Sorts))
			for _, sr := range in.Sorts {
				if ef := dt.resolveFieldOrName(sr.Field); ef != nil {
					rules = append(rules, sortRuleSpec{Field: ef.ID, Desc: sr.Desc})
				} else {
					exprCopy := sr.Field
					rules = append(rules, sortRuleSpec{Expr: &exprCopy, Desc: sr.Desc})
				}
			}
			matched = dt.sortRecords(matched, rules)
		}

		// Determine projected fields
		projFields := dt.ctx.fields
		if len(in.Fields) > 0 {
			projFields = make([]*evalField, 0, len(in.Fields))
			seen := map[string]bool{}
			for _, fref := range in.Fields {
				ef := dt.resolveFieldOrName(fref)
				if ef == nil {
					return mcpToolError(fmt.Sprintf("找不到投影字段「%s」", fref)), true
				}
				if !seen[ef.ID] {
					seen[ef.ID] = true
					projFields = append(projFields, ef)
				}
			}
		}

		total := len(matched)
		outRecs := []map[string]any{}
		if offset < total {
			end := min(total, offset+limit)
			outRecs = make([]map[string]any, 0, end-offset)
			for _, er := range matched[offset:end] {
				row := map[string]any{
					"_id":     er.rec.ID,
					"_seq":    er.rec.Seq,
					"_doc_id": er.rec.DocID,
				}
				for _, ef := range projFields {
					row[ef.Name] = formatFieldValForMCP(dt, ef, er)
				}
				outRecs = append(outRecs, row)
			}
		}

		return mcpToolResult(map[string]any{
			"table_id": t.ID,
			"title":    t.Title,
			"rev":      t.Rev,
			"total":    total,
			"offset":   offset,
			"limit":    limit,
			"has_more": offset+len(outRecs) < total,
			"records":  outRecs,
		}), true

	case "aggregate_table":
		var in struct {
			TableID   string `json:"table_id"`
			WhereExpr string `json:"where_expr"`
			GroupBy   string `json:"group_by"`
			Metrics   []struct {
				Field string `json:"field"`
				Agg   string `json:"agg"`
			} `json:"metrics"`
		}
		if json.Unmarshal(rawArgs, &in) != nil || strings.TrimSpace(in.TableID) == "" {
			return mcpToolError("请提供有效的 table_id"), true
		}
		tableID := strings.TrimSpace(in.TableID)
		if !s.nodeRoleAlive(s.roDB(), tableID, grant.UserID).CanRead() {
			return mcpToolError("多维表格不存在"), true
		}
		dt, err := s.loadDerivedTableCached(s.roDB(), tableID, grant.UserID)
		if err != nil {
			return mcpToolError("多维表格不存在"), true
		}
		t := dt.raw

		var whereFn fastNodeFn
		if strings.TrimSpace(in.WhereExpr) != "" {
			fn, _, _, werr := compileFastEvalExpr(dt.ctx.fields, in.WhereExpr, nil)
			if werr != nil {
				return mcpToolError("where_expr 表达式错误：" + werr.Error()), true
			}
			whereFn = fn
		}

		var groupField *evalField
		if strings.TrimSpace(in.GroupBy) != "" {
			groupField = dt.resolveFieldOrName(in.GroupBy)
			if groupField == nil {
				return mcpToolError(fmt.Sprintf("找不到分组字段「%s」", in.GroupBy)), true
			}
		}

		type resolvedMetric struct {
			key   string
			agg   string
			field *evalField
		}
		var metrics []resolvedMetric
		if len(in.Metrics) == 0 {
			metrics = append(metrics, resolvedMetric{key: "count", agg: "count"})
		} else {
			for _, m := range in.Metrics {
				agg := strings.ToLower(strings.TrimSpace(m.Agg))
				if agg != "count" && agg != "sum" && agg != "avg" && agg != "min" && agg != "max" {
					return mcpToolError("不支持的聚合函数：" + m.Agg), true
				}
				var mf *evalField
				if strings.TrimSpace(m.Field) != "" {
					mf = dt.resolveFieldOrName(m.Field)
					if mf == nil {
						return mcpToolError(fmt.Sprintf("找不到指标字段「%s」", m.Field)), true
					}
				} else if agg != "count" {
					return mcpToolError(fmt.Sprintf("聚合函数 %s 需要指定 field", agg)), true
				}
				key := agg
				if mf != nil {
					key = mf.Name + "_" + agg
				}
				metrics = append(metrics, resolvedMetric{key: key, agg: agg, field: mf})
			}
		}

		type bucket struct {
			groupVal any
			recs     []*evalRecord
		}
		var bucketOrder []string
		buckets := map[string]*bucket{}
		totalMatched := 0
		sc := newBatchEvalScratch()

		for _, er := range dt.ctx.records {
			if whereFn != nil && !evalTruthy(whereFn(er, &sc)) {
				continue
			}
			totalMatched++
			gKey := "__all__"
			var gLabel any = nil
			if groupField != nil {
				fv := formatFieldValForMCP(dt, groupField, er)
				if fv == nil || fv == "" {
					gKey = ""
					gLabel = nil
				} else {
					gKey = evalToStr(fv)
					gLabel = fv
				}
			}
			b := buckets[gKey]
			if b == nil {
				b = &bucket{groupVal: gLabel}
				buckets[gKey] = b
				bucketOrder = append(bucketOrder, gKey)
			}
			b.recs = append(b.recs, er)
		}

		if groupField == nil && len(bucketOrder) == 0 {
			bucketOrder = []string{"__all__"}
			buckets["__all__"] = &bucket{groupVal: nil}
		}

		groupsOut := make([]map[string]any, 0, len(bucketOrder))
		for _, gk := range bucketOrder {
			b := buckets[gk]
			row := map[string]any{
				"count": len(b.recs),
			}
			if groupField != nil {
				row["group"] = b.groupVal
				row[groupField.Name] = b.groupVal
			}
			for _, m := range metrics {
				if m.agg == "count" && m.field == nil {
					row[m.key] = len(b.recs)
					continue
				}
				if m.agg == "count" && m.field != nil {
					filled := 0
					for _, er := range b.recs {
						if !isEmptyCellVal(rawEvalCellValue(er, m.field)) {
							filled++
						}
					}
					row[m.key] = filled
					continue
				}
				var nums []float64
				for _, er := range b.recs {
					v := rawEvalCellValue(er, m.field)
					if v == nil || v == "" {
						continue
					}
					n := evalToNum(v)
					if !math.IsNaN(n) && !math.IsInf(n, 0) {
						nums = append(nums, n)
					}
				}
				if len(nums) == 0 {
					if m.agg == "sum" {
						row[m.key] = 0.0
					} else {
						row[m.key] = nil
					}
					continue
				}
				sum, minV, maxV := 0.0, nums[0], nums[0]
				for _, x := range nums {
					sum += x
					if x < minV {
						minV = x
					}
					if x > maxV {
						maxV = x
					}
				}
				switch m.agg {
				case "sum":
					row[m.key] = sum
				case "avg":
					row[m.key] = sum / float64(len(nums))
				case "min":
					row[m.key] = minV
				case "max":
					row[m.key] = maxV
				}
			}
			groupsOut = append(groupsOut, row)
		}

		return mcpToolResult(map[string]any{
			"table_id":      t.ID,
			"title":         t.Title,
			"total_matched": totalMatched,
			"groups":        groupsOut,
		}), true

	case "create_table_records":
		var in struct {
			TableID string `json:"table_id"`
			Records []struct {
				Fields   map[string]any `json:"fields"`
				Markdown string         `json:"markdown"`
			} `json:"records"`
			AutoCreateOptions *bool `json:"auto_create_options"`
		}
		if json.Unmarshal(rawArgs, &in) != nil || strings.TrimSpace(in.TableID) == "" {
			return mcpToolError("请提供有效的 table_id 与 records"), true
		}
		if len(in.Records) == 0 || len(in.Records) > 500 {
			return mcpToolError("records 数量需在 1..500 之间"), true
		}
		autoCreate := in.AutoCreateOptions == nil || *in.AutoCreateOptions
		tableID := strings.TrimSpace(in.TableID)

		tSchema, err := s.loadTableSchema(s.roDB(), tableID)
		if err != nil {
			return mcpToolError("多维表格不存在"), true
		}
		if _, err := s.requireNodeEdit(s.roDB(), tSchema.ID, grant.UserID, "多维表格不存在"); err != nil {
			return mcpToolError(err.Error()), true
		}
		cm := newMCPChoiceMutator(s, grant.UserID, tSchema, autoCreate)

		var maxSeq int64
		var maxSort float64
		_ = s.roDB().QueryRow(`SELECT COALESCE(MAX(seq), 0), COALESCE(MAX(sort), 0) FROM bt_records WHERE table_node_id = ?`, tableID).
			Scan(&maxSeq, &maxSort)

		type pendingDoc struct {
			recID string
			md    string
		}
		var recOps []tableOp
		var pendingDocs []pendingDoc
		type createdInfo struct {
			RecordID string `json:"record_id"`
			Seq      int64  `json:"seq"`
			DocID    string `json:"doc_id,omitempty"`
		}
		createdList := make([]createdInfo, 0, len(in.Records))

		for idx, item := range in.Records {
			coerced, cerr := cm.coerceInputFields(item.Fields, false)
			if cerr != nil {
				return mcpToolError(fmt.Sprintf("第 %d 条记录错误：%s", idx+1, cerr.Error())), true
			}
			rawData, _ := json.Marshal(coerced)
			recID := newID()
			seq := maxSeq + int64(idx+1)
			sortVal := maxSort + float64(idx+1)
			recOps = append(recOps, tableOp{
				Op:   "record.create",
				ID:   recID,
				Data: rawData,
				Seq:  &seq,
				Sort: &sortVal,
			})
			createdList = append(createdList, createdInfo{RecordID: recID, Seq: seq})
			if strings.TrimSpace(item.Markdown) != "" {
				pendingDocs = append(pendingDocs, pendingDoc{recID: recID, md: item.Markdown})
			}
		}

		allOps := append(cm.fieldUpdateOps(), recOps...)
		ts := now()
		var repoID string
		var newRev int64
		var docEvents []recordDocEvent
		touchedTables := []string{tableID}

		err = s.withTx(func(tx *sql.Tx) error {
			n, err := s.loadNode(tx, tableID)
			if err != nil || n.Type != "table" {
				return errors.New("多维表格不存在")
			}
			if _, err := s.requireNodeEdit(tx, n.ID, grant.UserID, "多维表格不存在"); err != nil {
				return err
			}
			repoID = n.RepoID
			batch := newOpBatchState(tx, tableID)
			defer batch.close()
			h := &historyWriter{tx: tx, tableID: tableID, t: ts, actor: actor, batch: batch}
			l := &linkSync{s: s, userID: grant.UserID, tx: tx, tableID: tableID, t: ts, batch: batch}
			for _, op := range allOps {
				if err := applyTableOp(tx, tableID, op, ts, h, l); err != nil {
					return err
				}
			}
			if err := h.capTouchedHistory(); err != nil {
				return err
			}
			for _, pd := range pendingDocs {
				docID, _, _, _, derr := s.ensureRecordDocTx(tx, tableID, pd.recID, "", pd.md, ts)
				if derr != nil {
					return derr
				}
				docEvents = append(docEvents, recordDocEvent{RecordID: pd.recID, DocID: docID})
				for i := range createdList {
					if createdList[i].RecordID == pd.recID {
						createdList[i].DocID = docID
					}
				}
			}
			if err := queueTableIndex(tx, tableID, ts); err != nil {
				return err
			}
			for other := range l.touched {
				_, _ = tx.Exec(`UPDATE nodes SET updated_at = ?, rev = rev + 1 WHERE id = ?`, ts, other)
				touchedTables = append(touchedTables, other)
			}
			if err := tx.QueryRow(`UPDATE nodes SET updated_at = ?, rev = rev + 1 WHERE id = ? RETURNING rev`, ts, tableID).Scan(&newRev); err != nil {
				return err
			}
			return touchRepo(tx, repoID, ts)
		})
		if err != nil {
			return mcpToolError(err.Error()), true
		}
		invalidateTableCache(s.roDB(), touchedTables...)

		s.emitTableOps(tableID, repoID, newRev, "", cid, allOps, nil)
		for _, de := range docEvents {
			deCopy := de
			s.emitTableOps(tableID, repoID, newRev, "", cid, []tableOp{}, &deCopy)
		}
		return mcpToolResult(map[string]any{
			"table_id":      tableID,
			"rev":           newRev,
			"created_count": len(createdList),
			"records":       createdList,
		}), true

	case "update_table_records":
		var in struct {
			TableID string `json:"table_id"`
			Updates []struct {
				RecordID string         `json:"record_id"`
				Fields   map[string]any `json:"fields"`
			} `json:"updates"`
			BaseRev           *int64 `json:"base_rev"`
			AutoCreateOptions *bool  `json:"auto_create_options"`
		}
		if json.Unmarshal(rawArgs, &in) != nil || strings.TrimSpace(in.TableID) == "" {
			return mcpToolError("请提供有效的 table_id 与 updates"), true
		}
		if len(in.Updates) == 0 || len(in.Updates) > 500 {
			return mcpToolError("updates 数量需在 1..500 之间"), true
		}
		autoCreate := in.AutoCreateOptions == nil || *in.AutoCreateOptions
		tableID := strings.TrimSpace(in.TableID)

		tSchema, err := s.loadTableSchema(s.roDB(), tableID)
		if err != nil {
			return mcpToolError("多维表格不存在"), true
		}
		if _, err := s.requireNodeEdit(s.roDB(), tSchema.ID, grant.UserID, "多维表格不存在"); err != nil {
			return mcpToolError(err.Error()), true
		}
		cm := newMCPChoiceMutator(s, grant.UserID, tSchema, autoCreate)

		var recOps []tableOp
		for idx, item := range in.Updates {
			rid := strings.TrimSpace(item.RecordID)
			if rid == "" {
				return mcpToolError(fmt.Sprintf("第 %d 项缺少 record_id", idx+1)), true
			}
			coerced, cerr := cm.coerceInputFields(item.Fields, true)
			if cerr != nil {
				return mcpToolError(fmt.Sprintf("记录 %s 错误：%s", rid, cerr.Error())), true
			}
			rawData, _ := json.Marshal(coerced)
			recOps = append(recOps, tableOp{
				Op:   "record.update",
				ID:   rid,
				Data: rawData,
			})
		}

		allOps := append(cm.fieldUpdateOps(), recOps...)
		ts := now()
		var repoID string
		var newRev, curRev int64
		errRevConflict := errors.New("rev_conflict")
		touchedTables := []string{tableID}

		err = s.withTx(func(tx *sql.Tx) error {
			if err := tx.QueryRow(`SELECT repo_id, rev FROM nodes WHERE id = ? AND type = 'table' AND deleted_at IS NULL`, tableID).Scan(&repoID, &curRev); err != nil {
				return errors.New("多维表格不存在")
			}
			if _, err := s.requireNodeEdit(tx, tableID, grant.UserID, "多维表格不存在"); err != nil {
				return err
			}
			if in.BaseRev != nil && *in.BaseRev != curRev {
				return errRevConflict
			}
			batch := newOpBatchState(tx, tableID)
			defer batch.close()
			h := &historyWriter{tx: tx, tableID: tableID, t: ts, actor: actor, batch: batch}
			l := &linkSync{s: s, userID: grant.UserID, tx: tx, tableID: tableID, t: ts, batch: batch}
			for _, op := range allOps {
				if err := applyTableOp(tx, tableID, op, ts, h, l); err != nil {
					return err
				}
			}
			if err := h.capTouchedHistory(); err != nil {
				return err
			}
			if err := queueTableIndex(tx, tableID, ts); err != nil {
				return err
			}
			for other := range l.touched {
				_, _ = tx.Exec(`UPDATE nodes SET updated_at = ?, rev = rev + 1 WHERE id = ?`, ts, other)
				touchedTables = append(touchedTables, other)
			}
			if err := tx.QueryRow(`UPDATE nodes SET updated_at = ?, rev = rev + 1 WHERE id = ? RETURNING rev`, ts, tableID).Scan(&newRev); err != nil {
				return err
			}
			return touchRepo(tx, repoID, ts)
		})
		if errors.Is(err, errRevConflict) {
			return mcpToolError(fmt.Sprintf("版本冲突：表格已在外部修改（当前 rev=%d，传入 base_rev=%d），请重新读取后再更新", curRev, *in.BaseRev)), true
		}
		if err != nil {
			return mcpToolError(err.Error()), true
		}
		invalidateTableCache(s.roDB(), touchedTables...)
		s.emitTableOps(tableID, repoID, newRev, "", cid, allOps, nil)
		return mcpToolResult(map[string]any{
			"table_id":      tableID,
			"rev":           newRev,
			"updated_count": len(in.Updates),
		}), true

	case "delete_table_records":
		var in struct {
			TableID   string   `json:"table_id"`
			RecordIDs []string `json:"record_ids"`
		}
		if json.Unmarshal(rawArgs, &in) != nil || strings.TrimSpace(in.TableID) == "" {
			return mcpToolError("请提供有效的 table_id 与 record_ids"), true
		}
		if len(in.RecordIDs) == 0 || len(in.RecordIDs) > 500 {
			return mcpToolError("record_ids 数量需在 1..500 之间"), true
		}
		tableID := strings.TrimSpace(in.TableID)
		ops := make([]tableOp, 0, len(in.RecordIDs))
		for _, rid := range in.RecordIDs {
			rid = strings.TrimSpace(rid)
			if rid != "" {
				ops = append(ops, tableOp{Op: "record.delete", ID: rid})
			}
		}
		ts := now()
		var repoID string
		var newRev int64
		touchedTables := []string{tableID}
		err := s.withTx(func(tx *sql.Tx) error {
			n, err := s.loadNode(tx, tableID)
			if err != nil || n.Type != "table" {
				return errors.New("多维表格不存在")
			}
			if _, err := s.requireNodeEdit(tx, n.ID, grant.UserID, "多维表格不存在"); err != nil {
				return err
			}
			repoID = n.RepoID
			batch := newOpBatchState(tx, tableID)
			defer batch.close()
			h := &historyWriter{tx: tx, tableID: tableID, t: ts, actor: actor, batch: batch}
			l := &linkSync{s: s, userID: grant.UserID, tx: tx, tableID: tableID, t: ts, batch: batch}
			for _, op := range ops {
				if err := applyTableOp(tx, tableID, op, ts, h, l); err != nil {
					return err
				}
			}
			if err := h.capTouchedHistory(); err != nil {
				return err
			}
			if err := queueTableIndex(tx, tableID, ts); err != nil {
				return err
			}
			for other := range l.touched {
				_, _ = tx.Exec(`UPDATE nodes SET updated_at = ?, rev = rev + 1 WHERE id = ?`, ts, other)
				touchedTables = append(touchedTables, other)
			}
			if err := tx.QueryRow(`UPDATE nodes SET updated_at = ?, rev = rev + 1 WHERE id = ? RETURNING rev`, ts, tableID).Scan(&newRev); err != nil {
				return err
			}
			return touchRepo(tx, repoID, ts)
		})
		if err != nil {
			return mcpToolError(err.Error()), true
		}
		invalidateTableCache(s.roDB(), touchedTables...)
		s.emitTableOps(tableID, repoID, newRev, "", cid, ops, nil)
		return mcpToolResult(map[string]any{
			"table_id":      tableID,
			"rev":           newRev,
			"deleted_count": len(ops),
		}), true

	case "manage_table_schema":
		var in struct {
			TableID    string `json:"table_id"`
			Operations []struct {
				Op      string         `json:"op"`
				ID      string         `json:"id"`
				Name    *string        `json:"name"`
				Type    *string        `json:"type"`
				Options map[string]any `json:"options"`
				Config  map[string]any `json:"config"`
				Sort    *float64       `json:"sort"`
			} `json:"operations"`
		}
		if json.Unmarshal(rawArgs, &in) != nil || strings.TrimSpace(in.TableID) == "" || len(in.Operations) == 0 {
			return mcpToolError("请提供有效的 table_id 与 operations"), true
		}
		tableID := strings.TrimSpace(in.TableID)
		tSchema, err := s.loadTableSchema(s.roDB(), tableID)
		if err != nil {
			return mcpToolError("多维表格不存在"), true
		}
		if _, err := s.requireNodeEdit(s.roDB(), tSchema.ID, grant.UserID, "多维表格不存在"); err != nil {
			return mcpToolError(err.Error()), true
		}

		liveFields := slices.Clone(tSchema.Fields)
		liveViews := slices.Clone(tSchema.Views)

		normalizeChoicesOpt := func(raw any) []evalChoice {
			var out []evalChoice
			arr, ok := raw.([]any)
			if !ok {
				return nil
			}
			for i, item := range arr {
				switch x := item.(type) {
				case string:
					if strings.TrimSpace(x) != "" {
						out = append(out, evalChoice{ID: newID(), Name: strings.TrimSpace(x), Color: i % 10})
					}
				case map[string]any:
					name, _ := x["name"].(string)
					if strings.TrimSpace(name) == "" {
						continue
					}
					cid, _ := x["id"].(string)
					if !reBTID.MatchString(cid) {
						cid = newID()
					}
					col := i % 10
					if cf, ok := x["color"].(float64); ok {
						col = int(cf)
					}
					out = append(out, evalChoice{ID: cid, Name: strings.TrimSpace(name), Color: col})
				}
			}
			return out
		}

		normalizeFieldOpts := func(opts map[string]any) (json.RawMessage, error) {
			if opts == nil {
				return nil, nil
			}
			cp := map[string]any{}
			for k, v := range opts {
				cp[k] = v
			}
			if rawChoices, ok := cp["choices"]; ok {
				cp["choices"] = normalizeChoicesOpt(rawChoices)
			}
			if linkRef, ok := cp["link"].(string); ok && linkRef != "" {
				if _, lf := resolveFieldFromSlice(liveFields, linkRef); lf != nil {
					cp["link"] = lf.ID
					// Also resolve target field name on the linked table if needed
					if targetRef, tok := cp["target"].(string); tok && targetRef != "" {
						var lo evalFieldOpts
						_ = json.Unmarshal(lf.Options, &lo)
						if lo.Table != "" {
							if lt, lerr := s.loadTableSchema(s.roDB(), lo.Table); lerr == nil && s.nodeRoleAlive(s.roDB(), lt.ID, grant.UserID).CanRead() {
								if _, tf := resolveFieldFromSlice(lt.Fields, targetRef); tf != nil {
									cp["target"] = tf.ID
								}
							}
						}
					}
				}
			}
			if expr, ok := cp["expr"].(string); ok && expr != "" {
				cp["expr"] = toStoredExpr(liveFields, expr)
			}
			b, err := json.Marshal(cp)
			return b, err
		}

		normalizeViewCfg := func(cfg map[string]any) json.RawMessage {
			if cfg == nil {
				return nil
			}
			cp := map[string]any{}
			for k, v := range cfg {
				cp[k] = v
			}
			for _, fKey := range []string{"kanbanField", "coverField", "dateField", "endField", "colorField", "progressField", "depField"} {
				if ref, ok := cp[fKey].(string); ok && ref != "" {
					if _, f := resolveFieldFromSlice(liveFields, ref); f != nil {
						cp[fKey] = f.ID
					}
				}
			}
			for _, exprKey := range []string{"kanbanExpr", "titleExpr"} {
				if expr, ok := cp[exprKey].(string); ok && expr != "" {
					cp[exprKey] = toStoredExpr(liveFields, expr)
				}
			}
			if hiddenArr, ok := cp["hidden"].([]any); ok {
				mapped := make([]string, 0, len(hiddenArr))
				for _, item := range hiddenArr {
					s := fmt.Sprint(item)
					if _, f := resolveFieldFromSlice(liveFields, s); f != nil {
						mapped = append(mapped, f.ID)
					} else {
						mapped = append(mapped, s)
					}
				}
				cp["hidden"] = mapped
			}
			if filterMap, ok := cp["filter"].(map[string]any); ok {
				if conds, ok := filterMap["conds"].([]any); ok {
					for _, cItem := range conds {
						if cm, ok := cItem.(map[string]any); ok {
							if opStr, _ := cm["op"].(string); opStr == "expr" {
								if valStr, ok := cm["value"].(string); ok {
									cm["value"] = toStoredExpr(liveFields, valStr)
								}
							} else if fRef, ok := cm["field"].(string); ok && fRef != "" {
								if _, f := resolveFieldFromSlice(liveFields, fRef); f != nil {
									cm["field"] = f.ID
								}
							}
						}
					}
				}
			}
			for _, ruleKey := range []string{"sorts", "groups"} {
				if rules, ok := cp[ruleKey].([]any); ok {
					for _, rItem := range rules {
						if rm, ok := rItem.(map[string]any); ok {
							if fRef, ok := rm["field"].(string); ok && fRef != "" {
								if _, f := resolveFieldFromSlice(liveFields, fRef); f != nil {
									rm["field"] = f.ID
								}
							}
							if exprStr, ok := rm["expr"].(string); ok && exprStr != "" {
								rm["expr"] = toStoredExpr(liveFields, exprStr)
							}
						}
					}
				}
			}
			b, _ := json.Marshal(cp)
			return b
		}

		var ops []tableOp
		for idx, item := range in.Operations {
			canonOp := strings.TrimSpace(item.Op)
			switch canonOp {
			case "create_field", "field.create":
				fid := strings.TrimSpace(item.ID)
				if fid == "" {
					fid = newID()
				}
				sortVal := float64(len(liveFields) + idx + 1)
				if item.Sort != nil {
					sortVal = *item.Sort
				}
				optRaw, oerr := normalizeFieldOpts(item.Options)
				if oerr != nil {
					return mcpToolError(oerr.Error()), true
				}
				if len(optRaw) == 0 {
					optRaw = json.RawMessage(`{}`)
				}
				fname := "字段"
				if item.Name != nil && strings.TrimSpace(*item.Name) != "" {
					fname = strings.TrimSpace(*item.Name)
				}
				ftype := ""
				if item.Type != nil {
					ftype = strings.TrimSpace(*item.Type)
				}
				ops = append(ops, tableOp{Op: "field.create", ID: fid, Name: &fname, Type: &ftype, Options: optRaw, Sort: &sortVal})
				liveFields = append(liveFields, Field{ID: fid, Name: fname, Type: ftype, Options: optRaw, Sort: sortVal})

			case "update_field", "field.update":
				ref := strings.TrimSpace(item.ID)
				if ref == "" && item.Name != nil {
					ref = strings.TrimSpace(*item.Name)
				}
				fIdx, existing := resolveFieldFromSlice(liveFields, ref)
				if existing == nil {
					return mcpToolError(fmt.Sprintf("找不到要更新的字段「%s」", ref)), true
				}
				optRaw, oerr := normalizeFieldOpts(item.Options)
				if oerr != nil {
					return mcpToolError(oerr.Error()), true
				}
				ops = append(ops, tableOp{Op: "field.update", ID: existing.ID, Name: item.Name, Type: item.Type, Options: optRaw, Sort: item.Sort})
				if item.Name != nil && strings.TrimSpace(*item.Name) != "" {
					liveFields[fIdx].Name = strings.TrimSpace(*item.Name)
				}
				if item.Type != nil {
					liveFields[fIdx].Type = *item.Type
				}
				if len(optRaw) > 0 {
					liveFields[fIdx].Options = optRaw
				}

			case "delete_field", "field.delete":
				ref := strings.TrimSpace(item.ID)
				if ref == "" && item.Name != nil {
					ref = strings.TrimSpace(*item.Name)
				}
				fIdx, existing := resolveFieldFromSlice(liveFields, ref)
				if existing == nil {
					return mcpToolError(fmt.Sprintf("找不到要删除的字段「%s」", ref)), true
				}
				ops = append(ops, tableOp{Op: "field.delete", ID: existing.ID})
				liveFields = slices.Delete(liveFields, fIdx, fIdx+1)

			case "create_view", "view.create":
				vid := strings.TrimSpace(item.ID)
				if vid == "" {
					vid = newID()
				}
				sortVal := float64(len(liveViews) + idx + 1)
				if item.Sort != nil {
					sortVal = *item.Sort
				}
				cfgRaw := normalizeViewCfg(item.Config)
				if len(cfgRaw) == 0 {
					cfgRaw = json.RawMessage(`{}`)
				}
				vname := "视图"
				if item.Name != nil && strings.TrimSpace(*item.Name) != "" {
					vname = strings.TrimSpace(*item.Name)
				}
				vtype := "grid"
				if item.Type != nil && strings.TrimSpace(*item.Type) != "" {
					vtype = strings.TrimSpace(*item.Type)
				}
				ops = append(ops, tableOp{Op: "view.create", ID: vid, Name: &vname, Type: &vtype, Config: cfgRaw, Sort: &sortVal})
				liveViews = append(liveViews, View{ID: vid, Name: vname, Type: vtype, Config: cfgRaw, Sort: sortVal})

			case "update_view", "view.update":
				ref := strings.TrimSpace(item.ID)
				if ref == "" && item.Name != nil {
					ref = strings.TrimSpace(*item.Name)
				}
				var targetVID string
				for _, v := range liveViews {
					if v.ID == ref || strings.EqualFold(strings.TrimSpace(v.Name), ref) {
						targetVID = v.ID
						break
					}
				}
				if targetVID == "" {
					return mcpToolError(fmt.Sprintf("找不到要更新的视图「%s」", ref)), true
				}
				cfgRaw := normalizeViewCfg(item.Config)
				ops = append(ops, tableOp{Op: "view.update", ID: targetVID, Name: item.Name, Config: cfgRaw, Sort: item.Sort})

			case "delete_view", "view.delete":
				ref := strings.TrimSpace(item.ID)
				if ref == "" && item.Name != nil {
					ref = strings.TrimSpace(*item.Name)
				}
				var targetVID string
				for _, v := range liveViews {
					if v.ID == ref || strings.EqualFold(strings.TrimSpace(v.Name), ref) {
						targetVID = v.ID
						break
					}
				}
				if targetVID == "" {
					return mcpToolError(fmt.Sprintf("找不到要删除的视图「%s」", ref)), true
				}
				ops = append(ops, tableOp{Op: "view.delete", ID: targetVID})

			default:
				return mcpToolError("不支持的 schema 操作：" + item.Op), true
			}
		}

		ts := now()
		var repoID string
		var newRev int64
		touchedTables := []string{tableID}
		err = s.withTx(func(tx *sql.Tx) error {
			n, err := s.loadNode(tx, tableID)
			if err != nil || n.Type != "table" {
				return errors.New("多维表格不存在")
			}
			if _, err := s.requireNodeEdit(tx, n.ID, grant.UserID, "多维表格不存在"); err != nil {
				return err
			}
			repoID = n.RepoID
			batch := newOpBatchState(tx, tableID)
			defer batch.close()
			h := &historyWriter{tx: tx, tableID: tableID, t: ts, actor: actor, batch: batch}
			l := &linkSync{s: s, userID: grant.UserID, tx: tx, tableID: tableID, t: ts, batch: batch}
			for _, op := range ops {
				if err := applyTableOp(tx, tableID, op, ts, h, l); err != nil {
					return err
				}
			}
			if err := h.capTouchedHistory(); err != nil {
				return err
			}
			if err := queueTableIndex(tx, tableID, ts); err != nil {
				return err
			}
			for other := range l.touched {
				_, _ = tx.Exec(`UPDATE nodes SET updated_at = ?, rev = rev + 1 WHERE id = ?`, ts, other)
				touchedTables = append(touchedTables, other)
			}
			if err := tx.QueryRow(`UPDATE nodes SET updated_at = ?, rev = rev + 1 WHERE id = ? RETURNING rev`, ts, tableID).Scan(&newRev); err != nil {
				return err
			}
			return touchRepo(tx, repoID, ts)
		})
		if err != nil {
			return mcpToolError(err.Error()), true
		}
		invalidateTableCache(s.roDB(), touchedTables...)
		s.emitTableOps(tableID, repoID, newRev, "", cid, ops, nil)

		updatedSchema, _ := s.loadTableSchema(s.roDB(), tableID)
		return mcpToolResult(map[string]any{
			"table_id": tableID,
			"rev":      newRev,
			"fields":   updatedSchema.Fields,
			"views":    updatedSchema.Views,
		}), true

	case "read_record_doc":
		var in struct {
			TableID    string `json:"table_id"`
			RecordID   string `json:"record_id"`
			OffsetLine int    `json:"offset_line"`
			MaxLines   int    `json:"max_lines"`
		}
		if json.Unmarshal(rawArgs, &in) != nil || strings.TrimSpace(in.TableID) == "" || strings.TrimSpace(in.RecordID) == "" {
			return mcpToolError("请提供 table_id 与 record_id"), true
		}
		tableID, recordID := strings.TrimSpace(in.TableID), strings.TrimSpace(in.RecordID)
		tn, terr := s.loadNode(s.roDB(), tableID)
		if terr != nil || tn.Type != "table" || !s.nodeRoleAlive(s.roDB(), tn.ID, grant.UserID).CanRead() {
			return mcpToolError("表格或记录不存在"), true
		}
		var docID, rawData string
		var seq int64
		err := s.roDB().QueryRow(`SELECT COALESCE(br.doc_id, ''), br.seq, br.data
FROM bt_records br
JOIN nodes tn ON tn.id = br.table_node_id
WHERE br.table_node_id = ? AND br.id = ? AND tn.type = 'table' AND tn.deleted_at IS NULL`,
			tableID, recordID).Scan(&docID, &seq, &rawData)
		if err != nil {
			return mcpToolError("表格或记录不存在"), true
		}
		if docID == "" {
			return mcpToolResult(map[string]any{
				"table_id":        tableID,
				"record_id":       recordID,
				"doc_id":          "",
				"has_doc":         false,
				"title":           computeRecordPrimaryTitle(s.roDB(), tableID, seq, rawData),
				"markdown":        "",
				"start_line":      1,
				"end_line":        0,
				"total_lines":     0,
				"has_more":        false,
				"base_updated_at": int64(0),
			}), true
		}
		d, err := s.loadDoc(docID)
		if err != nil {
			return mcpToolError("记录文档不存在"), true
		}
		chunk, startL, endL, totalL, more, nextOff := sliceBoundedLines(d.Markdown, in.OffsetLine, in.MaxLines)
		return mcpToolResult(map[string]any{
			"table_id":        tableID,
			"record_id":       recordID,
			"doc_id":          d.ID,
			"has_doc":         true,
			"title":           d.Title,
			"markdown":        chunk,
			"start_line":      startL,
			"end_line":        endL,
			"total_lines":     totalL,
			"has_more":        more,
			"next_offset":     nextOff,
			"base_updated_at": d.ContentUpdatedAt,
		}), true

	case "update_record_doc":
		var in struct {
			TableID        string  `json:"table_id"`
			RecordID       string  `json:"record_id"`
			Title          *string `json:"title"`
			Markdown       *string `json:"markdown"`
			AppendMarkdown *string `json:"append_markdown"`
			BaseUpdatedAt  *int64  `json:"base_updated_at"`
			Snapshot       bool    `json:"snapshot"`
		}
		if json.Unmarshal(rawArgs, &in) != nil || strings.TrimSpace(in.TableID) == "" || strings.TrimSpace(in.RecordID) == "" {
			return mcpToolError("请提供 table_id 与 record_id"), true
		}
		if in.Markdown != nil && in.AppendMarkdown != nil {
			return mcpToolError("markdown 与 append_markdown 不能同时传入"), true
		}
		tableID, recordID := strings.TrimSpace(in.TableID), strings.TrimSpace(in.RecordID)
		errConflict := errors.New("conflict")
		var (
			docID      string
			repoID     string
			tableRev   int64
			docRev     int64
			created    bool
			updatedAt  int64
			currentAt  int64
			finalTitle string
		)
		ts := now()
		err := s.withTx(func(tx *sql.Tx) error {
			tn, terr := s.loadNode(tx, tableID)
			if terr != nil || tn.Type != "table" {
				return errors.New("多维表格不存在")
			}
			if _, perr := s.requireNodeEdit(tx, tn.ID, grant.UserID, "多维表格不存在"); perr != nil {
				return perr
			}
			var existingDocID string
			if err := tx.QueryRow(`SELECT COALESCE(doc_id, '') FROM bt_records WHERE table_node_id = ? AND id = ?`, tableID, recordID).Scan(&existingDocID); err != nil {
				return errors.New("记录不存在")
			}
			var alive int
			if existingDocID != "" {
				_ = tx.QueryRow(`SELECT COUNT(*) FROM nodes WHERE id = ? AND type = 'record_doc' AND deleted_at IS NULL`, existingDocID).Scan(&alive)
			}
			if existingDocID == "" || alive == 0 {
				if in.BaseUpdatedAt != nil && *in.BaseUpdatedAt != 0 {
					currentAt = 0
					return errConflict
				}
				initMD := ""
				if in.Markdown != nil {
					initMD = *in.Markdown
				} else if in.AppendMarkdown != nil {
					initMD = *in.AppendMarkdown
				}
				initTitle := ""
				if in.Title != nil {
					initTitle = strings.TrimSpace(*in.Title)
				}
				var derr error
				docID, repoID, tableRev, created, derr = s.ensureRecordDocTx(tx, tableID, recordID, initTitle, initMD, ts)
				if derr != nil {
					return derr
				}
				_ = tx.QueryRow(`SELECT title FROM nodes WHERE id = ?`, docID).Scan(&finalTitle)
				updatedAt = ts
				docRev = 1
				return nil
			}

			docID = existingDocID
			n, err := s.loadNode(tx, docID)
			if err != nil {
				return errors.New("记录文档不存在")
			}
			repoID = n.RepoID
			var md string
			if err := tx.QueryRow(`SELECT markdown, rev, updated_at FROM doc_contents WHERE node_id = ?`, docID).Scan(&md, &docRev, &currentAt); err != nil {
				return err
			}
			if in.BaseUpdatedAt != nil && *in.BaseUpdatedAt != currentAt {
				return errConflict
			}
			updatedAt = ts
			if updatedAt <= currentAt {
				updatedAt = currentAt + 1
			}
			docRev++
			oldTitle := n.Title
			if in.Title != nil {
				n.Title = strings.TrimSpace(*in.Title)
			}
			finalTitle = n.Title
			if in.Markdown != nil {
				md = *in.Markdown
			} else if in.AppendMarkdown != nil {
				sep := "\n\n"
				if strings.TrimSpace(md) == "" {
					sep = ""
				}
				md = strings.TrimRight(md, "\n") + sep + *in.AppendMarkdown
			}
			if err := renameLinks(tx, docID, n.Type, oldTitle, n.Title); err != nil {
				return err
			}
			if _, err := tx.Exec(`UPDATE nodes SET title = ?, rev = rev + 1, updated_at = ? WHERE id = ?`, n.Title, updatedAt, docID); err != nil {
				return err
			}
			if _, err := tx.Exec(`UPDATE doc_contents SET markdown = ?, rev = ?, updated_at = ? WHERE node_id = ?`, md, docRev, updatedAt, docID); err != nil {
				return err
			}
			if err := indexDoc(tx, docID, n.Title, md, updatedAt); err != nil {
				return err
			}
			if err := touchRepo(tx, repoID, updatedAt); err != nil {
				return err
			}
			_, lastAt, _, verr := latestVersion(tx, docID)
			if in.Snapshot || errors.Is(verr, sql.ErrNoRows) || updatedAt-lastAt >= versionInterval {
				if same, err := sameAsLatest(tx, docID, md); err == nil && !same {
					return addVersion(tx, docID, n.Title, md, updatedAt)
				}
			}
			return nil
		})
		if errors.Is(err, errConflict) {
			return mcpToolError(fmt.Sprintf("版本冲突：记录文档已在外部修改（最新 base_updated_at=%d），请先调用 read_record_doc 重新读取", currentAt)), true
		}
		if err != nil {
			return mcpToolError(err.Error()), true
		}
		if created {
			s.emitTableOps(tableID, repoID, tableRev, "", cid, []tableOp{}, &recordDocEvent{
				RecordID: recordID,
				DocID:    docID,
			})
		}
		s.emitDocUpdated(docID, repoID, finalTitle, updatedAt, docRev, cid)
		return mcpToolResult(map[string]any{
			"table_id":        tableID,
			"record_id":       recordID,
			"doc_id":          docID,
			"title":           finalTitle,
			"rev":             docRev,
			"base_updated_at": updatedAt,
		}), true
	}
	return nil, false
}
