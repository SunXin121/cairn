package server

import (
	"database/sql"
	"encoding/json"
	"hash/fnv"
	"math"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
)

// ---------- Compact Columnar Storage for Bitable Records ----------

type colStorageKind uint8

const (
	colStorageStr colStorageKind = iota
	colStorageFloat
	colStorageBool
	colStorageDate
	colStorageStrList
	colStorageAny
)

func storageKindForFieldType(typ string) colStorageKind {
	switch typ {
	case "number", "rating", "progress":
		return colStorageFloat
	case "checkbox":
		return colStorageBool
	case "date":
		return colStorageDate
	case "link", "multiselect":
		return colStorageStrList
	case "attachment":
		return colStorageAny
	default:
		return colStorageStr
	}
}

type typedColumn struct {
	kind colStorageKind

	// Bitsets (1 bit per row): (numRows + 63) / 64 words
	validBits []uint64
	flagBits  []uint64 // colStorageBool: true/false; colStorageDate: isDay (!hasTime)

	floats []float64 // colStorageFloat
	ints   []int64   // colStorageDate (UnixMilli)

	// Dictionary-encoded strings (0 = empty/missing; idx > 0 -> dict[idx-1])
	strIdx  []uint32
	dict    []string
	dictMap map[string]uint32

	// CSR flat string lists for link & multiselect (offsets has len = numRows + 1)
	listOffsets []uint32
	listItems   []uint32

	// Sparse fallback for attachments or non-conforming JSON types in arbitrary tests
	sparse map[int]any
}

type tableColumnStore struct {
	numRows    int
	cols       []typedColumn
	colByField map[string]int
}

type derivedColBuf struct {
	vals []any
	bits []uint64
}

func newDerivedColBuf(numRows int) *derivedColBuf {
	if numRows <= 0 {
		return &derivedColBuf{}
	}
	return &derivedColBuf{
		vals: make([]any, numRows),
		bits: make([]uint64, (numRows+63)>>6),
	}
}

func (d *derivedColBuf) set(row int, v any) {
	if d == nil || row < 0 || row >= len(d.vals) {
		return
	}
	d.vals[row] = v
	setBit(d.bits, row)
}

func (d *derivedColBuf) get(row int) (any, bool) {
	if d == nil || row < 0 || row >= len(d.vals) || !hasBit(d.bits, row) {
		return nil, false
	}
	return d.vals[row], true
}

func setBit(words []uint64, row int) {
	words[row>>6] |= uint64(1) << (uint(row) & 63)
}

func clearBit(words []uint64, row int) {
	words[row>>6] &^= uint64(1) << (uint(row) & 63)
}

func hasBit(words []uint64, row int) bool {
	idx := row >> 6
	if idx >= len(words) {
		return false
	}
	return (words[idx] & (uint64(1) << (uint(row) & 63))) != 0
}

func newTableColumnStore(fields []Field, numRows int) *tableColumnStore {
	st := &tableColumnStore{
		numRows:    numRows,
		cols:       make([]typedColumn, len(fields)),
		colByField: make(map[string]int, len(fields)),
	}
	words := (numRows + 63) >> 6
	for i, f := range fields {
		st.colByField[f.ID] = i
		if isComputedFieldType(f.Type) {
			st.cols[i] = typedColumn{kind: colStorageAny}
			continue
		}
		k := storageKindForFieldType(f.Type)
		c := typedColumn{kind: k}
		switch k {
		case colStorageFloat:
			if numRows > 0 {
				c.floats = make([]float64, numRows)
				c.validBits = make([]uint64, words)
			}
		case colStorageBool:
			if numRows > 0 {
				c.validBits = make([]uint64, words)
				c.flagBits = make([]uint64, words)
			}
		case colStorageDate:
			if numRows > 0 {
				c.ints = make([]int64, numRows)
				c.validBits = make([]uint64, words)
				c.flagBits = make([]uint64, words)
				c.strIdx = make([]uint32, numRows)
				c.dictMap = make(map[string]uint32, 32)
			}
		case colStorageStr:
			if numRows > 0 {
				c.strIdx = make([]uint32, numRows)
				c.dictMap = make(map[string]uint32, 64)
			}
		case colStorageStrList:
			c.listOffsets = make([]uint32, numRows+1)
			if numRows > 0 {
				c.dictMap = make(map[string]uint32, 32)
			}
		}
		st.cols[i] = c
	}
	return st
}

func (c *typedColumn) intern(s string) uint32 {
	if s == "" {
		return 0
	}
	if idx, ok := c.dictMap[s]; ok {
		return idx
	}
	// Detach string from large rawArena slice so dictionary holds compact strings
	cp := strings.Clone(s)
	c.dict = append(c.dict, cp)
	idx := uint32(len(c.dict))
	if c.dictMap == nil {
		c.dictMap = make(map[string]uint32, 16)
	}
	c.dictMap[cp] = idx
	return idx
}

