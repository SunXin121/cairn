package server

import (
	"bytes"
	"compress/gzip"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func TestServeIcon(t *testing.T) {
	static := fstest.MapFS{
		"index.html":      {Data: []byte("<html>")},
		"icons/demo.json": {Data: []byte(`{"width":24,"height":24,"icons":{"book":"<path d=\"M1 1\"/>","wide":["<path/>",32,24,0,-2]}}`)},
	}
	srv, err := New(Config{DataDir: t.TempDir(), AdminPassword: "pw"}, static)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	h := srv.Handler()
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		return w
	}
	w := get("/icons/demo/book.svg")
	if w.Code != 200 || w.Header().Get("Content-Type") != "image/svg+xml" ||
		w.Body.String() != `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><path d="M1 1"/></svg>` {
		t.Fatalf("book: %d %s", w.Code, w.Body)
	}
	if w := get("/icons/demo/wide.svg"); !strings.Contains(w.Body.String(), `viewBox="0 -2 32 24"`) {
		t.Fatalf("wide: %s", w.Body)
	}
	for _, p := range []string{"/icons/demo/missing.svg", "/icons/nope/book.svg", "/icons/demo/book", "/icons/..%2f/book.svg", "/icons/Demo/book.svg"} {
		if w := get(p); w.Code != 404 {
			t.Fatalf("%s: %d", p, w.Code)
		}
	}
	if w := get("/icons/demo.json"); w.Code != 200 || w.Header().Get("Cache-Control") == "" {
		t.Fatalf("set file: %d %v", w.Code, w.Header())
	}

	// Pre-compressed .gz assets & .json.gz icon sets work both for gzip and plain clients without gzCache
	var gzIcon, gzJS bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&gzIcon, gzip.BestCompression)
	zw.Write([]byte(`{"width":16,"height":16,"icons":{"alpha":"<circle r=\"5\"/>","zeta":"<rect width=\"4\" height=\"4\"/>"}}`))
	zw.Close()
	zw2, _ := gzip.NewWriterLevel(&gzJS, gzip.BestCompression)
	zw2.Write([]byte(`console.log("precompressed-bundle")`))
	zw2.Close()

	gzStatic := fstest.MapFS{
		"index.html":         {Data: []byte("<html>")},
		"icons/pack.json.gz": {Data: gzIcon.Bytes()},
		"assets/app.js.gz":   {Data: gzJS.Bytes()},
	}
	srv2, err := New(Config{DataDir: t.TempDir(), AdminPassword: "pw"}, gzStatic)
	if err != nil {
		t.Fatal(err)
	}
	defer srv2.Close()
	h2 := srv2.Handler()

	// 1. Streaming single-icon SVG lookup from .json.gz
	w2 := httptest.NewRecorder()
	h2.ServeHTTP(w2, httptest.NewRequest("GET", "/icons/pack/zeta.svg", nil))
	if w2.Code != 200 || !strings.Contains(w2.Body.String(), `<rect width="4" height="4"/>`) {
		t.Fatalf("gz icon svg: %d %s", w2.Code, w2.Body.String())
	}

	// 2. Client accepting gzip receives zero-copy pre-compressed bytes directly
	reqGz := httptest.NewRequest("GET", "/assets/app.js", nil)
	reqGz.Header.Set("Accept-Encoding", "gzip")
	wGz := httptest.NewRecorder()
	h2.ServeHTTP(wGz, reqGz)
	if wGz.Code != 200 || wGz.Header().Get("Content-Encoding") != "gzip" || !bytes.Equal(wGz.Body.Bytes(), gzJS.Bytes()) {
		t.Fatalf("zero-copy gz serve failed: code=%d enc=%q", wGz.Code, wGz.Header().Get("Content-Encoding"))
	}

	// 3. Client without Accept-Encoding: gzip receives transparently gunzipped content
	wPlain := httptest.NewRecorder()
	h2.ServeHTTP(wPlain, httptest.NewRequest("GET", "/assets/app.js", nil))
	if wPlain.Code != 200 || wPlain.Header().Get("Content-Encoding") != "" || wPlain.Body.String() != `console.log("precompressed-bundle")` {
		t.Fatalf("plain fallback serve failed: code=%d body=%q", wPlain.Code, wPlain.Body.String())
	}
}
