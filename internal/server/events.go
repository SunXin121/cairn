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

const (
	ssePingInterval   = 25 * time.Second
	maxTableInlineOps = 100
	maxCachedNodeACLs = 4096
)

var ssePingFrame = []byte(": ping\n\n")

type sseSub struct {
	userID string
	ch     chan []byte
}

type eventHub struct {
	mu          sync.RWMutex
	subs        map[*sseSub]struct{}
	byUser      map[string]map[*sseSub]struct{}
	pingStarted bool
	done        chan struct{}
	closed      bool

	aclMu     sync.RWMutex
	aclDB     *sql.DB
	repoUsers map[string]map[string]bool
	treeUsers map[string]map[string]bool
	nodeUsers map[string]map[string]bool
}

func newEventHub() *eventHub {
	return &eventHub{
		subs:      map[*sseSub]struct{}{},
		byUser:    map[string]map[*sseSub]struct{}{},
		done:      make(chan struct{}),
		repoUsers: map[string]map[string]bool{},
		treeUsers: map[string]map[string]bool{},
		nodeUsers: map[string]map[string]bool{},
	}
}

func (h *eventHub) startHeartbeatLocked() {
	if h.pingStarted || h.closed {
		return
	}
	h.pingStarted = true
	done := h.done
	go func() {
		t := time.NewTicker(ssePingInterval)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				h.broadcastFrame(ssePingFrame, nil)
			}
		}
	}()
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
	if h.subs == nil {
		h.subs = map[*sseSub]struct{}{}
	}
	if h.byUser == nil {
		h.byUser = map[string]map[*sseSub]struct{}{}
	}
	if h.done == nil {
		h.done = make(chan struct{})
	}
	h.startHeartbeatLocked()
	sub := &sseSub{
		userID: userID,
		ch:     make(chan []byte, 64),
	}
	h.subs[sub] = struct{}{}
	uSet := h.byUser[userID]
	if uSet == nil {
		uSet = map[*sseSub]struct{}{}
		h.byUser[userID] = uSet
	}
	uSet[sub] = struct{}{}
	return sub, true
}

func (h *eventHub) unsubscribe(sub *sseSub) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.subs, sub)
	if uSet := h.byUser[sub.userID]; uSet != nil {
		delete(uSet, sub)
		if len(uSet) == 0 {
			delete(h.byUser, sub.userID)
		}
	}
}

func (h *eventHub) closeAll() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return
	}
	h.closed = true
	if h.done != nil {
		close(h.done)
	}
	for sub := range h.subs {
		close(sub.ch)
		delete(h.subs, sub)
	}
	clear(h.byUser)
}

func (h *eventHub) clearACLCache() {
	if h == nil {
		return
	}
	h.aclMu.Lock()
	clear(h.repoUsers)
	clear(h.treeUsers)
	clear(h.nodeUsers)
	h.aclMu.Unlock()
}

func (h *eventHub) invalidateRepoACL(repoID string) {
	if h == nil {
		return
	}
	if repoID == "" {
		h.clearACLCache()
		return
	}
	prefix := repoID + "\x00"
	h.aclMu.Lock()
	delete(h.repoUsers, repoID)
	delete(h.treeUsers, repoID)
	for k := range h.nodeUsers {
		if strings.HasPrefix(k, prefix) {
			delete(h.nodeUsers, k)
		}
	}
	h.aclMu.Unlock()
}

func (h *eventHub) ensureACLDBLocked(db *sql.DB) {
	if h.aclDB != db {
		h.aclDB = db
		h.repoUsers = map[string]map[string]bool{}
		h.treeUsers = map[string]map[string]bool{}
		h.nodeUsers = map[string]map[string]bool{}
	}
}

// publish broadcasts an unscoped global event (such as after backup hot restore) to all active subscribers.
func (h *eventHub) publish(v any) {
	h.publishTo(v, nil)
}

func (h *eventHub) broadcastFrame(frame []byte, allowedUsers map[string]bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	if h.closed || len(h.subs) == 0 {
		return
	}
	if allowedUsers == nil {
		for sub := range h.subs {
			select {
			case sub.ch <- frame:
			default:
			}
		}
		return
	}
	for uid, ok := range allowedUsers {
		if !ok {
			continue
		}
		for sub := range h.byUser[uid] {
			select {
			case sub.ch <- frame:
			default:
				// Slow consumer: drop rather than stall writers
			}
		}
	}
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
	frame := make([]byte, 0, len(b)+8)
	frame = append(frame, "data: "...)
	frame = append(frame, b...)
	frame = append(frame, '\n', '\n')
	h.broadcastFrame(frame, allowedUsers)
}

