package server

import (
	"archive/zip"
	"bufio"
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"errors"
	"io"
	"math"
	"mime"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// A table embedded in a document: ```table {"table":"<id>","view":"<view id>"} ```
var reTableEmbed = regexp.MustCompile("(?s)```[ \\t]*table[ \\t]*\\r?\\n(.*?)\\r?\\n[ \\t]*```")

type tableEmbed struct {
	Table string `json:"table"`
	View  string `json:"view"`
}

func embeddedTables(md string) []tableEmbed {
	var out []tableEmbed
	for _, m := range reTableEmbed.FindAllStringSubmatch(md, -1) {
		var e tableEmbed
		if json.Unmarshal([]byte(strings.TrimSpace(m[1])), &e) == nil && e.Table != "" {
			out = append(out, e)
		}
	}
	return out
}

type fieldOptions struct {
	Precision *int `json:"precision"`
	Choices   []struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"choices"`
}

type viewConfig struct {
	Hidden []string `json:"hidden"`
	Order  []string `json:"order"`
}

type attValue struct {
	Name string `json:"name"`
	URL  string `json:"url"`
}

// visibleFields returns the fields a view shows, in its column order.
func (t *TableData) visibleFields(viewID string) []Field {
	var cfg viewConfig
	for _, v := range t.Views {
		if v.ID == viewID || viewID == "" {
			json.Unmarshal(v.Config, &cfg)
			break
		}
	}
	hidden := map[string]bool{}
	for _, id := range cfg.Hidden {
		hidden[id] = true
	}
	pos := map[string]int{}
	for i, id := range cfg.Order {
		pos[id] = i + 1
	}
	fields := make([]Field, 0, len(t.Fields))
	for i, f := range t.Fields {
		// the primary field is always shown, first
		if i == 0 || !hidden[f.ID] {
			fields = append(fields, f)
		}
	}
	rank := func(i int) int {
		if i == 0 {
			return -1
		}
		if p, ok := pos[fields[i].ID]; ok {
			return p
		}
		return 1 << 20
	}
	// stable insertion sort: fields are few
	for i := 1; i < len(fields); i++ {
		for j := i; j > 0 && rank(j) < rank(j-1); j-- {
			fields[j], fields[j-1] = fields[j-1], fields[j]
		}
	}
	return fields
}

var mdBracketEscaper = strings.NewReplacer("[", `\[`, "]", `\]`)

// cellText renders a value as plain text (kept for legacy callers in tables_links.go);
// bulk exports route through exportCellFromDerived with O(1) pre-parsed options & zero JSON unmarshals.
func cellText(f *Field, r *Record, data map[string]json.RawMessage, markdown bool) string {
	switch f.Type {
	case "autonumber":
		return strconv.FormatInt(r.Seq, 10)
	case "created_time":
		return time.UnixMilli(r.CreatedAt).Format("2006-01-02 15:04")
	case "modified_time":
		return time.UnixMilli(r.UpdatedAt).Format("2006-01-02 15:04")
	}
	raw, ok := data[f.ID]
	if !ok || string(raw) == "null" {
		return ""
	}
	var opts fieldOptions
	json.Unmarshal(f.Options, &opts)
	choice := func(id string) string {
		for _, c := range opts.Choices {
			if c.ID == id {
				return c.Name
			}
		}
		return ""
	}
	switch f.Type {
	case "rating":
		var v float64
		if json.Unmarshal(raw, &v) != nil {
			return ""
		}
		return strconv.FormatFloat(v, 'f', -1, 64)
	case "progress":
		var v float64
		if json.Unmarshal(raw, &v) != nil {
			return ""
		}
		prec := 0
		if opts.Precision != nil {
			prec = *opts.Precision
		}
		return strconv.FormatFloat(v*100, 'f', prec, 64) + "%"
	case "number":
		var v float64
		if json.Unmarshal(raw, &v) != nil {
			return ""
		}
		prec := -1
		if opts.Precision != nil {
			prec = *opts.Precision
		}
		return strconv.FormatFloat(v, 'f', prec, 64)
	case "select":
		var id string
		json.Unmarshal(raw, &id)
		return choice(id)
	case "multiselect":
		var ids []string
		json.Unmarshal(raw, &ids)
		names := make([]string, 0, len(ids))
		for _, id := range ids {
			if n := choice(id); n != "" {
				names = append(names, n)
			}
		}
		return strings.Join(names, ", ")
	case "checkbox":
		var b bool
		json.Unmarshal(raw, &b)
		if b {
			return "✓"
		}
		return ""
	case "attachment":
		var atts []attValue
		json.Unmarshal(raw, &atts)
		parts := make([]string, 0, len(atts))
		for _, a := range atts {
			if markdown && a.URL != "" {
				parts = append(parts, "["+mdBracketEscaper.Replace(a.Name)+"]("+a.URL+")")
			} else {
				parts = append(parts, a.Name)
			}
		}
		return strings.Join(parts, ", ")
	default:
		var v string
		if json.Unmarshal(raw, &v) != nil {
			return strings.Trim(string(raw), `"`)
		}
		return v
	}
}

