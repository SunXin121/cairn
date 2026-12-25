package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

const ssePingInterval = 25 * time.Second

type eventHub struct {
	mu     sync.RWMutex
	subs   map[chan []byte]struct{}
	closed bool
}

func newEventHub() *eventHub {
	return &eventHub{
		subs: map[chan []byte]struct{}{},
	}
}

func (h *eventHub) subscribe() (chan []byte, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil, false
	}
	ch := make(chan []byte, 64)
	h.subs[ch] = struct{}{}
	return ch, true
}

func (h *eventHub) unsubscribe(ch chan []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.subs, ch)
}

func (h *eventHub) closeAll() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	h.closed = true
	for ch := range h.subs {
		close(ch)
		delete(h.subs, ch)
	}
}

func (h *eventHub) publish(v any) {
	if h == nil {
		return
	}
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	if h.closed {
		return
	}
	for ch := range h.subs {
		select {
		case ch <- b:
		default:
			// Slow consumer: drop rather than stall writers
		}
	}
}

func (s *Server) clientID(r *http.Request, fallback string) string {
	if r != nil {
		if cid := strings.TrimSpace(r.Header.Get("X-Client-ID")); cid != "" {
			return cid
		}
	}
	return fallback
}

type recordDocEvent struct {
	RecordID string `json:"record_id"`
	DocID    string `json:"doc_id"`
}

func (s *Server) emitTreeChanged(repoID, clientID string) {
	if s.events == nil || repoID == "" {
		return
	}
	s.events.publish(map[string]any{
		"type":      "tree.changed",
		"repo_id":   repoID,
		"client_id": clientID,
	})
}

func (s *Server) emitDocUpdated(docID, repoID, title string, updatedAt, rev int64, clientID string) {
	if s.events == nil || docID == "" {
		return
	}
	s.events.publish(map[string]any{
		"type":       "doc.updated",
		"doc_id":     docID,
		"repo_id":    repoID,
		"title":      title,
		"updated_at": updatedAt,
		"rev":        rev,
		"client_id":  clientID,
	})
}

func (s *Server) emitTableOps(tableID, repoID string, rev int64, batchID, clientID string, ops []tableOp, recDoc *recordDocEvent) {
	if s.events == nil || tableID == "" {
		return
	}
	if ops == nil {
		ops = []tableOp{}
	}
	evt := map[string]any{
		"type":      "table.ops",
		"table_id":  tableID,
		"repo_id":   repoID,
		"rev":       rev,
		"batch_id":  batchID,
		"client_id": clientID,
		"ops":       ops,
	}
	if recDoc != nil {
		evt["record_doc"] = recDoc
	}
	s.events.publish(evt)
}

// serveEvents streams real-time workspace synchronization events via Server-Sent Events (GET /api/events).
func (s *Server) serveEvents(w http.ResponseWriter, r *http.Request) {
	rc := http.NewResponseController(w)
	if err := rc.SetWriteDeadline(time.Time{}); err != nil {
		// ignore if underlying writer does not support write deadlines
	}
	ch, ok := s.events.subscribe()
	if !ok {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	defer s.events.unsubscribe(ch)

	hd := w.Header()
	hd.Set("Content-Type", "text/event-stream")
	hd.Set("Cache-Control", "no-cache")
	hd.Set("Connection", "keep-alive")
	hd.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	_, _ = fmt.Fprint(w, ": connected\n\n")
	if err := rc.Flush(); err != nil {
		return
	}

	ticker := time.NewTicker(ssePingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.stop:
			return
		case <-ticker.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
			_ = rc.Flush()
		case msg, open := <-ch:
			if !open {
				return
			}
			if _, err := fmt.Fprintf(w, "data: %s\n\n", msg); err != nil {
				return
			}
			_ = rc.Flush()
		}
	}
}