func (c *typedColumn) setFallback(row int, val any) {
	if c.sparse == nil {
		c.sparse = make(map[int]any, 4)
	}
	c.sparse[row] = val
}

func (c *typedColumn) getValue(row int) any {
	if c.sparse != nil {
		if v, ok := c.sparse[row]; ok {
			return v
		}
	}
	switch c.kind {
	case colStorageFloat:
		if hasBit(c.validBits, row) {
			return c.floats[row]
		}
		return nil
	case colStorageBool:
		if hasBit(c.validBits, row) {
			return hasBit(c.flagBits, row)
		}
		return nil
	case colStorageDate:
		if row < len(c.strIdx) {
			if idx := c.strIdx[row]; idx > 0 {
				return c.dict[idx-1]
			}
		}
		return nil
	case colStorageStr:
		if row < len(c.strIdx) {
			if idx := c.strIdx[row]; idx > 0 {
				return c.dict[idx-1]
			}
		}
		return nil
	case colStorageStrList:
		if row+1 < len(c.listOffsets) {
			start, end := c.listOffsets[row], c.listOffsets[row+1]
			if end == start {
				return nil
			}
			out := make([]string, end-start)
			for i := start; i < end; i++ {
				idx := c.listItems[i]
				if idx > 0 {
					out[i-start] = c.dict[idx-1]
				}
			}
			return out
		}
		return nil
	default:
		return nil
	}
}

func (c *typedColumn) getEvalDate(row int) (evalDate, bool) {
	if c.kind == colStorageDate && hasBit(c.validBits, row) {
		return evalDate{t: c.ints[row], day: hasBit(c.flagBits, row)}, true
	}
	if v := c.getValue(row); v != nil {
		if s, ok := v.(string); ok && s != "" {
			return dateFromString(s)
		}
	}
	return evalDate{}, false
}

func (c *typedColumn) forEachListStr(row int, fn func(s string)) bool {
	if c.sparse != nil {
		if v, ok := c.sparse[row]; ok {
			for _, s := range toStringListAny(v) {
				fn(s)
			}
			return true
		}
	}
	if c.kind == colStorageStrList && row+1 < len(c.listOffsets) {
		start, end := c.listOffsets[row], c.listOffsets[row+1]
		for i := start; i < end; i++ {
			if idx := c.listItems[i]; idx > 0 {
				fn(c.dict[idx-1])
			}
		}
		return true
	}
	return false
}

func (c *typedColumn) listLen(row int) int {
	if c.sparse != nil {
		if v, ok := c.sparse[row]; ok {
			return len(toStringListAny(v))
		}
	}
	if c.kind == colStorageStrList && row+1 < len(c.listOffsets) {
		return int(c.listOffsets[row+1] - c.listOffsets[row])
	}
	return 0
}

// seal drops ingestion-only dictMaps to minimize retained live heap and zero GC pointer maps.
func (st *tableColumnStore) seal() int64 {
	var bytes int64 = 128
	for i := range st.cols {
		c := &st.cols[i]
		c.dictMap = nil
		bytes += int64(len(c.validBits)*8 + len(c.flagBits)*8 + len(c.floats)*8 + len(c.ints)*8 +
			len(c.strIdx)*4 + len(c.listOffsets)*4 + len(c.listItems)*4 + len(c.dict)*24 + len(c.sparse)*48)
	}
	return bytes
}

// ---------- Fast Zero-Map JSON Object Row Scanner ----------

func skipJSONWS(b []byte, pos int) int {
	for pos < len(b) {
		switch b[pos] {
		case ' ', '\t', '\r', '\n':
			pos++
		default:
			return pos
		}
	}
	return pos
}

// scanJSONStringRaw scans a JSON string starting at opening '"' (b[pos] == '"').
// If no backslash escape occurs, returns (string(b[start:end]), nextPos, true) without allocating!
func scanJSONStringRaw(b []byte, pos int) (val string, next int, ok bool) {
	if pos >= len(b) || b[pos] != '"' {
		return "", pos, false
	}
	start := pos + 1
	hasEsc := false
	i := start
	for i < len(b) {
		ch := b[i]
		if ch == '"' {
			if !hasEsc {
				return string(b[start:i]), i + 1, true
			}
			var decoded string
			if err := json.Unmarshal(b[pos:i+1], &decoded); err != nil {
				return "", i + 1, false
			}
			return decoded, i + 1, true
		}
		if ch == '\\' {
			hasEsc = true
			i += 2
			continue
		}
		i++
	}
	return "", len(b), false
}

