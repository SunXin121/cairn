package server

// Importing markdown and Cairn lossless archives (导入):
//   - One or many .md files, a folder (each file sent with its relative path), or a .zip
//     such as the one exportRepo writes.
//   - Folders without a matching .md become parent doc pages with empty markdown; when
//     a.md sits next to a folder a/, the folder's documents become children of a.md.
//   - YAML Front-matter is parsed into nodes.title, nodes.icon, node_tags, pins, and
//     nodes.properties (never prepended as ```yaml code blocks into document prose).
//   - Self-contained .drawio.svg (content="<mxfile...>") and .excalidraw.svg
//     (data-cairn-excalidraw="<base64>") vector files are automatically unpacked into
//     editable scene + preview SVG attachments and restored as ```drawio / ```excalidraw blocks.
//   - When .cairn/manifest.json / .cairn/tables/*.json sidecars are present, two-pass
//     topological restoration remaps all node/field/view/record IDs, attachments, two-way
//     links, lookups, rollups, formulas, view configs, embedded ```table blocks, pins,
//     tags, properties, icons, and repo home_doc_id with 100% lossless fidelity.

import (
	"archive/zip"
	"bytes"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"
	xunicode "golang.org/x/text/encoding/unicode"
	"golang.org/x/text/transform"
)

const (
	importMaxFiles    = 10000
	importMaxDocBytes = 16 << 20  // one markdown / sidecar file
	importMaxMDBytes  = 128 << 20 // all markdown + sidecars of one import
	importMaxMissing  = 50
)

var mdExts = map[string]bool{".md": true, ".markdown": true, ".mdown": true, ".mkd": true}

func isMarkdownName(p string) bool { return mdExts[strings.ToLower(path.Ext(p))] }

type importFile struct {
	path   string // slash-separated, relative, cleaned
	md     string // markdown files: decoded content (when uploaded directly)
	mdOpen func() (string, error)
	open   func() (io.ReadCloser, error)
}

func (f *importFile) readMD() (string, error) {
	if f.mdOpen != nil {
		s, err := f.mdOpen()
		f.mdOpen = nil
		return s, err
	}
	md := f.md
	f.md = ""
	return md, nil
}

type importSet struct {
	files         map[string]*importFile
	lower         map[string]*importFile   // case-insensitive fallback
	byBase        map[string][]*importFile // lower-case base name → files, for [[wikilinks]]
	order         []*importFile
	cairnManifest *cairnManifest
	cairnTables   map[string]*cairnTableSidecar
	mdBytes       int
	tmpDir        string
	closers       []io.Closer
	seq           int
}

func newImportSet(tmpDir string) *importSet {
	return &importSet{
		files:       map[string]*importFile{},
		lower:       map[string]*importFile{},
		byBase:      map[string][]*importFile{},
		cairnTables: map[string]*cairnTableSidecar{},
		tmpDir:      tmpDir,
	}
}

func (set *importSet) close() {
	for _, c := range set.closers {
		c.Close()
	}
}

type importError struct {
	status int
	msg    string
}

func (e *importError) Error() string { return e.msg }

// cleanImportPath normalises a client or zip path; "" means skip the file (hidden files,
// OS metadata, paths escaping the root). `.cairn/...` archive metadata is explicitly allowed.
func cleanImportPath(p string) string {
	p = strings.ReplaceAll(p, "\\", "/")
	p = strings.TrimLeft(path.Clean("/"+p), "/")
	if p == "" || p == "." {
		return ""
	}
	segs := strings.Split(p, "/")
	for i, seg := range segs {
		if seg == "__MACOSX" || strings.EqualFold(seg, "Thumbs.db") || strings.EqualFold(seg, "desktop.ini") {
			return ""
		}
		if strings.HasPrefix(seg, ".") {
			if i == 0 && seg == ".cairn" {
				continue
			}
			return ""
		}
	}
	return p
}

func (set *importSet) addCairnMeta(p string, r io.Reader) error {
	data, err := io.ReadAll(io.LimitReader(r, importMaxDocBytes+1))
	if err != nil {
		return err
	}
	if len(data) > importMaxDocBytes {
		return &importError{http.StatusRequestEntityTooLarge, fmt.Sprintf("「%s」超过 %dMB", p, importMaxDocBytes>>20)}
	}
	set.mdBytes += len(data)
	if set.mdBytes > importMaxMDBytes {
		return &importError{http.StatusRequestEntityTooLarge, fmt.Sprintf("归档元数据超过 %dMB", importMaxMDBytes>>20)}
	}
	if p == ".cairn/manifest.json" {
		var m cairnManifest
		if err := json.Unmarshal(data, &m); err != nil {
			return &importError{http.StatusBadRequest, "无效的 .cairn/manifest.json"}
		}
		set.cairnManifest = &m
		return nil
	}
	if strings.HasPrefix(p, ".cairn/tables/") && strings.HasSuffix(p, ".json") {
		var sc cairnTableSidecar
		if err := json.Unmarshal(data, &sc); err != nil {
			return &importError{http.StatusBadRequest, "无效的多维表格归档：" + p}
		}
		id := strings.TrimSuffix(strings.TrimPrefix(p, ".cairn/tables/"), ".json")
		if sc.ID == "" {
			sc.ID = id
		}
		set.cairnTables[sc.ID] = &sc
	}
	return nil
}

func (set *importSet) add(f *importFile) error {
	if _, dup := set.files[f.path]; dup {
		return nil
	}
	if len(set.order) >= importMaxFiles {
		return &importError{400, fmt.Sprintf("文件太多（最多 %d 个）", importMaxFiles)}
	}
	set.files[f.path] = f
	if _, ok := set.lower[strings.ToLower(f.path)]; !ok {
		set.lower[strings.ToLower(f.path)] = f
	}
	base := strings.ToLower(path.Base(f.path))
	set.byBase[base] = append(set.byBase[base], f)
	if isMarkdownName(f.path) {
		stem := strings.TrimSuffix(base, path.Ext(base))
		set.byBase[stem] = append(set.byBase[stem], f)
	}
	set.order = append(set.order, f)
	return nil
}

func (set *importSet) addMarkdown(p string, r io.Reader) error {
	data, err := io.ReadAll(io.LimitReader(r, importMaxDocBytes+1))
	if err != nil {
		return err
	}
	if len(data) > importMaxDocBytes {
		return &importError{http.StatusRequestEntityTooLarge, fmt.Sprintf("「%s」超过 %dMB", p, importMaxDocBytes>>20)}
	}
	set.mdBytes += len(data)
	if set.mdBytes > importMaxMDBytes {
		return &importError{http.StatusRequestEntityTooLarge, fmt.Sprintf("Markdown 总量超过 %dMB", importMaxMDBytes>>20)}
	}
	return set.add(&importFile{path: p, md: decodeText(data)})
}

func (set *importSet) addUpload(src io.Reader, rawPath string, limit int64) error {
	p := cleanImportPath(rawPath)
	if p == "" {
		_, err := io.Copy(io.Discard, src)
		return err
	}
	if strings.HasPrefix(p, ".cairn/") {
		return set.addCairnMeta(p, src)
	}
	if isMarkdownName(p) {
		return set.addMarkdown(p, src)
	}
	set.seq++
	tmp, err := os.Create(filepath.Join(set.tmpDir, fmt.Sprint(set.seq)))
	if err != nil {
		return err
	}
	n, err := io.Copy(tmp, io.LimitReader(src, limit+1))
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	if n > limit {
		return &importError{http.StatusRequestEntityTooLarge, fmt.Sprintf("「%s」超过上传限制", p)}
	}
	name := tmp.Name()
	if strings.EqualFold(path.Ext(p), ".zip") && !strings.Contains(p, "/") {
		return set.addZip(name, limit)
	}
	return set.add(&importFile{path: p, open: func() (io.ReadCloser, error) { return os.Open(name) }})
}

