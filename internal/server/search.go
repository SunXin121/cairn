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
	md = reDrawingBlock.ReplaceAllString(md, " ")
	md = reMdURL.ReplaceAllString(md, "]")
	return md
}

func isCJKRune(r rune) bool {
	return unicode.Is(unicode.Han, r) ||
		unicode.Is(unicode.Hiragana, r) ||
		unicode.Is(unicode.Katakana, r) ||
		unicode.Is(unicode.Hangul, r)
}

// tokenizeForFTS pre-segments text for FTS5 unicode61:
//   - Continuous CJK runs emit both single-character unigrams and adjacent 2-character bigrams
//     (e.g. "网关架构" -> "网 网关 关 关架 架 架构 构").
//   - ASCII/Latin alphanumeric sequences emit lowercased whole words.
func tokenizeForFTS(text string) string {
	if text == "" {
		return ""
	}
	var b strings.Builder
	wrote := false
	emit := func(tok string) {
		if tok == "" {
			return
		}
		if wrote {
			b.WriteByte(' ')
		}
		b.WriteString(tok)
		wrote = true
	}

	var cjkRun []rune
	var wordRun []rune
	flushCJK := func() {
		if len(cjkRun) == 0 {
			return
		}
		for i := range cjkRun {
			emit(string(cjkRun[i]))
			if i+1 < len(cjkRun) {
				emit(string(cjkRun[i : i+2]))
			}
		}
		cjkRun = cjkRun[:0]
	}
	flushWord := func() {
		if len(wordRun) == 0 {
			return
		}
		emit(strings.ToLower(string(wordRun)))
		wordRun = wordRun[:0]
	}

	for _, r := range text {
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
		if h != "" && !seenHL[strings.ToLower(h)] {
			seenHL[strings.ToLower(h)] = true
			hlTerms = append(hlTerms, h)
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
	hit   SearchHit
	score float64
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

	// 1. Row-level Bitable search via records_fts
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
		rows, err := s.roDB().Query(`SELECT n.id, n.repo_id, r.name, n.title, n.icon, rf.record_id, rf.title_raw, rf.line_raw,
  COALESCE(br.updated_at, n.updated_at), bm25(records_fts, 0.0, 0.0, 0.0, 10.0, 1.0, 0.0, 0.0)
FROM records_fts rf
JOIN nodes n ON n.id = rf.table_id
JOIN repos r ON r.id = n.repo_id
LEFT JOIN bt_records br ON br.table_node_id = rf.table_id AND br.id = rf.record_id`+recWhere+
			` ORDER BY bm25(records_fts, 0.0, 0.0, 0.0, 10.0, 1.0, 0.0, 0.0) LIMIT 100`, recArgs...)
		if err != nil {
			return nil, err
		}
		perTable := map[string]int{}
		for rows.Next() {
			var h SearchHit
			var lineRaw string
			var score float64
			if err := rows.Scan(&h.ID, &h.RepoID, &h.RepoName, &h.Title, &h.Icon, &h.RecordID, &h.RecordTitle, &lineRaw, &h.UpdatedAt, &score); err != nil {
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
			h.Snippet = makeSnippetMulti(lineRaw, hlTerms)
			candidates = append(candidates, scoredSearchHit{hit: h, score: score})
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}

	// 2. Document, record_doc & table-title search via docs_fts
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
	rows, err := s.roDB().Query(`SELECT n.id, n.repo_id, r.name, n.title, n.icon, n.type, n.clipped, f.body_raw, n.updated_at,
  COALESCE(br.table_node_id, ''), COALESCE(br.id, ''), COALESCE(tn.title, ''),
  bm25(docs_fts, 0.0, 0.0, 10.0, 1.0, 0.0)
FROM docs_fts f
JOIN nodes n ON n.id = f.node_id
JOIN repos r ON r.id = n.repo_id
LEFT JOIN bt_records br ON n.type = 'record_doc' AND br.doc_id = n.id
LEFT JOIN nodes tn ON tn.id = br.table_node_id`+docWhere+
		` ORDER BY bm25(docs_fts, 0.0, 0.0, 10.0, 1.0, 0.0) LIMIT 60`, docArgs...)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var h SearchHit
		var clipped int
		var bodyRaw, tableTitle string
		var score float64
		if err := rows.Scan(&h.ID, &h.RepoID, &h.RepoName, &h.Title, &h.Icon, &h.Type, &clipped, &bodyRaw, &h.UpdatedAt, &h.TableID, &h.RecordID, &tableTitle, &score); err != nil {
			rows.Close()
			return nil, err
		}
		// Skip redundant empty table-title hit if specific rows of that table already matched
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
		h.Snippet = makeSnippetMulti(bodyRaw, hlTerms)
		candidates = append(candidates, scoredSearchHit{hit: h, score: score})
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}

	slices.SortStableFunc(candidates, func(a, b scoredSearchHit) int {
		if c := cmp.Compare(a.score, b.score); c != 0 {
			return c
		}
		return cmp.Compare(b.hit.UpdatedAt, a.hit.UpdatedAt)
	})
	if len(candidates) > maxSearchHits {
		candidates = candidates[:maxSearchHits]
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

// indexFoldMatch finds term in s ignoring case and returns its byte start offset and matched byte length in s.
// Lower-casing can change a character's byte length (e.g. "İ"), so this walks rune boundaries of s directly.
func indexFoldMatch(s, term string) (int, int) {
	if term == "" {
		return -1, 0
	}
	if i := strings.Index(s, term); i >= 0 {
		return i, len(term)
	}
	termRunes := []rune(term)
	tLen := len(termRunes)
	if tLen == 0 {
		return -1, 0
	}

	// Collect rune byte offsets only when case-folded fallback is needed
	offsets := make([]int, 0, len(s)/2+2)
	for i := range s {
		offsets = append(offsets, i)
	}
	offsets = append(offsets, len(s))
	if len(offsets)-1 < tLen {
		return -1, 0
	}
	for rIdx := 0; rIdx+tLen <= len(offsets)-1; rIdx++ {
		start := offsets[rIdx]
		end := offsets[rIdx+tLen]
		if strings.EqualFold(s[start:end], term) {
			return start, end - start
		}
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

// makeSnippetMulti extracts a clean raw-text window around the first matched term and
// wraps all non-overlapping occurrences of terms in \x01 ... \x02 without segmented spaces.
func makeSnippetMulti(body string, terms []string) string {
	body = strings.Join(strings.Fields(body), " ")
	if body == "" {
		return ""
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
		r := []rune(body)
		if len(r) > 60 {
			return string(r[:60]) + "…"
		}
		return body
	}

	before := []rune(body[:firstIdx])
	matchStr := body[firstIdx : firstIdx+firstLen]
	after := []rune(body[firstIdx+firstLen:])
	prefix := ""
	if len(before) > 24 {
		before, prefix = before[len(before)-24:], "…"
	}
	suffix := ""
	if len(after) > 40 {
		after, suffix = after[:40], "…"
	}
	window := string(before) + matchStr + string(after)
	return prefix + highlightTermsInWindow(window, terms) + suffix
}

func highlightTermsInWindow(window string, terms []string) string {
	if len(terms) == 0 || window == "" {
		return window
	}
	// Longest terms first so "知识库" wins over "知识" if both are present
	sorted := slices.Clone(terms)
	slices.SortFunc(sorted, func(a, b string) int {
		return cmp.Compare(utf8.RuneCountInString(b), utf8.RuneCountInString(a))
	})

	var out strings.Builder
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
	return out.String()
}
