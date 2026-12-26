package server

import (
	"cmp"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

var (
	reDrawingBlock = regexp.MustCompile("(?s)```(?:excalidraw|drawio|table)\\n.*?\\n```")
	reMdURL        = regexp.MustCompile(`\]\([^)]*\)`)
)

// searchableText strips parts of markdown that only add noise to the full-text index.
func searchableText(md string) string {
	if strings.Contains(md, "```") {
		md = reDrawingBlock.ReplaceAllString(md, " ")
	}
	if strings.Contains(md, "](") {
		md = reMdURL.ReplaceAllString(md, "]")
	}
	return md
}

func isCJKRune(r rune) bool {
	if r < 0x1100 {
		return false
	}
	// Fast range checks for common Han / Hiragana / Katakana / Hangul blocks before table lookup
	if (r >= 0x4E00 && r <= 0x9FFF) || (r >= 0x3400 && r <= 0x4DBF) || (r >= 0x3040 && r <= 0x30FF) || (r >= 0xAC00 && r <= 0xD7AF) {
		return true
	}
	return unicode.Is(unicode.Han, r) ||
		unicode.Is(unicode.Hiragana, r) ||
		unicode.Is(unicode.Katakana, r) ||
		unicode.Is(unicode.Hangul, r)
}

func isASCIIWordByte(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
}

// tokenizeForFTS pre-segments text for FTS5 unicode61 in a single streaming pass (1 allocation):
//   - Continuous CJK runs emit both single-character unigrams and adjacent 2-character bigrams
//     (e.g. "网关架构" -> "网 网关 关 关架 架 架构 构").
//   - ASCII/Latin alphanumeric sequences emit lowercased whole words.
func tokenizeForFTS(text string) string {
	if text == "" {
		return ""
	}
	nonASCII := 0
	for i := 0; i < len(text); i++ {
		if text[i] >= utf8.RuneSelf {
			nonASCII++
		}
	}
	var b strings.Builder
	b.Grow((len(text) - nonASCII) + nonASCII*4)

	wrote := false
	inWord := false
	hasPrevCJK := false
	var prevCJK rune

	for i := 0; i < len(text); {
		c := text[i]
		if c < utf8.RuneSelf {
			if isASCIIWordByte(c) {
				if hasPrevCJK {
					hasPrevCJK = false
				}
				if !inWord {
					if wrote {
						b.WriteByte(' ')
					}
					inWord = true
					wrote = true
				}
				if c >= 'A' && c <= 'Z' {
					c += 'a' - 'A'
				}
				b.WriteByte(c)
			} else {
				inWord = false
				hasPrevCJK = false
			}
			i++
			continue
		}

		r, w := utf8.DecodeRuneInString(text[i:])
		i += w
		switch {
		case isCJKRune(r):
			inWord = false
			if hasPrevCJK {
				b.WriteByte(' ')
				b.WriteRune(prevCJK)
				b.WriteRune(r)
				b.WriteByte(' ')
				b.WriteRune(r)
			} else {
				if wrote {
					b.WriteByte(' ')
				}
				b.WriteRune(r)
				wrote = true
				hasPrevCJK = true
			}
			prevCJK = r
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			hasPrevCJK = false
			if !inWord {
				if wrote {
					b.WriteByte(' ')
				}
				inWord = true
				wrote = true
			}
			b.WriteRune(unicode.ToLower(r))
		default:
			inWord = false
			hasPrevCJK = false
		}
	}
	return b.String()
}

// buildFTSQuery builds a safe FTS5 MATCH expression and raw highlight terms from user input:
//   - 1-char CJK term -> `"网"`
//   - >=2-char CJK term `知识库` -> `"知识" "识库"`
//   - ASCII/Latin word `mcp` -> `"mcp"*`
//
// Arbitrary user punctuation and FTS5 operators are stripped into clean token runs,
// making FTS5 syntax errors impossible.
func buildFTSQuery(q string) (ftsExpr string, hlTerms []string) {
	var exprs []string
	seenExpr := map[string]bool{}
	seenHL := map[string]bool{}

	addExpr := func(e string) {
		if e != "" && !seenExpr[e] {
			seenExpr[e] = true
			exprs = append(exprs, e)
		}
	}
	addHL := func(h string) {
		if h != "" {
			lh := strings.ToLower(h)
			if !seenHL[lh] {
				seenHL[lh] = true
				hlTerms = append(hlTerms, h)
			}
		}
	}

	var cjkRun []rune
	var wordRun []rune
	flushCJK := func() {
		if len(cjkRun) == 0 {
			return
		}
		addHL(string(cjkRun))
		if len(cjkRun) == 1 {
			addExpr(`"` + string(cjkRun[0]) + `"`)
		} else {
			for i := 0; i+1 < len(cjkRun); i++ {
				addExpr(`"` + string(cjkRun[i:i+2]) + `"`)
			}
		}
		cjkRun = cjkRun[:0]
	}
	flushWord := func() {
		if len(wordRun) == 0 {
			return
		}
		raw := string(wordRun)
		addHL(raw)
		lw := strings.ToLower(raw)
		addExpr(`"` + strings.ReplaceAll(lw, `"`, `""`) + `"*`)
		wordRun = wordRun[:0]
	}

	for _, r := range q {
		switch {
		case isCJKRune(r):
			flushWord()
			cjkRun = append(cjkRun, r)
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			flushCJK()
			wordRun = append(wordRun, r)
		default:
			flushCJK()
			flushWord()
		}
	}
	flushCJK()
	flushWord()
	return strings.Join(exprs, " "), hlTerms
}

type SearchHit struct {
	ID          string   `json:"id"`
	RepoID      string   `json:"repo_id"`
	RepoName    string   `json:"repo_name"`
	Path        string   `json:"path,omitempty"`
	Title       string   `json:"title"`
	Icon        string   `json:"icon,omitempty"`
	Tags        []string `json:"tags,omitempty"`
	Type        string   `json:"type"`
	TableID     string   `json:"table_id,omitempty"`
	Clipped     bool     `json:"clipped,omitempty"`
	Snippet     string   `json:"snippet"`
	UpdatedAt   int64    `json:"updated_at"`
	RecordID    string   `json:"record_id,omitempty"`
	RecordTitle string   `json:"record_title,omitempty"`
}

const (
	maxSearchHits      = 50
	maxRowsPerTableHit = 3
)

func (s *Server) search(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	repoFilter := strings.TrimSpace(r.URL.Query().Get("repo_id"))
	typeFilter := strings.TrimSpace(r.URL.Query().Get("type"))
	if typeFilter != "doc" && typeFilter != "table" {
		typeFilter = ""
	}
	tagFilter := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(r.URL.Query().Get("tag")), "#"))

	out := []SearchHit{}
	if q == "" && tagFilter == "" {
		writeJSON(w, http.StatusOK, out)
		return
	}
	if runes := []rune(q); len(runes) > 200 {
		q = string(runes[:200])
	}
	hits, err := s.searchAllForUser(cur.ID, q, repoFilter, typeFilter, tagFilter)
	if err != nil {
		serverError(w, r, err)
		return
	}
	if len(hits) > 0 {
		out = hits
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) searchDocs(q, repoID, nodeType string) ([]SearchHit, error) {
	return s.searchAllForUser("", q, repoID, nodeType, "")
}

