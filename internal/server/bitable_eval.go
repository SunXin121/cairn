package server

import (
	"cmp"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

// Isomorphic Go port of web/src/table/{formula,compute,engine}.ts:
//   - Formula tokenizer, recursive-descent compiler, and all 48 built-in functions
//   - DAG derived-column evaluator across link, lookup, rollup, and formula with cycle detection
//   - View / custom filter & sort evaluation and server-paginated POST /api/tables/{id}/query

const evalDayMs = 86_400_000

// evalDate represents a Bitable date or datetime value (`day == true` compares at day granularity).
type evalDate struct {
	t   int64
	day bool
}

func (d evalDate) String() string {
	return fmtBitableDateTime(d.t, !d.day)
}

func fmtBitableDateTime(ms int64, withTime bool) string {
	tm := time.UnixMilli(ms).In(time.Local)
	if withTime {
		return tm.Format("2006-01-02 15:04")
	}
	return tm.Format("2006-01-02")
}

func evalDayStart(ms int64) int64 {
	tm := time.UnixMilli(ms).In(time.Local)
	return time.Date(tm.Year(), tm.Month(), tm.Day(), 0, 0, 0, 0, time.Local).UnixMilli()
}

var (
	reBitableDate = regexp.MustCompile(`^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T]+(\d{1,2})[:：时](\d{1,2})(?:[:：分](\d{1,2})秒?)?)?`)
	reHasTimePart = regexp.MustCompile(`\d[ T]+\d{1,2}[:：时]`)
	reUnixMs12_13 = regexp.MustCompile(`^\d{12,13}$`)
	reNumStrip    = strings.NewReplacer(",", "", "，", "", " ", "", "\t", "", "\n", "", "\r", "")
)

func parseTwoDigits(s string, off int) (int, bool) {
	a, b := s[off], s[off+1]
	if a < '0' || a > '9' || b < '0' || b > '9' {
		return 0, false
	}
	return int(a-'0')*10 + int(b-'0'), true
}

func parseFourDigits(s string, off int) (int, bool) {
	a, b, c, d := s[off], s[off+1], s[off+2], s[off+3]
	if a < '0' || a > '9' || b < '0' || b > '9' || c < '0' || c > '9' || d < '0' || d > '9' {
		return 0, false
	}
	return int(a-'0')*1000 + int(b-'0')*100 + int(c-'0')*10 + int(d-'0'), true
}

func parseBitableDateRaw(text string) (tm time.Time, hasTime bool, ok bool) {
	s := strings.TrimSpace(text)
	if s == "" {
		return time.Time{}, false, false
	}
	// Fast zero-regex ASCII path for standard YYYY-MM-DD and YYYY-MM-DD[T ]HH:MM[:SS]
	if len(s) >= 10 && s[4] == '-' && s[7] == '-' {
		if y, yok := parseFourDigits(s, 0); yok {
			mo, mook := parseTwoDigits(s, 5)
			d, dok := parseTwoDigits(s, 8)
			if mook && dok && mo >= 1 && mo <= 12 && d >= 1 && d <= 31 {
				if len(s) == 10 {
					return time.Date(y, time.Month(mo), d, 0, 0, 0, 0, time.Local), false, true
				}
				if (len(s) == 16 || len(s) == 19) && (s[10] == ' ' || s[10] == 'T') && s[13] == ':' {
					hh, hok := parseTwoDigits(s, 11)
					mm, minok := parseTwoDigits(s, 14)
					ssOK := true
					if len(s) == 19 {
						_, ssOK = parseTwoDigits(s, 17)
						ssOK = ssOK && s[16] == ':'
					}
					if hok && minok && ssOK {
						return time.Date(y, time.Month(mo), d, hh, mm, 0, 0, time.Local), true, true
					}
				}
			}
		}
	}

	if m := reBitableDate.FindStringSubmatch(s); m != nil {
		y, _ := strconv.Atoi(m[1])
		mo, _ := strconv.Atoi(m[2])
		d, _ := strconv.Atoi(m[3])
		hh, mm := 0, 0
		if m[4] != "" {
			hh, _ = strconv.Atoi(m[4])
		}
		if m[5] != "" {
			mm, _ = strconv.Atoi(m[5])
		}
		if mo >= 1 && mo <= 12 && d >= 1 && d <= 31 {
			tm = time.Date(y, time.Month(mo), d, hh, mm, 0, 0, time.Local)
			ok = true
		}
	} else if reUnixMs12_13.MatchString(s) {
		if ms, err := strconv.ParseInt(s, 10, 64); err == nil {
			tm = time.UnixMilli(ms).In(time.Local)
			ok = true
		}
	} else {
		for _, layout := range []string{time.RFC3339, "2006-01-02T15:04:05", "2006-01-02T15:04", time.RFC1123} {
			if parsed, err := time.ParseInLocation(layout, s, time.Local); err == nil {
				tm = parsed.In(time.Local)
				// Truncate seconds to minute granularity matching fmtBitableDateTime("2006-01-02 15:04")
				tm = time.Date(tm.Year(), tm.Month(), tm.Day(), tm.Hour(), tm.Minute(), 0, 0, time.Local)
				ok = true
				break
			}
		}
	}
	if !ok {
		return time.Time{}, false, false
	}
	return tm, reHasTimePart.MatchString(s), true
}

func parseBitableDate(text string, withTime bool) (string, bool) {
	tm, _, ok := parseBitableDateRaw(text)
	if !ok {
		return "", false
	}
	return fmtBitableDateTime(tm.UnixMilli(), withTime), true
}

func dateFromString(s string) (evalDate, bool) {
	tm, hasTime, ok := parseBitableDateRaw(s)
	if !ok {
		return evalDate{}, false
	}
	return evalDate{
		t:   tm.UnixMilli(),
		day: !hasTime,
	}, true
}

// ---------- formula value coercions & operators ----------

func isEvalEmpty(v any) bool {
	if v == nil {
		return true
	}
	switch x := v.(type) {
	case string:
		return x == ""
	case []any:
		return len(x) == 0
	}
	return false
}

func evalTruthy(v any) bool {
	if v == nil {
		return false
	}
	switch x := v.(type) {
	case []any:
		return len(x) > 0
	case evalDate:
		return true
	case float64:
		return x != 0 && !math.IsNaN(x)
	case bool:
		return x
	case string:
		return x != ""
	default:
		return true
	}
}

func evalFiniteNum(n float64) any {
	if math.IsNaN(n) || math.IsInf(n, 0) {
		return nil
	}
	if n == 0 {
		return 0.0 // avoid -0.0
	}
	return n
}

func evalToNum(v any) float64 {
	if v == nil {
		return 0
	}
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case bool:
		if x {
			return 1
		}
		return 0
	case evalDate:
		return float64(x.t)
	case []any:
		if len(x) == 1 {
			return evalToNum(x[0])
		}
		return math.NaN()
	case string:
		if strings.TrimSpace(x) == "" {
			return 0
		}
		cleaned := reNumStrip.Replace(x)
		lw := strings.ToLower(cleaned)
		if strings.Contains(lw, "nan") || strings.Contains(lw, "inf") {
			return math.NaN()
		}
		n, err := strconv.ParseFloat(cleaned, 64)
		if err != nil {
			return math.NaN()
		}
		return n
	default:
		return math.NaN()
	}
}

func evalToStr(v any) string {
	if v == nil {
		return ""
	}
	switch x := v.(type) {
	case string:
		return x
	case bool:
		if x {
			return "TRUE"
		}
		return "FALSE"
	case float64:
		if math.IsNaN(x) {
			return "NaN"
		}
		if math.IsInf(x, 1) {
			return "Infinity"
		}
		if math.IsInf(x, -1) {
			return "-Infinity"
		}
		return strconv.FormatFloat(x, 'f', -1, 64)
	case evalDate:
		return x.String()
	case []any:
		parts := make([]string, len(x))
		for i, item := range x {
			parts[i] = evalToStr(item)
		}
		return strings.Join(parts, ", ")
	default:
		return fmt.Sprint(x)
	}
}

func evalToDate(v any) (evalDate, bool) {
	switch x := v.(type) {
	case evalDate:
		return x, true
	case float64:
		if !math.IsNaN(x) && !math.IsInf(x, 0) {
			return evalDate{t: int64(x), day: false}, true
		}
	case string:
		return dateFromString(x)
	case []any:
		if len(x) == 1 {
			return evalToDate(x[0])
		}
	}
	return evalDate{}, false
}

func evalNorm(s string) string {
	return strings.ToLower(strings.TrimSpace(s))
}

func evalCompare(a, b any) (int, bool) {
	_, aIsDate := a.(evalDate)
	_, bIsDate := b.(evalDate)
	if aIsDate || bIsDate {
		x, xok := evalToDate(a)
		y, yok := evalToDate(b)
		if !xok || !yok {
			return 0, false
		}
		if x.day || y.day {
			return cmp.Compare(evalDayStart(x.t), evalDayStart(y.t)), true
		}
		return cmp.Compare(x.t, y.t), true
	}
	_, aNum := a.(float64)
	_, bNum := b.(float64)
	_, aBool := a.(bool)
	_, bBool := b.(bool)
	if aNum || bNum || aBool || bBool {
		x := evalToNum(a)
		y := evalToNum(b)
		if math.IsNaN(x) || math.IsNaN(y) {
			return 0, false
		}
		return cmp.Compare(x, y), true
	}
	c := naturalCompare(evalToStr(a), evalToStr(b))
	switch {
	case c < 0:
		return -1, true
	case c > 0:
		return 1, true
	default:
		return 0, true
	}
}

func evalEquals(a, b any) bool {
	if isEvalEmpty(a) || isEvalEmpty(b) {
		aEmptyOrFalse := isEvalEmpty(a) || a == false
		bEmptyOrFalse := isEvalEmpty(b) || b == false
		return aEmptyOrFalse && bEmptyOrFalse
	}
	aList, aIsList := a.([]any)
	bList, bIsList := b.([]any)
	if aIsList && bIsList {
		xSet := map[string]bool{}
		for _, v := range aList {
			xSet[evalNorm(evalToStr(v))] = true
		}
		ySet := map[string]bool{}
		for _, v := range bList {
			ySet[evalNorm(evalToStr(v))] = true
		}
		if len(xSet) != len(ySet) {
			return false
		}
		for k := range xSet {
			if !ySet[k] {
				return false
			}
		}
		return true
	}
	if aIsList {
		for _, item := range aList {
			if evalEquals(item, b) {
				return true
			}
		}
		return false
	}
	if bIsList {
		for _, item := range bList {
			if evalEquals(a, item) {
				return true
			}
		}
		return false
	}
	aStr, aIsStr := a.(string)
	bStr, bIsStr := b.(string)
	if aIsStr && bIsStr {
		return evalNorm(aStr) == evalNorm(bStr)
	}
	c, ok := evalCompare(a, b)
	return ok && c == 0
}

func shiftEvalDays(d evalDate, n float64) any {
	if math.IsNaN(n) || math.IsInf(n, 0) {
		return nil
	}
	whole := math.Trunc(n)
	tm := time.UnixMilli(d.t).In(time.Local).AddDate(0, 0, int(whole))
	ms := tm.UnixMilli() + int64(math.Round((n-whole)*evalDayMs))
	return evalDate{t: ms, day: d.day && n == whole}
}

func evalAdd(a, b any, sign int) any {
	ad, aIsDate := a.(evalDate)
	bd, bIsDate := b.(evalDate)
	if aIsDate && bIsDate {
		if sign == 1 {
			return nil
		}
		if ad.day && bd.day {
			return math.Round(float64(evalDayStart(ad.t)-evalDayStart(bd.t)) / evalDayMs)
		}
		return float64(ad.t-bd.t) / evalDayMs
	}
	if aIsDate {
		return shiftEvalDays(ad, float64(sign)*evalToNum(b))
	}
	if bIsDate {
		if sign == 1 {
			return shiftEvalDays(bd, evalToNum(a))
		}
		return nil
	}
	x := evalToNum(a)
	y := evalToNum(b)
	if sign == 1 && (math.IsNaN(x) || math.IsNaN(y)) {
		return evalToStr(a) + evalToStr(b)
	}
	return evalFiniteNum(x + float64(sign)*y)
}

func evalList(v any) []any {
	if list, ok := v.([]any); ok {
		return list
	}
	if isEvalEmpty(v) {
		return nil
	}
	return []any{v}
}

func evalFlattenNums(args []any) []float64 {
	var out []float64
	for _, a := range args {
		for _, item := range evalList(a) {
			n := evalToNum(item)
			if !math.IsNaN(n) {
				out = append(out, n)
			}
		}
	}
	return out
}

// ---------- tokenizer ----------

type tokKind int

const (
	tokNum tokKind = iota
	tokStr
	tokField
	tokIdent
	tokOp
	tokEOF
)

type formulaTok struct {
	k      tokKind
	numVal float64
	strVal string
	pos    int
}

type FormulaError struct {
	Message string
	Pos     int
}

func (e *FormulaError) Error() string { return e.Message }

