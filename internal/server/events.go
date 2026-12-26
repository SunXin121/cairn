package server

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

const ssePingInterval = 25 * time.Second

type sseSub struct {
	userID string
	ch     chan []byte
}

type eventHub struct {
	mu     sync.RWMutex
	subs   map[*sseSub]struct{}
	closed bool
}

func newEventHub() *eventHub {
	return &eventHub{
		subs: map[*sseSub]struct{}{},
	}
}

func (h *eventHub) hasSubscribers() bool {
	if h == nil {
		return false
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	return !h.closed && len(h.subs) > 0
}

func (h *eventHub) subscribe(userID string) (*sseSub, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil, false
	}
	sub := &sseSub{
		userID: userID,
		ch:     make(chan []byte, 64),
	}
	h.subs[sub] = struct{}{}
	return sub, true
}

func (h *eventHub) unsubscribe(sub *sseSub) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.subs, sub)
}

func (h *eventHub) closeAll() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	h.closed = true
	for sub := range h.subs {
		close(sub.ch)
		delete(h.subs, sub)
	}
}

// publish broadcasts an unscoped global event (such as after backup hot restore) to all active subscribers.
func (h *eventHub) publish(v any) {
	h.publishTo(v, nil)
}

// publishTo delivers v only to subscribers whose userID is in allowedUsers (or all subscribers when allowedUsers == nil).
func (h *eventHub) publishTo(v any, allowedUsers map[string]bool) {
	if h == nil {
		return
	}
	if allowedUsers != nil && len(allowedUsers) == 0 {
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
	for sub := range h.subs {
		if allowedUsers != nil && !allowedUsers[sub.userID] {
			continue
		}
		select {
		case sub.ch <- b:
		default:
			// Slow consumer: drop rather than stall writers
		}
	}
}

func (s *Server) allowedRepoEventUsers(repoID string) map[string]bool {
	if s.db == nil || repoID == "" {
		return nil
	}
	out := map[string]bool{}
	_ = scanRows(s.roDB(), func(rows *sql.Rows) error {
		var uid string
		if err := rows.Scan(&uid); err == nil && uid != "" {
			out[uid] = true
		}
		return nil
	}, `SELECT owner_id FROM repos WHERE id = ?
UNION
SELECT rm.user_id FROM repo_members rm JOIN repos r ON r.id = rm.repo_id WHERE rm.repo_id = ? AND r.deleted_at IS NULL`,
		repoID, repoID)
	return out
}

func (s *Server) allowedTreeEventUsers(repoID string) map[string]bool {
	out := s.allowedRepoEventUsers(repoID)
	if out == nil {
		return nil
	}
	_ = scanRows(s.roDB(), func(rows *sql.Rows) error {
		var uid string
		if err := rows.Scan(&uid); err == nil && uid != "" {
			out[uid] = true
		}
		return nil
	}, `SELECT nm.user_id
FROM node_members nm
JOIN nodes n ON n.id = nm.node_id
JOIN repos r ON r.id = n.repo_id
WHERE n.repo_id = ? AND n.deleted_at IS NULL AND r.deleted_at IS NULL`, repoID)
	return out
}

func (s *Server) allowedNodeEventUsers(nodeID, repoID string) map[string]bool {
	out := s.allowedRepoEventUsers(repoID)
	if out == nil || nodeID == "" {
		return out
	}
	_ = scanRows(s.roDB(), func(rows *sql.Rows) error {
		var uid string
		if err := rows.Scan(&uid); err == nil && uid != "" {
			out[uid] = true
		}
		return nil
	}, `WITH RECURSIVE anc(id, typ, parent_id, depth) AS (
  SELECT id, type, parent_id, 0 FROM nodes WHERE id = ? AND deleted_at IS NULL
  UNION ALL
  SELECT p.id, anc.typ, p.parent_id, anc.depth + 1
  FROM anc JOIN nodes p ON p.id = anc.parent_id
  WHERE p.deleted_at IS NULL AND anc.depth < 32
)
SELECT DISTINCT nm.user_id
FROM anc
JOIN node_members nm ON nm.node_id = anc.id
WHERE anc.depth = 0 OR nm.include_subtree = 1 OR (anc.depth = 1 AND anc.typ = 'record_doc')`, nodeID)
	return out
}

func (s *Server) publishRepoEvent(repoID string, v any) {
	if s.events == nil || !s.events.hasSubscribers() {
		return
	}
	if repoID == "" {
		s.events.publish(v)
		return
	}
	allowed := s.allowedRepoEventUsers(repoID)
	s.events.publishTo(v, allowed)
}

func (s *Server) publishNodeEvent(nodeID, repoID string, v any) {
	if s.events == nil || !s.events.hasSubscribers() {
		return
	}
	if repoID == "" && nodeID == "" {
		s.events.publish(v)
		return
	}
	s.events.publishTo(v, s.allowedNodeEventUsers(nodeID, repoID))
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
	if s.events == nil || repoID == "" || !s.events.hasSubscribers() {
		return
	}
	s.events.publishTo(map[string]any{
		"type":      "tree.changed",
		"repo_id":   repoID,
		"client_id": clientID,
	}, s.allowedTreeEventUsers(repoID))
}

func (s *Server) emitDocUpdated(docID, repoID, title string, updatedAt, rev int64, clientID string) {
	if s.events == nil || docID == "" {
		return
	}
	s.publishNodeEvent(docID, repoID, map[string]any{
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
	s.publishNodeEvent(tableID, repoID, evt)
}

// serveEvents streams real-time workspace synchronization events via Server-Sent Events (GET /api/events).
func (s *Server) serveEvents(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	if cur == nil {
		httpError(w, http.StatusUnauthorized, "未登录")
		return
	}
	rc := http.NewResponseController(w)
	if err := rc.SetWriteDeadline(time.Time{}); err != nil {
		// ignore if underlying writer does not support write deadlines
	}
	sub, ok := s.events.subscribe(cur.ID)
	if !ok {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	defer s.events.unsubscribe(sub)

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
		case msg, open := <-sub.ch:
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