func (set *importSet) addZip(name string, limit int64) error {
	zr, err := zip.OpenReader(name)
	if err != nil {
		return &importError{400, "无法读取 zip 文件"}
	}
	set.closers = append(set.closers, zr)
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		raw := f.Name
		if f.NonUTF8 || !utf8.ValidString(raw) {
			if s, err := simplifiedchinese.GB18030.NewDecoder().String(raw); err == nil {
				raw = s
			}
		}
		p := cleanImportPath(raw)
		if p == "" {
			continue
		}
		if strings.HasPrefix(p, ".cairn/") {
			rc, err := f.Open()
			if err != nil {
				return &importError{400, "zip 文件损坏：" + p}
			}
			err = set.addCairnMeta(p, rc)
			rc.Close()
			if err != nil {
				return err
			}
			continue
		}
		if isMarkdownName(p) {
			if f.UncompressedSize64 > importMaxDocBytes {
				return &importError{http.StatusRequestEntityTooLarge, fmt.Sprintf("「%s」超过 %dMB", p, importMaxDocBytes>>20)}
			}
			set.mdBytes += int(f.UncompressedSize64)
			if set.mdBytes > importMaxMDBytes {
				return &importError{http.StatusRequestEntityTooLarge, fmt.Sprintf("Markdown 总量超过 %dMB", importMaxMDBytes>>20)}
			}
			zf := f
			zp := p
			if err := set.add(&importFile{
				path: zp,
				mdOpen: func() (string, error) {
					rc, err := zf.Open()
					if err != nil {
						return "", &importError{400, "zip 文件损坏：" + zp}
					}
					data, rerr := io.ReadAll(io.LimitReader(rc, importMaxDocBytes+1))
					rc.Close()
					if rerr != nil {
						return "", &importError{400, "zip 文件损坏：" + zp}
					}
					if len(data) > importMaxDocBytes {
						return "", &importError{http.StatusRequestEntityTooLarge, fmt.Sprintf("「%s」超过 %dMB", zp, importMaxDocBytes>>20)}
					}
					return decodeText(data), nil
				},
			}); err != nil {
				return err
			}
			continue
		}
		if int64(f.UncompressedSize64) > limit {
			continue // reported as missing if a document needs it
		}
		if err := set.add(&importFile{path: p, open: f.Open}); err != nil {
			return err
		}
	}
	return nil
}

// decodeText turns file bytes into UTF-8 text with \n line endings.
func decodeText(b []byte) string {
	var s string
	switch {
	case bytes.HasPrefix(b, []byte{0xEF, 0xBB, 0xBF}):
		s = string(b[3:])
	case bytes.HasPrefix(b, []byte{0xFF, 0xFE}), bytes.HasPrefix(b, []byte{0xFE, 0xFF}):
		dec := xunicode.UTF16(xunicode.LittleEndian, xunicode.UseBOM).NewDecoder()
		if out, _, err := transform.Bytes(dec, b); err == nil {
			s = string(out)
		} else {
			s = string(b)
		}
	case utf8.Valid(b):
		s = string(b)
	default:
		if out, _, err := transform.Bytes(simplifiedchinese.GB18030.NewDecoder(), b); err == nil {
			s = string(out)
		} else {
			s = strings.ToValidUTF8(string(b), "")
		}
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	return strings.ReplaceAll(s, "\r", "\n")
}

// ---- plan: the tree of nodes to create (non-manifest folder/markdown import) ----

type importNode struct {
	id         string
	typ        string // doc | table
	title      string
	icon       string
	tags       []string
	properties map[string]any
	pinned     bool
	name       string // for ordering
	file       *importFile
	children   []*importNode
}

var reNotionID = regexp.MustCompile(`\s+[0-9a-f]{32}$`)

func importTitle(name string) string {
	return strings.TrimSpace(reNotionID.ReplaceAllString(name, ""))
}

func planImport(set *importSet) ([]*importNode, map[*importFile]*importNode) {
	var mds []*importFile
	for _, f := range set.order {
		if f.open == nil {
			mds = append(mds, f)
		}
	}
	slices.SortFunc(mds, func(a, b *importFile) int {
		if d := strings.Count(a.path, "/") - strings.Count(b.path, "/"); d != 0 {
			return d
		}
		return naturalCompare(a.path, b.path)
	})
	var roots []*importNode
	byKey := map[string]*importNode{}
	docs := map[*importFile]*importNode{}
	attach := func(parent, n *importNode) {
		if parent == nil {
			roots = append(roots, n)
		} else {
			parent.children = append(parent.children, n)
		}
	}
	var dir func(d string) *importNode
	dir = func(d string) *importNode {
		if d == "." || d == "" {
			return nil
		}
		if n := byKey[d]; n != nil {
			return n
		}
		parent := dir(path.Dir(d))
		base := path.Base(d)
		n := &importNode{id: newID(), typ: "doc", title: importTitle(base), name: base}
		byKey[d] = n
		attach(parent, n)
		return n
	}
	for _, f := range mds {
		key := strings.TrimSuffix(f.path, path.Ext(f.path))
		stem := path.Base(key)
		n := byKey[key]
		switch {
		case n != nil && n.file == nil:
			n.file = f
		default:
			parent := dir(path.Dir(key))
			n = &importNode{id: newID(), typ: "doc", title: importTitle(stem), name: stem, file: f}
			if byKey[key] == nil {
				byKey[key] = n
			}
			attach(parent, n)
		}
		docs[f] = n
	}
	var sortAll func(list []*importNode)
	sortAll = func(list []*importNode) {
		slices.SortStableFunc(list, func(a, b *importNode) int { return naturalCompare(a.name, b.name) })
		for _, n := range list {
			sortAll(n.children)
		}
	}
	sortAll(roots)
	return roots, docs
}

// naturalCompare orders "2 b" before "10 a", case-insensitively.
func naturalCompare(a, b string) int {
	ar, br := []rune(strings.ToLower(a)), []rune(strings.ToLower(b))
	i, j := 0, 0
	for i < len(ar) && j < len(br) {
		if unicode.IsDigit(ar[i]) && unicode.IsDigit(br[j]) {
			si, sj := i, j
			for i < len(ar) && unicode.IsDigit(ar[i]) {
				i++
			}
			for j < len(br) && unicode.IsDigit(br[j]) {
				j++
			}
			na := strings.TrimLeft(string(ar[si:i]), "0")
			nb := strings.TrimLeft(string(br[sj:j]), "0")
			if len(na) != len(nb) {
				return len(na) - len(nb)
			}
			if c := strings.Compare(na, nb); c != 0 {
				return c
			}
			continue
		}
		if ar[i] != br[j] {
			if ar[i] < br[j] {
				return -1
			}
			return 1
		}
		i++
		j++
	}
	return (len(ar) - i) - (len(br) - j)
}

// ---- YAML Front-matter parsing ----

var (
	reFrontMatter = regexp.MustCompile(`^---[ \t]*\n((?s:.*?))\n(?:---|\.\.\.)[ \t]*(?:\n|$)`)
	reFMKey       = regexp.MustCompile(`^\s*(?:[A-Za-z_][\w.-]*|"[^"]+"|'[^']+')[ \t]*:`)
	reLeadingH1   = regexp.MustCompile(`^\s*#[ \t]+(.+?)[ \t#]*(?:\n|$)`)
	// ](target "title") of inline links and images
	reLinkTarget = regexp.MustCompile(`\]\([ \t]*(<[^>\n]*>|[^)\s]+)`)
	// Standalone or inline markdown image ![alt](target "title")
	reMarkdownImage = regexp.MustCompile(`!\[([^\]]*)\]\([ \t]*(<[^>\n]*>|[^)\s]+)(?:[ \t]+(?:"[^"]*"|'[^']*'))?[ \t]*\)`)
	// [label]: target of reference definitions
	reRefDef = regexp.MustCompile(`^( {0,3}\[[^\]\n^][^\]\n]*\]:[ \t]*)(<[^>\n]*>|\S+)`)
	// src= / href= of HTML tags
	reHTMLRef    = regexp.MustCompile(`(?i)(<(?:img|a|video|audio|source)\b[^>]*?\s(?:src|href)[ \t]*=[ \t]*)("[^"]*"|'[^']*')`)
	reWikiLink   = regexp.MustCompile(`(!?)\[\[([^\[\]|#\n]+)(#[^\[\]|\n]*)?(?:\|([^\[\]\n]*))?\]\]`)
	reInlineCode = regexp.MustCompile("``[^\n]*?``|`[^`\n]*`")
	reURLScheme  = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9+.-]*:`)
	reDigits     = regexp.MustCompile(`^\s*\d+(x\d+)?\s*$`)

	reCairnTableComment = regexp.MustCompile(`(?s)<!--\s*cairn:table\s+(\{.*?\})\s*-->.*?<!--\s*/cairn:table\s*-->`)
	reDrawioSVGContent  = regexp.MustCompile(`(?is)<svg\b[^>]*?\scontent=(?:"([^"]*)"|'([^']*)')`)
	reExcalidrawSVGMeta = regexp.MustCompile(`(?is)<metadata\b[^>]*?\bdata-cairn-excalidraw="([A-Za-z0-9+/=\s]+)"[^>]*>\s*</metadata>`)
)

type parsedFrontMatter struct {
	Title      string
	Icon       string
	Tags       []string
	Pinned     bool
	Properties map[string]any
}