var formulaOps = []string{"&&", "||", "==", "!=", "<>", "<=", ">=", "=", "<", ">", "+", "-", "*", "/", "%", "&", "!", "(", ")", ","}

func isIdentStartRune(r rune) bool {
	return r == '_' || unicode.IsLetter(r)
}

func isIdentPartRune(r rune) bool {
	return r == '_' || unicode.IsLetter(r) || unicode.IsNumber(r)
}

func tokenizeFormula(src string) ([]formulaTok, error) {
	runes := []rune(src)
	n := len(runes)
	var out []formulaTok
	i := 0
	for i < n {
		ch := runes[i]
		if unicode.IsSpace(ch) {
			i++
			continue
		}
		pos := i
		if (ch >= '0' && ch <= '9') || (ch == '.' && i+1 < n && runes[i+1] >= '0' && runes[i+1] <= '9') {
			j := i
			for j < n && runes[j] >= '0' && runes[j] <= '9' {
				j++
			}
			if j < n && runes[j] == '.' {
				j++
				for j < n && runes[j] >= '0' && runes[j] <= '9' {
					j++
				}
			}
			if j < n && (runes[j] == 'e' || runes[j] == 'E') {
				k := j + 1
				if k < n && (runes[k] == '+' || runes[k] == '-') {
					k++
				}
				if k < n && runes[k] >= '0' && runes[k] <= '9' {
					for k < n && runes[k] >= '0' && runes[k] <= '9' {
						k++
					}
					j = k
				}
			}
			numStr := string(runes[i:j])
			val, _ := strconv.ParseFloat(numStr, 64)
			out = append(out, formulaTok{k: tokNum, numVal: val, pos: pos})
			i = j
			continue
		}
		if ch == '"' || ch == '\'' || ch == '“' || ch == '‘' {
			closeCh := ch
			if ch == '“' {
				closeCh = '”'
			} else if ch == '‘' {
				closeCh = '’'
			}
			var sb strings.Builder
			i++
			for i < n && runes[i] != closeCh {
				if runes[i] == '\\' && i+1 < n {
					i++
					switch runes[i] {
					case 'n':
						sb.WriteByte('\n')
					case 't':
						sb.WriteByte('\t')
					default:
						sb.WriteRune(runes[i])
					}
				} else {
					sb.WriteRune(runes[i])
				}
				i++
			}
			if i >= n {
				return nil, &FormulaError{Message: "字符串缺少结束引号", Pos: pos}
			}
			i++
			out = append(out, formulaTok{k: tokStr, strVal: sb.String(), pos: pos})
			continue
		}
		if ch == '{' {
			j := i + 1
			for j < n && runes[j] != '}' {
				j++
			}
			if j >= n {
				return nil, &FormulaError{Message: "字段引用缺少 }", Pos: pos}
			}
			out = append(out, formulaTok{k: tokField, strVal: strings.TrimSpace(string(runes[i+1 : j])), pos: pos})
			i = j + 1
			continue
		}
		if isIdentStartRune(ch) {
			j := i + 1
			for j < n && isIdentPartRune(runes[j]) {
				j++
			}
			out = append(out, formulaTok{k: tokIdent, strVal: string(runes[i:j]), pos: pos})
			i = j
			continue
		}
		switch ch {
		case '（', '(':
			out = append(out, formulaTok{k: tokOp, strVal: "(", pos: pos})
			i++
			continue
		case '）', ')':
			out = append(out, formulaTok{k: tokOp, strVal: ")", pos: pos})
			i++
			continue
		case '，', ',':
			out = append(out, formulaTok{k: tokOp, strVal: ",", pos: pos})
			i++
			continue
		case '+':
			out = append(out, formulaTok{k: tokOp, strVal: "+", pos: pos})
			i++
			continue
		case '-':
			out = append(out, formulaTok{k: tokOp, strVal: "-", pos: pos})
			i++
			continue
		case '*':
			out = append(out, formulaTok{k: tokOp, strVal: "*", pos: pos})
			i++
			continue
		case '/':
			out = append(out, formulaTok{k: tokOp, strVal: "/", pos: pos})
			i++
			continue
		case '%':
			out = append(out, formulaTok{k: tokOp, strVal: "%", pos: pos})
			i++
			continue
		case '&':
			if i+1 < n && runes[i+1] == '&' {
				out = append(out, formulaTok{k: tokOp, strVal: "&&", pos: pos})
				i += 2
			} else {
				out = append(out, formulaTok{k: tokOp, strVal: "&", pos: pos})
				i++
			}
			continue
		case '|':
			if i+1 < n && runes[i+1] == '|' {
				out = append(out, formulaTok{k: tokOp, strVal: "||", pos: pos})
				i += 2
				continue
			}
		case '=':
			if i+1 < n && runes[i+1] == '=' {
				out = append(out, formulaTok{k: tokOp, strVal: "==", pos: pos})
				i += 2
			} else {
				out = append(out, formulaTok{k: tokOp, strVal: "=", pos: pos})
				i++
			}
			continue
		case '!':
			if i+1 < n && runes[i+1] == '=' {
				out = append(out, formulaTok{k: tokOp, strVal: "!=", pos: pos})
				i += 2
			} else {
				out = append(out, formulaTok{k: tokOp, strVal: "!", pos: pos})
				i++
			}
			continue
		case '<':
			if i+1 < n && runes[i+1] == '>' {
				out = append(out, formulaTok{k: tokOp, strVal: "<>", pos: pos})
				i += 2
			} else if i+1 < n && runes[i+1] == '=' {
				out = append(out, formulaTok{k: tokOp, strVal: "<=", pos: pos})
				i += 2
			} else {
				out = append(out, formulaTok{k: tokOp, strVal: "<", pos: pos})
				i++
			}
			continue
		case '>':
			if i+1 < n && runes[i+1] == '=' {
				out = append(out, formulaTok{k: tokOp, strVal: ">=", pos: pos})
				i += 2
			} else {
				out = append(out, formulaTok{k: tokOp, strVal: ">", pos: pos})
				i++
			}
			continue
		}
		return nil, &FormulaError{Message: fmt.Sprintf("无法识别的字符「%c」", ch), Pos: pos}
	}
	out = append(out, formulaTok{k: tokEOF, pos: n})
	return out, nil
}

var (
	formulaTokCacheMu sync.RWMutex
	formulaTokCache   = map[string][]formulaTok{}
)

func cachedTokenizeFormula(src string) ([]formulaTok, error) {
	formulaTokCacheMu.RLock()
	toks, ok := formulaTokCache[src]
	formulaTokCacheMu.RUnlock()
	if ok {
		return toks, nil
	}
	toks, err := tokenizeFormula(src)
	if err != nil {
		return nil, err
	}
	formulaTokCacheMu.Lock()
	if len(formulaTokCache) >= maxParsedFormulaCacheCap {
		formulaTokCache = make(map[string][]formulaTok, 128)
	}
	formulaTokCache[src] = toks
	formulaTokCacheMu.Unlock()
	return toks, nil
}

// ---------- 48 built-in functions ----------

type formulaFnDef struct {
	name string
	min  int
	max  int
	fn   func(args []any) any
}

var (
	evalRegexMu    sync.Mutex
	evalRegexCache = map[string]*regexp.Regexp{}
)

func compileEvalRegex(pattern, flags string) *regexp.Regexp {
	var goFlags strings.Builder
	for _, ch := range flags {
		if ch == 'i' || ch == 'm' || ch == 's' {
			if !strings.ContainsRune(goFlags.String(), ch) {
				goFlags.WriteRune(ch)
			}
		}
	}
	full := pattern
	if goFlags.Len() > 0 {
		full = "(?" + goFlags.String() + ")" + pattern
	}
	evalRegexMu.Lock()
	defer evalRegexMu.Unlock()
	if re, exists := evalRegexCache[full]; exists {
		return re
	}
	re, err := regexp.Compile(full)
	if err != nil {
		re = nil
	}
	if len(evalRegexCache) > 200 {
		evalRegexCache = map[string]*regexp.Regexp{}
	}
	evalRegexCache[full] = re
	return re
}

func evalDateTimeParts(v any) (time.Time, bool) {
	d, ok := evalToDate(v)
	if !ok {
		return time.Time{}, false
	}
	return time.UnixMilli(d.t).In(time.Local), true
}

func runeIndexOneBased(haystack, needle string) float64 {
	if needle == "" {
		return 1
	}
	idx := strings.Index(haystack, needle)
	if idx < 0 {
		return 0
	}
	return float64(utf8.RuneCountInString(haystack[:idx]) + 1)
}