// skipRawJSONValue advances past one arbitrary JSON value starting at pos and returns its end index.
func skipRawJSONValue(b []byte, pos int) (int, bool) {
	pos = skipJSONWS(b, pos)
	if pos >= len(b) {
		return pos, false
	}
	switch b[pos] {
	case '"':
		_, next, ok := scanJSONStringRaw(b, pos)
		return next, ok
	case '{', '[':
		depth := 1
		i := pos + 1
		for i < len(b) && depth > 0 {
			switch b[i] {
			case '"':
				_, next, ok := scanJSONStringRaw(b, i)
				if !ok {
					return len(b), false
				}
				i = next
				continue
			case '{', '[':
				depth++
			case '}', ']':
				depth--
			}
			i++
		}
		return i, depth == 0
	default:
		i := pos
		for i < len(b) {
			switch b[i] {
			case ',', '}', ']', ' ', '\t', '\r', '\n':
				return i, i > pos
			}
			i++
		}
		return i, i > pos
	}
}

func (st *tableColumnStore) ingestRow(row int, raw []byte) {
	defer func() {
		// Advance CSR listOffsets for all colStorageStrList columns on this row
		for i := range st.cols {
			if st.cols[i].kind == colStorageStrList {
				st.cols[i].listOffsets[row+1] = uint32(len(st.cols[i].listItems))
			}
		}
	}()

	pos := skipJSONWS(raw, 0)
	if pos >= len(raw) || raw[pos] != '{' {
		return
	}
	pos = skipJSONWS(raw, pos+1)
	if pos < len(raw) && raw[pos] == '}' {
		return
	}

	for pos < len(raw) {
		pos = skipJSONWS(raw, pos)
		key, nextPos, ok := scanJSONStringRaw(raw, pos)
		if !ok {
			return
		}
		pos = skipJSONWS(raw, nextPos)
		if pos >= len(raw) || raw[pos] != ':' {
			return
		}
		pos = skipJSONWS(raw, pos+1)
		if pos >= len(raw) {
			return
		}

		colIdx, known := st.colByField[key]
		if !known {
			endVal, ok := skipRawJSONValue(raw, pos)
			if !ok {
				return
			}
			pos = endVal
		} else {
			endVal, ok := st.ingestCellValue(colIdx, row, raw, pos)
			if !ok {
				return
			}
			pos = endVal
		}

		pos = skipJSONWS(raw, pos)
		if pos >= len(raw) {
			return
		}
		if raw[pos] == ',' {
			pos++
			continue
		}
		if raw[pos] == '}' {
			return
		}
		return
	}
}

func (st *tableColumnStore) ingestCellValue(colIdx, row int, raw []byte, pos int) (int, bool) {
	c := &st.cols[colIdx]
	ch := raw[pos]

	// Handle JSON null uniformly across all column types
	if ch == 'n' && pos+4 <= len(raw) && string(raw[pos:pos+4]) == "null" {
		if c.kind == colStorageStrList {
			c.listItems = c.listItems[:c.listOffsets[row]]
		}
		return pos + 4, true
	}

	switch c.kind {
	case colStorageFloat:
		if (ch >= '0' && ch <= '9') || ch == '-' {
			endVal, ok := skipRawJSONValue(raw, pos)
			if !ok {
				return endVal, false
			}
			if f, err := strconv.ParseFloat(string(raw[pos:endVal]), 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
				c.floats[row] = f
				setBit(c.validBits, row)
				return endVal, true
			}
		}
		endVal, ok := skipRawJSONValue(raw, pos)
		if ok {
			var anyV any
			if json.Unmarshal(raw[pos:endVal], &anyV) == nil && anyV != nil {
				c.setFallback(row, anyV)
			}
		}
		return endVal, ok

	case colStorageBool:
		if ch == 't' && pos+4 <= len(raw) && string(raw[pos:pos+4]) == "true" {
			setBit(c.validBits, row)
			setBit(c.flagBits, row)
			return pos + 4, true
		}
		if ch == 'f' && pos+5 <= len(raw) && string(raw[pos:pos+5]) == "false" {
			setBit(c.validBits, row)
			clearBit(c.flagBits, row)
			return pos + 5, true
		}
		endVal, ok := skipRawJSONValue(raw, pos)
		if ok {
			var anyV any
			if json.Unmarshal(raw[pos:endVal], &anyV) == nil && anyV != nil {
				c.setFallback(row, anyV)
			}
		}
		return endVal, ok

	case colStorageDate:
		if ch == '"' {
			s, nextPos, ok := scanJSONStringRaw(raw, pos)
			if !ok {
				return nextPos, false
			}
			if s != "" {
				c.strIdx[row] = c.intern(s)
				if tm, hasTime, dok := parseBitableDateRaw(s); dok {
					c.ints[row] = tm.UnixMilli()
					setBit(c.validBits, row)
					if !hasTime {
						setBit(c.flagBits, row)
					} else {
						clearBit(c.flagBits, row)
					}
				}
			}
			return nextPos, true
		}
		endVal, ok := skipRawJSONValue(raw, pos)
		if ok {
			var anyV any
			if json.Unmarshal(raw[pos:endVal], &anyV) == nil && anyV != nil {
				c.setFallback(row, anyV)
			}
		}
		return endVal, ok

	case colStorageStr:
		if ch == '"' {
			s, nextPos, ok := scanJSONStringRaw(raw, pos)
			if !ok {
				return nextPos, false
			}
			if s != "" {
				c.strIdx[row] = c.intern(s)
			}
			return nextPos, true
		}
		endVal, ok := skipRawJSONValue(raw, pos)
		if ok {
			var anyV any
			if json.Unmarshal(raw[pos:endVal], &anyV) == nil && anyV != nil {
				c.setFallback(row, anyV)
			}
		}
		return endVal, ok

	case colStorageStrList:
		// Reset in case duplicate key existed earlier in the same JSON object
		c.listItems = c.listItems[:c.listOffsets[row]]
		if ch == '[' {
			p := skipJSONWS(raw, pos+1)
			if p < len(raw) && raw[p] == ']' {
				return p + 1, true
			}
			allStrings := true
			for p < len(raw) {
				p = skipJSONWS(raw, p)
				if p < len(raw) && raw[p] == '"' {
					s, nextP, ok := scanJSONStringRaw(raw, p)
					if !ok {
						return nextP, false
					}
					if idx := c.intern(s); idx > 0 {
						c.listItems = append(c.listItems, idx)
					}
					p = skipJSONWS(raw, nextP)
					if p < len(raw) && raw[p] == ',' {
						p++
						continue
					}
					if p < len(raw) && raw[p] == ']' {
						return p + 1, true
					}
				}
				allStrings = false
				break
			}
			if !allStrings {
				c.listItems = c.listItems[:c.listOffsets[row]]
			}
		}
		endVal, ok := skipRawJSONValue(raw, pos)
		if ok {
			var anyV any
			if json.Unmarshal(raw[pos:endVal], &anyV) == nil && anyV != nil {
				if arr, isArr := anyV.([]any); isArr && len(arr) == 0 {
					return endVal, true
				}
				c.setFallback(row, anyV)
			}
		}
		return endVal, ok

	default: // colStorageAny (e.g. attachment)
		endVal, ok := skipRawJSONValue(raw, pos)
		if ok {
			// Fast skip empty array []
			trimmed := strings.TrimSpace(string(raw[pos:endVal]))
			if trimmed == "[]" || trimmed == `""` {
				return endVal, true
			}
			var anyV any
			if json.Unmarshal(raw[pos:endVal], &anyV) == nil && anyV != nil {
				c.setFallback(row, anyV)
			}
		}
		return endVal, ok
	}
}