func recordData(r *Record) map[string]json.RawMessage {
	m := map[string]json.RawMessage{}
	json.Unmarshal(r.Data, &m)
	return m
}

const maxEmbedRows = 500

// exportCellFromDerived formats a cell directly from pre-parsed evalField options & columnar evalRecord
// with zero per-cell json.Unmarshal(f.Options) and zero per-row json.Unmarshal(r.Data).
func exportCellFromDerived(ef *evalField, er *evalRecord, markdown bool) string {
	if ef == nil || er == nil {
		return ""
	}
	if isDerivedFieldType(ef.Type) || ef.Type == "link" {
		return evalDisplayText(ef, rawEvalCellValue(er, ef))
	}
	switch ef.Type {
	case "autonumber":
		return strconv.FormatInt(er.rec.Seq, 10)
	case "created_time":
		return time.UnixMilli(er.rec.CreatedAt).Format("2006-01-02 15:04")
	case "modified_time":
		return time.UnixMilli(er.rec.UpdatedAt).Format("2006-01-02 15:04")
	case "multiselect":
		if er.data == nil && er.ctx != nil && er.ctx.store != nil && ef.colIdx >= 0 && ef.colIdx < len(er.ctx.store.cols) && er.row >= 0 {
			col := &er.ctx.store.cols[ef.colIdx]
			if col.sparse == nil {
				n := col.listLen(er.row)
				if n == 0 {
					return ""
				}
				names := make([]string, 0, n)
				col.forEachListStr(er.row, func(id string) {
					if name, ok := ef.choiceName(id); ok && name != "" {
						names = append(names, name)
					}
				})
				return strings.Join(names, ", ")
			}
		}
	}

	val := rawEvalCellValue(er, ef)
	if val == nil {
		return ""
	}
	switch ef.Type {
	case "rating":
		n, ok := val.(float64)
		if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
			return ""
		}
		return strconv.FormatFloat(n, 'f', -1, 64)
	case "progress":
		n, ok := val.(float64)
		if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
			return ""
		}
		prec := 0
		if ef.opts.Precision != nil {
			prec = *ef.opts.Precision
		}
		return strconv.FormatFloat(n*100, 'f', prec, 64) + "%"
	case "number":
		n, ok := val.(float64)
		if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
			return ""
		}
		prec := -1
		if ef.opts.Precision != nil {
			prec = *ef.opts.Precision
		}
		return strconv.FormatFloat(n, 'f', prec, 64)
	case "select":
		id, ok := val.(string)
		if !ok || id == "" {
			return ""
		}
		name, _ := ef.choiceName(id)
		return name
	case "multiselect":
		ids := toStringListAny(val)
		names := make([]string, 0, len(ids))
		for _, id := range ids {
			if name, ok := ef.choiceName(id); ok && name != "" {
				names = append(names, name)
			}
		}
		return strings.Join(names, ", ")
	case "checkbox":
		if b, _ := val.(bool); b {
			return "✓"
		}
		return ""
	case "attachment":
		arr, ok := val.([]any)
		if !ok || len(arr) == 0 {
			return ""
		}
		parts := make([]string, 0, len(arr))
		for _, item := range arr {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			name, _ := m["name"].(string)
			urlStr, _ := m["url"].(string)
			if markdown && urlStr != "" {
				parts = append(parts, "["+mdBracketEscaper.Replace(name)+"]("+urlStr+")")
			} else {
				parts = append(parts, name)
			}
		}
		return strings.Join(parts, ", ")
	default:
		if s, ok := val.(string); ok {
			return s
		}
		return evalToStr(val)
	}
}

