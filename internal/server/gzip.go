package server

import (
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"reflect"
	"strconv"
	"strings"
	"sync"
)

const (
	// Small responses (< 1024 B) write raw with exact Content-Length instead of checking out
	// an ~810 KB deflate compressor and adding gzip header/trailer framing.
	gzipMinBytes         = 1024
	maxConcurrentGzip    = 64
	maxCachedStaticETags = 1024
)

var compressible = map[string]bool{
	".js": true, ".mjs": true, ".css": true, ".html": true, ".svg": true,
	".json": true, ".wasm": true, ".txt": true, ".map": true, ".xml": true, ".md": true,
}

// Explicit MIME fallbacks so `FROM scratch` containers without /etc/mime.types always serve exact types.
var builtinMimeTypes = map[string]string{
	".js":    "text/javascript; charset=utf-8",
	".mjs":   "text/javascript; charset=utf-8",
	".css":   "text/css; charset=utf-8",
	".html":  "text/html; charset=utf-8",
	".svg":   "image/svg+xml",
	".json":  "application/json",
	".map":   "application/json",
	".wasm":  "application/wasm",
	".woff2": "font/woff2",
	".woff":  "font/woff",
	".png":   "image/png",
	".ico":   "image/x-icon",
	".webp":  "image/webp",
	".txt":   "text/plain; charset=utf-8",
	".xml":   "application/xml; charset=utf-8",
	".md":    "text/markdown; charset=utf-8",
}

func staticMimeType(ext string) string {
	if ct := builtinMimeTypes[strings.ToLower(ext)]; ct != "" {
		return ct
	}
	if ct := mime.TypeByExtension(ext); ct != "" {
		return ct
	}
	return "application/octet-stream"
}

// Bounded concurrent gzip.Writer pool: caps peak dynamic deflate heap to <= maxConcurrentGzip * ~810 KB.
// Under extreme >64-way concurrent large-response bursts, excess streams gracefully serve uncompressed.
var (
	gzipSem        = make(chan struct{}, maxConcurrentGzip)
	gzipWriterChan = make(chan *gzip.Writer, maxConcurrentGzip)
)

func acquireGzipWriter(dst io.Writer) *gzip.Writer {
	select {
	case gzipSem <- struct{}{}:
	default:
		return nil
	}
	select {
	case zw := <-gzipWriterChan:
		zw.Reset(dst)
		return zw
	default:
		zw, _ := gzip.NewWriterLevel(dst, gzip.BestSpeed)
		return zw
	}
}

func releaseGzipWriter(zw *gzip.Writer) {
	if zw == nil {
		return
	}
	zw.Reset(io.Discard)
	select {
	case gzipWriterChan <- zw:
	default:
	}
	<-gzipSem
}

// ---------- Strong Content-Hash ETag Cache for Static Assets ----------

type staticETagKey struct {
	fsID uintptr
	name string
	size int64
}

var staticETagCache struct {
	mu   sync.RWMutex
	cur  map[staticETagKey]string
	prev map[staticETagKey]string
}

func fsInstanceID(fsys fs.FS) uintptr {
	if fsys == nil {
		return 0
	}
	v := reflect.ValueOf(fsys)
	switch v.Kind() {
	case reflect.Pointer, reflect.Map, reflect.Slice, reflect.Chan, reflect.Func:
		return v.Pointer()
	default:
		return 0
	}
}

func strongETagHex(data io.Reader) (string, error) {
	h := sha256.New()
	if _, err := io.Copy(h, data); err != nil {
		return "", err
	}
	sum := h.Sum(nil)
	return hex.EncodeToString(sum[:16]), nil
}

