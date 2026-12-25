package server

import (
	"archive/zip"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"
)

var (
	// A drawing block: the fence may carry trailing spaces and CRLF line endings.
	reDrawing = regexp.MustCompile("(?s)```[ \\t]*(excalidraw|drawio)[ \\t]*\\r?\\n(.*?)\\r?\\n[ \\t]*```")
	// Attachment links, relative (/files/id/name) or absolute (https://host/files/id/name).
	reFileRef = regexp.MustCompile(`(?:https?://[^/\s)"'<>]+)?/files/([0-9a-z]{20})(?:/[^)\s"'<>]*)?`)
	// Milkdown serializes preserved empty paragraphs as standalone HTML breaks.
	reEmptyParagraph = regexp.MustCompile(`(?i)^ {0,3}<br[ \t]*/?>[ \t]*$`)
	reQuotePrefix    = regexp.MustCompile(`^(?: {0,3}>[ \t]?)+`)
	reCodeFence      = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})(.*)$")

	reSVGOpenTag        = regexp.MustCompile(`(?is)<svg\b[^>]*>`)
	reSVGContentAttr    = regexp.MustCompile(`\scontent=(?:"[^"]*"|'[^']*')`)
	reExcalidrawMetaTag = regexp.MustCompile(`(?is)<metadata\b[^>]*\bdata-cairn-excalidraw="[^"]*"[^>]*>\s*</metadata>`)
	reExportNodeLink    = regexp.MustCompile(`\]\(\s*<?(?:https?://[^/\s)<>]+)?/r/[0-9a-z]+/[dt]/([0-9a-z]+)((?:[?#][^)\s>]*)?)>?\s*\)`)
)

var drawingAlt = map[string]string{"excalidraw": "画板", "drawio": "流程图"}

// drawingRef is the JSON body of a drawing block: the editable source and its SVG preview,
// both stored as attachments.
type drawingRef struct {
	Scene string `json:"scene"`
	SVG   string `json:"svg"`
}

type cairnManifest struct {
	Version     int                 `json:"version"`
	Name        string              `json:"name"`
	Description string              `json:"description,omitempty"`
	Icon        string              `json:"icon,omitempty"`
	HomeDocID   string              `json:"home_doc_id,omitempty"`
	Nodes       []cairnManifestNode `json:"nodes"`
}

type cairnManifestNode struct {
	ID         string         `json:"id"`
	ParentID   *string        `json:"parent_id"`
	Type       string         `json:"type"`
	Title      string         `json:"title"`
	Icon       string         `json:"icon,omitempty"`
	Tags       []string       `json:"tags,omitempty"`
	Properties map[string]any `json:"properties,omitempty"`
	Pinned     bool           `json:"pinned,omitempty"`
	PinSort    float64        `json:"pin_sort,omitempty"`
	Sort       float64        `json:"sort"`
	Path       string         `json:"path"`
}

type cairnRecordDoc struct {
	DocID      string         `json:"doc_id"`
	RecordID   string         `json:"record_id"`
	Title      string         `json:"title"`
	Icon       string         `json:"icon,omitempty"`
	Tags       []string       `json:"tags,omitempty"`
	Properties map[string]any `json:"properties,omitempty"`
	Markdown   string         `json:"markdown"`
}

type cairnTableSidecar struct {
	ID                string           `json:"id"`
	Title             string           `json:"title"`
	Icon              string           `json:"icon,omitempty"`
	DefaultTemplateID string           `json:"default_template_id,omitempty"`
	ParentID          *string          `json:"parent_id"`
	Sort              float64          `json:"sort"`
	Pinned            bool             `json:"pinned,omitempty"`
	Tags              []string         `json:"tags,omitempty"`
	Properties        map[string]any   `json:"properties,omitempty"`
	Fields            []Field          `json:"fields"`
	Views             []View           `json:"views"`
	Records           []Record         `json:"records"`
	RecordDocs        []cairnRecordDoc `json:"record_docs,omitempty"`
}

func xmlAttrEscape(s string) string {
	return strings.NewReplacer(
		"&", "&amp;",
		"\"", "&quot;",
		"<", "&lt;",
		">", "&gt;",
		"\n", "&#10;",
		"\r", "&#13;",
		"\t", "&#9;",
	).Replace(s)
}

