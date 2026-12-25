package server

import (
	"compress/gzip"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
)

var compressible = map[string]bool{".js": true, ".mjs": true, ".css": true, ".html": true, ".svg": true, ".json": true, ".wasm": true, ".txt": true, ".map": true}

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

// serveStaticFile serves pre-compressed `<name>.gz` assets directly from embed.FS `.rodata`
// with zero Go heap caching (and streams on-the-fly gunzip for clients not accepting gzip).
// Uncompressed assets (such as index.html, binaries, or unit-test MapFS files) stream without
// retaining an unbounded in-memory cache.
func serveStaticFile(w http.ResponseWriter, r *http.Request, fsys fs.FS, name string) {
	ext := path.Ext(name)
	acceptsGzip := strings.Contains(r.Header.Get("Accept-Encoding"), "gzip")

	if gzFile, err := fsys.Open(name + ".gz"); err == nil {
		defer gzFile.Close()
		if st, err := gzFile.Stat(); err == nil && !st.IsDir() {
			h := w.Header()
			h.Set("Content-Type", staticMimeType(ext))
			h.Add("Vary", "Accept-Encoding")
			if acceptsGzip {
				h.Set("Content-Encoding", "gzip")
				h.Set("Content-Length", strconv.FormatInt(st.Size(), 10))
				if r.Method == http.MethodHead {
					return
				}
				_, _ = io.Copy(w, gzFile)
				return
			}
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

	if !compressible[ext] || !acceptsGzip {
		http.ServeFileFS(w, r, fsys, name)
		return
	}

	f, err := fsys.Open(name)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	if st, err := f.Stat(); err != nil || st.IsDir() {
		http.NotFound(w, r)
		return
	}

	h := w.Header()
	h.Set("Content-Type", staticMimeType(ext))
	h.Set("Content-Encoding", "gzip")
	h.Add("Vary", "Accept-Encoding")
	if r.Method == http.MethodHead {
		return
	}
	zw := gzipPool.Get().(*gzip.Writer)
	zw.Reset(w)
	_, _ = io.Copy(zw, f)
	_ = zw.Close()
	gzipPool.Put(zw)
}

// gzipJSON compresses JSON API responses for clients that accept gzip. Tables and
// directory trees are sent whole, and JSON of a big table shrinks to about a tenth.
// Other responses (files, exports, the frontend) pass through.
func gzipJSON(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/api/events" || !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			h.ServeHTTP(w, r)
			return
		}
		w.Header().Add("Vary", "Accept-Encoding")
		gw := &gzipJSONWriter{ResponseWriter: w}
		defer gw.close()
		h.ServeHTTP(gw, r)
	})
}

var gzipPool = sync.Pool{New: func() any {
	zw, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
	return zw
}}

type gzipJSONWriter struct {
	http.ResponseWriter
	decided bool
	zw      *gzip.Writer
}

func (g *gzipJSONWriter) WriteHeader(code int) {
	if !g.decided {
		g.decided = true
		hd := g.Header()
		if strings.HasPrefix(hd.Get("Content-Type"), "application/json") && hd.Get("Content-Encoding") == "" && code != http.StatusNoContent && code != http.StatusNotModified {
			hd.Del("Content-Length")
			hd.Set("Content-Encoding", "gzip")
			g.zw = gzipPool.Get().(*gzip.Writer)
			g.zw.Reset(g.ResponseWriter)
		}
	}
	g.ResponseWriter.WriteHeader(code)
}

func (g *gzipJSONWriter) Write(p []byte) (int, error) {
	if !g.decided {
		g.WriteHeader(http.StatusOK)
	}
	if g.zw != nil {
		return g.zw.Write(p)
	}
	return g.ResponseWriter.Write(p)
}

func (g *gzipJSONWriter) close() {
	if g.zw != nil {
		g.zw.Close()
		gzipPool.Put(g.zw)
		g.zw = nil
	}
}

func (g *gzipJSONWriter) Flush() {
	if g.zw != nil {
		_ = g.zw.Flush()
	}
	if fl, ok := g.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

// Unwrap lets http.ResponseController reach the underlying writer.
func (g *gzipJSONWriter) Unwrap() http.ResponseWriter { return g.ResponseWriter }