func getOrComputeStaticHash(fsys fs.FS, actualPath string, size int64) (string, bool) {
	key := staticETagKey{fsID: fsInstanceID(fsys), name: actualPath, size: size}

	staticETagCache.mu.RLock()
	if hit, ok := staticETagCache.cur[key]; ok {
		staticETagCache.mu.RUnlock()
		return hit, true
	}
	if hit, ok := staticETagCache.prev[key]; ok {
		staticETagCache.mu.RUnlock()
		staticETagCache.mu.Lock()
		if staticETagCache.cur == nil {
			staticETagCache.cur = make(map[staticETagKey]string, 64)
		} else if len(staticETagCache.cur) >= maxCachedStaticETags {
			staticETagCache.prev = staticETagCache.cur
			staticETagCache.cur = make(map[staticETagKey]string, 64)
		}
		staticETagCache.cur[key] = hit
		staticETagCache.mu.Unlock()
		return hit, true
	}
	staticETagCache.mu.RUnlock()

	f, err := fsys.Open(actualPath)
	if err != nil {
		return "", false
	}
	hashHex, herr := strongETagHex(f)
	f.Close()
	if herr != nil {
		return "", false
	}

	staticETagCache.mu.Lock()
	if staticETagCache.cur == nil {
		staticETagCache.cur = make(map[staticETagKey]string, 64)
	} else if len(staticETagCache.cur) >= maxCachedStaticETags {
		staticETagCache.prev = staticETagCache.cur
		staticETagCache.cur = make(map[staticETagKey]string, 64)
	}
	staticETagCache.cur[key] = hashHex
	staticETagCache.mu.Unlock()
	return hashHex, true
}

func ifNoneMatchMatches(inm, etag string) bool {
	if inm == "" || etag == "" {
		return false
	}
	inm = strings.TrimSpace(inm)
	if inm == "*" {
		return true
	}
	for _, part := range strings.Split(inm, ",") {
		cand := strings.TrimSpace(part)
		cand = strings.TrimPrefix(cand, "W/")
		if cand == etag {
			return true
		}
	}
	return false
}

func checkStaticNotModified(w http.ResponseWriter, r *http.Request, etag string) bool {
	if etag == "" {
		return false
	}
	w.Header().Set("ETag", etag)
	if (r.Method == http.MethodGet || r.Method == http.MethodHead) && ifNoneMatchMatches(r.Header.Get("If-None-Match"), etag) {
		w.Header().Del("Content-Type")
		w.Header().Del("Content-Length")
		w.WriteHeader(http.StatusNotModified)
		return true
	}
	return false
}

func addVaryAcceptEncoding(h http.Header) {
	for _, v := range h.Values("Vary") {
		for _, tok := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), "Accept-Encoding") {
				return
			}
		}
	}
	h.Add("Vary", "Accept-Encoding")
}

// hasStaticFile reports whether fsys holds name (or its build-time pre-compressed name+".gz").
func hasStaticFile(fsys fs.FS, name string) bool {
	for _, candidate := range []string{name + ".gz", name} {
		if f, err := fsys.Open(candidate); err == nil {
			st, statErr := f.Stat()
			f.Close()
			if statErr == nil && !st.IsDir() {
				return true
			}
		}
	}
	return false
}