// ---------- Sharded Package-Level rev-Keyed Table Snapshot & Derived Cache ----------

const (
	bitableCacheShardCount   = 16
	maxBaseEntriesPerShard   = 8
	maxBaseBytesPerShard     = 16 << 20 // 16 MB/shard (256 MB total ceiling)
	maxDerivedPerShard       = 8
	maxParsedFormulaCacheCap = 2048
)

type baseCacheKey struct {
	dbPtr   uintptr
	tableID string
}

type cachedBaseTable struct {
	key         baseCacheKey
	rev         int64
	table       *TableData // immutable schema, views, and arena-backed Records
	store       *tableColumnStore
	linkTargets []string // sorted distinct target table IDs from link fields
	hasDerived  bool
	approxBytes int64
	lastAccess  uint64
}

type derivedCacheKey struct {
	dbPtr     uintptr
	tableID   string
	rev       int64
	linkedSig string
	dayStamp  int64
}

type cachedDerivedEntry struct {
	key        derivedCacheKey
	dt         *derivedTable
	lastAccess uint64
}

type bitableCacheShard struct {
	mu      sync.RWMutex
	clock   uint64
	base    map[baseCacheKey]*cachedBaseTable
	baseB   int64
	derived map[derivedCacheKey]*cachedDerivedEntry
}

var bitableCacheShards [bitableCacheShardCount]bitableCacheShard

func init() {
	for i := range bitableCacheShards {
		bitableCacheShards[i].base = make(map[baseCacheKey]*cachedBaseTable)
		bitableCacheShards[i].derived = make(map[derivedCacheKey]*cachedDerivedEntry)
	}
}

func cacheShardForTable(tableID string) *bitableCacheShard {
	h := fnv.New32a()
	_, _ = h.Write([]byte(tableID))
	return &bitableCacheShards[h.Sum32()&(bitableCacheShardCount-1)]
}

func dbPointerKey(q querier) uintptr {
	if q == nil {
		return 0
	}
	if db, ok := q.(*sql.DB); ok && db != nil {
		return reflect.ValueOf(db).Pointer()
	}
	return 0
}