var formulaFunctions = map[string]formulaFnDef{
	"IF": {name: "IF", min: 2, max: 3, fn: func(a []any) any {
		if evalTruthy(a[0]) {
			return a[1]
		}
		if len(a) >= 3 {
			return a[2]
		}
		return nil
	}},
	"SWITCH": {name: "SWITCH", min: 3, max: 99, fn: func(a []any) any {
		v := a[0]
		rest := a[1:]
		for i := 0; i+1 < len(rest); i += 2 {
			if evalEquals(v, rest[i]) {
				return rest[i+1]
			}
		}
		if len(rest)%2 == 1 {
			return rest[len(rest)-1]
		}
		return nil
	}},
	"AND": {name: "AND", min: 1, max: 99, fn: func(a []any) any {
		for _, x := range a {
			if !evalTruthy(x) {
				return false
			}
		}
		return true
	}},
	"OR": {name: "OR", min: 1, max: 99, fn: func(a []any) any {
		for _, x := range a {
			if evalTruthy(x) {
				return true
			}
		}
		return false
	}},
	"NOT":        {name: "NOT", min: 1, max: 1, fn: func(a []any) any { return !evalTruthy(a[0]) }},
	"ISEMPTY":    {name: "ISEMPTY", min: 1, max: 1, fn: func(a []any) any { return isEvalEmpty(a[0]) || a[0] == false }},
	"ISNOTEMPTY": {name: "ISNOTEMPTY", min: 1, max: 1, fn: func(a []any) any { return !(isEvalEmpty(a[0]) || a[0] == false) }},

	"CONTAINS": {name: "CONTAINS", min: 2, max: 99, fn: func(a []any) any {
		s := evalNorm(evalToStr(a[0]))
		for _, k := range a[1:] {
			if strings.Contains(s, evalNorm(evalToStr(k))) {
				return true
			}
		}
		return false
	}},
	"STARTSWITH": {name: "STARTSWITH", min: 2, max: 2, fn: func(a []any) any {
		return strings.HasPrefix(evalNorm(evalToStr(a[0])), evalNorm(evalToStr(a[1])))
	}},
	"ENDSWITH": {name: "ENDSWITH", min: 2, max: 2, fn: func(a []any) any {
		return strings.HasSuffix(evalNorm(evalToStr(a[0])), evalNorm(evalToStr(a[1])))
	}},
	"REGEX": {name: "REGEX", min: 2, max: 3, fn: func(a []any) any {
		flags := ""
		if len(a) >= 3 {
			flags = evalToStr(a[2])
		}
		re := compileEvalRegex(evalToStr(a[1]), flags)
		if re == nil {
			return false
		}
		return re.MatchString(evalToStr(a[0]))
	}},
	"LEN": {name: "LEN", min: 1, max: 1, fn: func(a []any) any {
		if arr, ok := a[0].([]any); ok {
			return float64(len(arr))
		}
		return float64(utf8.RuneCountInString(evalToStr(a[0])))
	}},
	"LOWER": {name: "LOWER", min: 1, max: 1, fn: func(a []any) any { return strings.ToLower(evalToStr(a[0])) }},
	"UPPER": {name: "UPPER", min: 1, max: 1, fn: func(a []any) any { return strings.ToUpper(evalToStr(a[0])) }},
	"TRIM":  {name: "TRIM", min: 1, max: 1, fn: func(a []any) any { return strings.TrimSpace(evalToStr(a[0])) }},
	"LEFT": {name: "LEFT", min: 2, max: 2, fn: func(a []any) any {
		r := []rune(evalToStr(a[0]))
		nf := evalToNum(a[1])
		if math.IsNaN(nf) || nf <= 0 {
			return ""
		}
		k := min(len(r), int(nf))
		return string(r[:k])
	}},
	"RIGHT": {name: "RIGHT", min: 2, max: 2, fn: func(a []any) any {
		r := []rune(evalToStr(a[0]))
		nf := evalToNum(a[1])
		if math.IsNaN(nf) || nf <= 0 {
			return ""
		}
		k := int(nf)
		if k >= len(r) {
			return string(r)
		}
		return string(r[len(r)-k:])
	}},
	"CONCAT": {name: "CONCAT", min: 1, max: 99, fn: func(a []any) any {
		var sb strings.Builder
		for _, x := range a {
			sb.WriteString(evalToStr(x))
		}
		return sb.String()
	}},
	"TEXT": {name: "TEXT", min: 1, max: 1, fn: func(a []any) any { return evalToStr(a[0]) }},
	"MID": {name: "MID", min: 3, max: 3, fn: func(a []any) any {
		r := []rune(evalToStr(a[0]))
		startF := evalToNum(a[1])
		lenF := evalToNum(a[2])
		if math.IsNaN(startF) || math.IsNaN(lenF) || lenF <= 0 {
			return ""
		}
		start := max(0, int(startF)-1)
		if start >= len(r) {
			return ""
		}
		end := min(len(r), start+max(0, int(lenF)))
		return string(r[start:end])
	}},
	"FIND": {name: "FIND", min: 2, max: 2, fn: func(a []any) any {
		return runeIndexOneBased(evalToStr(a[1]), evalToStr(a[0]))
	}},
	"SUBSTITUTE": {name: "SUBSTITUTE", min: 3, max: 3, fn: func(a []any) any {
		t, oldS, newS := evalToStr(a[0]), evalToStr(a[1]), evalToStr(a[2])
		if oldS == "" {
			return t
		}
		return strings.ReplaceAll(t, oldS, newS)
	}},
	"REPT": {name: "REPT", min: 2, max: 2, fn: func(a []any) any {
		nf := evalToNum(a[1])
		if math.IsNaN(nf) || nf <= 0 {
			return ""
		}
		count := min(1000, max(0, int(math.Floor(nf))))
		return strings.Repeat(evalToStr(a[0]), count)
	}},

	"VALUE": {name: "VALUE", min: 1, max: 1, fn: func(a []any) any { return evalFiniteNum(evalToNum(a[0])) }},
	"ABS":   {name: "ABS", min: 1, max: 1, fn: func(a []any) any { return evalFiniteNum(math.Abs(evalToNum(a[0]))) }},
	"ROUND": {name: "ROUND", min: 1, max: 2, fn: func(a []any) any {
		digits := 0.0
		if len(a) >= 2 {
			digits = evalToNum(a[1])
		}
		p := math.Pow(10, digits)
		return evalFiniteNum(math.Floor(evalToNum(a[0])*p+0.5) / p)
	}},
	"FLOOR": {name: "FLOOR", min: 1, max: 1, fn: func(a []any) any { return evalFiniteNum(math.Floor(evalToNum(a[0]))) }},
	"CEIL":  {name: "CEIL", min: 1, max: 1, fn: func(a []any) any { return evalFiniteNum(math.Ceil(evalToNum(a[0]))) }},
	"POWER": {name: "POWER", min: 2, max: 2, fn: func(a []any) any { return evalFiniteNum(math.Pow(evalToNum(a[0]), evalToNum(a[1]))) }},
	"SQRT":  {name: "SQRT", min: 1, max: 1, fn: func(a []any) any { return evalFiniteNum(math.Sqrt(evalToNum(a[0]))) }},
	"MOD":   {name: "MOD", min: 2, max: 2, fn: func(a []any) any { return evalFiniteNum(math.Mod(evalToNum(a[0]), evalToNum(a[1]))) }},
	"MIN": {name: "MIN", min: 1, max: 99, fn: func(a []any) any {
		ns := evalFlattenNums(a)
		if len(ns) == 0 {
			return nil
		}
		m := ns[0]
		for _, x := range ns[1:] {
			if x < m {
				m = x
			}
		}
		return evalFiniteNum(m)
	}},
	"MAX": {name: "MAX", min: 1, max: 99, fn: func(a []any) any {
		ns := evalFlattenNums(a)
		if len(ns) == 0 {
			return nil
		}
		m := ns[0]
		for _, x := range ns[1:] {
			if x > m {
				m = x
			}
		}
		return evalFiniteNum(m)
	}},
	"SUM": {name: "SUM", min: 1, max: 99, fn: func(a []any) any {
		s := 0.0
		for _, x := range evalFlattenNums(a) {
			s += x
		}
		return evalFiniteNum(s)
	}},
	"AVERAGE": {name: "AVERAGE", min: 1, max: 99, fn: func(a []any) any {
		ns := evalFlattenNums(a)
		if len(ns) == 0 {
			return nil
		}
		s := 0.0
		for _, x := range ns {
			s += x
		}
		return evalFiniteNum(s / float64(len(ns)))
	}},

	"TODAY": {name: "TODAY", min: 0, max: 0, fn: func(_ []any) any { return evalDate{t: evalDayStart(now()), day: true} }},
	"NOW":   {name: "NOW", min: 0, max: 0, fn: func(_ []any) any { return evalDate{t: now(), day: false} }},
	"DATE": {name: "DATE", min: 1, max: 3, fn: func(a []any) any {
		if len(a) == 1 {
			if d, ok := evalToDate(a[0]); ok {
				return d
			}
			return nil
		}
		yf, mf := evalToNum(a[0]), evalToNum(a[1])
		df := 1.0
		if len(a) >= 3 {
			df = evalToNum(a[2])
		}
		if math.IsNaN(yf) || math.IsNaN(mf) || math.IsNaN(df) {
			return nil
		}
		tm := time.Date(int(yf), time.Month(int(mf)), int(df), 0, 0, 0, 0, time.Local)
		return evalDate{t: tm.UnixMilli(), day: true}
	}},
	"YEAR": {name: "YEAR", min: 1, max: 1, fn: func(a []any) any {
		if tm, ok := evalDateTimeParts(a[0]); ok {
			return float64(tm.Year())
		}
		return nil
	}},
	"MONTH": {name: "MONTH", min: 1, max: 1, fn: func(a []any) any {
		if tm, ok := evalDateTimeParts(a[0]); ok {
			return float64(tm.Month())
		}
		return nil
	}},
	"DAY": {name: "DAY", min: 1, max: 1, fn: func(a []any) any {
		if tm, ok := evalDateTimeParts(a[0]); ok {
			return float64(tm.Day())
		}
		return nil
	}},
	"HOUR": {name: "HOUR", min: 1, max: 1, fn: func(a []any) any {
		if tm, ok := evalDateTimeParts(a[0]); ok {
			return float64(tm.Hour())
		}
		return nil
	}},
	"WEEKDAY": {name: "WEEKDAY", min: 1, max: 1, fn: func(a []any) any {
		if tm, ok := evalDateTimeParts(a[0]); ok {
			w := int(tm.Weekday())
			if w == 0 {
				w = 7
			}
			return float64(w)
		}
		return nil
	}},
	"DAYS": {name: "DAYS", min: 2, max: 2, fn: func(a []any) any {
		x, xok := evalToDate(a[0])
		y, yok := evalToDate(a[1])
		if !xok || !yok {
			return nil
		}
		return math.Round(float64(evalDayStart(x.t)-evalDayStart(y.t)) / evalDayMs)
	}},
	"DATEADD": {name: "DATEADD", min: 2, max: 3, fn: func(a []any) any {
		d, ok := evalToDate(a[0])
		k := evalToNum(a[1])
		if !ok || math.IsNaN(k) || math.IsInf(k, 0) {
			return nil
		}
		unit := "day"
		if len(a) >= 3 && a[2] != nil {
			unit = strings.TrimSuffix(evalNorm(evalToStr(a[2])), "s")
		}
		tm := time.UnixMilli(d.t).In(time.Local)
		switch unit {
		case "year":
			return evalDate{t: tm.AddDate(int(k), 0, 0).UnixMilli(), day: d.day}
		case "month":
			return evalDate{t: tm.AddDate(0, int(k), 0).UnixMilli(), day: d.day}
		case "week":
			return evalDate{t: tm.AddDate(0, 0, 7*int(k)).UnixMilli(), day: d.day}
		case "hour":
			return evalDate{t: d.t + int64(math.Round(k*3_600_000)), day: false}
		case "day":
			return evalDate{t: tm.AddDate(0, 0, int(k)).UnixMilli(), day: d.day}
		default:
			return nil
		}
	}},

	"HAS": {name: "HAS", min: 2, max: 99, fn: func(a []any) any {
		items := evalList(a[0])
		for _, v := range a[1:] {
			for _, x := range items {
				if evalEquals(x, v) {
					return true
				}
			}
		}
		return false
	}},
	"HASALL": {name: "HASALL", min: 2, max: 99, fn: func(a []any) any {
		items := evalList(a[0])
		for _, v := range a[1:] {
			matched := false
			for _, x := range items {
				if evalEquals(x, v) {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		}
		return true
	}},
	"COUNT": {name: "COUNT", min: 1, max: 1, fn: func(a []any) any {
		return float64(len(evalList(a[0])))
	}},
}

var formulaKeywords = map[string]any{
	"TRUE":  true,
	"FALSE": false,
	"NULL":  nil,
}

// ---------- field model & formula parser ----------

type evalChoice struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Color int    `json:"color"`
}

type evalFieldOpts struct {
	Precision *int         `json:"precision,omitempty"`
	Thousands bool         `json:"thousands,omitempty"`
	Choices   []evalChoice `json:"choices,omitempty"`
	Time      bool         `json:"time,omitempty"`
	Max       *int         `json:"max,omitempty"`
	Expr      string       `json:"expr,omitempty"`
	Table     string       `json:"table,omitempty"`
	Pair      string       `json:"pair,omitempty"`
	PairName  string       `json:"pairName,omitempty"`
	Multiple  *bool        `json:"multiple,omitempty"`
	Link      string       `json:"link,omitempty"`
	Target    string       `json:"target,omitempty"`
	Agg       string       `json:"agg,omitempty"`
}

type evalField struct {
	Field
	colIdx     int // index in evalTableCtx.store.cols (-1 if synthetic/expr)
	opts       evalFieldOpts
	choiceID   map[string]int // choice.ID -> index in opts.Choices
	rtKind     string         // number | text | date | datetime | checkbox | list
	rtError    string
	rtTitles   map[string]string
	rtTarget   *evalField
	rtBase     *evalField
	rtValues   map[string]any // fallback expression pseudo-fields
	derivedCol *derivedColBuf // row-indexed derived values (zero string map hashing)
}

func parseEvalField(f Field) *evalField {
	ef := &evalField{Field: f, colIdx: -1, choiceID: map[string]int{}}
	_ = json.Unmarshal(f.Options, &ef.opts)
	for idx, c := range ef.opts.Choices {
		ef.choiceID[c.ID] = idx
	}
	return ef
}

func (ef *evalField) base() *evalField {
	if ef.rtBase != nil {
		return ef.rtBase
	}
	return ef
}

func (ef *evalField) choiceName(id string) (string, bool) {
	if idx, ok := ef.choiceID[id]; ok {
		return ef.opts.Choices[idx].Name, true
	}
	return "", false
}

func isDerivedFieldType(typ string) bool {
	return typ == "formula" || typ == "lookup" || typ == "rollup"
}

func isComputedFieldType(typ string) bool {
	return typ == "autonumber" || typ == "created_time" || typ == "modified_time" || isDerivedFieldType(typ)
}

type evalRecord struct {
	rec  Record
	row  int
	ctx  *evalTableCtx
	data map[string]any // nil in columnar mode; used only for ad-hoc probe/test records
}

func parseEvalRecord(r Record) *evalRecord {
	m := map[string]any{}
	if len(r.Data) > 0 {
		_ = json.Unmarshal(r.Data, &m)
	}
	if m == nil {
		m = map[string]any{}
	}
	return &evalRecord{rec: r, row: -1, data: m}
}

func rawEvalCellValue(er *evalRecord, ef *evalField) any {
	if ef.derivedCol != nil && er.ctx != nil && er.row >= 0 {
		if v, ok := ef.derivedCol.get(er.row); ok {
			return v
		}
		return nil
	}
	if ef.rtValues != nil {
		return ef.rtValues[er.rec.ID]
	}
	switch ef.Type {
	case "autonumber":
		return float64(er.rec.Seq)
	case "created_time":
		return float64(er.rec.CreatedAt)
	case "modified_time":
		return float64(er.rec.UpdatedAt)
	}
	if er.data != nil {
		return er.data[ef.ID]
	}
	if er.ctx != nil && er.ctx.store != nil && ef.colIdx >= 0 && ef.colIdx < len(er.ctx.store.cols) && er.row >= 0 {
		return er.ctx.store.cols[ef.colIdx].getValue(er.row)
	}
	return nil
}

// fastFormulaCellValue reads a cell for formula evaluation directly from columnar storage
// without intermediate string-date re-parsing or temporary []string allocations.
func fastFormulaCellValue(ef *evalField, er *evalRecord, read cellReaderFn) any {
	if read == nil && er.data == nil && er.ctx != nil && er.ctx.store != nil && ef.colIdx >= 0 && ef.colIdx < len(er.ctx.store.cols) && er.row >= 0 && !isDerivedFieldType(ef.Type) {
		col := &er.ctx.store.cols[ef.colIdx]
		if col.sparse == nil {
			switch ef.Type {
			case "date":
				if d, ok := col.getEvalDate(er.row); ok {
					return d
				}
				return nil
			case "number", "rating", "progress":
				if hasBit(col.validBits, er.row) {
					return col.floats[er.row]
				}
				return nil
			case "checkbox":
				return hasBit(col.validBits, er.row) && hasBit(col.flagBits, er.row)
			case "select":
				if er.row < len(col.strIdx) {
					if idx := col.strIdx[er.row]; idx > 0 {
						if name, found := ef.choiceName(col.dict[idx-1]); found {
							return name
						}
					}
				}
				return nil
			case "multiselect":
				n := col.listLen(er.row)
				if n == 0 {
					return []any{}
				}
				out := make([]any, 0, n)
				col.forEachListStr(er.row, func(id string) {
					if name, found := ef.choiceName(id); found && name != "" {
						out = append(out, name)
					}
				})
				return out
			case "link":
				n := col.listLen(er.row)
				if n == 0 || ef.rtTitles == nil {
					return []any{}
				}
				out := make([]any, 0, n)
				col.forEachListStr(er.row, func(id string) {
					if title, ok := ef.rtTitles[id]; ok {
						out = append(out, title)
					}
				})
				return out
			}
		}
	}
	var raw any
	if read != nil {
		raw = read(ef, er)
	} else {
		raw = rawEvalCellValue(er, ef)
	}
	return toFormulaValue(ef, raw)
}

func toFormulaValue(ef *evalField, v any) any {
	switch ef.Type {
	case "number", "autonumber", "rating", "progress":
		switch n := v.(type) {
		case float64:
			if !math.IsNaN(n) && !math.IsInf(n, 0) {
				return n
			}
		case int64:
			return float64(n)
		case int:
			return float64(n)
		}
		return nil
	case "checkbox":
		b, _ := v.(bool)
		return b
	case "select":
		if s, ok := v.(string); ok {
			if name, found := ef.choiceName(s); found {
				return name
			}
		}
		return nil
	case "multiselect":
		out := []any{}
		for _, id := range toStringListAny(v) {
			if name, found := ef.choiceName(id); found && name != "" {
				out = append(out, name)
			}
		}
		return out
	case "attachment":
		out := []any{}
		if arr, ok := v.([]any); ok {
			for _, item := range arr {
				if m, ok := item.(map[string]any); ok {
					if name, ok := m["name"].(string); ok {
						out = append(out, name)
					}
				}
			}
		}
		return out
	case "date":
		if s, ok := v.(string); ok && s != "" {
			if d, dok := dateFromString(s); dok {
				return d
			}
		}
		return nil
	case "created_time", "modified_time":
		if n, ok := v.(float64); ok {
			return evalDate{t: int64(n), day: false}
		}
		return nil
	case "link":
		out := []any{}
		for _, id := range toStringListAny(v) {
			if ef.rtTitles != nil {
				if title, ok := ef.rtTitles[id]; ok {
					out = append(out, title)
				}
			}
		}
		return out
	case "lookup":
		out := []any{}
		if arr, ok := v.([]any); ok {
			for _, x := range arr {
				if x != nil && x != "" {
					out = append(out, x)
				}
			}
		}
		return out
	case "formula", "rollup":
		kind := ef.rtKind
		convOne := func(x any) any {
			if x == nil || x == "" {
				return nil
			}
			if (kind == "date" || kind == "datetime") && isString(x) {
				if d, ok := dateFromString(x.(string)); ok {
					return d
				}
			}
			return x
		}
		if arr, ok := v.([]any); ok {
			out := make([]any, len(arr))
			for i, item := range arr {
				out[i] = convOne(item)
			}
			return out
		}
		return convOne(v)
	default:
		if s, ok := v.(string); ok && s != "" {
			return s
		}
		return nil
	}
}

func isString(v any) bool {
	_, ok := v.(string)
	return ok
}

func toStringListAny(v any) []string {
	switch arr := v.(type) {
	case []string:
		return arr
	case []any:
		out := make([]string, 0, len(arr))
		for _, x := range arr {
			if s, ok := x.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

func flattenEvalValues(arr []any, out *[]any) {
	for _, x := range arr {
		if sub, ok := x.([]any); ok {
			flattenEvalValues(sub, out)
		} else {
			*out = append(*out, x)
		}
	}
}

// toCellValue converts a raw formula evaluation value into a stored/derived cell value and inferred ValueKind.
func toCellValue(v any) (val any, kind string, hasValue bool) {
	if v == nil || v == "" {
		return nil, "", false
	}
	switch x := v.(type) {
	case evalDate:
		if x.day {
			return x.String(), "date", true
		}
		return x.String(), "datetime", true
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return nil, "", false
		}
		if x == 0 {
			x = 0.0
		}
		return x, "number", true
	case bool:
		return x, "checkbox", true
	case []any:
		var flat []any
		flattenEvalValues(x, &flat)
		var items []any
		for _, item := range flat {
			if cv, _, ok := toCellValue(item); ok {
				items = append(items, cv)
			}
		}
		if len(items) == 0 {
			return nil, "", false
		}
		return items, "list", true
	case string:
		return x, "text", true
	default:
		return fmt.Sprint(x), "text", true
	}
}

type cellReaderFn func(f *evalField, r *evalRecord) any
type evalNodeFn func(r *evalRecord) any

// evalScratch provides a reusable argument evaluation stack and batch-hoisted TODAY/NOW timestamps
// so evaluating 100k rows does zero per-row make([]any, len(args)) allocations.
type evalScratch struct {
	buf     [64]any
	sp      int
	extra   []any
	hasTime bool
	today   evalDate
	nowVal  evalDate
}

func newBatchEvalScratch() evalScratch {
	ms := now()
	return evalScratch{
		hasTime: true,
		today:   evalDate{t: evalDayStart(ms), day: true},
		nowVal:  evalDate{t: ms, day: false},
	}
}

type fastNodeFn func(r *evalRecord, sc *evalScratch) any

func makeFieldResolver(fields []*evalField) func(ref string) *evalField {
	byID := make(map[string]*evalField, len(fields))
	byName := make(map[string]*evalField, len(fields))
	for _, f := range fields {
		byID[f.ID] = f
		trimmed := strings.TrimSpace(f.Name)
		if _, exists := byName[trimmed]; !exists {
			byName[trimmed] = f
		}
	}
	return func(ref string) *evalField {
		if strings.HasPrefix(ref, "#") {
			if f := byID[ref[1:]]; f != nil {
				return f
			}
		}
		return byName[ref]
	}
}

func defaultEvalReader(f *evalField, r *evalRecord) any {
	return rawEvalCellValue(r, f)
}

func compileEvalExpr(fields []*evalField, src string, read cellReaderFn) (evalNodeFn, error) {
	fn, _, _, err := compileFastEvalExpr(fields, src, read)
	if err != nil {
		return nil, err
	}
	return func(r *evalRecord) any {
		var sc evalScratch
		return fn(r, &sc)
	}, nil
}

func compileFastEvalExpr(fields []*evalField, src string, read cellReaderFn) (root fastNodeFn, hasToday bool, hasNow bool, err error) {
	toks, err := cachedTokenizeFormula(src)
	if err != nil {
		return nil, false, false, err
	}
	resolveField := makeFieldResolver(fields)
	valueOf := func(f *evalField) fastNodeFn {
		return func(r *evalRecord, _ *evalScratch) any {
			return fastFormulaCellValue(f, r, read)
		}
	}

	i := 0
	peek := func() formulaTok { return toks[i] }
	isOp := func(ops ...string) bool {
		tk := toks[i]
		if tk.k != tokOp {
			return false
		}
		return slices.Contains(ops, tk.strVal)
	}
	isWord := func(w string) bool {
		tk := toks[i]
		return tk.k == tokIdent && strings.EqualFold(tk.strVal, w)
	}
	expectOp := func(v string) error {
		if !isOp(v) {
			return &FormulaError{Message: fmt.Sprintf("缺少「%s」", v), Pos: peek().pos}
		}
		i++
		return nil
	}

	var parseOr func() (fastNodeFn, error)
	var parseAnd func() (fastNodeFn, error)
	var parseNot func() (fastNodeFn, error)
	var parseCmp func() (fastNodeFn, error)
	var parseConcat func() (fastNodeFn, error)
	var parseAdditive func() (fastNodeFn, error)
	var parseMul func() (fastNodeFn, error)
	var parseUnary func() (fastNodeFn, error)
	var parsePrimary func() (fastNodeFn, error)

	parseOr = func() (fastNodeFn, error) {
		l, err := parseAnd()
		if err != nil {
			return nil, err
		}
		for isOp("||") || isWord("OR") {
			i++
			a := l
			b, err := parseAnd()
			if err != nil {
				return nil, err
			}
			l = func(r *evalRecord, sc *evalScratch) any { return evalTruthy(a(r, sc)) || evalTruthy(b(r, sc)) }
		}
		return l, nil
	}

	parseAnd = func() (fastNodeFn, error) {
		l, err := parseNot()
		if err != nil {
			return nil, err
		}
		for isOp("&&") || isWord("AND") {
			i++
			a := l
			b, err := parseNot()
			if err != nil {
				return nil, err
			}
			l = func(r *evalRecord, sc *evalScratch) any { return evalTruthy(a(r, sc)) && evalTruthy(b(r, sc)) }
		}
		return l, nil
	}

	parseNot = func() (fastNodeFn, error) {
		nextIsLParen := i+1 < len(toks) && toks[i+1].k == tokOp && toks[i+1].strVal == "("
		if isOp("!") || (isWord("NOT") && !nextIsLParen) {
			i++
			a, err := parseNot()
			if err != nil {
				return nil, err
			}
			return func(r *evalRecord, sc *evalScratch) any { return !evalTruthy(a(r, sc)) }, nil
		}
		return parseCmp()
	}

	parseCmp = func() (fastNodeFn, error) {
		l, err := parseConcat()
		if err != nil {
			return nil, err
		}
		for isOp("=", "==", "!=", "<>", "<", "<=", ">", ">=") {
			op := toks[i].strVal
			i++
			a := l
			b, err := parseConcat()
			if err != nil {
				return nil, err
			}
			switch op {
			case "=", "==":
				l = func(r *evalRecord, sc *evalScratch) any { return evalEquals(a(r, sc), b(r, sc)) }
			case "!=", "<>":
				l = func(r *evalRecord, sc *evalScratch) any { return !evalEquals(a(r, sc), b(r, sc)) }
			default:
				opCopy := op
				l = func(r *evalRecord, sc *evalScratch) any {
					x, y := a(r, sc), b(r, sc)
					if isEvalEmpty(x) || isEvalEmpty(y) {
						return false
					}
					c, ok := evalCompare(x, y)
					if !ok {
						return false
					}
					switch opCopy {
					case "<":
						return c < 0
					case "<=":
						return c <= 0
					case ">":
						return c > 0
					default:
						return c >= 0
					}
				}
			}
		}
		return l, nil
	}

	parseConcat = func() (fastNodeFn, error) {
		l, err := parseAdditive()
		if err != nil {
			return nil, err
		}
		for isOp("&") {
			i++
			a := l
			b, err := parseAdditive()
			if err != nil {
				return nil, err
			}
			l = func(r *evalRecord, sc *evalScratch) any { return evalToStr(a(r, sc)) + evalToStr(b(r, sc)) }
		}
		return l, nil
	}

	parseAdditive = func() (fastNodeFn, error) {
		l, err := parseMul()
		if err != nil {
			return nil, err
		}
		for isOp("+", "-") {
			sign := 1
			if toks[i].strVal == "-" {
				sign = -1
			}
			i++
			a := l
			b, err := parseMul()
			if err != nil {
				return nil, err
			}
			l = func(r *evalRecord, sc *evalScratch) any { return evalAdd(a(r, sc), b(r, sc), sign) }
		}
		return l, nil
	}

	parseMul = func() (fastNodeFn, error) {
		l, err := parseUnary()
		if err != nil {
			return nil, err
		}
		for isOp("*", "/", "%") {
			op := toks[i].strVal
			i++
			a := l
			b, err := parseUnary()
			if err != nil {
				return nil, err
			}
			switch op {
			case "*":
				l = func(r *evalRecord, sc *evalScratch) any {
					return evalFiniteNum(evalToNum(a(r, sc)) * evalToNum(b(r, sc)))
				}
			case "/":
				l = func(r *evalRecord, sc *evalScratch) any {
					return evalFiniteNum(evalToNum(a(r, sc)) / evalToNum(b(r, sc)))
				}
			default:
				l = func(r *evalRecord, sc *evalScratch) any {
					return evalFiniteNum(math.Mod(evalToNum(a(r, sc)), evalToNum(b(r, sc))))
				}
			}
		}
		return l, nil
	}

	parseUnary = func() (fastNodeFn, error) {
		if isOp("-") {
			i++
			a, err := parseUnary()
			if err != nil {
				return nil, err
			}
			return func(r *evalRecord, sc *evalScratch) any { return evalFiniteNum(-evalToNum(a(r, sc))) }, nil
		}
		if isOp("+") {
			i++
			return parseUnary()
		}
		return parsePrimary()
	}

	parsePrimary = func() (fastNodeFn, error) {
		tk := peek()
		switch tk.k {
		case tokNum:
			i++
			v := tk.numVal
			return func(_ *evalRecord, _ *evalScratch) any { return v }, nil
		case tokStr:
			i++
			v := tk.strVal
			return func(_ *evalRecord, _ *evalScratch) any { return v }, nil
		case tokField:
			i++
			f := resolveField(tk.strVal)
			if f == nil {
				label := tk.strVal
				if strings.HasPrefix(label, "#") {
					label = "已删除的字段"
				}
				return nil, &FormulaError{Message: fmt.Sprintf("找不到字段「%s」", label), Pos: tk.pos}
			}
			return valueOf(f), nil
		case tokIdent:
			i++
			next := peek()
			if next.k == tokOp && next.strVal == "(" {
				def, ok := formulaFunctions[strings.ToUpper(tk.strVal)]
				if !ok {
					return nil, &FormulaError{Message: fmt.Sprintf("未知函数 %s", tk.strVal), Pos: tk.pos}
				}
				i++
				var args []fastNodeFn
				if !isOp(")") {
					arg, err := parseOr()
					if err != nil {
						return nil, err
					}
					args = append(args, arg)
					for isOp(",") {
						i++
						arg, err := parseOr()
						if err != nil {
							return nil, err
						}
						args = append(args, arg)
					}
				}
				if err := expectOp(")"); err != nil {
					return nil, err
				}
				if len(args) < def.min || len(args) > def.max {
					var desc string
					if def.min == def.max {
						desc = fmt.Sprintf("%d 个", def.min)
					} else if def.max >= 99 {
						desc = fmt.Sprintf("至少 %d 个", def.min)
					} else {
						desc = fmt.Sprintf("%d–%d 个", def.min, def.max)
					}
					return nil, &FormulaError{Message: fmt.Sprintf("%s 需要 %s参数", def.name, desc), Pos: tk.pos}
				}
				switch def.name {
				case "TODAY":
					hasToday = true
					return func(_ *evalRecord, sc *evalScratch) any {
						if sc != nil && sc.hasTime {
							return sc.today
						}
						return evalDate{t: evalDayStart(now()), day: true}
					}, nil
				case "NOW":
					hasNow = true
					return func(_ *evalRecord, sc *evalScratch) any {
						if sc != nil && sc.hasTime {
							return sc.nowVal
						}
						return evalDate{t: now(), day: false}
					}, nil
				case "IF":
					condFn, trueFn := args[0], args[1]
					var falseFn fastNodeFn
					if len(args) >= 3 {
						falseFn = args[2]
					}
					return func(r *evalRecord, sc *evalScratch) any {
						if evalTruthy(condFn(r, sc)) {
							return trueFn(r, sc)
						}
						if falseFn != nil {
							return falseFn(r, sc)
						}
						return nil
					}, nil
				case "AND":
					return func(r *evalRecord, sc *evalScratch) any {
						for _, af := range args {
							if !evalTruthy(af(r, sc)) {
								return false
							}
						}
						return true
					}, nil
				case "OR":
					return func(r *evalRecord, sc *evalScratch) any {
						for _, af := range args {
							if evalTruthy(af(r, sc)) {
								return true
							}
						}
						return false
					}, nil
				case "SWITCH":
					return func(r *evalRecord, sc *evalScratch) any {
						v := args[0](r, sc)
						rest := args[1:]
						for k := 0; k+1 < len(rest); k += 2 {
							if evalEquals(v, rest[k](r, sc)) {
								return rest[k+1](r, sc)
							}
						}
						if len(rest)%2 == 1 {
							return rest[len(rest)-1](r, sc)
						}
						return nil
					}, nil
				}
				fn := def.fn
				nArgs := len(args)
				if nArgs == 0 {
					return func(_ *evalRecord, _ *evalScratch) any { return fn(nil) }, nil
				}
				return func(r *evalRecord, sc *evalScratch) any {
					if sc != nil && sc.sp+nArgs <= len(sc.buf) {
						base := sc.sp
						sc.sp += nArgs
						vals := sc.buf[base:sc.sp]
						for idx, af := range args {
							vals[idx] = af(r, sc)
						}
						res := fn(vals)
						clear(vals)
						sc.sp = base
						return res
					}
					vals := make([]any, nArgs)
					for idx, af := range args {
						vals[idx] = af(r, sc)
					}
					return fn(vals)
				}, nil
			}
			upper := strings.ToUpper(tk.strVal)
			if kwVal, isKW := formulaKeywords[upper]; isKW {
				return func(_ *evalRecord, _ *evalScratch) any { return kwVal }, nil
			}
			f := resolveField(tk.strVal)
			if f == nil {
				return nil, &FormulaError{Message: fmt.Sprintf("找不到字段「%s」，字段名请用 {} 括起来", tk.strVal), Pos: tk.pos}
			}
			return valueOf(f), nil
		case tokOp:
			if tk.strVal == "(" {
				i++
				e, err := parseOr()
				if err != nil {
					return nil, err
				}
				if err := expectOp(")"); err != nil {
					return nil, err
				}
				return e, nil
			}
			return nil, &FormulaError{Message: fmt.Sprintf("这里不应出现「%s」", tk.strVal), Pos: tk.pos}
		default:
			if i == 0 {
				return nil, &FormulaError{Message: "表达式为空", Pos: tk.pos}
			}
			return nil, &FormulaError{Message: "表达式不完整", Pos: tk.pos}
		}
	}

	e, err := parseOr()
	if err != nil {
		return nil, false, false, err
	}
	if rest := peek(); rest.k != tokEOF {
		return nil, false, false, &FormulaError{Message: "表达式在这里多出了内容，是否缺少 AND / OR？", Pos: rest.pos}
	}
	return e, hasToday, hasNow, nil
}

// ---------- stored <-> display expression rewriting ----------

func rewriteFormulaRefs(src string, mapper func(ref string, braced bool) (string, bool)) string {
	runes := []rune(src)
	n := len(runes)
	var out strings.Builder
	i := 0
	for i < n {
		ch := runes[i]
		if ch == '"' || ch == '\'' || ch == '“' || ch == '‘' {
			closeCh := ch
			if ch == '“' {
				closeCh = '”'
			} else if ch == '‘' {
				closeCh = '’'
			}
			j := i + 1
			for j < n && runes[j] != closeCh {
				if runes[j] == '\\' {
					j += 2
				} else {
					j++
				}
			}
			end := min(n, j+1)
			out.WriteString(string(runes[i:end]))
			i = end
			continue
		}
		if ch == '{' {
			j := i + 1
			for j < n && runes[j] != '}' {
				j++
			}
			if j >= n {
				out.WriteString(string(runes[i:]))
				break
			}
			ref := strings.TrimSpace(string(runes[i+1 : j]))
			if repl, ok := mapper(ref, true); ok {
				out.WriteString(repl)
			} else {
				out.WriteString(string(runes[i : j+1]))
			}
			i = j + 1
			continue
		}
		if isIdentStartRune(ch) && !(i > 0 && isIdentPartRune(runes[i-1])) {
			j := i + 1
			for j < n && isIdentPartRune(runes[j]) {
				j++
			}
			word := string(runes[i:j])
			k := j
			for k < n && unicode.IsSpace(runes[k]) {
				k++
			}
			isCall := k < n && (runes[k] == '(' || runes[k] == '（')
			upper := strings.ToUpper(word)
			_, isKW := formulaKeywords[upper]
			if !isCall && !isKW && upper != "AND" && upper != "OR" && upper != "NOT" {
				if repl, ok := mapper(word, false); ok {
					out.WriteString(repl)
					i = j
					continue
				}
			}
			out.WriteString(word)
			i = j
			continue
		}
		out.WriteRune(ch)
		i++
	}
	return out.String()
}

func toStoredExpr(fields []Field, src string) string {
	efs := make([]*evalField, len(fields))
	for i := range fields {
		efs[i] = parseEvalField(fields[i])
	}
	resolve := makeFieldResolver(efs)
	return rewriteFormulaRefs(src, func(ref string, _ bool) (string, bool) {
		if f := resolve(ref); f != nil {
			return "{#" + f.ID + "}", true
		}
		return "", false
	})
}

func toDisplayExpr(fields []Field, src string) string {
	byID := make(map[string]string, len(fields))
	for _, f := range fields {
		byID[f.ID] = f.Name
	}
	return rewriteFormulaRefs(src, func(ref string, braced bool) (string, bool) {
		if !braced || !strings.HasPrefix(ref, "#") {
			return "", false
		}
		if name, ok := byID[ref[1:]]; ok {
			return "{" + name + "}", true
		}
		return "", false
	})
}

// ---------- DAG Derived Evaluator (link, lookup, rollup, formula) ----------

var rollupDefaultKinds = map[string]string{
	"sum":           "number",
	"avg":           "number",
	"max":           "number",
	"min":           "number",
	"count":         "number",
	"unique":        "number",
	"concat":        "text",
	"concat_unique": "text",
	"earliest":      "date",
	"latest":        "date",
}

type evalTableCtx struct {
	id         string
	raw        *TableData
	store      *tableColumnStore
	fields     []*evalField
	byID       map[string]*evalField
	records    []*evalRecord
	recByID    map[string]*evalRecord
	titles     map[string]string
	linkTarget map[string]*evalTableCtx // link field ID -> target table ctx
}

type derivedTable struct {
	raw            *TableData
	ctx            *evalTableCtx
	derivedFields  []*evalField
	hasVolatileNow bool
}

func (dt *derivedTable) computedForRecord(er *evalRecord) map[string]any {
	if dt == nil || er == nil || len(dt.derivedFields) == 0 {
		return map[string]any{}
	}
	var out map[string]any
	for _, f := range dt.derivedFields {
		if f.derivedCol != nil && er.row >= 0 {
			if v, ok := f.derivedCol.get(er.row); ok {
				if out == nil {
					out = make(map[string]any, len(dt.derivedFields))
				}
				out[f.ID] = v
			}
		}
	}
	if out == nil {
		return map[string]any{}
	}
	return out
}

type bitableEvaluator struct {
	tables         map[string]*evalTableCtx
	cols           map[string]*derivedColBuf // tableID+":"+fieldID -> row-indexed derived values
	busy           []*evalField
	busyID         map[string]bool
	hasVolatileNow bool
}

func buildEvalTableCtx(t *TableData, prebuiltStore *tableColumnStore) *evalTableCtx {
	store := prebuiltStore
	if store == nil {
		store = newTableColumnStore(t.Fields, len(t.Records))
		for i := range t.Records {
			store.ingestRow(i, t.Records[i].Data)
		}
		store.seal()
	}
	fields := make([]*evalField, len(t.Fields))
	byID := make(map[string]*evalField, len(t.Fields))
	for i := range t.Fields {
		ef := parseEvalField(t.Fields[i])
		ef.colIdx = i
		fields[i] = ef
		byID[ef.ID] = ef
	}
	ctx := &evalTableCtx{
		id:         t.ID,
		raw:        t,
		store:      store,
		fields:     fields,
		byID:       byID,
		linkTarget: map[string]*evalTableCtx{},
	}
	// Single contiguous arena allocation for all evalRecord structs (1 alloc instead of N!)
	recArena := make([]evalRecord, len(t.Records))
	recs := make([]*evalRecord, len(t.Records))
	recByID := make(map[string]*evalRecord, len(t.Records))
	for i := range t.Records {
		recArena[i] = evalRecord{
			rec: t.Records[i],
			row: i,
			ctx: ctx,
		}
		er := &recArena[i]
		recs[i] = er
		recByID[er.rec.ID] = er
	}
	ctx.records = recs
	ctx.recByID = recByID
	return ctx
}

func (ev *bitableEvaluator) wireLinksAndTargets() {
	// Setup link fields first
	for _, ctx := range ev.tables {
		for _, f := range ctx.fields {
			if f.Type != "link" {
				continue
			}
			target := ev.tables[f.opts.Table]
			if target == nil {
				if f.opts.Table != "" {
					f.rtError = "关联的表格不存在或已被删除"
				} else {
					f.rtError = "未选择关联的表格"
				}
				continue
			}
			ctx.linkTarget[f.ID] = target
			f.rtTitles = ev.titlesOf(target)
		}
	}

	// Setup lookup & rollup fields
	for _, ctx := range ev.tables {
		for _, f := range ctx.fields {
			if f.Type != "lookup" && f.Type != "rollup" {
				continue
			}
			link := ctx.byID[f.opts.Link]
			if link == nil || link.Type != "link" {
				f.rtError = "未选择关联字段"
				continue
			}
			targetTbl := ctx.linkTarget[link.ID]
			var targetFld *evalField
			if targetTbl != nil {
				targetFld = targetTbl.byID[f.opts.Target]
			}
			if targetFld == nil {
				if link.rtError != "" {
					f.rtError = link.rtError
				} else {
					f.rtError = "未选择要引用的字段"
				}
				continue
			}
			f.rtTarget = targetFld
		}
	}
}

func newBitableEvaluator(root *TableData) *bitableEvaluator {
	ev := &bitableEvaluator{
		tables: map[string]*evalTableCtx{},
		cols:   map[string]*derivedColBuf{},
		busyID: map[string]bool{},
	}
	addTable := func(t *TableData) {
		if t == nil || ev.tables[t.ID] != nil {
			return
		}
		ev.tables[t.ID] = buildEvalTableCtx(t, nil)
	}
	addTable(root)
	for _, lt := range root.Linked {
		addTable(lt)
	}
	for _, lt := range root.ctx {
		addTable(lt)
	}
	ev.wireLinksAndTargets()
	return ev
}

func (ev *bitableEvaluator) titlesOf(ctx *evalTableCtx) map[string]string {
	if ctx.titles != nil {
		return ctx.titles
	}
	m := make(map[string]string, len(ctx.records))
	var primary *evalField
	if len(ctx.fields) > 0 {
		primary = ctx.fields[0]
	}
	for _, er := range ctx.records {
		title := ""
		if primary != nil && !isDerivedFieldType(primary.Type) && primary.Type != "link" {
			title = evalDisplayText(primary, rawEvalCellValue(er, primary))
		}
		if strings.TrimSpace(title) == "" {
			title = "未命名记录"
		}
		m[er.rec.ID] = title
	}
	ctx.titles = m
	return m
}

func (ev *bitableEvaluator) value(tableID string, f *evalField, r *evalRecord) any {
	if !isDerivedFieldType(f.Type) {
		return rawEvalCellValue(r, f)
	}
	if f.derivedCol != nil && r.row >= 0 {
		v, _ := f.derivedCol.get(r.row)
		return v
	}
	col := ev.column(tableID, f)
	if r.row >= 0 {
		v, _ := col.get(r.row)
		return v
	}
	return nil
}

func (ev *bitableEvaluator) column(tableID string, f *evalField) *derivedColBuf {
	if f.derivedCol != nil {
		return f.derivedCol
	}
	key := tableID + ":" + f.ID
	if col, ok := ev.cols[key]; ok {
		return col
	}
	if ev.busyID[key] {
		for _, g := range ev.busy {
			g.rtError = "字段之间存在循环引用"
		}
		f.rtError = "字段之间存在循环引用"
		return &derivedColBuf{}
	}
	ev.busyID[key] = true
	ev.busy = append(ev.busy, f)
	ctx := ev.tables[tableID]
	var col *derivedColBuf
	if f.Type == "formula" {
		col = ev.evalFormulaCol(ctx, f)
	} else {
		col = ev.evalLookupOrRollupCol(ctx, f)
	}
	ev.busy = ev.busy[:len(ev.busy)-1]
	delete(ev.busyID, key)
	ev.cols[key] = col
	f.derivedCol = col
	return col
}

func evalPlainCoerce(v any) string {
	if b, ok := v.(bool); ok {
		if b {
			return "TRUE"
		}
		return "FALSE"
	}
	return evalToStr(v)
}

func (ev *bitableEvaluator) evalFormulaCol(ctx *evalTableCtx, f *evalField) *derivedColBuf {
	col := newDerivedColBuf(len(ctx.records))
	src := strings.TrimSpace(f.opts.Expr)
	if src == "" {
		f.rtError = "未填写公式"
		return col
	}
	compiled, _, hasNow, err := compileFastEvalExpr(ctx.fields, src, func(g *evalField, r *evalRecord) any {
		return ev.value(ctx.id, g, r)
	})
	if err != nil {
		f.rtError = err.Error()
		return col
	}
	if hasNow {
		ev.hasVolatileNow = true
	}
	sc := newBatchEvalScratch()
	kinds := map[string]bool{}
	for _, r := range ctx.records {
		val, kind, ok := toCellValue(compiled(r, &sc))
		if !ok {
			continue
		}
		col.set(r.row, val)
		if kind != "" {
			kinds[kind] = true
		}
	}
	if len(kinds) == 0 {
		// Static kind probe for empty tables or all-empty columns so numeric/date/checkbox
		// filter operators remain valid even when a table currently has 0 matching rows.
		probeData := make(map[string]any, len(ctx.fields))
		for _, gf := range ctx.fields {
			if gf.ID == f.ID || isDerivedFieldType(gf.Type) {
				continue
			}
			switch gf.Type {
			case "number", "rating", "progress":
				probeData[gf.ID] = 1.0
			case "date":
				if gf.opts.Time {
					probeData[gf.ID] = "2026-01-01 09:00"
				} else {
					probeData[gf.ID] = "2026-01-01"
				}
			case "checkbox":
				probeData[gf.ID] = true
			case "select":
				if len(gf.opts.Choices) > 0 {
					probeData[gf.ID] = gf.opts.Choices[0].ID
				}
			case "multiselect":
				if len(gf.opts.Choices) > 0 {
					probeData[gf.ID] = []any{gf.opts.Choices[0].ID}
				}
			default:
				probeData[gf.ID] = "x"
			}
		}
		probeRec := &evalRecord{rec: Record{ID: "__probe__", Seq: 1, CreatedAt: now(), UpdatedAt: now()}, row: -1, data: probeData}
		if _, kind, ok := toCellValue(compiled(probeRec, &sc)); ok && kind != "" {
			kinds[kind] = true
		}
	}
	switch {
	case len(kinds) == 0:
		f.rtKind = "text"
	case len(kinds) == 1:
		for k := range kinds {
			f.rtKind = k
		}
	case len(kinds) == 2 && kinds["date"] && kinds["datetime"]:
		f.rtKind = "datetime"
	default:
		f.rtKind = "text"
	}
	if f.rtKind == "text" && len(kinds) > 1 {
		for row := range col.vals {
			if !hasBit(col.bits, row) {
				continue
			}
			v := col.vals[row]
			if _, isStr := v.(string); !isStr {
				if _, isArr := v.([]any); !isArr {
					col.vals[row] = evalPlainCoerce(v)
				}
			}
		}
	}
	return col
}

func pushLookupItems(out *[]any, f *evalField, v any) {
	if v == nil || v == "" {
		return
	}
	switch f.Type {
	case "number", "autonumber", "rating", "progress":
		if n, ok := v.(float64); ok && !math.IsNaN(n) && !math.IsInf(n, 0) {
			*out = append(*out, n)
		}
	case "checkbox":
		b, _ := v.(bool)
		*out = append(*out, b)
	case "select":
		if id, ok := v.(string); ok {
			if name, found := f.choiceName(id); found && name != "" {
				*out = append(*out, name)
			}
		}
	case "multiselect":
		for _, id := range toStringListAny(v) {
			if name, found := f.choiceName(id); found && name != "" {
				*out = append(*out, name)
			}
		}
	case "attachment":
		if arr, ok := v.([]any); ok {
			for _, item := range arr {
				if m, ok := item.(map[string]any); ok {
					if name, _ := m["name"].(string); name != "" {
						*out = append(*out, name)
					}
				}
			}
		}
	case "created_time", "modified_time":
		if n, ok := v.(float64); ok {
			*out = append(*out, fmtBitableDateTime(int64(n), true))
		}
	case "link":
		for _, id := range toStringListAny(v) {
			if f.rtTitles != nil {
				if title, ok := f.rtTitles[id]; ok {
					*out = append(*out, title)
				}
			}
		}
	case "lookup", "formula":
		if arr, ok := v.([]any); ok {
			for _, x := range arr {
				if x != nil && x != "" {
					*out = append(*out, x)
				}
			}
		} else {
			*out = append(*out, v)
		}
	default:
		*out = append(*out, v)
	}
}

func evalRollupAgg(agg string, items []any) (any, bool) {
	switch agg {
	case "count":
		return float64(len(items)), true
	case "unique":
		seen := map[any]bool{}
		for _, x := range items {
			if s, ok := x.(string); ok {
				seen[evalNorm(s)] = true
			} else {
				seen[x] = true
			}
		}
		return float64(len(seen)), true
	case "concat", "concat_unique":
		var list []string
		seen := map[string]bool{}
		for _, x := range items {
			var s string
			if b, ok := x.(bool); ok {
				if b {
					s = "✓"
				}
			} else {
				s = evalToStr(x)
			}
			if s == "" {
				continue
			}
			if agg == "concat_unique" && seen[s] {
				continue
			}
			seen[s] = true
			list = append(list, s)
		}
		if len(list) == 0 {
			return nil, false
		}
		return strings.Join(list, ", "), true
	case "earliest", "latest":
		var ds []string
		for _, x := range items {
			if s, ok := x.(string); ok && len(s) >= 10 && s[4] == '-' && s[7] == '-' {
				ds = append(ds, s)
			}
		}
		if len(ds) == 0 {
			return nil, false
		}
		slices.Sort(ds)
		if agg == "earliest" {
			return ds[0], true
		}
		return ds[len(ds)-1], true
	}

	var nums []float64
	for _, x := range items {
		switch v := x.(type) {
		case float64:
			if !math.IsNaN(v) && !math.IsInf(v, 0) {
				nums = append(nums, v)
			}
		case string:
			cleaned := strings.ReplaceAll(strings.TrimSpace(v), ",", "")
			if cleaned != "" {
				if n, err := strconv.ParseFloat(cleaned, 64); err == nil && !math.IsNaN(n) && !math.IsInf(n, 0) {
					nums = append(nums, n)
				}
			}
		}
	}
	if len(nums) == 0 {
		if (agg == "sum" || agg == "") && len(items) > 0 {
			return 0.0, true
		}
		return nil, false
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
	switch agg {
	case "avg":
		return sum / float64(len(nums)), true
	case "min":
		return minV, true
	case "max":
		return maxV, true
	default:
		return sum, true
	}
}

func (ev *bitableEvaluator) linkedItems(ctx *evalTableCtx, f *evalField, r *evalRecord) []any {
	link := ctx.byID[f.opts.Link]
	target := f.rtTarget
	if link == nil || target == nil {
		return nil
	}
	tctx := ctx.linkTarget[link.ID]
	if tctx == nil {
		return nil
	}
	var out []any
	if r.data == nil && ctx.store != nil && link.colIdx >= 0 && link.colIdx < len(ctx.store.cols) && r.row >= 0 {
		ctx.store.cols[link.colIdx].forEachListStr(r.row, func(id string) {
			if rec := tctx.recByID[id]; rec != nil {
				pushLookupItems(&out, target, ev.value(tctx.id, target, rec))
			}
		})
		return out
	}
	for _, id := range toStringListAny(rawEvalCellValue(r, link)) {
		rec := tctx.recByID[id]
		if rec == nil {
			continue
		}
		pushLookupItems(&out, target, ev.value(tctx.id, target, rec))
	}
	return out
}

func (ev *bitableEvaluator) evalLookupOrRollupCol(ctx *evalTableCtx, f *evalField) *derivedColBuf {
	col := newDerivedColBuf(len(ctx.records))
	if f.rtTarget == nil {
		return col
	}
	link := ctx.byID[f.opts.Link]
	tctx := ctx.linkTarget[link.ID]
	if tctx != nil && isDerivedFieldType(f.rtTarget.Type) {
		ev.column(tctx.id, f.rtTarget)
	}
	if f.Type == "lookup" {
		f.rtKind = "list"
		for _, r := range ctx.records {
			if items := ev.linkedItems(ctx, f, r); len(items) > 0 {
				col.set(r.row, items)
			}
		}
		return col
	}
	agg := f.opts.Agg
	if agg == "" {
		agg = "sum"
	}
	kind := rollupDefaultKinds[agg]
	if kind == "" {
		kind = "number"
		agg = "sum"
	}
	for _, r := range ctx.records {
		v, ok := evalRollupAgg(agg, ev.linkedItems(ctx, f, r))
		if !ok {
			continue
		}
		if s, isS := v.(string); isS && kind == "date" && len(s) > 10 {
			kind = "datetime"
		}
		col.set(r.row, v)
	}
	f.rtKind = kind
	return col
}

func buildBaseEvalField(f *evalField) *evalField {
	kind := f.rtKind
	if kind == "" {
		kind = "text"
	}
	if f.Type == "lookup" {
		return f
	}
	cp := *f
	cp.rtBase = nil
	if f.Type == "rollup" {
		t := f.rtTarget
		agg := f.opts.Agg
		if agg == "" {
			agg = "sum"
		}
		if t != nil && t.Type == "progress" && (agg == "avg" || agg == "min" || agg == "max") {
			cp.Type = "progress"
			prec := f.opts.Precision
			if prec == nil {
				prec = t.opts.Precision
			}
			cp.opts = evalFieldOpts{Precision: prec}
			return &cp
		}
		if kind == "number" {
			inherit := t != nil && (agg == "sum" || agg == "min" || agg == "max" || agg == "avg") && t.Type == "number"
			prec := f.opts.Precision
			if prec == nil && inherit {
				prec = t.opts.Precision
			}
			if prec == nil && agg == "avg" {
				two := 2
				prec = &two
			}
			thousands := f.opts.Thousands
			if !thousands && inherit {
				thousands = t.opts.Thousands
			}
			cp.Type = "number"
			cp.opts = evalFieldOpts{Precision: prec, Thousands: thousands}
			return &cp
		}
	}
	switch kind {
	case "number":
		cp.Type = "number"
		cp.opts = evalFieldOpts{Precision: f.opts.Precision, Thousands: f.opts.Thousands}
	case "date", "datetime":
		cp.Type = "date"
		cp.opts = evalFieldOpts{Time: kind == "datetime"}
	case "checkbox":
		cp.Type = "checkbox"
		cp.opts = evalFieldOpts{}
	default:
		cp.Type = "text"
		cp.opts = evalFieldOpts{}
	}
	return &cp
}

func finalizeEvaluatorRoot(ev *bitableEvaluator, rootTable *TableData) *derivedTable {
	ctx := ev.tables[rootTable.ID]
	var derivedFields []*evalField
	for _, f := range ctx.fields {
		if !isDerivedFieldType(f.Type) {
			continue
		}
		f.derivedCol = ev.column(rootTable.ID, f)
		f.rtBase = buildBaseEvalField(f)
		derivedFields = append(derivedFields, f)
	}
	return &derivedTable{
		raw:            rootTable,
		ctx:            ctx,
		derivedFields:  derivedFields,
		hasVolatileNow: ev.hasVolatileNow,
	}
}

func deriveColumnarTables(rootBase *cachedBaseTable, freshNode *Node, linkedBases map[string]*cachedBaseTable) *derivedTable {
	ev := &bitableEvaluator{
		tables: map[string]*evalTableCtx{},
		cols:   map[string]*derivedColBuf{},
		busyID: map[string]bool{},
	}
	rootTbl := rootBase.table
	if freshNode != nil {
		cp := *rootTbl
		cp.Node = *freshNode
		rootTbl = &cp
	}
	ev.tables[rootTbl.ID] = buildEvalTableCtx(rootTbl, rootBase.store)
	for id, lb := range linkedBases {
		if ev.tables[id] == nil {
			ev.tables[id] = buildEvalTableCtx(lb.table, lb.store)
		}
	}
	ev.wireLinksAndTargets()
	return finalizeEvaluatorRoot(ev, rootTbl)
}

func deriveTable(t *TableData) *derivedTable {
	ev := newBitableEvaluator(t)
	return finalizeEvaluatorRoot(ev, t)
}

// ---------- formatting, filtering, and sorting on derivedTable ----------

func isEmptyCellVal(v any) bool {
	if v == nil || v == "" || v == false {
		return true
	}
	if arr, ok := v.([]any); ok {
		return len(arr) == 0
	}
	if arr, ok := v.([]string); ok {
		return len(arr) == 0
	}
	return false
}

func formatThousandsFloat(v float64, prec *int) string {
	var s string
	if prec != nil {
		s = strconv.FormatFloat(v, 'f', *prec, 64)
	} else {
		s = strconv.FormatFloat(v, 'f', -1, 64)
	}
	neg := false
	if strings.HasPrefix(s, "-") {
		neg = true
		s = s[1:]
	}
	intPart, fracPart, hasDot := strings.Cut(s, ".")
	if len(intPart) > 3 {
		var b strings.Builder
		rem := len(intPart) % 3
		if rem > 0 {
			b.WriteString(intPart[:rem])
		}
		for i := rem; i < len(intPart); i += 3 {
			if b.Len() > 0 {
				b.WriteByte(',')
			}
			b.WriteString(intPart[i : i+3])
		}
		intPart = b.String()
	}
	out := intPart
	if hasDot {
		out += "." + fracPart
	}
	if neg {
		return "-" + out
	}
	return out
}

func formatEvalNumber(f *evalField, v float64) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return ""
	}
	if f.opts.Thousands {
		return formatThousandsFloat(v, f.opts.Precision)
	}
	if f.opts.Precision != nil {
		return strconv.FormatFloat(v, 'f', *f.opts.Precision, 64)
	}
	return strconv.FormatFloat(v, 'f', -1, 64)
}

func formatEvalProgress(f *evalField, v float64) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return ""
	}
	prec := 0
	if f.opts.Precision != nil {
		prec = *f.opts.Precision
	}
	return strconv.FormatFloat(v*100, 'f', prec, 64) + "%"
}