// serveStaticFile serves pre-compressed `<name>.gz` and raw static assets with strong
// content-hash ETag (`304 Not Modified`) revalidation and zero permanent file-body heap caching.
func serveStaticFile(w http.ResponseWriter, r *http.Request, fsys fs.FS, name string) {
	ext := strings.ToLower(path.Ext(name))
	acceptsGzip := strings.Contains(r.Header.Get("Accept-Encoding"), "gzip")

	if gzFile, err := fsys.Open(name + ".gz"); err == nil {
		defer gzFile.Close()
		if st, err := gzFile.Stat(); err == nil && !st.IsDir() {
			h := w.Header()
			addVaryAcceptEncoding(h)
			hashHex, _ := getOrComputeStaticHash(fsys, name+".gz", st.Size())
			if acceptsGzip {
				etag := ""
				if hashHex != "" {
					etag = `"` + hashHex + `-gz"`
				}
				if checkStaticNotModified(w, r, etag) {
					return
				}
				h.Set("Content-Type", staticMimeType(ext))
				h.Set("Content-Encoding", "gzip")
				h.Set("Content-Length", strconv.FormatInt(st.Size(), 10))
				if r.Method == http.MethodHead {
					return
				}
				_, _ = io.Copy(w, gzFile)
				return
			}
			etag := ""
			if hashHex != "" {
				etag = `"` + hashHex + `-raw"`
			}
			if checkStaticNotModified(w, r, etag) {
				return
			}
			h.Set("Content-Type", staticMimeType(ext))
			zr, err := gzip.NewReader(gzFile)
			if err != nil {
				serverError(w, r, err)
				return
			}
			defer zr.Close()
			if r.Method == http.MethodHead {
				return
			}
			_, _ = io.Copy(w, zr)
			return
		}
	}

	f, err := fsys.Open(name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		http.NotFound(w, r)
		return
	}

	h := w.Header()
	isCompExt := compressible[ext]
	if isCompExt {
		addVaryAcceptEncoding(h)
	}
	hashHex, _ := getOrComputeStaticHash(fsys, name, st.Size())

	// Compress on the fly only if compressible, client accepts gzip, no Range header, and >= 1024 B.
	if isCompExt && acceptsGzip && r.Header.Get("Range") == "" && st.Size() >= gzipMinBytes {
		etag := ""
		if hashHex != "" {
			etag = `"` + hashHex + `-gz"`
		}
		if checkStaticNotModified(w, r, etag) {
			return
		}
		if zw := acquireGzipWriter(w); zw != nil {
			defer releaseGzipWriter(zw)
			h.Set("Content-Type", staticMimeType(ext))
			h.Set("Content-Encoding", "gzip")
			if r.Method == http.MethodHead {
				return
			}
			_, _ = io.Copy(zw, f)
			_ = zw.Close()
			return
		}
	}

	etag := ""
	if hashHex != "" {
		etag = `"` + hashHex + `"`
	}
	if checkStaticNotModified(w, r, etag) {
		return
	}
	h.Set("Content-Type", staticMimeType(ext))
	if rs, ok := f.(io.ReadSeeker); ok {
		http.ServeContent(w, r, name, st.ModTime(), rs)
		return
	}
	h.Set("Content-Length", strconv.FormatInt(st.Size(), 10))
	if r.Method == http.MethodHead {
		return
	}
	_, _ = io.Copy(w, f)
}

func isCompressibleContentType(ct string) bool {
	if ct == "" {
		return false
	}
	media, _, _ := strings.Cut(ct, ";")
	media = strings.ToLower(strings.TrimSpace(media))
	switch media {
	case "application/json", "text/markdown", "text/html", "application/xml", "text/xml", "text/plain", "image/svg+xml":
		return true
	}
	return strings.HasSuffix(media, "+json") || strings.HasSuffix(media, "+xml")
}

func shouldBypassDynamicGzip(r *http.Request) bool {
	if !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") || r.Header.Get("Range") != "" {
		return true
	}
	p := r.URL.Path
	if p == "/api/events" || p == "/api/backup/download-db" || strings.HasPrefix(p, "/files/") {
		return true
	}
	if strings.HasPrefix(p, "/api/") && strings.HasSuffix(p, "/export") {
		return true
	}
	return false
}

// gzipJSON compresses >= 1024 B dynamic responses (JSON APIs, /mcp, Markdown shares, SEO HTML,
// XML sitemaps, llms.txt) using a bounded writer pool while writing < 1024 B responses raw with
// exact Content-Length.
func gzipJSON(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if shouldBypassDynamicGzip(r) {
			h.ServeHTTP(w, r)
			return
		}
		gw := &gzipJSONWriter{
			ResponseWriter: w,
			isHead:         r.Method == http.MethodHead,
		}
		defer gw.close()
		h.ServeHTTP(gw, r)
	})
}