func parseYAMLScalar(raw string) any {
	s := strings.TrimSpace(raw)
	if s == "" || s == "null" || s == "~" {
		return nil
	}
	// JSON value (handles quoted strings with escapes, numbers, booleans, inline arrays/objects)
	if (strings.HasPrefix(s, `"`) && strings.HasSuffix(s, `"`)) ||
		(strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]")) ||
		(strings.HasPrefix(s, "{") && strings.HasSuffix(s, "}")) ||
		s == "true" || s == "false" {
		var v any
		if json.Unmarshal([]byte(s), &v) == nil {
			return v
		}
	}
	if strings.HasPrefix(s, "'") && strings.HasSuffix(s, "'") && len(s) >= 2 {
		return strings.ReplaceAll(s[1:len(s)-1], "''", "'")
	}
	// Inline YAML bracket array e.g. [a, b] where items are unquoted identifiers
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") {
		inner := strings.TrimSpace(s[1 : len(s)-1])
		if inner == "" {
			return []any{}
		}
		parts := strings.Split(inner, ",")
		arr := make([]any, 0, len(parts))
		for _, p := range parts {
			if v := parseYAMLScalar(p); v != nil {
				arr = append(arr, v)
			}
		}
		return arr
	}
	if iv, err := strconv.ParseInt(s, 10, 64); err == nil {
		return float64(iv)
	}
	if fv, err := strconv.ParseFloat(s, 64); err == nil && !strings.ContainsAny(s, "NaNInf") {
		return fv
	}
	return s
}

func parseYAMLKeyVal(line string) (key, val string, ok bool) {
	s := strings.TrimSpace(line)
	if s == "" || strings.HasPrefix(s, "#") {
		return "", "", false
	}
	if strings.HasPrefix(s, `"`) {
		for i := 1; i < len(s); i++ {
			if s[i] == '\\' {
				i++
				continue
			}
			if s[i] == '"' {
				var k string
				if json.Unmarshal([]byte(s[:i+1]), &k) == nil {
					rest := strings.TrimSpace(s[i+1:])
					if strings.HasPrefix(rest, ":") {
						return k, strings.TrimSpace(rest[1:]), true
					}
				}
				break
			}
		}
	}
	k, v, found := strings.Cut(s, ":")
	if !found {
		return "", "", false
	}
	k = strings.TrimSpace(strings.Trim(k, `"'`))
	if k == "" {
		return "", "", false
	}
	return k, strings.TrimSpace(v), true
}

func toStringSlice(v any) []string {
	var out []string
	switch x := v.(type) {
	case string:
		for _, p := range strings.Split(x, ",") {
			if t := strings.TrimSpace(p); t != "" {
				out = append(out, t)
			}
		}
	case []any:
		for _, item := range x {
			if s := strings.TrimSpace(fmt.Sprint(item)); s != "" && item != nil {
				out = append(out, s)
			}
		}
	case []string:
		out = append(out, x...)
	}
	norm, err := normalizeNodeTags(out)
	if err != nil {
		return out
	}
	return norm
}

// parseFrontMatter extracts YAML Front-matter into structured node metadata (title, icon,
// tags, pinned, properties) and returns the clean Markdown body without any ```yaml prose block.
func parseFrontMatter(md string) (parsedFrontMatter, string, bool) {
	var out parsedFrontMatter
	out.Properties = map[string]any{}

	m := reFrontMatter.FindStringSubmatchIndex(md)
	if m == nil {
		return out, md, false
	}
	body := md[m[2]:m[3]]
	if !reFMKey.MatchString(strings.TrimLeft(body, "\n")) {
		return out, md, false // thematic break, not YAML
	}

	lines := strings.Split(body, "\n")
	for i := 0; i < len(lines); {
		line := lines[i]
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			i++
			continue
		}
		// Top-level key (no leading indentation)
		if len(line) > 0 && (line[0] == ' ' || line[0] == '\t') {
			i++
			continue
		}
		key, rawVal, ok := parseYAMLKeyVal(line)
		if !ok {
			i++
			continue
		}
		i++

		// Collect any indented block lines belonging to this key
		var subLines []string
		for i < len(lines) {
			nl := lines[i]
			nt := strings.TrimSpace(nl)
			if nt == "" || strings.HasPrefix(nt, "#") {
				i++
				continue
			}
			if nl[0] == ' ' || nl[0] == '\t' {
				subLines = append(subLines, nt)
				i++
				continue
			}
			break
		}

		var parsed any
		if rawVal != "" {
			parsed = parseYAMLScalar(rawVal)
		} else if len(subLines) > 0 {
			if strings.HasPrefix(subLines[0], "- ") || subLines[0] == "-" {
				var list []any
				for _, sl := range subLines {
					if strings.HasPrefix(sl, "-") {
						itemStr := strings.TrimSpace(strings.TrimPrefix(sl, "-"))
						if v := parseYAMLScalar(itemStr); v != nil {
							list = append(list, v)
						}
					}
				}
				parsed = list
			} else {
				subMap := map[string]any{}
				for _, sl := range subLines {
					if sk, sv, sok := parseYAMLKeyVal(sl); sok {
						subMap[sk] = parseYAMLScalar(sv)
					}
				}
				parsed = subMap
			}
		}

		switch strings.ToLower(key) {
		case "title":
			if s, ok := parsed.(string); ok {
				out.Title = strings.TrimSpace(s)
			} else if parsed != nil {
				out.Title = strings.TrimSpace(fmt.Sprint(parsed))
			}
		case "icon":
			if s, ok := parsed.(string); ok {
				out.Icon = strings.TrimSpace(s)
			}
		case "tags", "tag":
			out.Tags = append(out.Tags, toStringSlice(parsed)...)
			out.Tags, _ = normalizeNodeTags(out.Tags)
		case "pinned", "pin":
			if b, ok := parsed.(bool); ok {
				out.Pinned = b
			} else if s, ok := parsed.(string); ok {
				out.Pinned = strings.EqualFold(s, "true") || s == "1" || strings.EqualFold(s, "yes")
			}
		case "properties":
			if mp, ok := parsed.(map[string]any); ok {
				for pk, pv := range mp {
					if pv != nil {
						out.Properties[pk] = pv
					}
				}
			}
		default:
			if parsed != nil {
				out.Properties[key] = parsed
			}
		}
	}

	return out, strings.TrimLeft(md[m[1]:], "\n"), true
}

func stripFrontMatterOnly(md string) string {
	m := reFrontMatter.FindStringSubmatchIndex(md)
	if m == nil {
		return md
	}
	body := md[m[2]:m[3]]
	if !reFMKey.MatchString(strings.TrimLeft(body, "\n")) {
		return md
	}
	return strings.TrimLeft(md[m[1]:], "\n")
}

// dropTitleHeading removes a first-line "# title" heading that repeats the title.
func dropTitleHeading(md, title string) string {
	m := reLeadingH1.FindStringSubmatchIndex(md)
	if m == nil || strings.TrimSpace(md[m[2]:m[3]]) != title {
		return md
	}
	return strings.TrimLeft(md[m[1]:], "\n")
}

type editableDrawing struct {
	kind  string // "drawio" | "excalidraw"
	scene string
	svg   string
}

type mappedNodeTarget struct {
	id  string
	typ string // "doc" | "table"
}

type importRewriter struct {
	s          *Server
	userID     string
	set        *importSet
	docs       map[*importFile]*importNode
	byPathNode map[string]mappedNodeTarget // lower(zip path) -> {newID, type}
	repoID     string
	limit      int64
	stored     map[*importFile]*Attachment
	drawings   map[*importFile]*editableDrawing
	noDrawing  map[*importFile]bool
	failed     map[*importFile]bool
	missing    []string
	seen       map[string]bool
	atts       int
}

func newImportRewriter(s *Server, userID string, set *importSet, docs map[*importFile]*importNode, repoID string, limit int64) *importRewriter {
	return &importRewriter{
		s:          s,
		userID:     userID,
		set:        set,
		docs:       docs,
		byPathNode: map[string]mappedNodeTarget{},
		repoID:     repoID,
		limit:      limit,
		stored:     map[*importFile]*Attachment{},
		drawings:   map[*importFile]*editableDrawing{},
		noDrawing:  map[*importFile]bool{},
		failed:     map[*importFile]bool{},
		seen:       map[string]bool{},
	}
}

func (rw *importRewriter) lookup(p string) *importFile {
	if f := rw.set.files[p]; f != nil {
		return f
	}
	if f := rw.set.lower[strings.ToLower(p)]; f != nil {
		return f
	}
	if path.Ext(p) == "" {
		for ext := range mdExts {
			if f := rw.set.lower[strings.ToLower(p+ext)]; f != nil {
				return f
			}
		}
	}
	return nil
}

func (rw *importRewriter) nodeURL(id, typ string) string {
	seg := "d"
	if typ == "table" {
		seg = "t"
	}
	return "/r/" + rw.repoID + "/" + seg + "/" + id
}

func (rw *importRewriter) attachment(f *importFile) *Attachment {
	if a, ok := rw.stored[f]; ok {
		return a
	}
	if rw.failed[f] || f.open == nil {
		return nil
	}
	rc, err := f.open()
	if err == nil {
		var a *Attachment
		a, err = rw.s.storeUploadForUser(rc, path.Base(f.path), "", rw.limit, rw.userID)
		rc.Close()
		if err == nil {
			rw.stored[f] = a
			rw.atts++
			return a
		}
	}
	rw.failed[f] = true
	return nil
}