func evalDisplayText(f *evalField, v any) string {
	if isEmptyCellVal(v) && f.Type != "autonumber" {
		return ""
	}
	bf := f.base()
	switch bf.Type {
	case "link":
		var parts []string
		for _, id := range toStringListAny(v) {
			if bf.rtTitles != nil {
				if title, ok := bf.rtTitles[id]; ok {
					parts = append(parts, title)
				}
			}
		}
		return strings.Join(parts, ", ")
	case "lookup":
		t := bf.rtTarget
		formatOne := func(x any) string {
			switch val := x.(type) {
			case float64:
				if t != nil && t.Type == "progress" {
					return formatEvalProgress(t, val)
				}
				if t != nil && t.Type == "number" {
					return formatEvalNumber(t, val)
				}
				return strconv.FormatFloat(val, 'f', -1, 64)
			case bool:
				if val {
					return "✓"
				}
				return ""
			default:
				return evalToStr(val)
			}
		}
		var list []any
		if arr, ok := v.([]any); ok {
			list = arr
		} else {
			list = []any{v}
		}
		var parts []string
		for _, item := range list {
			if s := formatOne(item); s != "" {
				parts = append(parts, s)
			}
		}
		return strings.Join(parts, ", ")
	case "autonumber":
		if n, ok := v.(float64); ok {
			return strconv.FormatInt(int64(n), 10)
		}
		return evalToStr(v)
	case "number":
		if n, ok := v.(float64); ok {
			return formatEvalNumber(bf, n)
		}
		return ""
	case "select":
		if id, ok := v.(string); ok {
			name, _ := bf.choiceName(id)
			return name
		}
		return ""
	case "multiselect":
		var names []string
		for _, id := range toStringListAny(v) {
			if name, ok := bf.choiceName(id); ok && name != "" {
				names = append(names, name)
			}
		}
		return strings.Join(names, ", ")
	case "checkbox":
		if b, _ := v.(bool); b {
			return "✓"
		}
		return ""
	case "rating":
		if n, ok := v.(float64); ok {
			return strconv.FormatFloat(n, 'f', -1, 64)
		}
		return ""
	case "progress":
		if n, ok := v.(float64); ok {
			return formatEvalProgress(bf, n)
		}
		return ""
	case "attachment":
		var names []string
		if arr, ok := v.([]any); ok {
			for _, item := range arr {
				if m, ok := item.(map[string]any); ok {
					if name, _ := m["name"].(string); name != "" {
						names = append(names, name)
					}
				}
			}
		}
		return strings.Join(names, ", ")
	case "created_time", "modified_time":
		if n, ok := v.(float64); ok {
			return fmtBitableDateTime(int64(n), true)
		}
		return ""
	default:
		if s, ok := v.(string); ok {
			return s
		}
		if arr, ok := v.([]any); ok {
			var parts []string
			for _, x := range arr {
				if b, isB := x.(bool); isB {
					if b {
						parts = append(parts, "✓")
					}
				} else {
					parts = append(parts, evalToStr(x))
				}
			}
			return strings.Join(parts, ", ")
		}
		return evalToStr(v)
	}
}