func (dt *derivedTable) viewEvalRecords(viewID string) []*evalRecord {
	recs := dt.ctx.records
	if viewID == "" {
		return recs
	}
	for i := range dt.raw.Views {
		if dt.raw.Views[i].ID == viewID {
			var vcfg fullViewConfig
			_ = json.Unmarshal(dt.raw.Views[i].Config, &vcfg)
			if matcher, err := dt.buildFilterMatcher(vcfg.Filter, false); err == nil && matcher != nil {
				filtered := make([]*evalRecord, 0, len(recs))
				for _, er := range recs {
					if matcher(er) {
						filtered = append(filtered, er)
					}
				}
				recs = filtered
			}
			var rules []sortRuleSpec
			if dt.raw.Views[i].Type == "grid" || dt.raw.Views[i].Type == "gantt" {
				rules = append(rules, vcfg.Groups...)
			}
			rules = append(rules, vcfg.Sorts...)
			recs = dt.sortRecords(recs, rules)
			break
		}
	}
	return recs
}

// markdown renders a view of the table as a GFM table (including server-evaluated formulas, lookups, rollups, view filters, and sorts).
func (t *TableData) markdown(viewID string) string {
	dt := deriveTable(t)
	return dt.markdown(viewID)
}

func (dt *derivedTable) markdown(viewID string) string {
	fields := dt.raw.visibleFields(viewID)
	efs := make([]*evalField, len(fields))
	for i := range fields {
		efs[i] = dt.ctx.byID[fields[i].ID]
	}
	recs := dt.viewEvalRecords(viewID)

	esc := strings.NewReplacer("|", `\|`, "\r\n", "<br>", "\n", "<br>")
	var b strings.Builder
	b.WriteString("|")
	for _, f := range fields {
		b.WriteString(" " + esc.Replace(f.Name) + " |")
	}
	b.WriteString("\n|")
	for range fields {
		b.WriteString(" --- |")
	}
	for i, er := range recs {
		if i == maxEmbedRows {
			break
		}
		b.WriteString("\n|")
		for j := range efs {
			b.WriteString(" " + esc.Replace(exportCellFromDerived(efs[j], er, true)) + " |")
		}
	}
	return b.String()
}

// writeCSV streams every field and record as UTF-8 CSV with BOM directly to w in constant memory.
func (t *TableData) writeCSV(w io.Writer) error {
	return deriveTable(t).writeCSV(w, "")
}

func (dt *derivedTable) writeCSV(w io.Writer, viewID string) error {
	var fields []Field
	var recs []*evalRecord
	if viewID != "" {
		fields = dt.raw.visibleFields(viewID)
		recs = dt.viewEvalRecords(viewID)
	} else {
		fields = dt.raw.Fields
		recs = dt.ctx.records
	}
	efs := make([]*evalField, len(fields))
	for i := range fields {
		efs[i] = dt.ctx.byID[fields[i].ID]
	}

	if _, err := io.WriteString(w, "\uFEFF"); err != nil {
		return err
	}
	cw := csv.NewWriter(w)
	cw.UseCRLF = true

	row := make([]string, len(fields))
	for i, f := range fields {
		row[i] = f.Name
	}
	if err := cw.Write(row); err != nil {
		return err
	}
	for i, er := range recs {
		for j, ef := range efs {
			row[j] = exportCellFromDerived(ef, er, false)
		}
		if err := cw.Write(row); err != nil {
			return err
		}
		if (i+1)&255 == 0 {
			cw.Flush()
			if err := cw.Error(); err != nil {
				return err
			}
		}
	}
	cw.Flush()
	return cw.Error()
}