// buildEditableDrawioSVG embeds the raw mxfile XML inside the root <svg content="..."> attribute
// following draw.io's native editable SVG specification.
func buildEditableDrawioSVG(svgBytes, sceneBytes []byte) []byte {
	svg := string(svgBytes)
	loc := reSVGOpenTag.FindStringIndex(svg)
	if loc == nil || len(sceneBytes) == 0 {
		return svgBytes
	}
	openTag := reSVGContentAttr.ReplaceAllString(svg[loc[0]:loc[1]], "")
	attr := ` content="` + xmlAttrEscape(string(sceneBytes)) + `"`
	var updatedTag string
	if strings.HasSuffix(openTag, "/>") {
		updatedTag = openTag[:len(openTag)-2] + attr + "/>"
	} else {
		updatedTag = openTag[:len(openTag)-1] + attr + ">"
	}
	return []byte(svg[:loc[0]] + updatedTag + svg[loc[1]:])
}

// buildEditableExcalidrawSVG embeds the base64-encoded Excalidraw scene JSON in <metadata> inside <svg>.
func buildEditableExcalidrawSVG(svgBytes, sceneBytes []byte) []byte {
	if len(sceneBytes) == 0 {
		return svgBytes
	}
	svg := reExcalidrawMetaTag.ReplaceAllString(string(svgBytes), "")
	loc := reSVGOpenTag.FindStringIndex(svg)
	if loc == nil {
		return svgBytes
	}
	meta := `<metadata data-cairn-excalidraw="` + base64.StdEncoding.EncodeToString(sceneBytes) + `"></metadata>`
	openTag := svg[loc[0]:loc[1]]
	if strings.HasSuffix(openTag, "/>") {
		expanded := openTag[:len(openTag)-2] + ">" + meta + "</svg>"
		return []byte(svg[:loc[0]] + expanded + svg[loc[1]:])
	}
	return []byte(svg[:loc[1]] + meta + svg[loc[1]:])
}

// formatDocFrontMatter serializes document metadata as clean YAML Front-matter when any metadata exists.
func formatDocFrontMatter(title, icon string, tags []string, pinned bool, props map[string]any, includeTitle bool) string {
	hasMeta := icon != "" || len(tags) > 0 || pinned || len(props) > 0 || includeTitle
	if !hasMeta {
		return ""
	}
	var b strings.Builder
	b.WriteString("---\n")
	if title != "" || includeTitle {
		b.WriteString("title: " + yamlQuote(title) + "\n")
	}
	if icon != "" {
		b.WriteString("icon: " + yamlQuote(icon) + "\n")
	}
	if len(tags) > 0 {
		b.WriteString("tags:\n")
		for _, tag := range tags {
			b.WriteString("  - " + yamlQuote(tag) + "\n")
		}
	}
	if pinned {
		b.WriteString("pinned: true\n")
	}
	if len(props) > 0 {
		b.WriteString("properties:\n")
		keys := make([]string, 0, len(props))
		for k := range props {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			valBytes, err := json.Marshal(props[k])
			if err != nil {
				continue
			}
			keyStr := k
			if !reSimpleYAMLKey.MatchString(k) {
				keyStr = yamlQuote(k)
			}
			b.WriteString("  " + keyStr + ": " + string(valBytes) + "\n")
		}
	}
	b.WriteString("---\n\n")
	return b.String()
}

var reSimpleYAMLKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.-]*$`)

// portableMarkdown converts editor-only blocks into standard markdown:
// ```excalidraw|drawio {"scene":..,"svg":..}``` → ![](svg url), and
// ```table {"table":..,"view":..}``` → a markdown table.
// Blocks without a rendered image (never-drawn drawings) are dropped: their JSON body
// means nothing outside the editor.
func (s *Server) portableMarkdown(md string) string {
	md = stripEmptyParagraphs(md)
	md = s.embedMarkdown(md)
	return reDrawing.ReplaceAllStringFunc(md, func(block string) string {
		m := reDrawing.FindStringSubmatch(block)
		var ref drawingRef
		if json.Unmarshal([]byte(strings.TrimSpace(m[2])), &ref) != nil {
			return block
		}
		if ref.SVG == "" {
			return ""
		}
		a, err := s.loadAttachment(ref.SVG)
		if err != nil {
			return ""
		}
		return "![" + drawingAlt[m[1]] + "](" + a.URL + ")"
	})
}

// stripEmptyParagraphs turns editor spacing placeholders into blank lines while
// preserving line endings, quote containers, inline breaks and code examples.
func stripEmptyParagraphs(md string) string {
	lines := strings.SplitAfter(md, "\n")
	var fence string
	for i, line := range lines {
		body := strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
		prefix := reQuotePrefix.FindString(body)
		content := strings.TrimPrefix(body, prefix)
		if m := reCodeFence.FindStringSubmatch(content); m != nil {
			if fence == "" {
				// Backtick fence info strings cannot contain backticks.
				if m[1][0] != '`' || !strings.Contains(m[2], "`") {
					fence = m[1]
				}
			} else if m[1][0] == fence[0] && len(m[1]) >= len(fence) && strings.TrimSpace(m[2]) == "" {
				fence = ""
			}
			continue
		}
		if fence == "" && reEmptyParagraph.MatchString(content) {
			lines[i] = prefix + line[len(body):]
		}
	}
	return strings.Join(lines, "")
}

type syntheticAsset struct {
	zipPath  string
	data     []byte
	modified int64
}

// exportBundle collects attachments and self-contained vector SVGs referenced by exported
// documents and Bitable records so they are written into the zip under assets/.
type exportBundle struct {
	s               *Server
	userID          string
	paths           map[string]string // attachment id → zip path
	drawingPaths    map[string]string // kind+":"+sceneID+":"+svgID → zip path
	synthetics      []syntheticAsset
	used            map[string]bool   // lower-cased zip paths taken
	order           []string          // attachment ids in first-seen order
	nodes           map[string]string // exported node id → zip path (links between them become relative)
	preserveTableMD bool              // wrap embedded tables with lossless <!-- cairn:table --> comments
}

func (s *Server) newExportBundle() *exportBundle {
	return s.newExportBundleForUser("")
}

func (s *Server) newExportBundleForUser(userID string) *exportBundle {
	return &exportBundle{
		s:            s,
		userID:       userID,
		paths:        map[string]string{},
		drawingPaths: map[string]string{},
		used:         map[string]bool{},
	}
}

func (b *exportBundle) allocUniqueAssetPath(filename string) string {
	ext := path.Ext(filename)
	stem := strings.TrimSuffix(filename, ext)
	// Keep compound .drawio.svg / .excalidraw.svg extensions intact when disambiguating
	for _, compound := range []string{".drawio.svg", ".excalidraw.svg"} {
		if strings.HasSuffix(strings.ToLower(filename), compound) {
			ext = filename[len(filename)-len(compound):]
			stem = filename[:len(filename)-len(compound)]
			break
		}
	}
	p := "assets/" + filename
	for i := 2; b.used[strings.ToLower(p)]; i++ {
		p = fmt.Sprintf("assets/%s-%d%s", stem, i, ext)
	}
	b.used[strings.ToLower(p)] = true
	return p
}

// assetPath returns the zip path for an attachment, assigning one on first use.
func (b *exportBundle) assetPath(a *Attachment) string {
	if p, ok := b.paths[a.ID]; ok {
		return p
	}
	name := sanitizeName(nonEmpty(a.Name, a.ID))
	p := b.allocUniqueAssetPath(name)
	b.paths[a.ID] = p
	b.order = append(b.order, a.ID)
	return p
}