type viewFilterSpec struct {
	Conj  string      `json:"conj"`
	Conds []shareCond `json:"conds"`
}

type sortRuleSpec struct {
	Field string  `json:"field"`
	Desc  bool    `json:"desc"`
	Expr  *string `json:"expr,omitempty"`
}

type fullViewConfig struct {
	Hidden []string        `json:"hidden"`
	Order  []string        `json:"order"`
	Filter *viewFilterSpec `json:"filter"`
	Sorts  []sortRuleSpec  `json:"sorts"`
	Groups []sortRuleSpec  `json:"groups"`
}

func allowedFilterOpsForType(typ string) string {
	switch typ {
	case "number", "autonumber", "rating", "progress":
		return " is is_not gt gte lt lte empty not_empty "
	case "select":
		return " is is_not empty not_empty "
	case "multiselect":
		return " contains not_contains empty not_empty "
	case "date", "created_time", "modified_time":
		return " is lt gt empty not_empty "
	case "checkbox":
		return " is "
	case "attachment":
		return " contains empty not_empty "
	default:
		return " contains not_contains is is_not empty not_empty "
	}
}

// buildDerivedFilterMatcher compiles a view filter against a derivedTable.
// When strict==true (used by public share security boundary restrictShareView), malformed
// expressions, unknown operators, or references to deleted fields return errShareView (fail-closed).
func (dt *derivedTable) buildFilterMatcher(filter *viewFilterSpec, strict bool) (func(*evalRecord) bool, error) {
	if filter == nil {
		return func(*evalRecord) bool { return true }, nil
	}
	if strict && filter.Conj != "" && filter.Conj != "and" && filter.Conj != "or" {
		return nil, errShareView
	}
	var tests []func(*evalRecord) bool
	for _, c := range filter.Conds {
		if c.Op == "expr" {
			exprStr, ok := c.Value.(string)
			if !ok {
				if strict {
					return nil, errShareView
				}
				continue
			}
			exprStr = strings.TrimSpace(exprStr)
			if exprStr == "" {
				if strict {
					return nil, errShareView
				}
				continue
			}
			fn, err := compileEvalExpr(dt.ctx.fields, exprStr, nil)
			if err != nil {
				if strict {
					return nil, errShareView
				}
				continue
			}
			tests = append(tests, func(r *evalRecord) bool {
				return evalTruthy(fn(r))
			})
			continue
		}

		f := dt.ctx.byID[c.Field]
		if f == nil {
			if strict {
				return nil, errShareView
			}
			continue
		}
		if strict && f.rtError != "" {
			return nil, errShareView
		}
		bf := f.base()
		if !strings.Contains(allowedFilterOpsForType(bf.Type), " "+c.Op+" ") {
			if strict {
				return nil, errShareView
			}
			continue
		}
		if bf.Type != "checkbox" && c.Op != "empty" && c.Op != "not_empty" {
			if c.Value == nil || strings.TrimSpace(shareString(c.Value)) == "" {
				continue
			}
			if a, ok := c.Value.([]any); ok && len(a) == 0 {
				continue
			}
		}

		cond := c
		fieldRef := f
		baseRef := bf
		targetDate := shareString(cond.Value)
		switch targetDate {
		case "today":
			targetDate = time.Now().In(time.Local).Format("2006-01-02")
		case "yesterday":
			targetDate = time.Now().In(time.Local).AddDate(0, 0, -1).Format("2006-01-02")
		case "tomorrow":
			targetDate = time.Now().In(time.Local).AddDate(0, 0, 1).Format("2006-01-02")
		}

		tests = append(tests, func(r *evalRecord) bool {
			val := rawEvalCellValue(r, fieldRef)
			if cond.Op == "empty" {
				return isEmptyCellVal(val)
			}
			if cond.Op == "not_empty" {
				return !isEmptyCellVal(val)
			}
			switch baseRef.Type {
			case "checkbox":
				a, _ := val.(bool)
				b, _ := cond.Value.(bool)
				return a == b
			case "number", "autonumber", "rating", "progress":
				n, ok := val.(float64)
				if !ok {
					return cond.Op == "is_not"
				}
				x, err := strconv.ParseFloat(shareString(cond.Value), 64)
				if err != nil {
					return false
				}
				if baseRef.Type == "progress" {
					x /= 100
				}
				switch cond.Op {
				case "is":
					return n == x
				case "is_not":
					return n != x
				case "gt":
					return n > x
				case "gte":
					return n >= x
				case "lt":
					return n < x
				case "lte":
					return n <= x
				}
			case "select":
				ids, ok := cond.Value.([]any)
				if !ok {
					ids = []any{cond.Value}
				}
				hit := false
				for _, a := range ids {
					if shareString(a) == shareString(val) {
						hit = true
						break
					}
				}
				if cond.Op == "is_not" {
					return !hit
				}
				return hit
			case "multiselect":
				ids, ok := cond.Value.([]any)
				if !ok {
					ids = []any{cond.Value}
				}
				have := toStringListAny(val)
				hit := false
				for _, a := range ids {
					as := shareString(a)
					if slices.Contains(have, as) {
						hit = true
						break
					}
				}
				if cond.Op == "not_contains" {
					return !hit
				}
				return hit
			case "date", "created_time", "modified_time":
				d := shareDate(val)
				if d == "" {
					return false
				}
				switch cond.Op {
				case "is":
					return d == targetDate
				case "lt":
					return d < targetDate
				case "gt":
					return d > targetDate
				}
			default:
				text := strings.ToLower(evalDisplayText(fieldRef, val))
				q := strings.ToLower(strings.TrimSpace(shareString(cond.Value)))
				switch cond.Op {
				case "contains":
					return strings.Contains(text, q)
				case "not_contains":
					return !strings.Contains(text, q)
				case "is":
					return text == q
				case "is_not":
					return text != q
				}
			}
			return false
		})
	}

	if len(tests) == 0 {
		return func(*evalRecord) bool { return true }, nil
	}
	isOr := filter.Conj == "or"
	return func(r *evalRecord) bool {
		if isOr {
			for _, test := range tests {
				if test(r) {
					return true
				}
			}
			return false
		}
		for _, test := range tests {
			if !test(r) {
				return false
			}
		}
		return true
	}, nil
}