func (rw *importRewriter) attachmentURL(f *importFile) string {
	if a := rw.attachment(f); a != nil {
		return a.URL
	}
	return ""
}

// resolveIconRef restores an icon path like "assets/icon.png" or "../assets/icon.png" back to "/files/<id>/<name>".
func (rw *importRewriter) resolveIconRef(from, icon string) string {
	icon = strings.TrimSpace(icon)
	if icon == "" || strings.HasPrefix(icon, "lucide:") || strings.HasPrefix(icon, "/files/") || reURLScheme.MatchString(icon) {
		return icon
	}
	dec, err := url.PathUnescape(icon)
	if err != nil {
		dec = icon
	}
	var candidates []string
	if from != "" {
		candidates = append(candidates, path.Clean(path.Join(path.Dir(from), dec)))
	}
	candidates = append(candidates, path.Clean(dec))
	for _, c := range candidates {
		if f := rw.lookup(c); f != nil && f.open != nil {
			if u := rw.attachmentURL(f); u != "" {
				return u
			}
		}
	}
	return icon
}

// editableSVGBlock inspects an .svg importFile for embedded draw.io mxfile XML or
// Excalidraw scene metadata; if found, stores both scene and preview SVG attachments
// and returns the reconstructed ```drawio / ```excalidraw fenced block.
func (rw *importRewriter) editableSVGBlock(f *importFile) (string, bool) {
	if f == nil || f.open == nil || !strings.EqualFold(path.Ext(f.path), ".svg") {
		return "", false
	}
	if d, ok := rw.drawings[f]; ok {
		b, _ := json.Marshal(drawingRef{Scene: d.scene, SVG: d.svg})
		return "```" + d.kind + "\n" + string(b) + "\n```", true
	}
	if rw.noDrawing[f] {
		return "", false
	}

	rc, err := f.open()
	if err != nil {
		rw.noDrawing[f] = true
		return "", false
	}
	rawBytes, err := io.ReadAll(io.LimitReader(rc, rw.limit+1))
	rc.Close()
	if err != nil || int64(len(rawBytes)) > rw.limit {
		rw.noDrawing[f] = true
		return "", false
	}
	svgText := string(rawBytes)

	base := path.Base(f.path)
	stem := base
	for _, suf := range []string{".drawio.svg", ".excalidraw.svg", ".svg"} {
		if strings.HasSuffix(strings.ToLower(stem), suf) {
			stem = stem[:len(stem)-len(suf)]
			break
		}
	}
	if stem == "" {
		stem = "diagram"
	}

	// 1. Check for Excalidraw embedded metadata (<metadata data-cairn-excalidraw="...">)
	if m := reExcalidrawSVGMeta.FindStringSubmatch(svgText); m != nil {
		b64 := strings.Map(func(r rune) rune {
			if unicode.IsSpace(r) {
				return -1
			}
			return r
		}, m[1])
		if sceneBytes, derr := base64.StdEncoding.DecodeString(b64); derr == nil && len(sceneBytes) > 0 {
			cleanSVG := reExcalidrawMetaTag.ReplaceAllString(svgText, "")
			sceneAtt, err1 := rw.s.storeUploadForUser(bytes.NewReader(sceneBytes), stem+".excalidraw", "application/json", rw.limit, rw.userID)
			svgAtt, err2 := rw.s.storeUploadForUser(strings.NewReader(cleanSVG), stem+".svg", "image/svg+xml", rw.limit, rw.userID)
			if err1 == nil && err2 == nil {
				rw.atts += 2
				d := &editableDrawing{kind: "excalidraw", scene: sceneAtt.ID, svg: svgAtt.ID}
				rw.drawings[f] = d
				b, _ := json.Marshal(drawingRef{Scene: d.scene, SVG: d.svg})
				return "```excalidraw\n" + string(b) + "\n```", true
			}
		}
	}

	// 2. Check for draw.io editable SVG (<svg ... content="<mxfile...">)
	if m := reDrawioSVGContent.FindStringSubmatch(svgText); m != nil {
		attrVal := m[1]
		if attrVal == "" {
			attrVal = m[2]
		}
		unescaped := html.UnescapeString(attrVal)
		if strings.Contains(unescaped, "<mxfile") || strings.Contains(unescaped, "<mxGraphModel") {
			cleanSVG := svgText
			if loc := reSVGOpenTag.FindStringIndex(svgText); loc != nil {
				cleanTag := reSVGContentAttr.ReplaceAllString(svgText[loc[0]:loc[1]], "")
				cleanSVG = svgText[:loc[0]] + cleanTag + svgText[loc[1]:]
			}
			sceneAtt, err1 := rw.s.storeUploadForUser(strings.NewReader(unescaped), stem+".drawio", "application/xml", rw.limit, rw.userID)
			svgAtt, err2 := rw.s.storeUploadForUser(strings.NewReader(cleanSVG), stem+".svg", "image/svg+xml", rw.limit, rw.userID)
			if err1 == nil && err2 == nil {
				rw.atts += 2
				d := &editableDrawing{kind: "drawio", scene: sceneAtt.ID, svg: svgAtt.ID}
				rw.drawings[f] = d
				b, _ := json.Marshal(drawingRef{Scene: d.scene, SVG: d.svg})
				return "```drawio\n" + string(b) + "\n```", true
			}
		}
	}

	rw.noDrawing[f] = true
	return "", false
}

func (rw *importRewriter) miss(from, target string) {
	key := from + " → " + target
	if rw.seen[key] {
		return
	}
	rw.seen[key] = true
	if len(rw.missing) < importMaxMissing {
		rw.missing = append(rw.missing, key)
	}
}

func (rw *importRewriter) resolveRelativeFile(from, rawTarget string) (cleanedPath, suffix string, file *importFile, mapped *mappedNodeTarget, skip bool) {
	t := strings.TrimSpace(rawTarget)
	if strings.HasPrefix(t, "<") && strings.HasSuffix(t, ">") {
		t = t[1 : len(t)-1]
	}
	if t == "" || strings.HasPrefix(t, "#") || strings.HasPrefix(t, "/") || reURLScheme.MatchString(t) {
		return "", "", nil, nil, true
	}
	if i := strings.IndexAny(t, "#?"); i >= 0 {
		t, suffix = t[:i], t[i:]
	}
	dec, err := url.PathUnescape(t)
	if err != nil {
		dec = t
	}
	p := path.Clean(path.Join(path.Dir(from), dec))
	if strings.HasPrefix(p, "../") || p == ".." {
		return "", "", nil, nil, true
	}
	if mt, ok := rw.byPathNode[strings.ToLower(p)]; ok {
		return dec, suffix, rw.lookup(p), &mt, false
	}
	f := rw.lookup(p)
	if f == nil && dec != t {
		p2 := path.Clean(path.Join(path.Dir(from), t))
		if mt, ok := rw.byPathNode[strings.ToLower(p2)]; ok {
			return dec, suffix, rw.lookup(p2), &mt, false
		}
		f = rw.lookup(p2)
	}
	return dec, suffix, f, nil, false
}

// target resolves a link target written in the file at `from`; ok=false keeps it as is.
func (rw *importRewriter) target(from, raw string) (string, bool) {
	dec, suffix, f, mapped, skip := rw.resolveRelativeFile(from, raw)
	if skip {
		return "", false
	}
	if mapped != nil {
		return rw.nodeURL(mapped.id, mapped.typ) + strings.ReplaceAll(suffix, " ", "%20"), true
	}
	if f == nil {
		rw.miss(from, dec)
		return "", false
	}
	if n := rw.docs[f]; n != nil {
		return rw.nodeURL(n.id, n.typ) + strings.ReplaceAll(suffix, " ", "%20"), true
	}
	if f.open == nil {
		return "", false
	}
	u := rw.attachmentURL(f)
	if u == "" {
		rw.miss(from, dec)
		return "", false
	}
	return u, true
}

// wikiTarget finds the file an Obsidian [[name]] refers to.
func (rw *importRewriter) wikiTarget(from, name string) *importFile {
	name = strings.TrimSpace(name)
	if strings.Contains(name, "/") {
		if f := rw.lookup(path.Clean(name)); f != nil {
			return f
		}
		if f := rw.lookup(path.Clean(path.Join(path.Dir(from), name))); f != nil {
			return f
		}
	}
	cands := rw.set.byBase[strings.ToLower(path.Base(name))]
	if len(cands) == 0 {
		return nil
	}
	best := cands[0]
	for _, c := range cands[1:] {
		if path.Dir(c.path) == path.Dir(from) && path.Dir(best.path) != path.Dir(from) {
			best = c
		} else if path.Dir(best.path) != path.Dir(from) && len(c.path) < len(best.path) {
			best = c
		}
	}
	return best
}

