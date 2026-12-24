package server

import (
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"
)

var (
	reDrawingBlock = regexp.MustCompile("(?s)```(?:excalidraw|drawio|mindmap|table)\\n.*?\\n```")
	reMdURL        = regexp.MustCompile(`\]\([^)]*\)`)
)

// searchableText strips parts of markdown that only add noise to the full-text index.
func searchableText(md string) string {
	md = reDrawingBlock.ReplaceAllString(md, " ")
	md = reMdURL.ReplaceAllString(md, "]")
	return md
}

type SearchHit struct {
	ID        string `json:"id"`
	RepoID    string `json:"repo_id"`
	RepoName  string `json:"repo_name"`
	Title     string `json:"title"`
	Type      string `json:"type"`
	Snippet   string `json:"snippet"`
	UpdatedAt int64  `json:"updated_at"`
}

func (s *Server) search(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	out := []SearchHit{}
	if q == "" {
		writeJSON(w, http.StatusOK, out)
		return
	}
	if r := []rune(q); len(r) > 200 {
		q = string(r[:200])
	}
	hits, err := s.searchDocs(q)
	if err != nil {
		serverError(w, r, err)
		return
	}
	if hits != nil {
		out = hits
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) searchDocs(q string) ([]SearchHit, error) {
	if minTermLen(q) >= 3 {
		return s.searchFTS(q)
	}
	return s.searchLike(q)
}

func minTermLen(q string) int {
	min := 1 << 30
	for _, t := range strings.Fields(q) {
		if n := utf8.RuneCountInString(t); n < min {
			min = n
		}
	}
	return min
}

const searchJoin = ` JOIN nodes n ON n.id = f.node_id JOIN repos r ON r.id = n.repo_id
WHERE n.deleted_at IS NULL AND r.deleted_at IS NULL`

func (s *Server) searchFTS(q string) ([]SearchHit, error) {
	var terms []string
	for _, t := range strings.Fields(q) {
		terms = append(terms, `"`+strings.ReplaceAll(t, `"`, `""`)+`"`)
	}
	rows, err := s.db.Query(`SELECT n.id, n.repo_id, r.name, n.title, n.type,
  snippet(docs_fts, 2, char(1), char(2), '…', 24), n.updated_at
FROM docs_fts f`+searchJoin+` AND docs_fts MATCH ? ORDER BY bm25(docs_fts, 0, 8, 1) LIMIT 50`, strings.Join(terms, " "))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []SearchHit
	for rows.Next() {
		var h SearchHit
		if err := rows.Scan(&h.ID, &h.RepoID, &h.RepoName, &h.Title, &h.Type, &h.Snippet, &h.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

func (s *Server) searchLike(q string) ([]SearchHit, error) {
	terms := strings.Fields(q)
	var longTerms []string
	var shortTerms []string
	for _, t := range terms {
		if utf8.RuneCountInString(t) >= 3 {
			longTerms = append(longTerms, `"`+strings.ReplaceAll(t, `"`, `""`)+`"`)
		} else {
			shortTerms = append(shortTerms, t)
		}
	}
	where := ""
	args := []any{}
	// When a query mixes >=3-char terms and 1-2 char CJK terms (e.g. "性能优化 方案"),
	// intersect with FTS5 trigram MATCH first so SQLite narrows candidates via the inverted index!
	if len(longTerms) > 0 {
		where += ` AND docs_fts MATCH ?`
		args = append(args, strings.Join(longTerms, " "))
	}
	likeRepl := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	firstLike := "%" + likeRepl.Replace(terms[0]) + "%"
	for _, t := range shortTerms {
		pat := "%" + likeRepl.Replace(t) + "%"
		where += ` AND (f.title LIKE ? ESCAPE '\' OR f.body LIKE ? ESCAPE '\')`
		args = append(args, pat, pat)
	}
	// Extract only a bounded ~240-character window around the first match inside SQLite in C
	// instead of transferring 50 multi-megabyte document bodies into Go heap memory!
	queryArgs := append([]any{terms[0], terms[0]}, args...)
	queryArgs = append(queryArgs, firstLike)
	rows, err := s.db.Query(`SELECT n.id, n.repo_id, r.name, n.title, n.type,
  CASE
    WHEN instr(lower(f.body), lower(?)) > 80 THEN '…' || substr(f.body, instr(lower(f.body), lower(?)) - 60, 220)
    ELSE substr(f.body, 1, 240)
  END,
  n.updated_at
FROM docs_fts f`+searchJoin+where+
		` ORDER BY (f.title LIKE ? ESCAPE '\') DESC, n.updated_at DESC LIMIT 50`, queryArgs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []SearchHit
	for rows.Next() {
		var h SearchHit
		var window string
		if err := rows.Scan(&h.ID, &h.RepoID, &h.RepoName, &h.Title, &h.Type, &window, &h.UpdatedAt); err != nil {
			return nil, err
		}
		h.Snippet = makeSnippet(window, terms[0])
		out = append(out, h)
	}
	return out, rows.Err()
}

// indexFold finds term in s ignoring case and returns a byte offset into s itself.
// Lower-casing can change a character's byte length, so offsets found in a lowered copy
// are not valid in the original; this walks the original instead.
func indexFold(s, term string) int {
	if i := strings.Index(s, term); i >= 0 {
		return i
	}
	n := len(term)
	for i := range s {
		if i+n > len(s) {
			break
		}
		// the match must end on a character boundary too
		if (i+n == len(s) || utf8.RuneStart(s[i+n])) && strings.EqualFold(s[i:i+n], term) {
			return i
		}
	}
	return -1
}

// makeSnippet mirrors FTS5 snippet(): highlights are wrapped in \x01 ... \x02.
func makeSnippet(body, term string) string {
	body = strings.Join(strings.Fields(body), " ")
	idx := indexFold(body, term)
	if idx < 0 || idx+len(term) > len(body) {
		r := []rune(body)
		if len(r) > 60 {
			return string(r[:60]) + "…"
		}
		return body
	}
	before := []rune(body[:idx])
	after := []rune(body[idx+len(term):])
	prefix := ""
	if len(before) > 24 {
		before, prefix = before[len(before)-24:], "…"
	}
	suffix := ""
	if len(after) > 40 {
		after, suffix = after[:40], "…"
	}
	return prefix + string(before) + "\x01" + body[idx:idx+len(term)] + "\x02" + string(after) + suffix
}