type evalSortKey struct {
	empty  bool
	isNum  bool
	numVal float64
	strVal string
}

func computeEvalSortKey(f *evalField, v any) evalSortKey {
	bf := f.base()
	if isEmptyCellVal(v) && bf.Type != "checkbox" {
		return evalSortKey{empty: true}
	}
	switch bf.Type {
	case "number", "autonumber", "rating", "progress", "created_time", "modified_time":
		if n, ok := v.(float64); ok && !math.IsNaN(n) {
			return evalSortKey{isNum: true, numVal: n}
		}
		return evalSortKey{empty: true}
	case "checkbox":
		if b, _ := v.(bool); b {
			return evalSortKey{isNum: true, numVal: 1}
		}
		return evalSortKey{isNum: true, numVal: 0}
	case "select":
		if s, ok := v.(string); ok {
			if idx, found := bf.choiceID[s]; found {
				return evalSortKey{isNum: true, numVal: float64(idx)}
			}
		}
		return evalSortKey{empty: true}
	case "multiselect":
		var idxs []int
		for _, s := range toStringListAny(v) {
			if idx, found := bf.choiceID[s]; found {
				idxs = append(idxs, idx)
			}
		}
		if len(idxs) == 0 {
			return evalSortKey{empty: true}
		}
		slices.Sort(idxs)
		parts := make([]string, len(idxs))
		for i, idx := range idxs {
			parts[i] = fmt.Sprintf("%04d", idx)
		}
		return evalSortKey{strVal: strings.Join(parts, ",")}
	case "attachment":
		if arr, ok := v.([]any); ok {
			return evalSortKey{isNum: true, numVal: float64(len(arr))}
		}
		return evalSortKey{empty: true}
	default:
		return evalSortKey{strVal: evalDisplayText(f, v)}
	}
}