func cloneBoolSet(src map[string]bool) map[string]bool {
	if src == nil {
		return nil
	}
	dst := make(map[string]bool, len(src))
	for k, v := range src {
		dst[k] = v
	}
	return dst
}

func (s *Server) allowedRepoEventUsers(repoID string) map[string]bool {
	if s.db == nil || repoID == "" {
		return nil
	}
	ro := s.roDB()
	if s.events != nil {
		s.events.aclMu.RLock()
		if s.events.aclDB == ro {
			if hit, ok := s.events.repoUsers[repoID]; ok {
				cp := cloneBoolSet(hit)
				s.events.aclMu.RUnlock()
				return cp
			}
		}
		s.events.aclMu.RUnlock()
	}

	out := map[string]bool{}
	_ = scanRows(ro, func(rows *sql.Rows) error {
		var uid string
		if err := rows.Scan(&uid); err == nil && uid != "" {
			out[uid] = true
		}
		return nil
	}, `SELECT owner_id FROM repos WHERE id = ? AND deleted_at IS NULL
UNION
SELECT rm.user_id FROM repo_members rm JOIN repos r ON r.id = rm.repo_id WHERE rm.repo_id = ? AND r.deleted_at IS NULL`,
		repoID, repoID)

	if s.events != nil {
		s.events.aclMu.Lock()
		s.events.ensureACLDBLocked(ro)
		s.events.repoUsers[repoID] = cloneBoolSet(out)
		s.events.aclMu.Unlock()
	}
	return out
}

func (s *Server) allowedTreeEventUsers(repoID string) map[string]bool {
	if s.db == nil || repoID == "" {
		return nil
	}
	ro := s.roDB()
	if s.events != nil {
		s.events.aclMu.RLock()
		if s.events.aclDB == ro {
			if hit, ok := s.events.treeUsers[repoID]; ok {
				cp := cloneBoolSet(hit)
				s.events.aclMu.RUnlock()
				return cp
			}
		}
		s.events.aclMu.RUnlock()
	}

	out := s.allowedRepoEventUsers(repoID)
	if out == nil {
		return nil
	}
	_ = scanRows(ro, func(rows *sql.Rows) error {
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

	if s.events != nil {
		s.events.aclMu.Lock()
		s.events.ensureACLDBLocked(ro)
		s.events.treeUsers[repoID] = cloneBoolSet(out)
		s.events.aclMu.Unlock()
	}
	return out
}

func (s *Server) allowedNodeEventUsers(nodeID, repoID string) map[string]bool {
	if s.db == nil || repoID == "" {
		return nil
	}
	if nodeID == "" {
		return s.allowedRepoEventUsers(repoID)
	}
	ro := s.roDB()
	cacheKey := repoID + "\x00" + nodeID
	if s.events != nil {
		s.events.aclMu.RLock()
		if s.events.aclDB == ro {
			if hit, ok := s.events.nodeUsers[cacheKey]; ok {
				cp := cloneBoolSet(hit)
				s.events.aclMu.RUnlock()
				return cp
			}
		}
		s.events.aclMu.RUnlock()
	}

	out := s.allowedRepoEventUsers(repoID)
	if out == nil {
		return nil
	}
	_ = scanRows(ro, func(rows *sql.Rows) error {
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

	if s.events != nil {
		s.events.aclMu.Lock()
		s.events.ensureACLDBLocked(ro)
		if len(s.events.nodeUsers) >= maxCachedNodeACLs {
			clear(s.events.nodeUsers)
		}
		s.events.nodeUsers[cacheKey] = cloneBoolSet(out)
		s.events.aclMu.Unlock()
	}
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
	s.invalidateRepoCaches(repoID)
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
	if recDoc != nil {
		s.invalidateRepoCaches(repoID)
	} else {
		for i := range ops {
			if ops[i].Op == "record.delete" {
				s.invalidateRepoCaches(repoID)
				break
			}
		}
	}
	if s.events == nil || tableID == "" || !s.events.hasSubscribers() {
		return
	}
	if len(ops) > maxTableInlineOps {
		evt := map[string]any{
			"type":      "table.resync",
			"table_id":  tableID,
			"repo_id":   repoID,
			"rev":       rev,
			"batch_id":  batchID,
			"client_id": clientID,
		}
		if recDoc != nil {
			evt["record_doc"] = recDoc
		}
		s.publishNodeEvent(tableID, repoID, evt)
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

	for {
		select {
		case <-r.Context().Done():
			return
		case <-s.stop:
			return
		case frame, open := <-sub.ch:
			if !open {
				return
			}
			if _, err := w.Write(frame); err != nil {
				return
			}
			_ = rc.Flush()
		}
	}
}