type gzipJSONWriter struct {
	http.ResponseWriter
	isHead        bool
	status        int
	headerWritten bool
	passthrough   bool
	zw            *gzip.Writer
	bufLen        int
	buf           [gzipMinBytes]byte
}

func (g *gzipJSONWriter) WriteHeader(code int) {
	if g.headerWritten || g.status != 0 {
		return
	}
	g.status = code
	hd := g.Header()
	if code < 200 || code == http.StatusNoContent || code == http.StatusNotModified ||
		g.isHead || hd.Get("Content-Encoding") != "" || !isCompressibleContentType(hd.Get("Content-Type")) {
		g.passthrough = true
		g.headerWritten = true
		g.ResponseWriter.WriteHeader(code)
		return
	}
	// Defer committing headers until we know whether body size reaches gzipMinBytes (1024 B).
	addVaryAcceptEncoding(hd)
}

func (g *gzipJSONWriter) Write(p []byte) (int, error) {
	if g.status == 0 {
		g.WriteHeader(http.StatusOK)
	}
	if g.passthrough {
		return g.ResponseWriter.Write(p)
	}
	if g.zw != nil {
		return g.zw.Write(p)
	}
	if g.bufLen+len(p) < gzipMinBytes {
		copy(g.buf[g.bufLen:], p)
		g.bufLen += len(p)
		return len(p), nil
	}

	// Body reached >= 1024 B: check out a bounded pooled gzip.Writer (or fall back cleanly if pool full).
	hd := g.Header()
	if zw := acquireGzipWriter(g.ResponseWriter); zw != nil {
		hd.Del("Content-Length")
		hd.Set("Content-Encoding", "gzip")
		g.headerWritten = true
		g.ResponseWriter.WriteHeader(g.status)
		g.zw = zw
		if g.bufLen > 0 {
			if _, err := g.zw.Write(g.buf[:g.bufLen]); err != nil {
				g.bufLen = 0
				return 0, err
			}
			g.bufLen = 0
		}
		return g.zw.Write(p)
	}

	g.passthrough = true
	g.headerWritten = true
	g.ResponseWriter.WriteHeader(g.status)
	if g.bufLen > 0 {
		if _, err := g.ResponseWriter.Write(g.buf[:g.bufLen]); err != nil {
			g.bufLen = 0
			return 0, err
		}
		g.bufLen = 0
	}
	return g.ResponseWriter.Write(p)
}

func (g *gzipJSONWriter) close() {
	if g.zw != nil {
		_ = g.zw.Close()
		releaseGzipWriter(g.zw)
		g.zw = nil
		return
	}
	if !g.headerWritten {
		if g.status == 0 {
			g.status = http.StatusOK
		}
		hd := g.Header()
		if g.status >= 200 && g.status != http.StatusNoContent && g.status != http.StatusNotModified && !g.isHead && hd.Get("Content-Encoding") == "" {
			hd.Set("Content-Length", strconv.Itoa(g.bufLen))
		}
		g.headerWritten = true
		g.ResponseWriter.WriteHeader(g.status)
		if g.bufLen > 0 && !g.isHead {
			_, _ = g.ResponseWriter.Write(g.buf[:g.bufLen])
			g.bufLen = 0
		}
	}
}

func (g *gzipJSONWriter) Flush() {
	if g.zw != nil {
		_ = g.zw.Flush()
	} else if !g.headerWritten && g.status != 0 {
		g.passthrough = true
		g.headerWritten = true
		g.ResponseWriter.WriteHeader(g.status)
		if g.bufLen > 0 {
			_, _ = g.ResponseWriter.Write(g.buf[:g.bufLen])
			g.bufLen = 0
		}
	}
	if fl, ok := g.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

// Unwrap lets http.ResponseController reach the underlying writer.
func (g *gzipJSONWriter) Unwrap() http.ResponseWriter { return g.ResponseWriter }