// csv renders every field and record (UTF-8 with BOM so Excel detects the encoding, including server-evaluated formulas).
func (t *TableData) csv() string {
	var sb strings.Builder
	_ = t.writeCSV(&sb)
	return sb.String()
}

// ---------- Zero-Dependency Streaming XLSX Export (OOXML + SharedStrings) ----------

const (
	xlsxStyleHeader   = 1
	xlsxStyleDate     = 2
	xlsxStyleDateTime = 3
	xlsxStylePercent  = 4
	xlsxStyleWrap     = 5
	xlsxMaxSharedStrs = 65536
)

const xlsxXMLHeader = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` + "\n"

const xlsxStylesXML = xlsxXMLHeader + `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
	`<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm"/></numFmts>` +
	`<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
	`<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
	`<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
	`<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
	`<cellXfs count="6">` +
	`<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
	`<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
	`<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
	`<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
	`<xf numFmtId="9" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
	`<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf>` +
	`</cellXfs></styleSheet>`

const xlsxContentTypesXML = xlsxXMLHeader + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
	`<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
	`<Default Extension="xml" ContentType="application/xml"/>` +
	`<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
	`<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
	`<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
	`<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` +
	`</Types>`

const xlsxRootRelsXML = xlsxXMLHeader + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
	`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
	`</Relationships>`

