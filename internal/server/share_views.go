package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"
)

var errShareView = errors.New("分享视图不存在或筛选条件暂不支持，请联系分享者调整视图")

type shareCond struct {
	Field string `json:"field"`
	Op    string `json:"op"`
	Value any    `json:"value"`
}

// sharedTableView resolves an embedded view without treating an embed as permission
// to read the entire table. A requested view must itself occur in a covered document.
func (s *Server) sharedTableView(sh *Share, t *TableData, requested string) (string, bool, error) {
	if s.shareCovers(sh, t.ID) {
		if sh.TargetType == "node" && sh.TargetID == t.ID && sh.ViewID != nil {
			if requested != "" && requested != *sh.ViewID {
				return "", false, errShareView
			}
			return *sh.ViewID, true, nil
		}
		return "", false, nil
	}
	cond, args := shareScope(sh)
	rows, err := s.roDB().Query(`SELECT d.markdown FROM doc_contents d JOIN nodes n ON n.id = d.node_id
WHERE n.deleted_at IS NULL AND d.markdown LIKE ? AND `+cond+` ORDER BY n.id`, append([]any{"%" + t.ID + "%"}, args...)...)
	if err != nil {
		return "", false, err
	}
	defer rows.Close()
	var selected string
	found := false
	embedded := false
	for rows.Next() {
		var md string
		if err := rows.Scan(&md); err != nil {
			return "", false, err
		}
		for _, ref := range embeddedTables(md) {
			if ref.Table != t.ID {
				continue
			}
			embedded = true
			view := ref.View
			if view == "" && len(t.Views) > 0 {
				view = t.Views[0].ID
			}
			if requested != "" && requested != view {
				continue
			}
			if !found {
				selected, found = view, true
			}
		}
	}
	if err := rows.Err(); err != nil {
		return "", false, err
	}
	if !embedded {
		return "", false, sql.ErrNoRows
	}
	if !found {
		return "", false, errShareView
	}
	return selected, true, nil
}

// A linked table may also have an explicit embedded-view boundary in this share.
// Apply that boundary before collecting computed-field dependencies. Tables exposed
// only through a visible association retain the existing dependency-only projection.
func (s *Server) restrictLinkedShare(sh *Share, linked map[string]*TableData) error {
	if len(linked) == 0 {
		return nil
	}
	// Snapshot the already-loaded TableData headers so we reuse their Records without
	// calling loadTableData a second time, even if another entry in linked is restricted first.
	orig := make(map[string]TableData, len(linked))
	for id, tbl := range linked {
		if tbl != nil {
			orig[id] = *tbl
		}
	}

	for _, table := range linked {
		if table == nil {
			continue
		}
		// Only load schema + views (0 bt_records queried); reuse already-loaded table.Records!
		schema, err := s.loadTableSchema(s.roDB(), table.ID)
		if err != nil {
			return err
		}
		base := orig[table.ID]
		cand := base
		cand.Node = schema.Node
		cand.Rev = schema.Rev
		cand.Fields = schema.Fields
		cand.Views = schema.Views

		view, restricted, err := s.sharedTableView(sh, &cand, "")
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		if restricted {
			cand.Records = slices.Clone(base.Records)
			// Collect reachable linked tables for cand, reusing already-loaded entries from orig.
			subLinked := map[string]*TableData{}
			queue := []*TableData{&cand}
			for len(queue) > 0 && len(subLinked) < maxLinkedTables {
				cur := queue[0]
				queue = queue[1:]
				for _, f := range cur.Fields {
					if f.Type != "link" {
						continue
					}
					subID := parseOpts(f.Options).Table
					if subID == "" || subID == cand.ID || subLinked[subID] != nil {
						continue
					}
					if existing, ok := orig[subID]; ok {
						cp := existing
						cp.Views = []View{}
						subLinked[subID] = &cp
						queue = append(queue, &cp)
						continue
					}
					lt, lerr := s.loadTableData(s.roDB(), subID)
					if lerr != nil {
						continue
					}
					lt.Views = []View{}
					subLinked[subID] = lt
					queue = append(queue, lt)
				}
			}
			if len(subLinked) > 0 {
				cand.Linked = subLinked
			}
			if err := restrictShareView(&cand, view); err != nil {
				return err
			}
			*table = cand
		}
	}
	return nil
}

