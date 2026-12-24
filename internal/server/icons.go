package server

import (
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"regexp"
	"strings"
	"sync"
)

// Icon sets ship with the frontend as icons/<prefix>.json (or pre-compressed .json.gz):
// {"width":24,"height":24,"icons":{"name":"<svg body>" | ["<body>",w,h,left,top]}}.
// Instead of unmarshalling entire multi-MB icon dictionaries (~6,000+ entries) into permanent
// Go heap maps, we stream tokens on demand and cache only the tiny (~300 B) rendered SVGs.

var reIconPart = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

const maxCachedIconSVGs = 256

type iconSets struct {
	mu   sync.RWMutex
	svgs map[string]string // "prefix:name" -> rendered <svg>
}

func (c *iconSets) svg(static fs.FS, prefix, name string) string {
	if static == nil {
		return ""
	}
	key := prefix + ":" + name
	c.mu.RLock()
	if hit, ok := c.svgs[key]; ok {
		c.mu.RUnlock()
		return hit
	}
	c.mu.RUnlock()

	rendered := readSingleIconSVG(static, prefix, name)
	if rendered == "" {
		return ""
	}

	c.mu.Lock()
	if c.svgs == nil || len(c.svgs) >= maxCachedIconSVGs {
		c.svgs = make(map[string]string, 32)
	}
	c.svgs[key] = rendered
	c.mu.Unlock()
	return rendered
}

func openIconSetStream(static fs.FS, prefix string) (io.ReadCloser, error) {
	if f, err := static.Open("icons/" + prefix + ".json.gz"); err == nil {
		zr, zerr := gzip.NewReader(f)
		if zerr != nil {
			f.Close()
			return nil, zerr
		}
		return &gzipFileCloser{Reader: zr, file: f}, nil
	}
	return static.Open("icons/" + prefix + ".json")
}

type gzipFileCloser struct {
	*gzip.Reader
	file io.Closer
}

func (g *gzipFileCloser) Close() error {
	err1 := g.Reader.Close()
	err2 := g.file.Close()
	if err1 != nil {
		return err1
	}
	return err2
}

func skipJSONValue(dec *json.Decoder) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := tok.(json.Delim)
	if !ok || (delim != '{' && delim != '[') {
		return nil
	}
	depth := 1
	for depth > 0 {
		t, err := dec.Token()
		if err != nil {
			return err
		}
		if d, ok := t.(json.Delim); ok {
			switch d {
			case '{', '[':
				depth++
			case '}', ']':
				depth--
			}
		}
	}
	return nil
}

func readSingleIconSVG(static fs.FS, prefix, name string) string {
	rc, err := openIconSetStream(static, prefix)
	if err != nil {
		return ""
	}
	defer rc.Close()

	dec := json.NewDecoder(rc)
	tok, err := dec.Token()
	if err != nil || tok != json.Delim('{') {
		return ""
	}

	var width, height float64
	var targetRaw json.RawMessage

	for dec.More() {
		kt, err := dec.Token()
		if err != nil {
			return ""
		}
		key, _ := kt.(string)
		switch key {
		case "width":
			if dec.Decode(&width) != nil {
				return ""
			}
		case "height":
			if dec.Decode(&height) != nil {
				return ""
			}
		case "icons":
			open, err := dec.Token()
			if err != nil || open != json.Delim('{') {
				return ""
			}
			for dec.More() {
				ikt, err := dec.Token()
				if err != nil {
					return ""
				}
				ik, _ := ikt.(string)
				if ik == name {
					if dec.Decode(&targetRaw) != nil {
						return ""
					}
					if width > 0 && height > 0 {
						return formatIconSVG(width, height, targetRaw)
					}
				} else if skipJSONValue(dec) != nil {
					return ""
				}
			}
			if _, err := dec.Token(); err != nil {
				return ""
			}
		default:
			if skipJSONValue(dec) != nil {
				return ""
			}
		}
		if len(targetRaw) > 0 && width > 0 && height > 0 {
			return formatIconSVG(width, height, targetRaw)
		}
	}
	return ""
}

func formatIconSVG(setW, setH float64, raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var body string
	w, h, left, top := setW, setH, 0.0, 0.0
	if json.Unmarshal(raw, &body) != nil {
		var parts []any
		if json.Unmarshal(raw, &parts) != nil || len(parts) != 5 {
			return ""
		}
		body, _ = parts[0].(string)
		w, _ = parts[1].(float64)
		h, _ = parts[2].(float64)
		left, _ = parts[3].(float64)
		top, _ = parts[4].(float64)
	}
	if body == "" || w <= 0 || h <= 0 {
		return ""
	}
	return fmt.Sprintf(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="%g %g %g %g" width="%g" height="%g">%s</svg>`, left, top, w, h, w, h, body)
}

func (s *Server) serveIcon(w http.ResponseWriter, r *http.Request) {
	prefix, name := r.PathValue("set"), strings.TrimSuffix(r.PathValue("name"), ".svg")
	if !reIconPart.MatchString(prefix) || !reIconPart.MatchString(name) || !strings.HasSuffix(r.PathValue("name"), ".svg") {
		http.NotFound(w, r)
		return
	}
	svg := s.icons.svg(s.static, prefix, name)
	if svg == "" {
		http.NotFound(w, r)
		return
	}
	hd := w.Header()
	hd.Set("Content-Type", "image/svg+xml")
	hd.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
	hd.Set("Cache-Control", "public, max-age=604800")
	w.Write([]byte(svg))
}