const xlsxWorkbookRelsXML = xlsxXMLHeader + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
	`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
	`<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
	`<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
	`</Relationships>`

func xlsxColLetters(col int) string {
	var buf [4]byte
	pos := len(buf)
	for n := col + 1; n > 0; n = (n - 1) / 26 {
		pos--
		buf[pos] = byte('A' + (n-1)%26)
	}
	return string(buf[pos:])
}

func writeXLSXXMLEscaped(bw *bufio.Writer, s string) {
	for _, r := range s {
		if (r < 0x20 && r != '\t' && r != '\n' && r != '\r') || r == 0xFFFE || r == 0xFFFF {
			continue
		}
		switch r {
		case '&':
			_, _ = bw.WriteString("&amp;")
		case '<':
			_, _ = bw.WriteString("&lt;")
		case '>':
			_, _ = bw.WriteString("&gt;")
		case '"':
			_, _ = bw.WriteString("&quot;")
		default:
			_, _ = bw.WriteRune(r)
		}
	}
}

func xlsxExcelSerial(v any) (float64, bool) {
	var tm time.Time
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0, false
		}
		tm = time.UnixMilli(int64(x)).In(time.Local)
	case string:
		parsed, _, ok := parseBitableDateRaw(x)
		if !ok {
			return 0, false
		}
		tm = parsed
	default:
		return 0, false
	}
	utcMs := time.Date(tm.Year(), tm.Month(), tm.Day(), tm.Hour(), tm.Minute(), 0, 0, time.UTC).UnixMilli()
	return float64(utcMs)/float64(evalDayMs) + 25569.0, true
}

func sanitizeXLSXSheetName(name string) string {
	cleaned := strings.Map(func(r rune) rune {
		switch r {
		case '\\', '/', '?', '*', '[', ']', ':':
			return ' '
		default:
			if r < 0x20 {
				return -1
			}
			return r
		}
	}, strings.TrimSpace(name))
	cleaned = strings.TrimSpace(cleaned)
	if cleaned == "" {
		return "Sheet1"
	}
	runes := []rune(cleaned)
	if len(runes) > 31 {
		cleaned = string(runes[:31])
	}
	return cleaned
}

func (t *TableData) writeXLSX(w io.Writer, viewID string) error {
	return deriveTable(t).writeXLSX(w, viewID)
}

func (dt *derivedTable) writeXLSX(w io.Writer, viewID string) error {
	var fields []Field
	var viewName string
	if viewID != "" {
		fields = dt.raw.visibleFields(viewID)
		for _, v := range dt.raw.Views {
			if v.ID == viewID {
				viewName = v.Name
				break
			}
		}
	} else if len(dt.raw.Views) > 0 {
		viewName = dt.raw.Views[0].Name
		fields = dt.raw.Fields
	} else {
		fields = dt.raw.Fields
	}
	recs := dt.viewEvalRecords(viewID)
	efs := make([]*evalField, len(fields))
	colNames := make([]string, len(fields))
	for i := range fields {
		efs[i] = dt.ctx.byID[fields[i].ID]
		colNames[i] = xlsxColLetters(i)
	}

	zw := zip.NewWriter(w)
	writeStaticPart := func(path, content string) error {
		fw, err := zw.Create(path)
		if err != nil {
			return err
		}
		_, err = io.WriteString(fw, content)
		return err
	}
	if err := writeStaticPart("[Content_Types].xml", xlsxContentTypesXML); err != nil {
		_ = zw.Close()
		return err
	}
	if err := writeStaticPart("_rels/.rels", xlsxRootRelsXML); err != nil {
		_ = zw.Close()
		return err
	}
	if err := writeStaticPart("xl/_rels/workbook.xml.rels", xlsxWorkbookRelsXML); err != nil {
		_ = zw.Close()
		return err
	}
	if err := writeStaticPart("xl/styles.xml", xlsxStylesXML); err != nil {
		_ = zw.Close()
		return err
	}

	// xl/workbook.xml
	{
		fw, err := zw.Create("xl/workbook.xml")
		if err != nil {
			_ = zw.Close()
			return err
		}
		bw := bufio.NewWriterSize(fw, 1024)
		_, _ = bw.WriteString(xlsxXMLHeader + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="`)
		writeXLSXXMLEscaped(bw, sanitizeXLSXSheetName(nonEmpty(viewName, dt.raw.Title)))
		_, _ = bw.WriteString(`" sheetId="1" r:id="rId1"/></sheets></workbook>`)
		if err := bw.Flush(); err != nil {
			_ = zw.Close()
			return err
		}
	}

	// Stream xl/worksheets/sheet1.xml while interning repeated strings into sharedStrings
	sharedMap := make(map[string]int, 256)
	sharedList := make([]string, 0, 256)
	totalStrCount := 0

	writeStrCell := func(bw *bufio.Writer, colRef string, rowNum int, text string, style int) {
		if text == "" {
			return
		}
		totalStrCount++
		idx, found := sharedMap[text]
		if !found && len(sharedList) < xlsxMaxSharedStrs {
			idx = len(sharedList)
			cp := strings.Clone(text)
			sharedList = append(sharedList, cp)
			sharedMap[cp] = idx
			found = true
		}
		_, _ = bw.WriteString(`<c r="`)
		_, _ = bw.WriteString(colRef)
		_, _ = bw.Write(strconv.AppendInt(nil, int64(rowNum), 10))
		if found {
			_, _ = bw.WriteString(`" t="s"`)
			if style > 0 {
				_, _ = bw.WriteString(` s="`)
				_, _ = bw.Write(strconv.AppendInt(nil, int64(style), 10))
				_ = bw.WriteByte('"')
			}
			_, _ = bw.WriteString(`><v>`)
			_, _ = bw.Write(strconv.AppendInt(nil, int64(idx), 10))
			_, _ = bw.WriteString(`</v></c>`)
			return
		}
		_, _ = bw.WriteString(`" t="inlineStr"`)
		if style > 0 {
			_, _ = bw.WriteString(` s="`)
			_, _ = bw.Write(strconv.AppendInt(nil, int64(style), 10))
			_ = bw.WriteByte('"')
		}
		_, _ = bw.WriteString(`><is><t xml:space="preserve">`)
		writeXLSXXMLEscaped(bw, text)
		_, _ = bw.WriteString(`</t></is></c>`)
	}

	writeNumCell := func(bw *bufio.Writer, colRef string, rowNum int, num float64, style int) {
		var scratch [32]byte
		_, _ = bw.WriteString(`<c r="`)
		_, _ = bw.WriteString(colRef)
		_, _ = bw.Write(strconv.AppendInt(scratch[:0], int64(rowNum), 10))
		_ = bw.WriteByte('"')
		if style > 0 {
			_, _ = bw.WriteString(` s="`)
			_, _ = bw.Write(strconv.AppendInt(scratch[:0], int64(style), 10))
			_ = bw.WriteByte('"')
		}
		_, _ = bw.WriteString(`><v>`)
		_, _ = bw.Write(strconv.AppendFloat(scratch[:0], num, 'f', -1, 64))
		_, _ = bw.WriteString(`</v></c>`)
	}

	{
		fw, err := zw.Create("xl/worksheets/sheet1.xml")
		if err != nil {
			_ = zw.Close()
			return err
		}
		bw := bufio.NewWriterSize(fw, 32*1024)
		_, _ = bw.WriteString(xlsxXMLHeader + `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>`)
		for i, f := range fields {
			width := 18
			if f.Type == "longtext" {
				width = 40
			} else if f.Type == "checkbox" {
				width = 8
			}
			colIdxStr := strconv.Itoa(i + 1)
			_, _ = bw.WriteString(`<col min="` + colIdxStr + `" max="` + colIdxStr + `" width="` + strconv.Itoa(width) + `" customWidth="1"/>`)
		}
		_, _ = bw.WriteString(`</cols><sheetData>`)

		// Header row (row 1)
		_, _ = bw.WriteString(`<row r="1">`)
		for i, f := range fields {
			writeStrCell(bw, colNames[i], 1, nonEmpty(f.Name, "字段"), xlsxStyleHeader)
		}
		_, _ = bw.WriteString(`</row>`)

		var numScratch [24]byte
		for rIdx, er := range recs {
			rowNum := rIdx + 2
			_, _ = bw.WriteString(`<row r="`)
			_, _ = bw.Write(strconv.AppendInt(numScratch[:0], int64(rowNum), 10))
			_, _ = bw.WriteString(`">`)
			for cIdx, ef := range efs {
				if ef == nil {
					continue
				}
				bf := ef.base()
				switch bf.Type {
				case "autonumber":
					if ef.Type == "autonumber" {
						writeNumCell(bw, colNames[cIdx], rowNum, float64(er.rec.Seq), 0)
					} else if v := rawEvalCellValue(er, ef); v != nil {
						if n, ok := v.(float64); ok && !math.IsNaN(n) && !math.IsInf(n, 0) {
							writeNumCell(bw, colNames[cIdx], rowNum, n, 0)
						}
					}
				case "number", "rating":
					v := rawEvalCellValue(er, ef)
					if v == nil {
						continue
					}
					if n, ok := v.(float64); ok && !math.IsNaN(n) && !math.IsInf(n, 0) {
						writeNumCell(bw, colNames[cIdx], rowNum, n, 0)
					} else {
						writeStrCell(bw, colNames[cIdx], rowNum, exportCellFromDerived(ef, er, false), 0)
					}
				case "progress":
					v := rawEvalCellValue(er, ef)
					if n, ok := v.(float64); ok && !math.IsNaN(n) && !math.IsInf(n, 0) {
						writeNumCell(bw, colNames[cIdx], rowNum, n, xlsxStylePercent)
					}
				case "checkbox":
					v := rawEvalCellValue(er, ef)
					if v == nil {
						continue
					}
					b, _ := v.(bool)
					_, _ = bw.WriteString(`<c r="`)
					_, _ = bw.WriteString(colNames[cIdx])
					_, _ = bw.Write(strconv.AppendInt(numScratch[:0], int64(rowNum), 10))
					if b {
						_, _ = bw.WriteString(`" t="b"><v>1</v></c>`)
					} else {
						_, _ = bw.WriteString(`" t="b"><v>0</v></c>`)
					}
				case "date", "created_time", "modified_time":
					v := rawEvalCellValue(er, ef)
					if v == nil || v == "" {
						continue
					}
					if serial, ok := xlsxExcelSerial(v); ok {
						withTime := bf.Type != "date" || bf.opts.Time
						st := xlsxStyleDate
						if withTime {
							st = xlsxStyleDateTime
						}
						writeNumCell(bw, colNames[cIdx], rowNum, serial, st)
					} else {
						writeStrCell(bw, colNames[cIdx], rowNum, exportCellFromDerived(ef, er, false), 0)
					}
				case "longtext":
					writeStrCell(bw, colNames[cIdx], rowNum, exportCellFromDerived(ef, er, false), xlsxStyleWrap)
				default:
					writeStrCell(bw, colNames[cIdx], rowNum, exportCellFromDerived(ef, er, false), 0)
				}
			}
			_, _ = bw.WriteString(`</row>`)
		}
		_, _ = bw.WriteString(`</sheetData></worksheet>`)
		if err := bw.Flush(); err != nil {
			_ = zw.Close()
			return err
		}
	}

	// Stream xl/sharedStrings.xml
	{
		fw, err := zw.Create("xl/sharedStrings.xml")
		if err != nil {
			_ = zw.Close()
			return err
		}
		bw := bufio.NewWriterSize(fw, 32*1024)
		_, _ = bw.WriteString(xlsxXMLHeader + `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="` +
			strconv.Itoa(totalStrCount) + `" uniqueCount="` + strconv.Itoa(len(sharedList)) + `">`)
		for _, s := range sharedList {
			if strings.HasPrefix(s, " ") || strings.HasSuffix(s, " ") || strings.ContainsAny(s, "\n\r\t") {
				_, _ = bw.WriteString(`<si><t xml:space="preserve">`)
			} else {
				_, _ = bw.WriteString(`<si><t>`)
			}
			writeXLSXXMLEscaped(bw, s)
			_, _ = bw.WriteString(`</t></si>`)
		}
		_, _ = bw.WriteString(`</sst>`)
		if err := bw.Flush(); err != nil {
			_ = zw.Close()
			return err
		}
	}

	return zw.Close()
}