func invalidateTableCache(q querier, tableIDs ...string) {
	dbPtr := dbPointerKey(q)
	for _, id := range tableIDs {
		if id == "" {
			continue
		}
		sh := cacheShardForTable(id)
		sh.mu.Lock()
		if dbPtr != 0 {
			k := baseCacheKey{dbPtr: dbPtr, tableID: id}
			if old, ok := sh.base[k]; ok {
				sh.baseB -= old.approxBytes
				delete(sh.base, k)
			}
			for dk := range sh.derived {
				if dk.dbPtr == dbPtr && dk.tableID == id {
					delete(sh.derived, dk)
				}
			}
		} else {
			for bk, old := range sh.base {
				if bk.tableID == id {
					sh.baseB -= old.approxBytes
					delete(sh.base, bk)
				}
			}
			for dk := range sh.derived {
				if dk.tableID == id {
					delete(sh.derived, dk)
				}
			}
		}
		sh.mu.Unlock()
	}
}

func (sh *bitableCacheShard) getBase(k baseCacheKey, rev int64) *cachedBaseTable {
	sh.mu.Lock()
	defer sh.mu.Unlock()
	if e, ok := sh.base[k]; ok && e.rev == rev {
		sh.clock++
		e.lastAccess = sh.clock
		return e
	}
	return nil
}

func (sh *bitableCacheShard) putBase(e *cachedBaseTable) {
	sh.mu.Lock()
	defer sh.mu.Unlock()
	if old, ok := sh.base[e.key]; ok {
		sh.baseB -= old.approxBytes
		delete(sh.base, e.key)
	}
	for len(sh.base) >= maxBaseEntriesPerShard || (len(sh.base) > 0 && sh.baseB+e.approxBytes > maxBaseBytesPerShard) {
		var victimKey baseCacheKey
		var victimTick uint64 = ^uint64(0)
		found := false
		for k, v := range sh.base {
			if !found || v.lastAccess < victimTick {
				victimKey = k
				victimTick = v.lastAccess
				found = true
			}
		}
		if !found {
			break
		}
		sh.baseB -= sh.base[victimKey].approxBytes
		delete(sh.base, victimKey)
	}
	sh.clock++
	e.lastAccess = sh.clock
	sh.base[e.key] = e
	sh.baseB += e.approxBytes
}

func (sh *bitableCacheShard) getDerived(k derivedCacheKey) *derivedTable {
	sh.mu.Lock()
	defer sh.mu.Unlock()
	if e, ok := sh.derived[k]; ok {
		sh.clock++
		e.lastAccess = sh.clock
		return e.dt
	}
	return nil
}

func (sh *bitableCacheShard) putDerived(k derivedCacheKey, dt *derivedTable) {
	sh.mu.Lock()
	defer sh.mu.Unlock()
	if _, ok := sh.derived[k]; !ok && len(sh.derived) >= maxDerivedPerShard {
		var victimKey derivedCacheKey
		var victimTick uint64 = ^uint64(0)
		found := false
		for dk, v := range sh.derived {
			if !found || v.lastAccess < victimTick {
				victimKey = dk
				victimTick = v.lastAccess
				found = true
			}
		}
		if found {
			delete(sh.derived, victimKey)
		}
	}
	sh.clock++
	sh.derived[k] = &cachedDerivedEntry{key: k, dt: dt, lastAccess: sh.clock}
}

func extractDistinctLinkTargets(fields []Field, selfID string) ([]string, bool) {
	var targets []string
	hasDerived := false
	for _, f := range fields {
		if isDerivedFieldType(f.Type) {
			hasDerived = true
		}
		if f.Type == "link" {
			tid := parseOpts(f.Options).Table
			if tid != "" && tid != selfID && !slices.Contains(targets, tid) {
				targets = append(targets, tid)
			}
		}
	}
	slices.Sort(targets)
	return targets, hasDerived
}

func cloneCachedTableData(base *cachedBaseTable, freshNode *Node) *TableData {
	n := base.table.Node
	if freshNode != nil {
		n = *freshNode
	}
	return &TableData{
		Node:    n,
		Rev:     base.rev,
		Fields:  slices.Clone(base.table.Fields),
		Views:   slices.Clone(base.table.Views),
		Records: slices.Clone(base.table.Records),
	}
}