// editableDrawingPath builds a self-contained .drawio.svg or .excalidraw.svg asset when both
// scene and svg attachments exist; otherwise returns "" so caller falls back to the plain SVG attachment.
func (b *exportBundle) editableDrawingPath(kind string, ref drawingRef) string {
	if ref.Scene == "" || ref.SVG == "" {
		return ""
	}
	cacheKey := kind + ":" + ref.Scene + ":" + ref.SVG
	if p, ok := b.drawingPaths[cacheKey]; ok {
		return p
	}
	svgAtt, err1 := b.s.loadAttachment(ref.SVG)
	sceneAtt, err2 := b.s.loadAttachment(ref.Scene)
	if err1 != nil || err2 != nil {
		return ""
	}
	svgBytes, err1 := os.ReadFile(b.s.blobPath(svgAtt.SHA256))
	sceneBytes, err2 := os.ReadFile(b.s.blobPath(sceneAtt.SHA256))
	if err1 != nil || err2 != nil {
		return ""
	}

	rawStem := sanitizeName(nonEmpty(svgAtt.Name, kind))
	for _, suf := range []string{".drawio.svg", ".excalidraw.svg", ".svg", ".drawio", ".excalidraw"} {
		if strings.HasSuffix(strings.ToLower(rawStem), suf) {
			rawStem = rawStem[:len(rawStem)-len(suf)]
			break
		}
	}
	if rawStem == "" {
		rawStem = kind
	}

	var combined []byte
	var targetName string
	switch kind {
	case "drawio":
		combined = buildEditableDrawioSVG(svgBytes, sceneBytes)
		targetName = rawStem + ".drawio.svg"
	case "excalidraw":
		combined = buildEditableExcalidrawSVG(svgBytes, sceneBytes)
		targetName = rawStem + ".excalidraw.svg"
	default:
		return ""
	}
	zipPath := b.allocUniqueAssetPath(targetName)
	b.drawingPaths[cacheKey] = zipPath
	b.synthetics = append(b.synthetics, syntheticAsset{
		zipPath:  zipPath,
		data:     combined,
		modified: max(svgAtt.CreatedAt, sceneAtt.CreatedAt),
	})
	return zipPath
}

func (b *exportBundle) exportIconRef(icon string) string {
	m := reFileRef.FindStringSubmatch(icon)
	if m == nil {
		return icon
	}
	a, err := b.s.loadAttachment(m[1])
	if err != nil {
		return icon
	}
	return b.assetPath(a)
}

func (b *exportBundle) renderTableBlocks(md string) string {
	if !b.preserveTableMD {
		return b.s.embedMarkdownForUser(md, b.userID)
	}
	return reTableEmbed.ReplaceAllStringFunc(md, func(block string) string {
		m := reTableEmbed.FindStringSubmatch(block)
		var e tableEmbed
		if json.Unmarshal([]byte(strings.TrimSpace(m[1])), &e) != nil || e.Table == "" {
			return block
		}
		metaBytes, _ := json.Marshal(e)
		t, err := b.s.loadTableData(b.s.roDB(), e.Table)
		if err != nil || (b.userID != "" && !b.s.repoRoleAlive(b.s.roDB(), t.RepoID, b.userID).CanRead()) {
			return "<!-- cairn:table " + string(metaBytes) + " -->\n<!-- /cairn:table -->"
		}
		b.s.withLinkedForUser(t, b.userID)
		title := nonEmpty(t.Title, "未命名表格")
		rendered := "**" + title + "**\n\n" + t.markdown(e.View)
		return "<!-- cairn:table " + string(metaBytes) + " -->\n" + rendered + "\n<!-- /cairn:table -->"
	})
}

// markdown turns a document into self-contained markdown for a file located `depth`
// folders below the zip root: drawings become editable .drawio.svg / .excalidraw.svg
// (or plain .svg when no scene exists) and every attachment link points under assets/.
func (b *exportBundle) markdown(md string, depth int) string {
	relPrefix := strings.Repeat("../", depth)
	md = stripEmptyParagraphs(md)
	md = b.renderTableBlocks(md)
	md = reDrawing.ReplaceAllStringFunc(md, func(block string) string {
		m := reDrawing.FindStringSubmatch(block)
		kind := m[1]
		var ref drawingRef
		if json.Unmarshal([]byte(strings.TrimSpace(m[2])), &ref) != nil {
			return block
		}
		if ref.SVG == "" {
			return ""
		}
		if editablePath := b.editableDrawingPath(kind, ref); editablePath != "" {
			return "![" + drawingAlt[kind] + "](" + relPrefix + mdPathEscape(editablePath) + ")"
		}
		a, err := b.s.loadAttachment(ref.SVG)
		if err != nil {
			return ""
		}
		return "![" + drawingAlt[kind] + "](" + relPrefix + mdPathEscape(b.assetPath(a)) + ")"
	})
	md = reFileRef.ReplaceAllStringFunc(md, func(ref string) string {
		id := reFileRef.FindStringSubmatch(ref)[1]
		a, err := b.s.loadAttachment(id)
		if err != nil {
			return ref
		}
		return relPrefix + mdPathEscape(b.assetPath(a))
	})
	if len(b.nodes) == 0 {
		return md
	}
	// links to documents / tables exported alongside point at their files (preserving #anchor / ?query)
	return reExportNodeLink.ReplaceAllStringFunc(md, func(link string) string {
		m := reExportNodeLink.FindStringSubmatch(link)
		p, ok := b.nodes[m[1]]
		if !ok {
			return link
		}
		return "](" + relPrefix + mdPathEscape(p) + m[2] + ")"
	})
}