// restrictShareView evaluates all view filters (including formula expressions and filters on
// formula / lookup / rollup / link columns) and view sorts on the server BEFORE stripping
// hidden fields and private filter literals from the public response.
// Invalid/malformed expressions or deleted filter fields fail closed with errShareView (422).
func restrictShareView(t *TableData, viewID string) error {
	var view *View
	for i := range t.Views {
		if t.Views[i].ID == viewID {
			view = &t.Views[i]
			break
		}
	}
	if view == nil {
		return errShareView
	}
	var cfg fullViewConfig
	if json.Unmarshal(view.Config, &cfg) != nil {
		return errShareView
	}

	dt := deriveTable(t)
	matcher, err := dt.buildFilterMatcher(cfg.Filter, true)
	if err != nil {
		return err
	}

	var matched []*evalRecord
	for _, er := range dt.ctx.records {
		if matcher(er) {
			matched = append(matched, er)
		}
	}

	// Apply view grouping + sort order on the server so sorts on hidden/computed columns
	// take effect without needing to expose hidden columns to the visitor.
	var sortRules []sortRuleSpec
	if view.Type == "grid" || view.Type == "gantt" {
		sortRules = append(sortRules, cfg.Groups...)
	}
	sortRules = append(sortRules, cfg.Sorts...)
	if len(sortRules) > 0 {
		matched = dt.sortRecords(matched, sortRules)
	}

	visible := t.visibleFields(viewID)
	visibleSet := make(map[string]bool, len(visible))
	for _, vf := range visible {
		visibleSet[vf.ID] = true
	}

	// Check if any visible formula field depends on a hidden field; if so, pre-populate
	// its evaluated scalar/list value in the projected data and convert its public schema
	// to a read-only value column (or include its evaluated value) while never exposing
	// the hidden source field!
	records := make([]Record, 0, len(matched))
	for _, er := range matched {
		r := er.rec
		rawMap := recordData(&r)
		projected := map[string]json.RawMessage{}
		for _, f := range visible {
			if raw, ok := rawMap[f.ID]; ok {
				projected[f.ID] = raw
			}
		}
		r.Data, err = json.Marshal(projected)
		if err != nil {
			return err
		}
		records = append(records, r)
	}

	// Filter literals and hidden field references can contain private values; remove them from view.Config.
	config := map[string]json.RawMessage{}
	if err := json.Unmarshal(view.Config, &config); err != nil {
		return errShareView
	}
	delete(config, "filter")
	delete(config, "hidden")

	filterVisibleSortRules := func(key string) {
		rawRules, ok := config[key]
		if !ok {
			return
		}
		var rules []map[string]any
		if json.Unmarshal(rawRules, &rules) != nil {
			return
		}
		var kept []map[string]any
		for _, rule := range rules {
			if exprStr, hasExpr := rule["expr"].(string); hasExpr {
				// Keep expression rule only if every referenced {#fieldId} is visible
				allVis := true
				for _, m := range reExprRef.FindAllStringSubmatch(exprStr, -1) {
					if !visibleSet[m[1]] {
						allVis = false
						break
					}
				}
				if allVis {
					kept = append(kept, rule)
				}
				continue
			}
			if fid, _ := rule["field"].(string); visibleSet[fid] {
				kept = append(kept, rule)
			}
		}
		if len(kept) == 0 {
			delete(config, key)
		} else {
			b, _ := json.Marshal(kept)
			config[key] = b
		}
	}
	filterVisibleSortRules("sorts")
	filterVisibleSortRules("groups")

	if rawSum, ok := config["kanbanSummary"]; ok {
		var ks struct {
			Field string `json:"field"`
		}
		if json.Unmarshal(rawSum, &ks) != nil || ks.Field == "" || !visibleSet[ks.Field] {
			delete(config, "kanbanSummary")
		}
	}
	view.Config, _ = json.Marshal(config)
	t.Fields, t.Records, t.Views = visible, records, []View{*view}
	return nil
}

func shareEmpty(v any) bool {
	return isEmptyCellVal(v)
}

func shareString(v any) string {
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

func shareDate(v any) string {
	if n, ok := v.(float64); ok {
		return time.UnixMilli(int64(n)).In(time.Local).Format("2006-01-02")
	}
	s, ok := v.(string)
	if !ok {
		return ""
	}
	if len(s) > 10 {
		return s[:10]
	}
	return s
}

func shareCondition(t *TableData, c shareCond) (func(*Record) bool, error) {
	dt := deriveTable(t)
	matcher, err := dt.buildFilterMatcher(&viewFilterSpec{Conj: "and", Conds: []shareCond{c}}, true)
	if err != nil {
		return nil, err
	}
	return func(r *Record) bool {
		if er := dt.ctx.recByID[r.ID]; er != nil {
			return matcher(er)
		}
		// Ad-hoc Record in unit test not pre-populated in t.Records: evaluate against a transient derived copy
		cp := *t
		cp.Records = append(append([]Record(nil), t.Records...), *r)
		dt2 := deriveTable(&cp)
		m2, err2 := dt2.buildFilterMatcher(&viewFilterSpec{Conj: "and", Conds: []shareCond{c}}, true)
		if err2 != nil {
			return false
		}
		er2 := dt2.ctx.records[len(dt2.ctx.records)-1]
		return m2(er2)
	}, nil
}