// loadColumnarBaseTable validates nodes.rev via a single PK lookup and either returns the
// cached columnar snapshot in O(1) or loads & columnizes bt_records into a single arena.
func (s *Server) loadColumnarBaseTable(q querier, id string) (*cachedBaseTable, *Node, error) {
	var n Node
	var rev int64
	if err := q.QueryRow(`SELECT id, repo_id, parent_id, type, title, icon, COALESCE(default_template_id, ''), sort, rev, created_at, updated_at
FROM nodes WHERE id = ? AND deleted_at IS NULL`, id).
		Scan(&n.ID, &n.RepoID, &n.ParentID, &n.Type, &n.Title, &n.Icon, &n.DefaultTemplateID, &n.Sort, &rev, &n.CreatedAt, &n.UpdatedAt); err != nil {
		return nil, nil, err
	}
	if n.Type != "table" {
		return nil, nil, sql.ErrNoRows
	}

	dbPtr := dbPointerKey(q)
	sh := cacheShardForTable(id)
	key := baseCacheKey{dbPtr: dbPtr, tableID: id}
	if dbPtr != 0 {
		if hit := sh.getBase(key, rev); hit != nil {
			return hit, &n, nil
		}
	}

	// Cache miss: load fields, views, and stream bt_records into contiguous arena + columnar store
	t := &TableData{Node: n, Rev: rev, Fields: []Field{}, Views: []View{}, Records: []Record{}}
	fRows, err := q.Query(`SELECT id, name, type, options, sort FROM bt_fields WHERE table_node_id = ? ORDER BY sort, rowid`, id)
	if err != nil {
		return nil, nil, err
	}
	for fRows.Next() {
		var f Field
		var opts string
		if err := fRows.Scan(&f.ID, &f.Name, &f.Type, &opts, &f.Sort); err != nil {
			fRows.Close()
			return nil, nil, err
		}
		f.Options = json.RawMessage(opts)
		t.Fields = append(t.Fields, f)
	}
	fRows.Close()
	if err := fRows.Err(); err != nil {
		return nil, nil, err
	}

	vRows, err := q.Query(`SELECT id, name, type, config, sort FROM bt_views WHERE table_node_id = ? ORDER BY sort, rowid`, id)
	if err != nil {
		return nil, nil, err
	}
	for vRows.Next() {
		var v View
		var cfg string
		if err := vRows.Scan(&v.ID, &v.Name, &v.Type, &cfg, &v.Sort); err != nil {
			vRows.Close()
			return nil, nil, err
		}
		v.Config = json.RawMessage(cfg)
		t.Views = append(t.Views, v)
	}
	vRows.Close()
	if err := vRows.Err(); err != nil {
		return nil, nil, err
	}

	var count int
	_ = q.QueryRow(`SELECT COUNT(*) FROM bt_records WHERE table_node_id = ?`, id).Scan(&count)

	rRows, err := q.Query(`SELECT id, COALESCE(doc_id, ''), seq, data, sort, created_at, updated_at FROM bt_records WHERE table_node_id = ? ORDER BY sort, seq`, id)
	if err != nil {
		return nil, nil, err
	}
	defer rRows.Close()

	t.Records = make([]Record, 0, max(0, count))
	// Single contiguous byte arena for raw JSON payloads to eliminate N separate []byte heap objects
	arena := make([]byte, 0, max(256, count*128))
	type sliceSpan struct{ off, end int }
	spans := make([]sliceSpan, 0, max(0, count))

	for rRows.Next() {
		var r Record
		var data []byte
		if err := rRows.Scan(&r.ID, &r.DocID, &r.Seq, &data, &r.Sort, &r.CreatedAt, &r.UpdatedAt); err != nil {
			return nil, nil, err
		}
		off := len(arena)
		arena = append(arena, data...)
		spans = append(spans, sliceSpan{off: off, end: len(arena)})
		t.Records = append(t.Records, r)
	}
	if err := rRows.Err(); err != nil {
		return nil, nil, err
	}

	store := newTableColumnStore(t.Fields, len(t.Records))
	for i := range t.Records {
		sp := spans[i]
		rawSlice := arena[sp.off:sp.end:sp.end]
		t.Records[i].Data = json.RawMessage(rawSlice)
		store.ingestRow(i, rawSlice)
	}
	colBytes := store.seal()
	linkTargets, hasDerived := extractDistinctLinkTargets(t.Fields, id)

	entry := &cachedBaseTable{
		key:         key,
		rev:         rev,
		table:       t,
		store:       store,
		linkTargets: linkTargets,
		hasDerived:  hasDerived,
		approxBytes: colBytes + int64(len(arena)) + int64(len(t.Records)*96),
	}
	if dbPtr != 0 {
		sh.putBase(entry)
	}
	return entry, &n, nil
}

