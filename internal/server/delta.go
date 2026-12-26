package server

import (
	"bytes"
	"compress/flate"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
)

// Line-based deltas for HTTP autosave wire compatibility (PUT /api/docs/{id} `in.Delta`),
// plus compact binary varint byte-offset + pooled raw-deflate deltas for document history
// (`doc_versions`), where newer versions reconstruct older versions in O(1) allocations.

const (
	// candidate positions examined per line; repeated lines (blank lines, "```") have many
	deltaMaxCandidates = 16
	// a copy op costs ~12 bytes, so a single short line is cheaper to insert
	deltaMinCopyBytes = 16

	versionFullFlatePrefix  = "VZ1:"
	binaryDeltaRawPrefix    = "BDR1:"
	binaryDeltaFlatePrefix  = "BDZ1:"
	binaryDeltaMinMatchLen  = 12
	binaryDeltaAnchorStride = 16
)

var flateWriterPool = sync.Pool{
	New: func() any {
		w, _ := flate.NewWriter(io.Discard, flate.DefaultCompression)
		return w
	},
}

func deflateBytes(raw []byte) []byte {
	var buf bytes.Buffer
	buf.Grow(min(len(raw), max(64, len(raw)/3)))
	fw := flateWriterPool.Get().(*flate.Writer)
	fw.Reset(&buf)
	_, _ = fw.Write(raw)
	_ = fw.Close()
	flateWriterPool.Put(fw)
	return buf.Bytes()
}

func inflateBytes(comp []byte) ([]byte, error) {
	fr := flate.NewReader(bytes.NewReader(comp))
	defer fr.Close()
	var buf bytes.Buffer
	buf.Grow(len(comp) * 3)
	if _, err := io.Copy(&buf, fr); err != nil {
		return nil, errBadDelta
	}
	return buf.Bytes(), nil
}

// encodeVersionFull compresses full-text version checkpoints using raw deflate + base64
// whenever smaller than raw text, staying 100% valid UTF-8 without NUL bytes in SQLite TEXT.
func encodeVersionFull(md string) string {
	if len(md) < 64 {
		return md
	}
	comp := deflateBytes([]byte(md))
	b64Len := base64.RawStdEncoding.EncodedLen(len(comp))
	if len(versionFullFlatePrefix)+b64Len >= len(md) {
		return md
	}
	out := make([]byte, len(versionFullFlatePrefix)+b64Len)
	copy(out, versionFullFlatePrefix)
	base64.RawStdEncoding.Encode(out[len(versionFullFlatePrefix):], comp)
	return string(out)
}