func (b *exportBundle) rewriteRecordAttachments(t *TableData) []Record {
	attFields := map[string]bool{}
	for _, f := range t.Fields {
		if f.Type == "attachment" {
			attFields[f.ID] = true
		}
	}
	if len(attFields) == 0 || len(t.Records) == 0 {
		return t.Records
	}
	out := make([]Record, len(t.Records))
	for i, rec := range t.Records {
		out[i] = rec
		var data map[string]json.RawMessage
		if json.Unmarshal(rec.Data, &data) != nil || len(data) == 0 {
			continue
		}
		changed := false
		for fid := range attFields {
			raw, ok := data[fid]
			if !ok || len(raw) == 0 || string(raw) == "null" {
				continue
			}
			var items []map[string]any
			if json.Unmarshal(raw, &items) != nil {
				continue
			}
			for j := range items {
				urlStr, _ := items[j]["url"].(string)
				if m := reFileRef.FindStringSubmatch(urlStr); m != nil {
					if a, err := b.s.loadAttachment(m[1]); err == nil {
						items[j]["url"] = b.assetPath(a)
						changed = true
					}
				} else if idStr, _ := items[j]["id"].(string); len(idStr) == 20 {
					if a, err := b.s.loadAttachment(idStr); err == nil {
						items[j]["url"] = b.assetPath(a)
						changed = true
					}
				}
			}
			if changed {
				if enc, err := json.Marshal(items); err == nil {
					data[fid] = enc
				}
			}
		}
		if changed {
			if enc, err := json.Marshal(data); err == nil {
				out[i].Data = enc
			}
		}
	}
	return out
}

// writeAssets copies every collected attachment and synthetic vector SVG into the zip.
func (b *exportBundle) writeAssets(zw *zip.Writer) {
	for _, id := range b.order {
		a, err := b.s.loadAttachment(id)
		if err != nil {
			continue
		}
		f, err := os.Open(b.s.blobPath(a.SHA256))
		if err != nil {
			continue
		}
		if fw, err := zw.CreateHeader(&zip.FileHeader{Name: b.paths[id], Method: zip.Deflate, Modified: time.UnixMilli(a.CreatedAt)}); err == nil {
			io.Copy(fw, f)
		}
		f.Close()
	}
	for _, syn := range b.synthetics {
		if fw, err := zw.CreateHeader(&zip.FileHeader{Name: syn.zipPath, Method: zip.Deflate, Modified: time.UnixMilli(syn.modified)}); err == nil {
			_, _ = fw.Write(syn.data)
		}
	}
}

// mdPathEscape escapes only what breaks a markdown link target, keeping CJK names readable.
func mdPathEscape(p string) string {
	return strings.NewReplacer("%", "%25", " ", "%20", "(", "%28", ")", "%29", "<", "%3C", ">", "%3E").Replace(p)
}

func writeZipText(zw *zip.Writer, name, text string, modified int64) {
	if fw, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate, Modified: time.UnixMilli(modified)}); err == nil {
		io.WriteString(fw, text)
	}
}

func attachmentHeader(w http.ResponseWriter, filename string) {
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filename}))
}

func (s *Server) loadPinMap(userID string) map[string]float64 {
	out := map[string]float64{}
	if userID == "" {
		return out
	}
	rows, err := s.roDB().Query(`SELECT node_id, sort FROM pins WHERE user_id = ?`, userID)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var sort float64
		if rows.Scan(&id, &sort) == nil {
			out[id] = sort
		}
	}
	return out
}