// loadDerivedTableCached resolves the root table + reachable readable linked tables using rev-keyed
// columnar snapshots, returning an already-derived *derivedTable in O(1) on cache hit.
func (s *Server) loadDerivedTableCached(q querier, tableID, userID string) (*derivedTable, error) {
	rootBase, freshNode, err := s.loadColumnarBaseTable(q, tableID)
	if err != nil {
		return nil, err
	}
	if userID != "" && !s.nodeRoleAlive(q, rootBase.table.ID, userID).CanRead() {
		return nil, sql.ErrNoRows
	}

	// BFS across reachable link targets using cached base tables (no bt_records queries on hit!)
	linkedBases := map[string]*cachedBaseTable{}
	if len(rootBase.linkTargets) > 0 {
		queue := slices.Clone(rootBase.linkTargets)
		for len(queue) > 0 && len(linkedBases) < maxLinkedTables {
			tid := queue[0]
			queue = queue[1:]
			if tid == "" || tid == tableID || linkedBases[tid] != nil {
				continue
			}
			lb, _, lerr := s.loadColumnarBaseTable(q, tid)
			if lerr != nil {
				continue
			}
			if userID != "" && !s.nodeRoleAlive(q, lb.table.ID, userID).CanRead() {
				continue
			}
			linkedBases[tid] = lb
			for _, sub := range lb.linkTargets {
				if sub != tableID && linkedBases[sub] == nil {
					queue = append(queue, sub)
				}
			}
		}
	}

	var linkedSig string
	if len(linkedBases) > 0 {
		ids := make([]string, 0, len(linkedBases))
		for id := range linkedBases {
			ids = append(ids, id)
		}
		slices.Sort(ids)
		var sb strings.Builder
		for i, id := range ids {
			if i > 0 {
				sb.WriteByte(';')
			}
			sb.WriteString(id)
			sb.WriteByte(':')
			sb.WriteString(strconv.FormatInt(linkedBases[id].rev, 10))
		}
		linkedSig = sb.String()
	}

	dbPtr := dbPointerKey(q)
	dayStamp := evalDayStart(now())
	sh := cacheShardForTable(tableID)
	dKey := derivedCacheKey{
		dbPtr:     dbPtr,
		tableID:   tableID,
		rev:       rootBase.rev,
		linkedSig: linkedSig,
		dayStamp:  dayStamp,
	}
	if dbPtr != 0 {
		if hit := sh.getDerived(dKey); hit != nil {
			if freshNode != nil && hit.raw != nil && hit.raw.Title != freshNode.Title {
				cpRaw := *hit.raw
				cpRaw.Node = *freshNode
				cpDT := *hit
				cpDT.raw = &cpRaw
				return &cpDT, nil
			}
			return hit, nil
		}
	}

	dt := deriveColumnarTables(rootBase, freshNode, linkedBases)
	if dbPtr != 0 && !dt.hasVolatileNow {
		sh.putDerived(dKey, dt)
	}
	return dt, nil
}

// ---------- SQLite Query Pushdown for Cold Non-Derived Paginated Reads ----------

func isSafeBTFieldID(id string) bool {
	return reBTID.MatchString(id)
}

