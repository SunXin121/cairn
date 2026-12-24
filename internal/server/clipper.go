package server

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/url"
)

func clipHash(text string) string { h := sha256.Sum256([]byte(text)); return hex.EncodeToString(h[:]) }
func clipRandom() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}
func clipError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{"error": map[string]string{"message": message, "code": code}})
}

// Extensions use explicit Authorization headers and their own protected origin.
// Web pages cannot impersonate these origins, even when they target the same API.
func (s *Server) clipperOriginAllowed(r *http.Request) bool {
	if origin, err := url.Parse(r.Header.Get("Origin")); err == nil && origin.Host != "" && origin.User == nil && origin.Path == "" && origin.RawQuery == "" && origin.Fragment == "" {
		if origin.Scheme == "chrome-extension" || origin.Scheme == "moz-extension" {
			return true
		}
	}
	return s.sameOrigin(r) && r.Header.Get("Sec-Fetch-Site") != "cross-site"
}

// Basic authentication uses the native admin password verifier and login limiter.
// No WWW-Authenticate challenge is sent: it would make browsers prompt for and then cache
// the credentials, which they attach to cross-site requests on their own.
func (s *Server) requireClipperPassword(h http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.clipperOriginAllowed(r) {
			clipError(w, http.StatusForbidden, "forbidden", "Cross-site requests are not allowed")
			return
		}
		_, pw, basic := r.BasicAuth()
		ip := s.clientIP(r)
		blocked, _ := s.limiter.blocked(ip)
		valid := basic && !blocked && (s.checkClipperToken(pw) || s.checkPassword(pw))
		if !valid {
			if basic && !blocked {
				s.limiter.fail(ip)
			}
			clipError(w, http.StatusUnauthorized, "unauthorized", "The admin password or clipper key is required")
			return
		}
		s.limiter.reset(ip)
		h(w, r)
	})
}

func (s *Server) registerClipper(mux *http.ServeMux) {
	b := s.requireClipperPassword
	mux.Handle("GET /api/v1/notebooks", b(s.clipperNotebooks))
	mux.Handle("POST /api/v1/memos", b(s.clipperCreate))
	mux.Handle("POST /api/v1/memos/with-image", b(s.clipperCreateImage))
	mux.Handle("GET /api/v1/memos/{id}", b(s.clipperGet))
	mux.Handle("DELETE /api/v1/memos/{id}", b(s.clipperDelete))
	mux.Handle("POST /api/v1/memos/{id}/resources", b(s.clipperUpload))
	mux.Handle("POST /api/v1/memos/{id}/edit-sessions", b(s.clipperEditSession))
	mux.Handle("POST /api/v1/memos/{id}/save", b(s.clipperSave))
	mux.Handle("GET /api/v1/resources/{id}/blob", b(s.clipperBlob))
	mux.Handle("/api/v1/", b(func(w http.ResponseWriter, r *http.Request) {
		clipError(w, http.StatusNotFound, "not_found", "Unknown clipper endpoint")
	}))
}

// Used by bounded multipart image validation without trusting the supplied MIME header.
func clipImageType(b []byte) string {
	mt := http.DetectContentType(b)
	switch mt {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/x-icon":
		return mt
	}
	if len(b) >= 12 && bytes.Equal(b[4:8], []byte("ftyp")) && (bytes.Equal(b[8:12], []byte("avif")) || bytes.Equal(b[8:12], []byte("avis"))) {
		return "image/avif"
	}
	return ""
}