func (rw *importRewriter) rewriteWiki(from, s string) string {
	return reWikiLink.ReplaceAllStringFunc(s, func(m string) string {
		g := reWikiLink.FindStringSubmatch(m)
		embed, name, anchor, alias := g[1] == "!", g[2], g[3], strings.TrimSpace(g[4])
		f := rw.wikiTarget(from, name)
		if f == nil {
			rw.miss(from, name)
			return m
		}
		if n := rw.docs[f]; n != nil {
			label := alias
			if label == "" {
				label = linkLabel(n.title, n.typ)
			}
			return "[" + mdLinkEscape.Replace(label) + "](" + rw.nodeURL(n.id, n.typ) + anchor + ")"
		}
		if embed {
			if block, ok := rw.editableSVGBlock(f); ok {
				return "\n\n" + block + "\n\n"
			}
		}
		u := rw.attachmentURL(f)
		if u == "" {
			rw.miss(from, name)
			return m
		}
		if reDigits.MatchString(alias) {
			alias = ""
		}
		if embed {
			return "![" + mdLinkEscape.Replace(alias) + "](" + u + ")"
		}
		return "[" + mdLinkEscape.Replace(nonEmpty(alias, path.Base(f.path))) + "](" + u + ")"
	})
}

// rewriteLine rewrites the links and editable vector SVG embeds of one line outside code spans.
func (rw *importRewriter) rewriteLine(from, line string) string {
	// Fast path: standalone Markdown image pointing to an editable .drawio.svg / .excalidraw.svg
	trimmed := strings.TrimSpace(line)
	if strings.HasPrefix(trimmed, "![") && strings.HasSuffix(trimmed, ")") {
		if m := reMarkdownImage.FindStringSubmatch(trimmed); m != nil && m[0] == trimmed {
			_, _, f, _, skip := rw.resolveRelativeFile(from, m[2])
			if !skip && f != nil {
				if block, ok := rw.editableSVGBlock(f); ok {
					return block
				}
			}
		}
	}

	line = reRefDef.ReplaceAllStringFunc(line, func(m string) string {
		g := reRefDef.FindStringSubmatch(m)
		if t, ok := rw.target(from, g[2]); ok {
			return g[1] + t
		}
		return m
	})
	var out strings.Builder
	last := 0
	for _, loc := range append(reInlineCode.FindAllStringIndex(line, -1), []int{len(line), len(line)}) {
		seg := line[last:loc[0]]
		seg = rw.rewriteWiki(from, seg)
		// Check inline images for editable .drawio.svg / .excalidraw.svg before general link targets
		seg = reMarkdownImage.ReplaceAllStringFunc(seg, func(img string) string {
			g := reMarkdownImage.FindStringSubmatch(img)
			_, _, f, _, skip := rw.resolveRelativeFile(from, g[2])
			if !skip && f != nil {
				if block, ok := rw.editableSVGBlock(f); ok {
					return "\n\n" + block + "\n\n"
				}
			}
			return img
		})
		seg = reLinkTarget.ReplaceAllStringFunc(seg, func(m string) string {
			g := reLinkTarget.FindStringSubmatch(m)
			if t, ok := rw.target(from, g[1]); ok {
				return "](" + t
			}
			return m
		})
		seg = reHTMLRef.ReplaceAllStringFunc(seg, func(m string) string {
			g := reHTMLRef.FindStringSubmatch(m)
			q := g[2][:1]
			if t, ok := rw.target(from, g[2][1:len(g[2])-1]); ok {
				return g[1] + q + t + q
			}
			return m
		})
		out.WriteString(seg)
		out.WriteString(line[loc[0]:loc[1]])
		last = loc[1]
	}
	return out.String()
}

// rewrite rewrites every link and vector diagram of a document, leaving fenced code blocks alone.
func (rw *importRewriter) rewrite(from, md string) string {
	lines := strings.SplitAfter(md, "\n")
	var fence string
	for i, line := range lines {
		body := strings.TrimSuffix(line, "\n")
		content := strings.TrimPrefix(body, reQuotePrefix.FindString(body))
		if m := reCodeFence.FindStringSubmatch(content); m != nil {
			if fence == "" {
				if m[1][0] != '`' || !strings.Contains(m[2], "`") {
					fence = m[1]
				}
			} else if m[1][0] == fence[0] && len(m[1]) >= len(fence) && strings.TrimSpace(m[2]) == "" {
				fence = ""
			}
			continue
		}
		if fence == "" && strings.ContainsAny(body, "]<") {
			lines[i] = rw.rewriteLine(from, body) + line[len(body):]
		}
	}
	return strings.Join(lines, "")
}

// ---- Lossless Cairn Bitable & Manifest Remapping ----

func replaceFormulaFieldRefs(s string, fieldIDMap map[string]string) string {
	return reExprRef.ReplaceAllStringFunc(s, func(m string) string {
		oldID := reExprRef.FindStringSubmatch(m)[1]
		if newID, ok := fieldIDMap[oldID]; ok {
			return "{#" + newID + "}"
		}
		return m
	})
}

func remapArbitraryJSONValue(v any, idMap, fieldIDMap map[string]string) any {
	switch x := v.(type) {
	case string:
		if mapped, ok := idMap[x]; ok {
			return mapped
		}
		if strings.Contains(x, "{#") {
			return replaceFormulaFieldRefs(x, fieldIDMap)
		}
		return x
	case []any:
		out := make([]any, len(x))
		for i := range x {
			out[i] = remapArbitraryJSONValue(x[i], idMap, fieldIDMap)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			nk := k
			if mappedK, ok := idMap[k]; ok {
				nk = mappedK
			}
			out[nk] = remapArbitraryJSONValue(val, idMap, fieldIDMap)
		}
		return out
	default:
		return v
	}
}

var reRecordQueryParam = regexp.MustCompile(`([?&]record=)([0-9a-z]+)`)

func remapRecordQueryLinks(md string, recordIDMap map[string]string) string {
	if len(recordIDMap) == 0 || !strings.Contains(md, "record=") {
		return md
	}
	return reRecordQueryParam.ReplaceAllStringFunc(md, func(m string) string {
		sub := reRecordQueryParam.FindStringSubmatch(m)
		if newRID, ok := recordIDMap[sub[2]]; ok {
			return sub[1] + newRID
		}
		return m
	})
}

func remapTableEmbedsInMarkdown(md string, nodeIDMap, viewIDMap map[string]string) string {
	remapRef := func(rawJSON string) (string, bool) {
		var e tableEmbed
		if json.Unmarshal([]byte(strings.TrimSpace(rawJSON)), &e) != nil || e.Table == "" {
			return "", false
		}
		if nt, ok := nodeIDMap[e.Table]; ok {
			e.Table = nt
		}
		if nv, ok := viewIDMap[e.View]; ok {
			e.View = nv
		}
		b, _ := json.Marshal(e)
		return "```table\n" + string(b) + "\n```", true
	}

	md = reCairnTableComment.ReplaceAllStringFunc(md, func(block string) string {
		m := reCairnTableComment.FindStringSubmatch(block)
		if out, ok := remapRef(m[1]); ok {
			return out
		}
		return block
	})
	md = reTableEmbed.ReplaceAllStringFunc(md, func(block string) string {
		m := reTableEmbed.FindStringSubmatch(block)
		if out, ok := remapRef(m[1]); ok {
			return out
		}
		return block
	})
	return md
}

// ---- handler ----

type importResult struct {
	Docs        int      `json:"docs"`
	Tables      int      `json:"tables,omitempty"`
	Groups      int      `json:"groups"`
	Attachments int      `json:"attachments"`
	Missing     []string `json:"missing"`
	First       *Node    `json:"first"`
}