// exportDoc streams a zip holding the document as markdown plus its images, editable
// vector SVGs, and attachments under assets/, linked relatively.
func (s *Server) exportDoc(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	d, err := s.loadDoc(r.PathValue("id"))
	if err != nil || !s.repoRoleAlive(s.roDB(), d.RepoID, cur.ID).CanRead() {
		httpError(w, http.StatusNotFound, "文档不存在")
		return
	}
	pins := s.loadPinMap(cur.ID)
	_, isPinned := pins[d.ID]
	base := sanitizeName(nonEmpty(d.Title, "未命名文档"))
	b := s.newExportBundleForUser(cur.ID)
	expIcon := b.exportIconRef(d.Icon)
	fm := formatDocFrontMatter(d.Title, expIcon, d.Tags, isPinned, d.Properties, d.Title != "" && d.Title != base)
	md := fm + b.markdown(d.Markdown, 0)

	attachmentHeader(w, base+".zip")
	zw := zip.NewWriter(w)
	defer zw.Close()
	writeZipText(zw, base+".md", md, d.ContentUpdatedAt)
	b.writeAssets(zw)
}

func nonEmpty(s, def string) string {
	if strings.TrimSpace(s) == "" {
		return def
	}
	return s
}

// exportRepo streams a 100% lossless round-trip zip: folders mirror the tree, attachments
// and editable .drawio.svg / .excalidraw.svg drawings go to assets/, tables export both
// human-readable .csv and lossless .cairn/tables/<id>.json sidecars + .cairn/manifest.json.
func (s *Server) exportRepo(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	repo, err := s.loadRepoForUser(s.roDB(), r.PathValue("id"), cur.ID)
	if err != nil {
		httpError(w, http.StatusNotFound, "知识库不存在")
		return
	}
	nodes, err := s.treeNodes(repo.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	pins := s.loadPinMap(cur.ID)

	propsByID := map[string]map[string]any{}
	pRows, err := s.roDB().Query(`SELECT id, properties FROM nodes WHERE repo_id = ? AND type IN ('doc', 'table') AND deleted_at IS NULL`, repo.ID)
	if err == nil {
		for pRows.Next() {
			var nid, raw string
			if pRows.Scan(&nid, &raw) == nil {
				if m := parseNodeProperties(raw); len(m) > 0 {
					propsByID[nid] = m
				}
			}
		}
		pRows.Close()
	}

	children := map[string][]Node{}
	for _, n := range nodes {
		key := ""
		if n.ParentID != nil {
			key = *n.ParentID
		}
		children[key] = append(children[key], n)
	}

	b := s.newExportBundleForUser(cur.ID)
	b.preserveTableMD = true

	type entry struct {
		n    Node
		stem string
		path string
	}
	var entries []entry
	b.nodes = map[string]string{}
	reserved := map[string]bool{"assets": true, ".cairn": true}
	var walk func(parent, dir string)
	walk = func(parent, dir string) {
		used := map[string]int{}
		for _, n := range children[parent] {
			base := sanitizeName(nonEmpty(n.Title, "未命名"))
			if dir == "" && reserved[strings.ToLower(base)] {
				base += "_"
			}
			if c := used[base]; c > 0 {
				base = fmt.Sprintf("%s (%d)", base, c+1)
			}
			used[base]++
			switch n.Type {
			case "doc":
				entries = append(entries, entry{n: n, stem: base, path: dir + base + ".md"})
			case "table":
				entries = append(entries, entry{n: n, stem: base, path: dir + base + ".csv"})
			}
			if p := len(entries); p > 0 && entries[p-1].n.ID == n.ID {
				b.nodes[n.ID] = entries[p-1].path
			}
			if len(children[n.ID]) > 0 {
				walk(n.ID, dir+base+"/")
			}
		}
	}
	walk("", "")

	// Pre-register active record_doc node IDs in b.nodes so doc/record_doc cross-links
	// (/r/<repo>/d/<recordDocId>) export and import back with 100% lossless link & backlink fidelity.
	rdRows, err := s.roDB().Query(`SELECT n.id FROM nodes n
JOIN bt_records br ON br.doc_id = n.id
WHERE n.repo_id = ? AND n.type = 'record_doc' AND n.deleted_at IS NULL`, repo.ID)
	if err == nil {
		for rdRows.Next() {
			var rdid string
			if rdRows.Scan(&rdid) == nil {
				b.nodes[rdid] = ".cairn/record_docs/" + rdid + ".md"
			}
		}
		rdRows.Close()
	}

	manifest := cairnManifest{
		Version:     2,
		Name:        repo.Name,
		Description: repo.Description,
		Icon:        b.exportIconRef(repo.Icon),
		HomeDocID:   repo.HomeDocID,
		Nodes:       make([]cairnManifestNode, 0, len(entries)),
	}

	attachmentHeader(w, sanitizeName(repo.Name)+".zip")
	zw := zip.NewWriter(w)
	defer zw.Close()

	for _, e := range entries {
		pinSort, isPinned := pins[e.n.ID]
		expIcon := b.exportIconRef(e.n.Icon)
		props := propsByID[e.n.ID]

		manifest.Nodes = append(manifest.Nodes, cairnManifestNode{
			ID:         e.n.ID,
			ParentID:   e.n.ParentID,
			Type:       e.n.Type,
			Title:      e.n.Title,
			Icon:       expIcon,
			Tags:       e.n.Tags,
			Properties: props,
			Pinned:     isPinned,
			PinSort:    pinSort,
			Sort:       e.n.Sort,
			Path:       e.path,
		})

		switch e.n.Type {
		case "doc":
			d, err := s.loadDoc(e.n.ID)
			if err != nil {
				continue
			}
			depth := strings.Count(e.path, "/")
			docIcon := expIcon
			if strings.HasPrefix(docIcon, "assets/") && depth > 0 {
				docIcon = strings.Repeat("../", depth) + docIcon
			}
			fm := formatDocFrontMatter(d.Title, docIcon, d.Tags, isPinned, d.Properties, d.Title != "" && d.Title != e.stem)
			body := b.markdown(d.Markdown, depth)
			writeZipText(zw, e.path, fm+body, e.n.UpdatedAt)

		case "table":
			if t, err := s.loadTableData(s.roDB(), e.n.ID); err == nil {
				// 1. Human-readable CSV
				csvCopy := *t
				writeZipText(zw, e.path, s.withLinkedForUser(&csvCopy, cur.ID).csv(), e.n.UpdatedAt)

				// 2. Lossless JSON sidecar under .cairn/tables/<nodeId>.json (including record_doc sub-documents)
				var recDocs []cairnRecordDoc
				for _, rec := range t.Records {
					if rec.DocID == "" {
						continue
					}
					if rd, derr := s.loadDoc(rec.DocID); derr == nil {
						recDocs = append(recDocs, cairnRecordDoc{
							DocID:      rd.ID,
							RecordID:   rec.ID,
							Title:      rd.Title,
							Icon:       b.exportIconRef(rd.Icon),
							Tags:       rd.Tags,
							Properties: rd.Properties,
							Markdown:   b.markdown(rd.Markdown, 0),
						})
					}
				}
				sidecar := cairnTableSidecar{
					ID:                t.ID,
					Title:             t.Title,
					Icon:              expIcon,
					DefaultTemplateID: t.DefaultTemplateID,
					ParentID:          t.ParentID,
					Sort:              t.Sort,
					Pinned:            isPinned,
					Tags:              e.n.Tags,
					Properties:        props,
					Fields:            t.Fields,
					Views:             t.Views,
					Records:           b.rewriteRecordAttachments(t),
					RecordDocs:        recDocs,
				}
				if rawSidecar, merr := json.MarshalIndent(sidecar, "", "  "); merr == nil {
					writeZipText(zw, ".cairn/tables/"+t.ID+".json", string(rawSidecar)+"\n", e.n.UpdatedAt)
				}
			}
		}
	}

	if rawManifest, err := json.MarshalIndent(manifest, "", "  "); err == nil {
		writeZipText(zw, ".cairn/manifest.json", string(rawManifest)+"\n", repo.UpdatedAt)
	}
	b.writeAssets(zw)
}
