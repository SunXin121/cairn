package server

import (
	"bytes"
	"compress/gzip"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func TestServeIcon(t *testing.T) {
	static := fstest.MapFS{
		"index.html":        {Data: []byte("<html>")},
		"icons/lucide.json": {Data: []byte(`{"width":24,"height":24,"icons":{"book":"<path d=\"M1 1\"/>","wide":["<path/>",32,24,0,-2]}}`)},
		"icons/other.json":  {Data: []byte(`{"width":24,"height":24,"icons":{"book":"<path/>"}}`)},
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
	w := get("/icons/lucide/book.svg")
	if w.Code != 200 || w.Header().Get("Content-Type") != "image/svg+xml" ||
		w.Body.String() != `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><path d="M1 1"/></svg>` {
		t.Fatalf("book: %d %s", w.Code, w.Body)
	}
	// Verify ETag -> 304 Not Modified on /icons/lucide/book.svg
	iconETag := w.Header().Get("ETag")
	if iconETag == "" {
		t.Fatal("missing ETag on /icons/lucide/book.svg")
	}
	req304 := httptest.NewRequest("GET", "/icons/lucide/book.svg", nil)
	req304.Header.Set("If-None-Match", iconETag)
	w304 := httptest.NewRecorder()
	h.ServeHTTP(w304, req304)
	if w304.Code != http.StatusNotModified || w304.Body.Len() != 0 {
		t.Fatalf("expected 304 on matching icon ETag, got %d (%d bytes)", w304.Code, w304.Body.Len())
	}

	if w := get("/icons/lucide/wide.svg"); !strings.Contains(w.Body.String(), `viewBox="0 -2 32 24"`) {
		t.Fatalf("wide: %s", w.Body)
	}
	// Only lucide icon set is permitted; non-lucide sets return 404.
	for _, p := range []string{"/icons/lucide/missing.svg", "/icons/other/book.svg", "/icons/nope/book.svg", "/icons/lucide/book", "/icons/..%2f/book.svg", "/icons/Lucide/book.svg"} {
		if w := get(p); w.Code != 404 {
			t.Fatalf("%s: %d", p, w.Code)
		}
	}
	wSet := get("/icons/lucide.json")
	if wSet.Code != 200 || wSet.Header().Get("Cache-Control") == "" || wSet.Header().Get("ETag") == "" {
		t.Fatalf("set file: %d %v", wSet.Code, wSet.Header())
	}
	// Revalidating static /icons/lucide.json with If-None-Match returns 304 with 0 body bytes
	reqStatic304 := httptest.NewRequest("GET", "/icons/lucide.json", nil)
	reqStatic304.Header.Set("If-None-Match", wSet.Header().Get("ETag"))
	wStatic304 := httptest.NewRecorder()
	h.ServeHTTP(wStatic304, reqStatic304)
	if wStatic304.Code != http.StatusNotModified || wStatic304.Body.Len() != 0 {
		t.Fatalf("expected 304 on static /icons/lucide.json ETag, got %d", wStatic304.Code)
	}

	// Pre-compressed .gz assets & .json.gz icon sets work both for gzip and plain clients
	var gzIcon, gzJS bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&gzIcon, gzip.BestCompression)
	zw.Write([]byte(`{"width":16,"height":16,"icons":{"alpha":"<circle r=\"5\"/>","zeta":"<rect width=\"4\" height=\"4\"/>"}}`))
	zw.Close()
	zw2, _ := gzip.NewWriterLevel(&gzJS, gzip.BestCompression)
	zw2.Write([]byte(`console.log("precompressed-bundle")`))
	zw2.Close()

	gzStatic := fstest.MapFS{
		"index.html":           {Data: []byte("<html>")},
		"icons/lucide.json.gz": {Data: gzIcon.Bytes()},
		"assets/app.js.gz":     {Data: gzJS.Bytes()},
	}
	srv2, err := New(Config{DataDir: t.TempDir(), AdminPassword: "pw"}, gzStatic)
	if err != nil {
		t.Fatal(err)
	}
	defer srv2.Close()
	h2 := srv2.Handler()

	// 1. Streaming single-icon SVG lookup from lucide.json.gz
	w2 := httptest.NewRecorder()
	h2.ServeHTTP(w2, httptest.NewRequest("GET", "/icons/lucide/zeta.svg", nil))
	if w2.Code != 200 || !strings.Contains(w2.Body.String(), `<rect width="4" height="4"/>`) {
		t.Fatalf("gz icon svg: %d %s", w2.Code, w2.Body.String())
	}

	// 2. Client accepting gzip receives zero-copy pre-compressed bytes directly + ETag 304 support
	reqGz := httptest.NewRequest("GET", "/assets/app.js", nil)
	reqGz.Header.Set("Accept-Encoding", "gzip")
	wGz := httptest.NewRecorder()
	h2.ServeHTTP(wGz, reqGz)
	if wGz.Code != 200 || wGz.Header().Get("Content-Encoding") != "gzip" || !bytes.Equal(wGz.Body.Bytes(), gzJS.Bytes()) {
		t.Fatalf("zero-copy gz serve failed: code=%d enc=%q", wGz.Code, wGz.Header().Get("Content-Encoding"))
	}
	gzETag := wGz.Header().Get("ETag")
	if gzETag == "" {
		t.Fatal("missing ETag on pre-compressed .gz asset")
	}
	reqGz304 := httptest.NewRequest("GET", "/assets/app.js", nil)
	reqGz304.Header.Set("Accept-Encoding", "gzip")
	reqGz304.Header.Set("If-None-Match", gzETag)
	wGz304 := httptest.NewRecorder()
	h2.ServeHTTP(wGz304, reqGz304)
	if wGz304.Code != http.StatusNotModified || wGz304.Body.Len() != 0 {
		t.Fatalf("expected 304 on pre-compressed .gz asset, got %d", wGz304.Code)
	}

	// 3. Client without Accept-Encoding: gzip receives transparently gunzipped content (distinct representation ETag!)
	reqPlain := httptest.NewRequest("GET", "/assets/app.js", nil)
	reqPlain.Header.Set("If-None-Match", gzETag)
	wPlain := httptest.NewRecorder()
	h2.ServeHTTP(wPlain, reqPlain)
	if wPlain.Code != 200 || wPlain.Header().Get("Content-Encoding") != "" || wPlain.Body.String() != `console.log("precompressed-bundle")` {
		t.Fatalf("plain fallback serve failed: code=%d body=%q", wPlain.Code, wPlain.Body.String())
	}
}

func TestIconTwoGenEvictionPreservesHotEntries(t *testing.T) {
	var iconsJSON strings.Builder
	iconsJSON.WriteString(`{"width":24,"height":24,"icons":{`)
	for i := 0; i <= maxCachedIconSVGs+10; i++ {
		if i > 0 {
			iconsJSON.WriteByte(',')
		}
		fmt.Fprintf(&iconsJSON, `"ic-%d":"<path id=\"p%d\"/>"`, i, i)
	}
	iconsJSON.WriteString(`}}`)
	static := fstest.MapFS{"icons/lucide.json": {Data: []byte(iconsJSON.String())}}

	var cache iconSets
	hot := cache.svg(static, "lucide", "ic-0")
	if hot == "" {
		t.Fatal("failed to render ic-0")
	}
	// Fill cur up to rotation boundary (256 entries) -> ic-0 moves to prev instead of being wiped
	for i := 1; i <= maxCachedIconSVGs; i++ {
		_ = cache.svg(static, "lucide", fmt.Sprintf("ic-%d", i))
	}
	// Mutate underlying MapFS to prove ic-0 is served from 2-gen cache (and promoted back to cur!)
	emptyStatic := fstest.MapFS{}
	if got := cache.svg(emptyStatic, "lucide", "ic-0"); got != hot {
		t.Fatalf("expected hot entry ic-0 to survive generation rotation via prev->cur promotion, got %q", got)
	}
}