func (s *Server) importCairnArchive(
	w http.ResponseWriter,
	r *http.Request,
	userID string,
	repoID string,
	parentID *string,
	set *importSet,
	limit int64,
) {
	manifest := set.cairnManifest

	// Pass 1: Allocate fresh collision-free IDs for all nodes, fields, views, and records.
	nodeIDMap := map[string]string{}
	fieldIDMap := map[string]string{}
	viewIDMap := map[string]string{}
	recordIDMap := map[string]string{}
	allIDMap := map[string]string{}

	docsByFile := map[*importFile]*importNode{}
	rw := newImportRewriter(s, userID, set, docsByFile, repoID, limit)

	for _, mn := range manifest.Nodes {
		nid := newID()
		nodeIDMap[mn.ID] = nid
		allIDMap[mn.ID] = nid
		if mn.Path != "" {
			rw.byPathNode[strings.ToLower(mn.Path)] = mappedNodeTarget{id: nid, typ: mn.Type}
			if f := rw.lookup(mn.Path); f != nil {
				docsByFile[f] = &importNode{id: nid, typ: mn.Type, title: mn.Title}
			}
		}
	}
	for oldTID, sc := range set.cairnTables {
		if _, ok := nodeIDMap[oldTID]; !ok {
			nid := newID()
			nodeIDMap[oldTID] = nid
			allIDMap[oldTID] = nid
		}
		for _, f := range sc.Fields {
			nf := newID()
			fieldIDMap[f.ID] = nf
			allIDMap[f.ID] = nf
		}
		for _, v := range sc.Views {
			nv := newID()
			viewIDMap[v.ID] = nv
			allIDMap[v.ID] = nv
		}
		for _, rec := range sc.Records {
			nr := newID()
			recordIDMap[rec.ID] = nr
			allIDMap[rec.ID] = nr
		}
		for _, rd := range sc.RecordDocs {
			nd := newID()
			nodeIDMap[rd.DocID] = nd
			allIDMap[rd.DocID] = nd
			rw.byPathNode[strings.ToLower(".cairn/record_docs/"+rd.DocID+".md")] = mappedNodeTarget{id: nd, typ: "doc"}
		}
	}

	// Pass 1.5: Resolve attachments, vector SVGs, Markdown links/table embeds, and Bitable schemas/records outside transaction.
	type preparedDoc struct {
		md string
	}
	type preparedRecordDoc struct {
		newDocID   string
		newRecID   string
		title      string
		icon       string
		tags       []string
		properties map[string]any
		md         string
	}
	type preparedTable struct {
		defaultTemplateID string
		fields            []Field
		views             []View
		records           []Record
		recordDocs        []preparedRecordDoc
	}

	prepDocs := map[string]preparedDoc{}
	prepTables := map[string]preparedTable{}
	resolvedIcons := map[string]string{}

	for _, mn := range manifest.Nodes {
		newNID := nodeIDMap[mn.ID]
		resolvedIcons[mn.ID] = rw.resolveIconRef("", mn.Icon)

		switch mn.Type {
		case "doc":
			rawMD := ""
			if f := rw.lookup(mn.Path); f != nil {
				loadedMD, lerr := f.readMD()
				if lerr != nil {
					writeError(w, lerr, r)
					return
				}
				rawMD = stripFrontMatterOnly(loadedMD)
			}
			rawMD = remapTableEmbedsInMarkdown(rawMD, nodeIDMap, viewIDMap)
			fromPath := mn.Path
			if fromPath == "" {
				fromPath = mn.Title + ".md"
			}
			prepDocs[newNID] = preparedDoc{md: remapRecordQueryLinks(rw.rewrite(fromPath, rawMD), recordIDMap)}

		case "table":
			sc := set.cairnTables[mn.ID]
			if sc == nil {
				continue
			}
			fieldTypeByOldID := map[string]string{}
			remappedFields := make([]Field, 0, len(sc.Fields))
			for _, f := range sc.Fields {
				fieldTypeByOldID[f.ID] = f.Type
				nf := Field{
					ID:   fieldIDMap[f.ID],
					Name: f.Name,
					Type: f.Type,
					Sort: f.Sort,
				}
				var optMap map[string]any
				if json.Unmarshal(f.Options, &optMap) == nil && optMap != nil {
					if tbl, ok := optMap["table"].(string); ok {
						if mappedT, ok2 := nodeIDMap[tbl]; ok2 {
							optMap["table"] = mappedT
						}
					}
					if pair, ok := optMap["pair"].(string); ok {
						if mappedP, ok2 := fieldIDMap[pair]; ok2 {
							optMap["pair"] = mappedP
						}
					}
					if link, ok := optMap["link"].(string); ok {
						if mappedL, ok2 := fieldIDMap[link]; ok2 {
							optMap["link"] = mappedL
						}
					}
					if target, ok := optMap["target"].(string); ok {
						if mappedT, ok2 := fieldIDMap[target]; ok2 {
							optMap["target"] = mappedT
						}
					}
					if expr, ok := optMap["expr"].(string); ok {
						optMap["expr"] = replaceFormulaFieldRefs(expr, fieldIDMap)
					}
					b, _ := json.Marshal(optMap)
					nf.Options = b
				} else {
					nf.Options = json.RawMessage(`{}`)
				}
				remappedFields = append(remappedFields, nf)
			}

			remappedViews := make([]View, 0, len(sc.Views))
			for _, v := range sc.Views {
				nv := View{
					ID:   viewIDMap[v.ID],
					Name: v.Name,
					Type: v.Type,
					Sort: v.Sort,
				}
				var cfgVal any
				if json.Unmarshal(v.Config, &cfgVal) == nil && cfgVal != nil {
					cfgVal = remapArbitraryJSONValue(cfgVal, allIDMap, fieldIDMap)
					b, _ := json.Marshal(cfgVal)
					nv.Config = b
				} else {
					nv.Config = json.RawMessage(`{}`)
				}
				remappedViews = append(remappedViews, nv)
			}

			remappedRecords := make([]Record, 0, len(sc.Records))
			recIdxByID := make(map[string]int, len(sc.Records))
			for _, rec := range sc.Records {
				var mappedDocID string
				if rec.DocID != "" {
					mappedDocID = nodeIDMap[rec.DocID]
				}
				nr := Record{
					ID:        recordIDMap[rec.ID],
					DocID:     mappedDocID,
					Seq:       rec.Seq,
					Sort:      rec.Sort,
					CreatedAt: rec.CreatedAt,
					UpdatedAt: rec.UpdatedAt,
				}
				var oldData map[string]json.RawMessage
				newData := map[string]any{}
				if json.Unmarshal(rec.Data, &oldData) == nil {
					for oldFID, rawVal := range oldData {
						newFID, ok := fieldIDMap[oldFID]
						if !ok {
							continue
						}
						switch fieldTypeByOldID[oldFID] {
						case "link":
							var oldRecIDs []string
							if json.Unmarshal(rawVal, &oldRecIDs) == nil {
								mappedIDs := make([]string, 0, len(oldRecIDs))
								for _, orid := range oldRecIDs {
									if nrid, exists := recordIDMap[orid]; exists {
										mappedIDs = append(mappedIDs, nrid)
									}
								}
								newData[newFID] = mappedIDs
							} else {
								newData[newFID] = rawVal
							}
						case "attachment":
							var items []map[string]any
							if json.Unmarshal(rawVal, &items) == nil {
								for j := range items {
									uStr, _ := items[j]["url"].(string)
									dec, uerr := url.PathUnescape(uStr)
									if uerr != nil {
										dec = uStr
									}
									if af := rw.lookup(path.Clean(dec)); af != nil && af.open != nil {
										if att := rw.attachment(af); att != nil {
											items[j]["id"] = att.ID
											items[j]["url"] = att.URL
											items[j]["size"] = att.Size
											items[j]["mime"] = att.Mime
										}
									}
								}
								newData[newFID] = items
							} else {
								newData[newFID] = rawVal
							}
						default:
							var generic any
							if json.Unmarshal(rawVal, &generic) == nil {
								newData[newFID] = remapArbitraryJSONValue(generic, allIDMap, fieldIDMap)
							} else {
								newData[newFID] = rawVal
							}
						}
					}
				}
				encData, _ := json.Marshal(newData)
				nr.Data = encData
				recIdxByID[nr.ID] = len(remappedRecords)
				remappedRecords = append(remappedRecords, nr)
			}

			remappedRecDocs := make([]preparedRecordDoc, 0, len(sc.RecordDocs))
			for _, rd := range sc.RecordDocs {
				newDocID, ok1 := nodeIDMap[rd.DocID]
				newRecID, ok2 := recordIDMap[rd.RecordID]
				if !ok1 || !ok2 {
					continue
				}
				rdMD := remapTableEmbedsInMarkdown(rd.Markdown, nodeIDMap, viewIDMap)
				rdMD = remapRecordQueryLinks(rw.rewrite("record.md", rdMD), recordIDMap)
				rdTags, _ := normalizeNodeTags(rd.Tags)
				remappedRecDocs = append(remappedRecDocs, preparedRecordDoc{
					newDocID:   newDocID,
					newRecID:   newRecID,
					title:      rd.Title,
					icon:       rw.resolveIconRef("", rd.Icon),
					tags:       rdTags,
					properties: rd.Properties,
					md:         rdMD,
				})
				// Ensure corresponding record has DocID bound in O(1) even if sidecar record lacked it
				if idx, ok := recIdxByID[newRecID]; ok && remappedRecords[idx].DocID == "" {
					remappedRecords[idx].DocID = newDocID
				}
			}

			prepTables[newNID] = preparedTable{
				defaultTemplateID: sc.DefaultTemplateID,
				fields:            remappedFields,
				views:             remappedViews,
				records:           remappedRecords,
				recordDocs:        remappedRecDocs,
			}
			delete(set.cairnTables, mn.ID)
		}
	}

	repoIconResolved := rw.resolveIconRef("", manifest.Icon)

	// Order manifest nodes topologically in O(N) via parent->children adjacency DFS so parents always exist before children.
	ordered := make([]cairnManifestNode, 0, len(manifest.Nodes))
	inManifest := make(map[string]bool, len(manifest.Nodes))
	for _, mn := range manifest.Nodes {
		inManifest[mn.ID] = true
	}
	childrenByParent := make(map[string][]int, len(manifest.Nodes))
	rootsIdx := make([]int, 0, len(manifest.Nodes))
	for i, mn := range manifest.Nodes {
		if mn.ParentID == nil || !inManifest[*mn.ParentID] {
			rootsIdx = append(rootsIdx, i)
		} else {
			childrenByParent[*mn.ParentID] = append(childrenByParent[*mn.ParentID], i)
		}
	}
	placed := make(map[string]bool, len(manifest.Nodes))
	var visitIdx func(idx int, clearParent bool)
	visitIdx = func(idx int, clearParent bool) {
		mn := manifest.Nodes[idx]
		if placed[mn.ID] {
			return
		}
		placed[mn.ID] = true
		if clearParent {
			mn.ParentID = nil
		}
		ordered = append(ordered, mn)
		for _, childIdx := range childrenByParent[mn.ID] {
			if !placed[manifest.Nodes[childIdx].ID] {
				visitIdx(childIdx, false)
			}
		}
	}
	for _, rIdx := range rootsIdx {
		visitIdx(rIdx, false)
	}
	if len(ordered) < len(manifest.Nodes) {
		for i, mn := range manifest.Nodes {
			if !placed[mn.ID] {
				visitIdx(i, true)
			}
		}
	}

	res := importResult{Attachments: rw.atts, Missing: rw.missing}
	if res.Missing == nil {
		res.Missing = []string{}
	}
	t := now()

	// Pass 2: Persist atomically in SQLite transaction.
	err := s.withTx(func(tx *sql.Tx) error {
		if parentID != nil {
			if p, err := s.loadNode(tx, *parentID); err != nil || p.RepoID != repoID || !nodeTypes[p.Type] {
				return errStatus(http.StatusBadRequest, "导入位置不存在")
			}
		}
		var baseSort float64
		if err := tx.QueryRow(`SELECT COALESCE(MAX(sort), 0) FROM nodes WHERE repo_id = ? AND parent_id IS ? AND deleted_at IS NULL`,
			repoID, parentID).Scan(&baseSort); err != nil {
			return err
		}
		var minPinSort float64
		_ = tx.QueryRow(`SELECT COALESCE(MIN(sort), 1) FROM pins WHERE user_id = ?`, userID).Scan(&minPinSort)
		pinIdx := 0

		stmtInsNode, err := tx.Prepare(`INSERT INTO nodes(id, repo_id, parent_id, type, title, icon, properties, sort, created_at, updated_at)
VALUES(?,?,?,?,?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer stmtInsNode.Close()

		stmtInsDoc, err := tx.Prepare(`INSERT INTO doc_contents(node_id, markdown, updated_at) VALUES(?,?,?)`)
		if err != nil {
			return err
		}
		defer stmtInsDoc.Close()

		stmtInsPin, err := tx.Prepare(`INSERT INTO pins(user_id, node_id, sort, created_at) VALUES(?,?,?,?)
ON CONFLICT(user_id, node_id) DO UPDATE SET sort = excluded.sort`)
		if err != nil {
			return err
		}
		defer stmtInsPin.Close()

		stmtInsField, err := tx.Prepare(`INSERT INTO bt_fields(id, table_node_id, name, type, options, sort) VALUES(?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer stmtInsField.Close()

		stmtInsView, err := tx.Prepare(`INSERT INTO bt_views(id, table_node_id, name, type, config, sort) VALUES(?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer stmtInsView.Close()

		stmtInsRecDocNode, err := tx.Prepare(`INSERT INTO nodes(id, repo_id, parent_id, type, title, icon, properties, sort, rev, created_at, updated_at)
VALUES(?, ?, ?, 'record_doc', ?, ?, ?, 0, 1, ?, ?)`)
		if err != nil {
			return err
		}
		defer stmtInsRecDocNode.Close()

		stmtInsRecDocContent, err := tx.Prepare(`INSERT INTO doc_contents(node_id, markdown, rev, updated_at) VALUES(?, ?, 1, ?)`)
		if err != nil {
			return err
		}
		defer stmtInsRecDocContent.Close()

		stmtInsRec, err := tx.Prepare(`INSERT INTO bt_records(id, table_node_id, doc_id, seq, data, sort, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer stmtInsRec.Close()

		for idx, mn := range ordered {
			newNID := nodeIDMap[mn.ID]
			var targetParent *string
			sortVal := mn.Sort
			if mn.ParentID != nil && inManifest[*mn.ParentID] {
				mp := nodeIDMap[*mn.ParentID]
				targetParent = &mp
			} else {
				targetParent = parentID
				sortVal = baseSort + float64(idx+1)
				if mn.Sort > 0 {
					sortVal = baseSort + mn.Sort
				}
			}

			propsJSON := "{}"
			if len(mn.Properties) > 0 {
				if b, merr := json.Marshal(mn.Properties); merr == nil {
					propsJSON = string(b)
				}
			}
			tags, _ := normalizeNodeTags(mn.Tags)
			icon := resolvedIcons[mn.ID]

			n := Node{
				ID:        newNID,
				RepoID:    repoID,
				ParentID:  targetParent,
				Type:      mn.Type,
				Title:     mn.Title,
				Icon:      icon,
				Tags:      tags,
				Sort:      sortVal,
				CreatedAt: t,
				UpdatedAt: t,
			}
			if _, err := stmtInsNode.Exec(
				n.ID, n.RepoID, n.ParentID, n.Type, n.Title, n.Icon, propsJSON, n.Sort, n.CreatedAt, n.UpdatedAt); err != nil {
				return err
			}
			if len(tags) > 0 {
				if err := replaceNodeTagsTx(tx, n.ID, tags); err != nil {
					return err
				}
			}
			if mn.Pinned {
				pinIdx++
				ps := mn.PinSort
				if ps == 0 {
					ps = minPinSort - float64(1000-pinIdx)
				}
				if _, err := stmtInsPin.Exec(userID, n.ID, ps, t); err != nil {
					return err
				}
			}

			switch mn.Type {
			case "doc":
				pd := prepDocs[newNID]
				delete(prepDocs, newNID)
				if _, err := stmtInsDoc.Exec(n.ID, pd.md, t); err != nil {
					return err
				}
				if err := indexDoc(tx, n.ID, n.Title, pd.md, t); err != nil {
					return err
				}
				res.Docs++
				if res.First == nil {
					cp := n
					res.First = &cp
				}

			case "table":
				pt, hasSidecar := prepTables[newNID]
				delete(prepTables, newNID)
				if !hasSidecar {
					if err := initTable(tx, n.ID, t); err != nil {
						return err
					}
				} else {
					if pt.defaultTemplateID != "" {
						if tplKind, ok := s.canUserReadTemplateKind(tx, pt.defaultTemplateID, userID); ok && (tplKind == "doc" || tplKind == "record_doc") {
							_, _ = tx.Exec(`UPDATE nodes SET default_template_id = ? WHERE id = ?`, pt.defaultTemplateID, n.ID)
						}
					}
					for _, f := range pt.fields {
						if _, err := stmtInsField.Exec(f.ID, n.ID, f.Name, f.Type, string(f.Options), f.Sort); err != nil {
							return err
						}
					}
					for _, v := range pt.views {
						if !viewTypes[v.Type] {
							v.Type = "grid"
						}
						if _, err := stmtInsView.Exec(v.ID, n.ID, v.Name, v.Type, string(v.Config), v.Sort); err != nil {
							return err
						}
					}
					// Insert record_doc nodes BEFORE bt_records so bt_records.doc_id FK is satisfied
					for _, rd := range pt.recordDocs {
						rdPropsJSON := "{}"
						if len(rd.properties) > 0 {
							if b, merr := json.Marshal(rd.properties); merr == nil {
								rdPropsJSON = string(b)
							}
						}
						parentTbl := n.ID
						if _, err := stmtInsRecDocNode.Exec(
							rd.newDocID, n.RepoID, &parentTbl, rd.title, rd.icon, rdPropsJSON, t, t); err != nil {
							return err
						}
						if len(rd.tags) > 0 {
							if err := replaceNodeTagsTx(tx, rd.newDocID, rd.tags); err != nil {
								return err
							}
						}
						if _, err := stmtInsRecDocContent.Exec(rd.newDocID, rd.md, t); err != nil {
							return err
						}
						if err := indexDoc(tx, rd.newDocID, rd.title, rd.md, t); err != nil {
							return err
						}
					}
					for _, rec := range pt.records {
						ct, ut := rec.CreatedAt, rec.UpdatedAt
						if ct == 0 {
							ct = t
						}
						if ut == 0 {
							ut = t
						}
						var docIDPtr *string
						if rec.DocID != "" {
							cp := rec.DocID
							docIDPtr = &cp
						}
						if _, err := stmtInsRec.Exec(
							rec.ID, n.ID, docIDPtr, rec.Seq, string(rec.Data), rec.Sort, ct, ut); err != nil {
							return err
						}
					}
				}
				if err := upsertDocFTS(tx, n.ID, tokenizeForFTS(n.Title), ""); err != nil {
					return err
				}
				if err := indexTableRecords(tx, n.ID); err != nil {
					return err
				}
				res.Tables++
				if res.First == nil {
					cp := n
					res.First = &cp
				}
			}
		}

		// Restore repo-level home_doc_id (and empty description/icon) when importing at repo root
		if parentID == nil {
			if manifest.HomeDocID != "" {
				if newHome, ok := nodeIDMap[manifest.HomeDocID]; ok {
					if _, err := tx.Exec(`UPDATE repos SET home_doc_id = COALESCE(NULLIF(home_doc_id, ''), ?) WHERE id = ?`, newHome, repoID); err != nil {
						return err
					}
				}
			}
			if manifest.Description != "" {
				_, _ = tx.Exec(`UPDATE repos SET description = CASE WHEN description = '' THEN ? ELSE description END WHERE id = ?`, manifest.Description, repoID)
			}
			if repoIconResolved != "" {
				_, _ = tx.Exec(`UPDATE repos SET icon = CASE WHEN icon = '' THEN ? ELSE icon END WHERE id = ?`, repoIconResolved, repoID)
			}
		}
		return touchRepo(tx, repoID, t)
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.emitTreeChanged(repoID, s.clientID(r, ""))
	writeJSON(w, http.StatusCreated, res)
}

// importDocs: POST /api/repos/{id}/import, multipart with an optional parent_id field and
// any number of files; each file may be preceded by a "path" field holding its relative path.
func (s *Server) importDocs(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	repoID := r.PathValue("id")
	if _, err := s.requireRepoEdit(s.roDB(), repoID, cur.ID, "知识库不存在"); err != nil {
		writeError(w, err, r)
		return
	}
	limit := s.cfg.MaxUploadMB << 20
	r.Body = http.MaxBytesReader(w, r.Body, limit+1<<20)
	mr, err := r.MultipartReader()
	if err != nil {
		httpError(w, http.StatusBadRequest, "需要 multipart/form-data")
		return
	}
	tmpDir, err := os.MkdirTemp(filepath.Join(s.filesDir, "tmp"), "import-*")
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer os.RemoveAll(tmpDir)
	set := newImportSet(tmpDir)
	defer set.close()

	fail := func(err error) {
		var ie *importError
		var mbe *http.MaxBytesError
		switch {
		case errors.As(err, &ie):
			httpError(w, ie.status, ie.msg)
		case errors.As(err, &mbe):
			httpError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("上传内容超过 %dMB 限制", s.cfg.MaxUploadMB))
		default:
			httpError(w, http.StatusBadRequest, "上传失败："+err.Error())
		}
	}
	var parentID *string
	var nextPath string
	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			fail(err)
			return
		}
		switch part.FormName() {
		case "parent_id", "path":
			b, err := io.ReadAll(io.LimitReader(part, 4096))
			if err != nil {
				part.Close()
				fail(err)
				return
			}
			if v := strings.TrimSpace(string(b)); part.FormName() == "path" {
				nextPath = v
			} else if v != "" {
				parentID = &v
			}
		case "file":
			p := nextPath
			nextPath = ""
			if p == "" {
				p = rawFileName(part)
			}
			if err := set.addUpload(part, p, limit); err != nil {
				part.Close()
				fail(err)
				return
			}
		}
		part.Close()
	}

	if parentID != nil {
		p, err := s.loadNode(s.roDB(), *parentID)
		if err != nil || p.RepoID != repoID || !nodeTypes[p.Type] {
			httpError(w, http.StatusBadRequest, "导入位置不存在")
			return
		}
	}

	// Lossless Cairn v2 archive path when .cairn/manifest.json is present
	if set.cairnManifest != nil && len(set.cairnManifest.Nodes) > 0 {
		s.importCairnArchive(w, r, cur.ID, repoID, parentID, set, limit)
		return
	}

	roots, docs := planImport(set)
	if len(docs) == 0 {
		httpError(w, http.StatusBadRequest, "没有找到 Markdown 文件（.md / .markdown）")
		return
	}

	// Rewrite first: attachments & vector SVG extractions are stored outside the transaction
	rw := newImportRewriter(s, cur.ID, set, docs, repoID, limit)
	contents := make(map[*importNode]string, len(docs))
	for f, n := range docs {
		rawMD, lerr := f.readMD()
		if lerr != nil {
			fail(lerr)
			return
		}
		fm, md, hasFM := parseFrontMatter(rawMD)
		if hasFM {
			if fm.Title != "" {
				n.title = fm.Title
			}
			if fm.Icon != "" {
				n.icon = rw.resolveIconRef(f.path, fm.Icon)
			}
			n.tags = fm.Tags
			n.pinned = fm.Pinned
			if len(fm.Properties) > 0 {
				n.properties = fm.Properties
			}
		}
		md = dropTitleHeading(md, n.title)
		contents[n] = rw.rewrite(f.path, md)
	}

	res := importResult{Attachments: rw.atts, Missing: rw.missing}
	if res.Missing == nil {
		res.Missing = []string{}
	}
	t := now()
	err = s.withTx(func(tx *sql.Tx) error {
		if parentID != nil {
			if p, err := s.loadNode(tx, *parentID); err != nil || p.RepoID != repoID || !nodeTypes[p.Type] {
				return errStatus(http.StatusBadRequest, "导入位置不存在")
			}
		}
		var base float64
		if err := tx.QueryRow(`SELECT COALESCE(MAX(sort), 0) FROM nodes WHERE repo_id = ? AND parent_id IS ? AND deleted_at IS NULL`, repoID, parentID).Scan(&base); err != nil {
			return err
		}
		var minPinSort float64
		_ = tx.QueryRow(`SELECT COALESCE(MIN(sort), 1) FROM pins WHERE user_id = ?`, cur.ID).Scan(&minPinSort)
		pinSeq := 0

		stmtInsNode, err := tx.Prepare(`INSERT INTO nodes(id, repo_id, parent_id, type, title, icon, properties, sort, created_at, updated_at)
VALUES(?,?,?,?,?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer stmtInsNode.Close()

		stmtInsDoc, err := tx.Prepare(`INSERT INTO doc_contents(node_id, markdown, updated_at) VALUES(?,?,?)`)
		if err != nil {
			return err
		}
		defer stmtInsDoc.Close()

		stmtInsPin, err := tx.Prepare(`INSERT INTO pins(user_id, node_id, sort, created_at) VALUES(?,?,?,?)
ON CONFLICT(user_id, node_id) DO UPDATE SET sort = excluded.sort`)
		if err != nil {
			return err
		}
		defer stmtInsPin.Close()

		var insert func(parent *string, list []*importNode, base float64) error
		insert = func(parent *string, list []*importNode, base float64) error {
			for i, in := range list {
				propsJSON := "{}"
				if len(in.properties) > 0 {
					if b, merr := json.Marshal(in.properties); merr == nil {
						propsJSON = string(b)
					}
				}
				n := Node{
					ID:        in.id,
					RepoID:    repoID,
					ParentID:  parent,
					Type:      "doc",
					Title:     in.title,
					Icon:      in.icon,
					Tags:      in.tags,
					Sort:      base + float64(i+1),
					CreatedAt: t,
					UpdatedAt: t,
				}
				if _, err := stmtInsNode.Exec(
					n.ID, n.RepoID, n.ParentID, n.Type, n.Title, n.Icon, propsJSON, n.Sort, n.CreatedAt, n.UpdatedAt); err != nil {
					return err
				}
				if len(in.tags) > 0 {
					if err := replaceNodeTagsTx(tx, n.ID, in.tags); err != nil {
						return err
					}
				}
				if in.pinned {
					pinSeq++
					if _, err := stmtInsPin.Exec(cur.ID, n.ID, minPinSort-float64(pinSeq), t); err != nil {
						return err
					}
				}
				md := contents[in]
				delete(contents, in)
				if _, err := stmtInsDoc.Exec(n.ID, md, t); err != nil {
					return err
				}
				if err := indexDoc(tx, n.ID, n.Title, md, t); err != nil {
					return err
				}
				res.Docs++
				if res.First == nil {
					res.First = &n
				}
				if err := insert(&n.ID, in.children, 0); err != nil {
					return err
				}
			}
			return nil
		}
		if err := insert(parentID, roots, base); err != nil {
			return err
		}
		return touchRepo(tx, repoID, t)
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.emitTreeChanged(repoID, s.clientID(r, ""))
	writeJSON(w, http.StatusCreated, res)
}

func rawFileName(part *multipart.Part) string {
	if _, params, err := mime.ParseMediaType(part.Header.Get("Content-Disposition")); err == nil && params["filename"] != "" {
		return params["filename"]
	}
	return part.FileName()
}