type scoredSearchHit struct {
	hit     SearchHit
	score   float64
	recSeq  int64
	needDoc bool
	needRec bool
}

func (s *Server) searchAll(q, repoID, nodeType, tag string) ([]SearchHit, error) {
	return s.searchAllForUser("", q, repoID, nodeType, tag)
}

func (s *Server) searchAllForUser(userID, q, repoID, nodeType, tag string) ([]SearchHit, error) {
	if nodeType != "doc" && nodeType != "table" {
		nodeType = ""
	}
	if q == "" {
		if tag == "" {
			return nil, nil
		}
		return s.searchByTagOnlyForUser(userID, repoID, nodeType, tag)
	}

	ftsExpr, hlTerms := buildFTSQuery(q)
	if ftsExpr == "" {
		return nil, nil
	}

	var candidates []scoredSearchHit
	tableRowMatched := map[string]bool{}

	// Phase 1A: Row-level Bitable search via contentless records_fts (metadata + BM25 only; no bt_records.data loaded yet)
	if nodeType == "" || nodeType == "table" {
		recWhere := ` WHERE records_fts MATCH ? AND n.type = 'table' AND n.deleted_at IS NULL AND r.deleted_at IS NULL`
		recArgs := []any{ftsExpr}
		if userID != "" {
			recWhere += ` AND ` + nodeReadableSQL("n", "r")
			recArgs = append(recArgs, nodeReadableArgs(userID)...)
		}
		if repoID != "" {
			recWhere += ` AND n.repo_id = ?`
			recArgs = append(recArgs, repoID)
		}
		if tag != "" {
			recWhere += ` AND EXISTS(SELECT 1 FROM node_tags nt WHERE nt.node_id = n.id AND nt.tag = ?)`
			recArgs = append(recArgs, tag)
		}
		rows, err := s.roDB().Query(`SELECT n.id, n.repo_id, r.name, n.title, n.icon, br.id, br.seq,
  COALESCE(br.updated_at, n.updated_at), bm25(records_fts, 10.0, 1.0)
FROM records_fts rf
JOIN bt_records br ON br.rowid = rf.rowid
JOIN nodes n ON n.id = br.table_node_id
JOIN repos r ON r.id = n.repo_id`+recWhere+
			` ORDER BY bm25(records_fts, 10.0, 1.0) LIMIT 100`, recArgs...)
		if err != nil {
			return nil, err
		}
		perTable := map[string]int{}
		for rows.Next() {
			var h SearchHit
			var seq int64
			var score float64
			if err := rows.Scan(&h.ID, &h.RepoID, &h.RepoName, &h.Title, &h.Icon, &h.RecordID, &seq, &h.UpdatedAt, &score); err != nil {
				rows.Close()
				return nil, err
			}
			if perTable[h.ID] >= maxRowsPerTableHit {
				continue
			}
			perTable[h.ID]++
			tableRowMatched[h.ID] = true
			h.Type = "table"
			h.TableID = h.ID
			candidates = append(candidates, scoredSearchHit{hit: h, score: score, recSeq: seq, needRec: true})
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}

	// Phase 1B: Document, record_doc & table-title search via contentless docs_fts (no doc_contents.markdown loaded yet)
	docWhere := ` WHERE docs_fts MATCH ? AND n.type IN ('doc', 'table', 'record_doc') AND n.deleted_at IS NULL AND r.deleted_at IS NULL
  AND (n.type != 'record_doc' OR (br.id IS NOT NULL AND tn.id IS NOT NULL AND tn.deleted_at IS NULL))`
	docArgs := []any{ftsExpr}
	if userID != "" {
		docWhere += ` AND ` + nodeReadableSQL("n", "r")
		docArgs = append(docArgs, nodeReadableArgs(userID)...)
	}
	if repoID != "" {
		docWhere += ` AND n.repo_id = ?`
		docArgs = append(docArgs, repoID)
	}
	if nodeType == "doc" {
		docWhere += ` AND n.type IN ('doc', 'record_doc')`
	} else if nodeType == "table" {
		docWhere += ` AND n.type IN ('table', 'record_doc')`
	}
	if tag != "" {
		docWhere += ` AND EXISTS(SELECT 1 FROM node_tags nt WHERE nt.node_id = n.id AND nt.tag = ?)`
		docArgs = append(docArgs, tag)
	}
	rows, err := s.roDB().Query(`SELECT n.id, n.repo_id, r.name, n.title, n.icon, n.type, n.clipped, n.updated_at,
  COALESCE(br.table_node_id, ''), COALESCE(br.id, ''), COALESCE(tn.title, ''),
  bm25(docs_fts, 10.0, 1.0)
FROM docs_fts f
JOIN nodes n ON n.rowid = f.rowid
JOIN repos r ON r.id = n.repo_id
LEFT JOIN bt_records br ON n.type = 'record_doc' AND br.doc_id = n.id
LEFT JOIN nodes tn ON tn.id = br.table_node_id`+docWhere+
		` ORDER BY bm25(docs_fts, 10.0, 1.0) LIMIT 60`, docArgs...)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var h SearchHit
		var clipped int
		var tableTitle string
		var score float64
		if err := rows.Scan(&h.ID, &h.RepoID, &h.RepoName, &h.Title, &h.Icon, &h.Type, &clipped, &h.UpdatedAt, &h.TableID, &h.RecordID, &tableTitle, &score); err != nil {
			rows.Close()
			return nil, err
		}
		if h.Type == "table" && tableRowMatched[h.ID] {
			continue
		}
		if h.Type == "record_doc" {
			h.RecordTitle = nonEmpty(h.Title, "未命名记录")
			if tableTitle != "" {
				h.Title = tableTitle
			}
		}
		h.Clipped = clipped != 0
		candidates = append(candidates, scoredSearchHit{
			hit:     h,
			score:   score,
			needDoc: h.Type == "doc" || h.Type == "record_doc",
		})
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Sort & truncate BEFORE fetching any Markdown or JSON record bodies
	slices.SortStableFunc(candidates, func(a, b scoredSearchHit) int {
		if c := cmp.Compare(a.score, b.score); c != 0 {
			return c
		}
		return cmp.Compare(b.hit.UpdatedAt, a.hit.UpdatedAt)
	})
	if len(candidates) > maxSearchHits {
		candidates = candidates[:maxSearchHits]
	}
	if len(candidates) == 0 {
		return nil, nil
	}

	// Phase 2: Batch-fetch Markdown / JSON bodies ONLY for the surviving <= 50 hits
	var docIDs []string
	var recIDs []string
	for _, c := range candidates {
		if c.needDoc {
			docIDs = append(docIDs, c.hit.ID)
		}
		if c.needRec {
			recIDs = append(recIDs, c.hit.RecordID)
		}
	}

	if len(docIDs) > 0 {
		mdByID := make(map[string]string, len(docIDs))
		ph := strings.TrimRight(strings.Repeat("?,", len(docIDs)), ",")
		args := make([]any, len(docIDs))
		for i, id := range docIDs {
			args[i] = id
		}
		if mRows, merr := s.roDB().Query(`SELECT node_id, markdown FROM doc_contents WHERE node_id IN (`+ph+`)`, args...); merr == nil {
			for mRows.Next() {
				var nid, md string
				if mRows.Scan(&nid, &md) == nil {
					mdByID[nid] = md
				}
			}
			mRows.Close()
		}
		for i := range candidates {
			if candidates[i].needDoc {
				if md, ok := mdByID[candidates[i].hit.ID]; ok && md != "" {
					candidates[i].hit.Snippet = makeSnippetMulti(searchableText(md), hlTerms)
				}
			}
		}
	}

	if len(recIDs) > 0 {
		rawByRecID := make(map[string]string, len(recIDs))
		ph := strings.TrimRight(strings.Repeat("?,", len(recIDs)), ",")
		args := make([]any, len(recIDs))
		for i, rid := range recIDs {
			args[i] = rid
		}
		if rRows, rerr := s.roDB().Query(`SELECT id, data FROM bt_records WHERE id IN (`+ph+`)`, args...); rerr == nil {
			for rRows.Next() {
				var rid, raw string
				if rRows.Scan(&rid, &raw) == nil {
					rawByRecID[rid] = raw
				}
			}
			rRows.Close()
		}
		fieldsByTable := map[string][]indexableField{}
		for i := range candidates {
			if !candidates[i].needRec {
				continue
			}
			tid := candidates[i].hit.ID
			flds, ok := fieldsByTable[tid]
			if !ok {
				flds, _ = loadIndexableFields(s.roDB(), tid)
				fieldsByTable[tid] = flds
			}
			titleRaw, lineRaw := formatRecordSearchValues(flds, candidates[i].recSeq, rawByRecID[candidates[i].hit.RecordID])
			candidates[i].hit.RecordTitle = titleRaw
			candidates[i].hit.Snippet = makeSnippetMulti(lineRaw, hlTerms)
		}
	}

	out := make([]SearchHit, len(candidates))
	nodeIDs := make([]string, 0, len(candidates))
	seenID := map[string]bool{}
	for i, c := range candidates {
		out[i] = c.hit
		if !seenID[c.hit.ID] {
			seenID[c.hit.ID] = true
			nodeIDs = append(nodeIDs, c.hit.ID)
		}
	}
	paths := s.nodeParentPathsForUser(s.roDB(), nodeIDs, userID)
	tagsByID := loadNodeTagsBatch(s.roDB(), nodeIDs)
	repoReadable := map[string]bool{}
	for i := range out {
		if userID != "" {
			rd, seen := repoReadable[out[i].RepoID]
			if !seen {
				rd = s.repoRoleAlive(s.roDB(), out[i].RepoID, userID).CanRead()
				repoReadable[out[i].RepoID] = rd
			}
			out[i].RepoName = visibleRepoName(out[i].RepoName, rd)
		}
		out[i].Path = paths[out[i].ID]
		out[i].Tags = tagsByID[out[i].ID]
	}
	return out, nil
}

func (s *Server) searchByTagOnly(repoID, nodeType, tag string) ([]SearchHit, error) {
	return s.searchByTagOnlyForUser("", repoID, nodeType, tag)
}

func (s *Server) searchByTagOnlyForUser(userID, repoID, nodeType, tag string) ([]SearchHit, error) {
	where := ` WHERE nt.tag = ? AND n.type IN ('doc', 'table', 'record_doc') AND n.deleted_at IS NULL AND r.deleted_at IS NULL
  AND (n.type != 'record_doc' OR (br.id IS NOT NULL AND tn.id IS NOT NULL AND tn.deleted_at IS NULL))`
	args := []any{tag}
	if userID != "" {
		where += ` AND ` + nodeReadableSQL("n", "r")
		args = append(args, nodeReadableArgs(userID)...)
	}
	if repoID != "" {
		where += ` AND n.repo_id = ?`
		args = append(args, repoID)
	}
	if nodeType == "doc" {
		where += ` AND n.type IN ('doc', 'record_doc')`
	} else if nodeType == "table" {
		where += ` AND n.type = 'table'`
	}
	rows, err := s.roDB().Query(`SELECT n.id, n.repo_id, r.name, n.title, n.icon, n.type, n.clipped,
  COALESCE(substr(dc.markdown, 1, 240), ''), n.updated_at,
  COALESCE(br.table_node_id, ''), COALESCE(br.id, ''), COALESCE(tn.title, '')
FROM node_tags nt
JOIN nodes n ON n.id = nt.node_id
JOIN repos r ON r.id = n.repo_id
LEFT JOIN doc_contents dc ON dc.node_id = n.id
LEFT JOIN bt_records br ON n.type = 'record_doc' AND br.doc_id = n.id
LEFT JOIN nodes tn ON tn.id = br.table_node_id`+where+
		` ORDER BY n.updated_at DESC LIMIT 50`, args...)
	if err != nil {
		return nil, err
	}
	var out []SearchHit
	var nodeIDs []string
	for rows.Next() {
		var h SearchHit
		var clipped int
		var preview, tableTitle string
		if err := rows.Scan(&h.ID, &h.RepoID, &h.RepoName, &h.Title, &h.Icon, &h.Type, &clipped, &preview, &h.UpdatedAt, &h.TableID, &h.RecordID, &tableTitle); err != nil {
			rows.Close()
			return nil, err
		}
		if h.Type == "record_doc" {
			h.RecordTitle = nonEmpty(h.Title, "未命名记录")
			if tableTitle != "" {
				h.Title = tableTitle
			}
		}
		h.Clipped = clipped != 0
		h.Snippet = makeSnippetMulti(searchableText(preview), nil)
		out = append(out, h)
		nodeIDs = append(nodeIDs, h.ID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	paths := s.nodeParentPathsForUser(s.roDB(), nodeIDs, userID)
	tagsByID := loadNodeTagsBatch(s.roDB(), nodeIDs)
	repoReadable := map[string]bool{}
	for i := range out {
		if userID != "" {
			rd, seen := repoReadable[out[i].RepoID]
			if !seen {
				rd = s.repoRoleAlive(s.roDB(), out[i].RepoID, userID).CanRead()
				repoReadable[out[i].RepoID] = rd
			}
			out[i].RepoName = visibleRepoName(out[i].RepoName, rd)
		}
		out[i].Path = paths[out[i].ID]
		out[i].Tags = tagsByID[out[i].ID]
	}
	return out, nil
}

func runesEqualFold(sr, tr rune) bool {
	if sr == tr {
		return true
	}
	if sr < tr {
		sr, tr = tr, sr
	}
	if sr < utf8.RuneSelf {
		return tr >= 'A' && tr <= 'Z' && sr == tr+'a'-'A'
	}
	for r := unicode.SimpleFold(tr); r != tr; r = unicode.SimpleFold(r) {
		if r == sr {
			return true
		}
	}
	return false
}

// indexFoldMatch finds term in s ignoring case with zero heap allocations and returns
// its exact byte start offset and matched byte length in s (safe even when case-folding
// alters UTF-8 byte lengths, such as Turkish 'İ' -> 'i').
func indexFoldMatch(s, term string) (int, int) {
	if term == "" {
		return -1, 0
	}
	if i := strings.Index(s, term); i >= 0 {
		return i, len(term)
	}
	tr0, tw0 := utf8.DecodeRuneInString(term)
	if tr0 == utf8.RuneError && tw0 <= 1 {
		return -1, 0
	}
	tRest := term[tw0:]

	// Fast ASCII first-byte jump when tr0 cannot fold to any multi-byte Unicode rune (excludes i/I, k/K, s/S)
	fastASCII := tr0 < utf8.RuneSelf &&
		tr0 != 'i' && tr0 != 'I' &&
		tr0 != 'k' && tr0 != 'K' &&
		tr0 != 's' && tr0 != 'S'
	var lo0, hi0 byte
	if fastASCII {
		b0 := byte(tr0)
		if b0 >= 'A' && b0 <= 'Z' {
			hi0, lo0 = b0, b0+('a'-'A')
		} else if b0 >= 'a' && b0 <= 'z' {
			lo0, hi0 = b0, b0-('a'-'A')
		} else {
			lo0, hi0 = b0, b0
		}
	}

	for i := 0; i < len(s); {
		var sw int
		if fastASCII {
			c := s[i]
			if c != lo0 && c != hi0 {
				i++
				continue
			}
			sw = 1
		} else {
			var sr rune
			sr, sw = utf8.DecodeRuneInString(s[i:])
			if !runesEqualFold(sr, tr0) {
				i += sw
				continue
			}
		}

		// Verify remaining runes of term without allocating any slices
		si := i + sw
		ti := 0
		matched := true
		for ti < len(tRest) {
			if si >= len(s) {
				matched = false
				break
			}
			sr, sw2 := utf8.DecodeRuneInString(s[si:])
			tr, tw2 := utf8.DecodeRuneInString(tRest[ti:])
			if !runesEqualFold(sr, tr) {
				matched = false
				break
			}
			si += sw2
			ti += tw2
		}
		if matched {
			return i, si - i
		}
		i += sw
	}
	return -1, 0
}

// indexFold finds term in s ignoring case and returns a byte offset into s itself.
func indexFold(s, term string) int {
	idx, _ := indexFoldMatch(s, term)
	return idx
}

// makeSnippet mirrors single-term FTS5 snippet(): highlights are wrapped in \x01 ... \x02.
func makeSnippet(body, term string) string {
	var terms []string
	if term != "" {
		terms = []string{term}
	}
	return makeSnippetMulti(body, terms)
}

func collapseWhitespaceHead(s string, maxRunes int) (out string, truncated bool) {
	var b strings.Builder
	b.Grow(min(len(s), maxRunes*4+8))
	count := 0
	pendingSpace := false
	started := false
	for i := 0; i < len(s); {
		r, w := utf8.DecodeRuneInString(s[i:])
		i += w
		if unicode.IsSpace(r) {
			if started {
				pendingSpace = true
			}
			continue
		}
		if pendingSpace {
			if count >= maxRunes {
				return b.String(), true
			}
			b.WriteByte(' ')
			count++
			pendingSpace = false
		}
		if count >= maxRunes {
			return b.String(), true
		}
		b.WriteRune(r)
		count++
		started = true
	}
	return b.String(), false
}

// extractNormalizedBefore walks backward from s[:limit] using utf8.DecodeLastRuneInString,
// collecting up to maxRunes whitespace-collapsed runes without allocating across the full document.
func extractNormalizedBefore(s string, maxRunes int) (window string, hasMoreBefore bool) {
	if s == "" || maxRunes <= 0 {
		return "", false
	}
	var rev [32]rune
	n := 0
	inSpace := false
	i := len(s)
	for i > 0 {
		r, w := utf8.DecodeLastRuneInString(s[:i])
		i -= w
		if unicode.IsSpace(r) {
			inSpace = true
			continue
		}
		if inSpace && n > 0 {
			if n >= maxRunes {
				return runesRevToString(rev[:n], true), true
			}
			rev[n] = ' '
			n++
		}
		inSpace = false
		if n >= maxRunes {
			return runesRevToString(rev[:n], false), true
		}
		rev[n] = r
		n++
	}
	if n == 0 {
		return "", false
	}
	// If there was whitespace immediately adjacent to matchStr and non-empty text before it, include 1 space
	leadSpace := unicode.IsSpace(firstLastRune(s))
	_ = leadSpace
	return runesRevToString(rev[:n], hasTrailingSpace(s)), false
}

func firstLastRune(s string) rune {
	r, _ := utf8.DecodeLastRuneInString(s)
	return r
}

func hasTrailingSpace(s string) bool {
	if s == "" {
		return false
	}
	r, _ := utf8.DecodeLastRuneInString(s)
	return unicode.IsSpace(r)
}

func hasLeadingSpace(s string) bool {
	if s == "" {
		return false
	}
	r, _ := utf8.DecodeRuneInString(s)
	return unicode.IsSpace(r)
}

func runesRevToString(rev []rune, appendTrailingSpace bool) string {
	if appendTrailingSpace && len(rev) > 0 {
		// Adding the trailing space counts as 1 rune in the 24-rune budget if needed
	}
	var b strings.Builder
	b.Grow(len(rev)*3 + 2)
	for i := len(rev) - 1; i >= 0; i-- {
		b.WriteRune(rev[i])
	}
	if appendTrailingSpace {
		b.WriteByte(' ')
	}
	return b.String()
}

// makeSnippetMulti extracts a clean raw-text window around the first matched term and
// wraps all non-overlapping occurrences of terms in \x01 ... \x02 using a local UTF-8
// rune window (O(1) ~256 B heap regardless of whether body is 1 KB or 10 MB).
func makeSnippetMulti(body string, terms []string) string {
	if body == "" {
		return ""
	}
	// Rare fallback only if a caller explicitly passed a multi-word term containing whitespace
	for _, t := range terms {
		if strings.IndexAny(t, " \t\r\n") >= 0 {
			body = strings.Join(strings.Fields(body), " ")
			break
		}
	}

	firstIdx := -1
	firstLen := 0
	for _, t := range terms {
		if t == "" {
			continue
		}
		if idx, mlen := indexFoldMatch(body, t); idx >= 0 {
			if firstIdx < 0 || idx < firstIdx || (idx == firstIdx && mlen > firstLen) {
				firstIdx, firstLen = idx, mlen
			}
		}
	}
	if firstIdx < 0 {
		head, trunc := collapseWhitespaceHead(body, 60)
		if head == "" {
			return ""
		}
		if trunc {
			return head + "…"
		}
		return head
	}

	// Walk backward up to 24 normalized runes before firstIdx using DecodeLastRuneInString
	var beforeRev [25]rune
	bCount := 0
	prefix := ""
	bi := firstIdx
	adjBeforeSpace := false
	for bi > 0 {
		r, w := utf8.DecodeLastRuneInString(body[:bi])
		if !unicode.IsSpace(r) {
			break
		}
		adjBeforeSpace = true
		bi -= w
	}
	if adjBeforeSpace && bi > 0 {
		beforeRev[0] = ' '
		bCount = 1
	}
	pendSpace := false
	for bi > 0 {
		r, w := utf8.DecodeLastRuneInString(body[:bi])
		bi -= w
		if unicode.IsSpace(r) {
			pendSpace = true
			continue
		}
		if pendSpace {
			if bCount >= 24 {
				prefix = "…"
				break
			}
			beforeRev[bCount] = ' '
			bCount++
			pendSpace = false
		}
		if bCount >= 24 {
			prefix = "…"
			break
		}
		beforeRev[bCount] = r
		bCount++
	}

	// Walk forward up to 40 normalized runes after firstIdx+firstLen into a stack buffer
	var winArr [512]byte
	winBytes := winArr[:0]
	for k := bCount - 1; k >= 0; k-- {
		winBytes = utf8.AppendRune(winBytes, beforeRev[k])
	}
	winBytes = append(winBytes, body[firstIdx:firstIdx+firstLen]...)

	aCount := 0
	suffix := ""
	ai := firstIdx + firstLen
	adjAfterSpace := false
	for ai < len(body) {
		r, w := utf8.DecodeRuneInString(body[ai:])
		if !unicode.IsSpace(r) {
			break
		}
		adjAfterSpace = true
		ai += w
	}
	if adjAfterSpace && ai < len(body) {
		winBytes = append(winBytes, ' ')
		aCount = 1
	}
	pendAfterSpace := false
	for ai < len(body) {
		r, w := utf8.DecodeRuneInString(body[ai:])
		ai += w
		if unicode.IsSpace(r) {
			pendAfterSpace = true
			continue
		}
		if pendAfterSpace {
			if aCount >= 40 {
				suffix = "…"
				break
			}
			winBytes = append(winBytes, ' ')
			aCount++
			pendAfterSpace = false
		}
		if aCount >= 40 {
			suffix = "…"
			break
		}
		winBytes = utf8.AppendRune(winBytes, r)
		aCount++
	}

	return writeHighlightedWindow(prefix, string(winBytes), suffix, terms)
}

func highlightTermsInWindow(window string, terms []string) string {
	return writeHighlightedWindow("", window, "", terms)
}

func writeHighlightedWindow(prefix, window, suffix string, terms []string) string {
	if len(terms) == 0 || window == "" {
		if prefix == "" && suffix == "" {
			return window
		}
		return prefix + window + suffix
	}
	var sortedBuf [8]string
	var rlenBuf [8]int
	var sorted []string
	var rlens []int
	if len(terms) <= len(sortedBuf) {
		sorted = sortedBuf[:len(terms)]
		rlens = rlenBuf[:len(terms)]
	} else {
		sorted = make([]string, len(terms))
		rlens = make([]int, len(terms))
	}
	for i, t := range terms {
		sorted[i] = t
		rlens[i] = utf8.RuneCountInString(t)
	}
	for i := 1; i < len(sorted); i++ {
		kt, kl := sorted[i], rlens[i]
		j := i - 1
		for j >= 0 && rlens[j] < kl {
			sorted[j+1] = sorted[j]
			rlens[j+1] = rlens[j]
			j--
		}
		sorted[j+1] = kt
		rlens[j+1] = kl
	}

	var out strings.Builder
	out.Grow(len(prefix) + len(window) + len(suffix) + 16)
	out.WriteString(prefix)
	pos := 0
	for pos < len(window) {
		bestIdx := -1
		bestLen := 0
		sub := window[pos:]
		for _, t := range sorted {
			if t == "" {
				continue
			}
			if idx, mlen := indexFoldMatch(sub, t); idx >= 0 {
				if bestIdx < 0 || idx < bestIdx || (idx == bestIdx && mlen > bestLen) {
					bestIdx, bestLen = idx, mlen
				}
			}
		}
		if bestIdx < 0 || bestLen <= 0 {
			out.WriteString(sub)
			break
		}
		out.WriteString(sub[:bestIdx])
		out.WriteByte('\x01')
		out.WriteString(sub[bestIdx : bestIdx+bestLen])
		out.WriteByte('\x02')
		pos += bestIdx + bestLen
	}
	out.WriteString(suffix)
	return out.String()
}