func compareEvalSortKeys(a, b evalSortKey) int {
	if a.isNum && b.isNum {
		return cmp.Compare(a.numVal, b.numVal)
	}
	return naturalCompare(a.strVal, b.strVal)
}

func (dt *derivedTable) exprPseudoField(src string) *evalField {
	src = strings.TrimSpace(src)
	if src == "" {
		return nil
	}
	compiled, _, _, err := compileFastEvalExpr(dt.ctx.fields, src, nil)
	if err != nil {
		return nil
	}
	sc := newBatchEvalScratch()
	col := newDerivedColBuf(len(dt.ctx.records))
	kinds := map[string]bool{}
	for _, r := range dt.ctx.records {
		val, kind, ok := toCellValue(compiled(r, &sc))
		if !ok {
			continue
		}
		col.set(r.row, val)
		if kind != "" {
			kinds[kind] = true
		}
	}
	kind := "text"
	if len(kinds) == 1 {
		for k := range kinds {
			kind = k
		}
	} else if len(kinds) == 2 && kinds["date"] && kinds["datetime"] {
		kind = "datetime"
	}
	if kind == "text" {
		for row := range col.vals {
			if hasBit(col.bits, row) {
				if _, isS := col.vals[row].(string); !isS {
					col.vals[row] = evalToStr(col.vals[row])
				}
			}
		}
	}
	ef := &evalField{
		Field:      Field{ID: "expr:" + src, Name: src, Type: "formula"},
		colIdx:     -1,
		rtKind:     kind,
		derivedCol: col,
	}
	ef.rtBase = buildBaseEvalField(ef)
	return ef
}