// exportTable streams a table export in CSV (`?format=csv`) or Excel (`?format=xlsx`) directly to w
// using the rev-keyed derived columnar snapshot cache.
func (s *Server) exportTable(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	if !s.nodeRoleAlive(s.roDB(), id, cur.ID).CanRead() {
		httpError(w, http.StatusNotFound, "表格不存在")
		return
	}
	dt, err := s.loadDerivedTableCached(s.roDB(), id, cur.ID)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "表格不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}

	q := r.URL.Query()
	viewID := strings.TrimSpace(q.Get("view"))
	format := strings.ToLower(strings.TrimSpace(q.Get("format")))
	if format == "" {
		format = "csv"
	}
	base := sanitizeName(nonEmpty(dt.raw.Title, "未命名表格"))

	switch format {
	case "xlsx":
		w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": base + ".xlsx"}))
		_ = dt.writeXLSX(w, viewID)
	case "csv":
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": base + ".csv"}))
		_ = dt.writeCSV(w, viewID)
	default:
		httpError(w, http.StatusBadRequest, "不支持的导出格式（仅支持 csv 或 xlsx）")
	}
}

// embedMarkdown replaces table embeds by a markdown rendering of the referenced view.
func (s *Server) embedMarkdown(md string) string {
	return s.embedMarkdownForUser(md, "")
}

func (s *Server) embedMarkdownForUser(md, userID string) string {
	return reTableEmbed.ReplaceAllStringFunc(md, func(block string) string {
		m := reTableEmbed.FindStringSubmatch(block)
		var e tableEmbed
		if json.Unmarshal([]byte(strings.TrimSpace(m[1])), &e) != nil || e.Table == "" {
			return block
		}
		dt, err := s.loadDerivedTableCached(s.roDB(), e.Table, userID)
		if err != nil {
			return ""
		}
		title := nonEmpty(dt.raw.Title, "未命名表格")
		return "**" + title + "**\n\n" + dt.markdown(e.View)
	})
}