// decodeVersionFull inflates a stored keyframe (`VZ1:...`) or returns plain text as-is.
func decodeVersionFull(stored string) (string, error) {
	if !strings.HasPrefix(stored, versionFullFlatePrefix) {
		return stored, nil
	}
	rawB64 := stored[len(versionFullFlatePrefix):]
	comp, err := base64.RawStdEncoding.DecodeString(rawB64)
	if err != nil {
		return "", errBadDelta
	}
	plain, err := inflateBytes(comp)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

func countSplitAfterLines(s string) int {
	if s == "" {
		return 0
	}
	n := strings.Count(s, "\n")
	if s[len(s)-1] != '\n' {
		n++
	}
	return n
}

// lines splits s after every "\n"; the last line may lack one.
func lines(s string) []string {
	if s == "" {
		return nil
	}
	out := strings.SplitAfter(s, "\n")
	if out[len(out)-1] == "" {
		out = out[:len(out)-1]
	}
	return out
}

// makeLineDelta is an explicit alias for HTTP client line-delta wire compatibility.
func makeLineDelta(base, target string) string {
	return makeDelta(base, target)
}

// makeDelta returns the JSON line-based delta that turns base into target.
// Common byte prefixes and suffixes snapped to line boundaries are stripped before
// splitting or indexing, avoiding O(N) line-slice/map allocations on localized edits.
func makeDelta(base, target string) string {
	if target == "" {
		return "[]"
	}
	if base == "" {
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		_ = enc.Encode([]any{target})
		return strings.TrimSuffix(buf.String(), "\n")
	}
	if base == target {
		return fmt.Sprintf("[[0,%d]]", countSplitAfterLines(base))
	}

	// 1. Common byte prefix snapped to the last newline boundary.
	minLen := min(len(base), len(target))
	p := 0
	for p < minLen && base[p] == target[p] {
		p++
	}
	pByte := 0
	if nl := strings.LastIndexByte(base[:p], '\n'); nl >= 0 {
		pByte = nl + 1
	}
	prefixLines := strings.Count(base[:pByte], "\n")

	// 2. Common byte suffix on the remaining tail, snapped to a newline boundary in both strings.
	baseRem := base[pByte:]
	targetRem := target[pByte:]
	maxSuf := min(len(baseRem), len(targetRem))
	s := 0
	for s < maxSuf && baseRem[len(baseRem)-1-s] == targetRem[len(targetRem)-1-s] {
		s++
	}
	sByte := 0
	if s > 0 {
		matched := baseRem[len(baseRem)-s:]
		if idx := strings.IndexByte(matched, '\n'); idx >= 0 {
			sByte = s - (idx + 1)
		}
	}
	suffixText := ""
	suffixLines := 0
	if sByte > 0 {
		suffixText = baseRem[len(baseRem)-sByte:]
		suffixLines = countSplitAfterLines(suffixText)
	}

	baseMidStr := baseRem[:len(baseRem)-sByte]
	targetMidStr := targetRem[:len(targetRem)-sByte]

	a, b := lines(baseMidStr), lines(targetMidStr)
	index := make(map[string][]int, len(a))
	for i, l := range a {
		if len(index[l]) < deltaMaxCandidates {
			index[l] = append(index[l], i)
		}
	}

	var ops []any
	var ins strings.Builder
	flush := func() {
		if ins.Len() > 0 {
			ops = append(ops, ins.String())
			ins.Reset()
		}
	}
	addCopy := func(start, n int) {
		if n <= 0 {
			return
		}
		flush()
		if k := len(ops) - 1; k >= 0 {
			if c, ok := ops[k].([2]int); ok && c[0]+c[1] == start {
				ops[k] = [2]int{c[0], c[1] + n}
				return
			}
		}
		ops = append(ops, [2]int{start, n})
	}

	next := -1
	if prefixLines > 0 {
		if pByte >= deltaMinCopyBytes {
			addCopy(0, prefixLines)
			next = 0
		} else {
			ins.WriteString(base[:pByte])
		}
	}

	for i := 0; i < len(b); {
		bestStart, bestLen, bestBytes := -1, 0, 0
		try := func(p int) {
			if p < 0 || p >= len(a) || a[p] != b[i] {
				return
			}
			n, nb := 0, 0
			for p+n < len(a) && i+n < len(b) && a[p+n] == b[i+n] {
				nb += len(a[p+n])
				n++
			}
			if n > bestLen || (n == bestLen && p == next) {
				bestStart, bestLen, bestBytes = p, n, nb
			}
		}
		try(next)
		for _, p := range index[b[i]] {
			if p != next {
				try(p)
			}
		}
		if bestLen > 0 && (bestBytes >= deltaMinCopyBytes || bestStart == next) {
			addCopy(prefixLines+bestStart, bestLen)
			i += bestLen
			next = bestStart + bestLen
			continue
		}
		ins.WriteString(b[i])
		i++
	}

	if suffixLines > 0 {
		suffixStart := prefixLines + len(a)
		canMerge := ins.Len() == 0 && len(ops) > 0
		if canMerge {
			if c, ok := ops[len(ops)-1].([2]int); !ok || c[0]+c[1] != suffixStart {
				canMerge = false
			}
		}
		if sByte >= deltaMinCopyBytes || canMerge {
			addCopy(suffixStart, suffixLines)
		} else {
			ins.WriteString(suffixText)
		}
	}
	flush()

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if ops == nil {
		ops = []any{}
	}
	_ = enc.Encode(ops)
	return strings.TrimSuffix(buf.String(), "\n")
}

var errBadDelta = errors.New("版本数据损坏")

// applyDelta rebuilds the text a JSON line-based delta was made for from its base.
func applyDelta(base, delta string) (string, error) {
	var ops []json.RawMessage
	if err := json.Unmarshal([]byte(delta), &ops); err != nil {
		return "", errBadDelta
	}
	a := lines(base)
	var out strings.Builder
	out.Grow(len(base) + len(delta))
	for _, op := range ops {
		if len(op) > 0 && op[0] == '"' {
			var s string
			if err := json.Unmarshal(op, &s); err != nil {
				return "", errBadDelta
			}
			out.WriteString(s)
			continue
		}
		var c [2]int
		if err := json.Unmarshal(op, &c); err != nil || c[0] < 0 || c[1] < 0 || c[0]+c[1] > len(a) {
			return "", errBadDelta
		}
		for _, l := range a[c[0] : c[0]+c[1]] {
			out.WriteString(l)
		}
	}
	return out.String(), nil
}

// ---------- Binary Varint Byte-Offset Delta Engine (Reverse History Deltas) ----------

type binDeltaOp struct {
	isInsert bool
	offset   int
	length   int
	litStart int // offset into dst for insert literals
}

// makeBinaryDelta encodes compact varint byte-offset instructions turning src (newer version)
// back into dst (older version). Format:
//
//	[uvarint len(dst)][uvarint opCount]
//	per op: [uvarint (length<<1)|kind] ([uvarint srcOffset] if kind==0 else rawBytes[0:length])
func makeBinaryDelta(src, dst string) string {
	// Common byte prefix
	pLen := 0
	minLen := min(len(src), len(dst))
	for pLen < minLen && src[pLen] == dst[pLen] {
		pLen++
	}

	// Common byte suffix on remaining bytes
	srcRem := len(src) - pLen
	dstRem := len(dst) - pLen
	maxSuf := min(srcRem, dstRem)
	sLen := 0
	for sLen < maxSuf && src[len(src)-1-sLen] == dst[len(dst)-1-sLen] {
		sLen++
	}

	var ops []binDeltaOp
	addCopy := func(off, ln int) {
		if ln <= 0 {
			return
		}
		if k := len(ops) - 1; k >= 0 && !ops[k].isInsert && ops[k].offset+ops[k].length == off {
			ops[k].length += ln
			return
		}
		ops = append(ops, binDeltaOp{isInsert: false, offset: off, length: ln})
	}
	addInsert := func(dstStart, ln int) {
		if ln <= 0 {
			return
		}
		if k := len(ops) - 1; k >= 0 && ops[k].isInsert && ops[k].litStart+ops[k].length == dstStart {
			ops[k].length += ln
			return
		}
		ops = append(ops, binDeltaOp{isInsert: true, litStart: dstStart, length: ln})
	}

	if pLen > 0 {
		addCopy(0, pLen)
	}

	srcMidEnd := len(src) - sLen
	dstMidEnd := len(dst) - sLen
	srcMidLen := srcMidEnd - pLen
	dstMidLen := dstMidEnd - pLen

	if dstMidLen > 0 {
		if srcMidLen < binaryDeltaMinMatchLen || dstMidLen < binaryDeltaMinMatchLen {
			addInsert(pLen, dstMidLen)
		} else {
			// Sample 8-byte anchors across src[pLen:srcMidEnd] for fast internal block matching.
			anchors := make(map[uint64][]int, srcMidLen/binaryDeltaAnchorStride+1)
			for pos := pLen; pos+8 <= srcMidEnd; pos += binaryDeltaAnchorStride {
				key := binary.LittleEndian.Uint64([]byte(src[pos : pos+8]))
				if list := anchors[key]; len(list) < 8 {
					anchors[key] = append(list, pos)
				}
			}
			matchMiddleBytes(src, dst, pLen, srcMidEnd, dstMidEnd, anchors, addCopy, addInsert)
		}
	}

	if sLen > 0 {
		addCopy(len(src)-sLen, sLen)
	}

	// Serialize varint binary payload
	var raw bytes.Buffer
	var vbuf [binary.MaxVarintLen64]byte
	n := binary.PutUvarint(vbuf[:], uint64(len(dst)))
	raw.Write(vbuf[:n])
	n = binary.PutUvarint(vbuf[:], uint64(len(ops)))
	raw.Write(vbuf[:n])

	for _, op := range ops {
		if !op.isInsert {
			hdr := uint64(op.length) << 1
			n = binary.PutUvarint(vbuf[:], hdr)
			raw.Write(vbuf[:n])
			n = binary.PutUvarint(vbuf[:], uint64(op.offset))
			raw.Write(vbuf[:n])
		} else {
			hdr := (uint64(op.length) << 1) | 1
			n = binary.PutUvarint(vbuf[:], hdr)
			raw.Write(vbuf[:n])
			raw.WriteString(dst[op.litStart : op.litStart+op.length])
		}
	}

	rawBytes := raw.Bytes()
	if len(rawBytes) >= 96 {
		comp := deflateBytes(rawBytes)
		if len(comp)+1 < len(rawBytes) {
			b64Len := base64.RawStdEncoding.EncodedLen(len(comp))
			out := make([]byte, len(binaryDeltaFlatePrefix)+b64Len)
			copy(out, binaryDeltaFlatePrefix)
			base64.RawStdEncoding.Encode(out[len(binaryDeltaFlatePrefix):], comp)
			return string(out)
		}
	}
	b64Len := base64.RawStdEncoding.EncodedLen(len(rawBytes))
	out := make([]byte, len(binaryDeltaRawPrefix)+b64Len)
	copy(out, binaryDeltaRawPrefix)
	base64.RawStdEncoding.Encode(out[len(binaryDeltaRawPrefix):], rawBytes)
	return string(out)
}

func matchMiddleBytes(
	src, dst string,
	pLen, srcMidEnd, dstMidEnd int,
	anchors map[uint64][]int,
	addCopy func(off, ln int),
	addInsert func(dstStart, ln int),
) {
	litStart := pLen
	i := pLen
	for i+8 <= dstMidEnd {
		key := binary.LittleEndian.Uint64([]byte(dst[i : i+8]))
		if cands, ok := anchors[key]; ok {
			bestSrc, bestDst, bestLen := -1, -1, 0
			for _, sp := range cands {
				if src[sp:sp+8] != dst[i:i+8] {
					continue
				}
				bwd := 0
				for sp-bwd > pLen && i-bwd > litStart && src[sp-bwd-1] == dst[i-bwd-1] {
					bwd++
				}
				fwd := 8
				for sp+fwd < srcMidEnd && i+fwd < dstMidEnd && src[sp+fwd] == dst[i+fwd] {
					fwd++
				}
				if bwd+fwd > bestLen {
					bestSrc = sp - bwd
					bestDst = i - bwd
					bestLen = bwd + fwd
				}
			}
			if bestLen >= binaryDeltaMinMatchLen {
				if bestDst > litStart {
					addInsert(litStart, bestDst-litStart)
				}
				addCopy(bestSrc, bestLen)
				i = bestDst + bestLen
				litStart = i
				continue
			}
		}
		i++
	}
	if litStart < dstMidEnd {
		addInsert(litStart, dstMidEnd-litStart)
	}
}

// applyBinaryDelta reconstructs dst from src using a BDR1:/BDZ1: binary varint byte-delta
// (or falls back to JSON line-delta applyDelta if delta starts with '[').
func applyBinaryDelta(src, delta string) (string, error) {
	var raw []byte
	switch {
	case strings.HasPrefix(delta, binaryDeltaRawPrefix):
		var err error
		raw, err = base64.RawStdEncoding.DecodeString(delta[len(binaryDeltaRawPrefix):])
		if err != nil {
			return "", errBadDelta
		}
	case strings.HasPrefix(delta, binaryDeltaFlatePrefix):
		comp, err := base64.RawStdEncoding.DecodeString(delta[len(binaryDeltaFlatePrefix):])
		if err != nil {
			return "", errBadDelta
		}
		raw, err = inflateBytes(comp)
		if err != nil {
			return "", errBadDelta
		}
	case strings.HasPrefix(delta, "["):
		return applyDelta(src, delta)
	default:
		return "", errBadDelta
	}

	targetLen, n1 := binary.Uvarint(raw)
	if n1 <= 0 || targetLen > 128<<20 {
		return "", errBadDelta
	}
	pos := n1
	opCount, n2 := binary.Uvarint(raw[pos:])
	if n2 <= 0 {
		return "", errBadDelta
	}
	pos += n2

	var out strings.Builder
	out.Grow(int(targetLen))

	for k := uint64(0); k < opCount; k++ {
		if pos >= len(raw) {
			return "", errBadDelta
		}
		hdr, w := binary.Uvarint(raw[pos:])
		if w <= 0 {
			return "", errBadDelta
		}
		pos += w
		kind := hdr & 1
		ln := int(hdr >> 1)
		if ln < 0 || out.Len()+ln > int(targetLen) {
			return "", errBadDelta
		}
		if kind == 0 {
			off64, w2 := binary.Uvarint(raw[pos:])
			if w2 <= 0 {
				return "", errBadDelta
			}
			pos += w2
			off := int(off64)
			if off < 0 || off+ln > len(src) {
				return "", errBadDelta
			}
			out.WriteString(src[off : off+ln])
		} else {
			if pos+ln > len(raw) {
				return "", errBadDelta
			}
			out.Write(raw[pos : pos+ln])
			pos += ln
		}
	}
	if pos != len(raw) || out.Len() != int(targetLen) {
		return "", errBadDelta
	}
	return out.String(), nil
}