// buildSQLiteFilterPushdown attempts to translate a non-strict view/custom filter into exact
// SQLite WHERE predicates when the table has no derived columns. Returns ok=false for any
// predicate whose semantics require in-memory natural/formula evaluation.
func buildSQLiteFilterPushdown(fieldsByID map[string]Field, filter *viewFilterSpec) (clause string, args []any, ok bool) {
	if filter == nil || len(filter.Conds) == 0 {
		return "", nil, true
	}
	if filter.Conj != "" && filter.Conj != "and" && filter.Conj != "or" {
		return "", nil, false
	}
	var parts []string
	for _, c := range filter.Conds {
		if c.Op == "expr" {
			return "", nil, false
		}
		f, exists := fieldsByID[c.Field]
		if !exists {
			// Non-strict mode skips unknown/deleted fields
			continue
		}
		if isDerivedFieldType(f.Type) || f.Type == "link" || f.Type == "attachment" || f.Type == "multiselect" {
			return "", nil, false
		}
		if !strings.Contains(allowedFilterOpsForType(f.Type), " "+c.Op+" ") {
			continue
		}
		if f.Type != "checkbox" && c.Op != "empty" && c.Op != "not_empty" {
			if c.Value == nil || strings.TrimSpace(shareString(c.Value)) == "" {
				continue
			}
			if a, isArr := c.Value.([]any); isArr && len(a) == 0 {
				continue
			}
		}
		if !isSafeBTFieldID(f.ID) {
			return "", nil, false
		}
		jpath := `$."` + f.ID + `"`

		if c.Op == "empty" || c.Op == "not_empty" {
			switch f.Type {
			case "autonumber":
				if c.Op == "empty" {
					parts = append(parts, "0=1")
				} else {
					parts = append(parts, "1=1")
				}
			case "created_time", "modified_time":
				if c.Op == "empty" {
					parts = append(parts, "0=1")
				} else {
					parts = append(parts, "1=1")
				}
			case "number", "rating", "progress":
				if c.Op == "empty" {
					parts = append(parts, `json_extract(data, ?) IS NULL`)
				} else {
					parts = append(parts, `typeof(json_extract(data, ?)) IN ('integer', 'real')`)
				}
				args = append(args, jpath)
			default:
				if c.Op == "empty" {
					parts = append(parts, `(json_extract(data, ?) IS NULL OR json_extract(data, ?) = '')`)
				} else {
					parts = append(parts, `(json_extract(data, ?) IS NOT NULL AND json_extract(data, ?) != '')`)
				}
				args = append(args, jpath, jpath)
			}
			continue
		}

		switch f.Type {
		case "checkbox":
			want, _ := c.Value.(bool)
			if want {
				parts = append(parts, `json_extract(data, ?) = 1`)
			} else {
				parts = append(parts, `(json_extract(data, ?) IS NULL OR json_extract(data, ?) != 1)`)
				args = append(args, jpath)
			}
			args = append(args, jpath)

		case "select":
			ids, isArr := c.Value.([]any)
			if !isArr {
				ids = []any{c.Value}
			}
			if len(ids) == 0 {
				continue
			}
			ph := strings.TrimRight(strings.Repeat("?,", len(ids)), ",")
			if c.Op == "is_not" {
				parts = append(parts, `(json_extract(data, ?) IS NULL OR CAST(json_extract(data, ?) AS TEXT) NOT IN (`+ph+`))`)
				args = append(args, jpath, jpath)
			} else {
				parts = append(parts, `CAST(json_extract(data, ?) AS TEXT) IN (`+ph+`)`)
				args = append(args, jpath)
			}
			for _, item := range ids {
				args = append(args, shareString(item))
			}

		case "number", "autonumber", "rating", "progress":
			x, err := strconv.ParseFloat(shareString(c.Value), 64)
			if err != nil || math.IsNaN(x) || math.IsInf(x, 0) {
				parts = append(parts, "0=1")
				continue
			}
			if f.Type == "progress" {
				x /= 100.0
			}
			colExpr := `json_extract(data, ?)`
			isCol := false
			if f.Type == "autonumber" {
				colExpr = `CAST(seq AS REAL)`
				isCol = true
			}
			var sqlOp string
			switch c.Op {
			case "is":
				sqlOp = "="
			case "is_not":
				if isCol {
					parts = append(parts, colExpr+` != ?`)
					args = append(args, x)
				} else {
					parts = append(parts, `(typeof(json_extract(data, ?)) NOT IN ('integer', 'real') OR json_extract(data, ?) != ?)`)
					args = append(args, jpath, jpath, x)
				}
				continue
			case "gt":
				sqlOp = ">"
			case "gte":
				sqlOp = ">="
			case "lt":
				sqlOp = "<"
			case "lte":
				sqlOp = "<="
			default:
				return "", nil, false
			}
			if isCol {
				parts = append(parts, colExpr+" "+sqlOp+" ?")
				args = append(args, x)
			} else {
				parts = append(parts, `(typeof(json_extract(data, ?)) IN ('integer', 'real') AND json_extract(data, ?) `+sqlOp+` ?)`)
				args = append(args, jpath, jpath, x)
			}

		default:
			// Text / date filters with case-folding or local timezone date formatting run on columnar cache
			return "", nil, false
		}
	}

	if len(parts) == 0 {
		return "", nil, true
	}
	joiner := " AND "
	if filter.Conj == "or" {
		joiner = " OR "
	}
	return "(" + strings.Join(parts, joiner) + ")", args, true
}

func buildSQLiteSortPushdown(fields []Field, rules []sortRuleSpec) (orderBy string, ok bool) {
	if len(rules) == 0 {
		return "sort ASC, seq ASC", true
	}
	byID := make(map[string]Field, len(fields))
	for _, f := range fields {
		byID[f.ID] = f
	}
	var cols []string
	for _, r := range rules {
		if r.Expr != nil {
			return "", false
		}
		ref := strings.TrimSpace(strings.TrimPrefix(r.Field, "#"))
		f, exists := byID[ref]
		if !exists {
			for _, cand := range fields {
				if strings.TrimSpace(cand.Name) == ref || strings.EqualFold(strings.TrimSpace(cand.Name), ref) {
					f = cand
					exists = true
					break
				}
			}
		}
		if !exists {
			continue
		}
		dir := "ASC"
		if r.Desc {
			dir = "DESC"
		}
		switch f.Type {
		case "autonumber":
			cols = append(cols, "seq "+dir)
		case "created_time":
			cols = append(cols, "created_at "+dir)
		case "modified_time":
			cols = append(cols, "updated_at "+dir)
		default:
			// Other types have empty-last & naturalCompare semantics best served by columnar cache
			return "", false
		}
	}
	cols = append(cols, "sort ASC", "seq ASC")
	return strings.Join(cols, ", "), true
}

// isTableSnapshotWarm checks whether tableID's current rev is already cached in memory without querying bt_records.
func (s *Server) isTableSnapshotWarm(q querier, tableID string) bool {
	dbPtr := dbPointerKey(q)
	if dbPtr == 0 {
		return false
	}
	var rev int64
	if err := q.QueryRow(`SELECT rev FROM nodes WHERE id = ? AND type = 'table' AND deleted_at IS NULL`, tableID).Scan(&rev); err != nil {
		return false
	}
	sh := cacheShardForTable(tableID)
	return sh.getBase(baseCacheKey{dbPtr: dbPtr, tableID: tableID}, rev) != nil
}