func (dt *derivedTable) resolveFieldOrName(ref string) *evalField {
	if f := dt.ctx.byID[ref]; f != nil {
		return f
	}
	trimmed := strings.TrimSpace(strings.TrimPrefix(ref, "#"))
	if f := dt.ctx.byID[trimmed]; f != nil {
		return f
	}
	for _, f := range dt.ctx.fields {
		if strings.TrimSpace(f.Name) == trimmed {
			return f
		}
	}
	for _, f := range dt.ctx.fields {
		if strings.EqualFold(strings.TrimSpace(f.Name), trimmed) {
			return f
		}
	}
	return nil
}

func (dt *derivedTable) sortRecords(list []*evalRecord, rules []sortRuleSpec) []*evalRecord {
	type resolvedRule struct {
		f    *evalField
		desc bool
	}
	var rs []resolvedRule
	for _, r := range rules {
		var f *evalField
		if r.Expr != nil {
			f = dt.exprPseudoField(*r.Expr)
		} else if r.Field != "" {
			f = dt.resolveFieldOrName(r.Field)
		}
		if f != nil {
			rs = append(rs, resolvedRule{f: f, desc: r.Desc})
		}
	}
	if len(rs) == 0 || len(list) <= 1 {
		return list
	}
	type keyedRec struct {
		r    *evalRecord
		idx  int
		keys []evalSortKey
	}
	keyed := make([]keyedRec, len(list))
	for i, r := range list {
		ks := make([]evalSortKey, len(rs))
		for j, rule := range rs {
			ks[j] = computeEvalSortKey(rule.f, rawEvalCellValue(r, rule.f))
		}
		keyed[i] = keyedRec{r: r, idx: i, keys: ks}
	}
	slices.SortStableFunc(keyed, func(a, b keyedRec) int {
		for j, rule := range rs {
			ka, kb := a.keys[j], b.keys[j]
			if ka.empty || kb.empty {
				if ka.empty != kb.empty {
					if ka.empty {
						return 1
					}
					return -1
				}
				continue
			}
			if c := compareEvalSortKeys(ka, kb); c != 0 {
				if rule.desc {
					return -c
				}
				return c
			}
		}
		return cmp.Compare(a.idx, b.idx)
	})
	out := make([]*evalRecord, len(keyed))
	for i, k := range keyed {
		out[i] = k.r
	}
	return out
}

// POST /api/tables/{id}/query: server-side formula/derived evaluation, filtering, sorting, and pagination.
func (s *Server) queryTableHandler(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	var in struct {
		ViewID    string          `json:"view_id"`
		WhereExpr string          `json:"where_expr"`
		Filter    *viewFilterSpec `json:"filter"`
		Sorts     []sortRuleSpec  `json:"sorts"`
		Offset    int             `json:"offset"`
		Limit     int             `json:"limit"`
	}
	if r.ContentLength != 0 {
		if err := readJSON(r, &in); err != nil {
			httpError(w, http.StatusBadRequest, "请求格式错误")
			return
		}
	}

	if !s.nodeRoleAlive(s.roDB(), id, cur.ID).CanRead() {
		httpError(w, http.StatusNotFound, "表格不存在")
		return
	}

	offset := max(0, in.Offset)
	limit := in.Limit
	if limit <= 0 {
		limit = 200
	} else if limit > 5000 {
		limit = 5000
	}

	// Fast-Path 1 (SQLite Query Pushdown): when table snapshot is cold and query has no where_expr
	// and no derived columns, push filter + sort + LIMIT/OFFSET directly to SQLite without hydrating 100k rows.
	if strings.TrimSpace(in.WhereExpr) == "" && !s.isTableSnapshotWarm(s.roDB(), id) {
		schema, serr := s.loadTableSchema(s.roDB(), id)
		if serr != nil || !s.nodeRoleAlive(s.roDB(), schema.ID, cur.ID).CanRead() {
			httpError(w, http.StatusNotFound, "表格不存在")
			return
		}
		_, hasDerived := extractDistinctLinkTargets(schema.Fields, id)
		if !hasDerived {
			var viewFilter *viewFilterSpec
			var viewSorts []sortRuleSpec
			viewValid := true
			if in.ViewID != "" {
				var foundView *View
				for i := range schema.Views {
					if schema.Views[i].ID == in.ViewID {
						foundView = &schema.Views[i]
						break
					}
				}
				if foundView == nil {
					httpError(w, http.StatusBadRequest, "视图不存在")
					return
				}
				var vcfg fullViewConfig
				_ = json.Unmarshal(foundView.Config, &vcfg)
				viewFilter = vcfg.Filter
				if foundView.Type == "grid" || foundView.Type == "gantt" {
					viewSorts = append(viewSorts, vcfg.Groups...)
				}
				viewSorts = append(viewSorts, vcfg.Sorts...)
			}
			_ = viewValid
			fieldsByID := make(map[string]Field, len(schema.Fields))
			for _, f := range schema.Fields {
				fieldsByID[f.ID] = f
			}
			vc, vArgs, vOK := buildSQLiteFilterPushdown(fieldsByID, viewFilter)
			cc, cArgs, cOK := buildSQLiteFilterPushdown(fieldsByID, in.Filter)
			sorts := viewSorts
			if len(in.Sorts) > 0 {
				sorts = in.Sorts
			}
			orderBy, sOK := buildSQLiteSortPushdown(schema.Fields, sorts)
			if vOK && cOK && sOK {
				whereSQL := `WHERE table_node_id = ?`
				qArgs := make([]any, 0, 1+len(vArgs)+len(cArgs)+2)
				qArgs = append(qArgs, id)
				if vc != "" {
					whereSQL += ` AND ` + vc
					qArgs = append(qArgs, vArgs...)
				}
				if cc != "" {
					whereSQL += ` AND ` + cc
					qArgs = append(qArgs, cArgs...)
				}
				var total int
				if err := s.roDB().QueryRow(`SELECT COUNT(*) FROM bt_records `+whereSQL, qArgs...).Scan(&total); err == nil {
					pageRecs := []Record{}
					pageComputed := map[string]map[string]any{}
					if offset < total {
						pArgs := append(slices.Clone(qArgs), limit, offset)
						rows, qerr := s.roDB().Query(`SELECT id, COALESCE(doc_id, ''), seq, data, sort, created_at, updated_at FROM bt_records `+whereSQL+` ORDER BY `+orderBy+` LIMIT ? OFFSET ?`, pArgs...)
						if qerr == nil {
							pageRecs = make([]Record, 0, min(limit, total-offset))
							for rows.Next() {
								var rec Record
								var data string
								if rows.Scan(&rec.ID, &rec.DocID, &rec.Seq, &data, &rec.Sort, &rec.CreatedAt, &rec.UpdatedAt) == nil {
									rec.Data = json.RawMessage(data)
									pageRecs = append(pageRecs, rec)
									pageComputed[rec.ID] = map[string]any{}
								}
							}
							rows.Close()
							writeJSON(w, http.StatusOK, map[string]any{
								"total":    total,
								"records":  pageRecs,
								"computed": pageComputed,
							})
							return
						}
					} else {
						writeJSON(w, http.StatusOK, map[string]any{
							"total":    total,
							"records":  pageRecs,
							"computed": pageComputed,
						})
						return
					}
				}
			}
		}
	}

	// Fast-Path 2 (rev-keyed in-memory Columnar & Derived Table Snapshot)
	dt, err := s.loadDerivedTableCached(s.roDB(), id, cur.ID)
	if err != nil {
		httpError(w, http.StatusNotFound, "表格不存在")
		return
	}
	t := dt.raw

	var viewMatcher func(*evalRecord) bool
	var viewSortRules []sortRuleSpec
	if in.ViewID != "" {
		var foundView *View
		for i := range t.Views {
			if t.Views[i].ID == in.ViewID {
				foundView = &t.Views[i]
				break
			}
		}
		if foundView == nil {
			httpError(w, http.StatusBadRequest, "视图不存在")
			return
		}
		var vcfg fullViewConfig
		_ = json.Unmarshal(foundView.Config, &vcfg)
		vm, verr := dt.buildFilterMatcher(vcfg.Filter, false)
		if verr == nil {
			viewMatcher = vm
		}
		if foundView.Type == "grid" || foundView.Type == "gantt" {
			viewSortRules = append(viewSortRules, vcfg.Groups...)
		}
		viewSortRules = append(viewSortRules, vcfg.Sorts...)
	}

	var customMatcher func(*evalRecord) bool
	if in.Filter != nil {
		cm, cerr := dt.buildFilterMatcher(in.Filter, false)
		if cerr != nil {
			httpError(w, http.StatusBadRequest, cerr.Error())
			return
		}
		customMatcher = cm
	}

	var whereFn fastNodeFn
	if strings.TrimSpace(in.WhereExpr) != "" {
		fn, _, _, werr := compileFastEvalExpr(dt.ctx.fields, in.WhereExpr, nil)
		if werr != nil {
			httpError(w, http.StatusBadRequest, "过滤公式错误："+werr.Error())
			return
		}
		whereFn = fn
	}

	sc := newBatchEvalScratch()
	var matched []*evalRecord
	for _, er := range dt.ctx.records {
		if viewMatcher != nil && !viewMatcher(er) {
			continue
		}
		if customMatcher != nil && !customMatcher(er) {
			continue
		}
		if whereFn != nil && !evalTruthy(whereFn(er, &sc)) {
			continue
		}
		matched = append(matched, er)
	}

	sorts := viewSortRules
	if len(in.Sorts) > 0 {
		sorts = in.Sorts
	}
	matched = dt.sortRecords(matched, sorts)

	total := len(matched)
	pageRecs := []Record{}
	pageComputed := map[string]map[string]any{}
	if offset < total {
		end := min(total, offset+limit)
		pageRecs = make([]Record, 0, end-offset)
		for _, er := range matched[offset:end] {
			pageRecs = append(pageRecs, er.rec)
			pageComputed[er.rec.ID] = dt.computedForRecord(er)
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"total":    total,
		"records":  pageRecs,
		"computed": pageComputed,
	})
}
