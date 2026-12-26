package server

import (
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
)

func repoRoleRank(r RepoRole) int {
	switch r {
	case RoleOwner:
		return 3
	case RoleEditor:
		return 2
	case RoleViewer:
		return 1
	default:
		return 0
	}
}

func maxRepoRole(a, b RepoRole) RepoRole {
	if repoRoleRank(a) >= repoRoleRank(b) {
		return a
	}
	return b
}

// nodeReadableSQL evaluates whether userID can read nodeAlias (in repoAlias).
// Always pair with nodeReadableArgs(userID) (4 arguments).
func nodeReadableSQL(nodeAlias, repoAlias string) string {
	return fmt.Sprintf(`(%s.owner_id = ? OR EXISTS(SELECT 1 FROM repo_members rm WHERE rm.repo_id = %s.id AND rm.user_id = ?) OR (EXISTS(SELECT 1 FROM node_members nm_chk JOIN nodes n_chk ON n_chk.id = nm_chk.node_id WHERE nm_chk.user_id = ? AND n_chk.repo_id = %s.id AND n_chk.deleted_at IS NULL) AND EXISTS(WITH RECURSIVE anc(id, parent_id, depth) AS (SELECT %s.id, %s.parent_id, 0 UNION ALL SELECT p.id, p.parent_id, anc.depth + 1 FROM anc JOIN nodes p ON p.id = anc.parent_id WHERE p.deleted_at IS NULL AND anc.depth < 32) SELECT 1 FROM anc JOIN node_members nm ON nm.node_id = anc.id WHERE nm.user_id = ? AND (anc.depth = 0 OR nm.include_subtree = 1 OR (anc.depth = 1 AND %s.type = 'record_doc')))))`,
		repoAlias, repoAlias, repoAlias, nodeAlias, nodeAlias, nodeAlias)
}

func nodeReadableArgs(userID string) []any {
	return []any{userID, userID, userID, userID}
}

func visibleRepoName(repoName string, repoReadable bool) string {
	if repoReadable {
		return repoName
	}
	return "与我共享"
}

type NodeAccess struct {
	EffectiveRole    RepoRole
	RepoRole         RepoRole
	CanManageMembers bool
	CanEditSubtree   bool
}

// nodeAccessAlive resolves userID's effective permission on an alive node (doc, table, or record_doc).
func (s *Server) nodeAccessAlive(q querier, nodeID, userID string) NodeAccess {
	if nodeID == "" || userID == "" {
		return NodeAccess{}
	}
	var (
		repoID   string
		nodeType string
		parentID sql.NullString
		ownerID  string
	)
	err := q.QueryRow(`SELECT n.repo_id, n.type, n.parent_id, r.owner_id
FROM nodes n
JOIN repos r ON r.id = n.repo_id
WHERE n.id = ? AND n.deleted_at IS NULL AND r.deleted_at IS NULL`, nodeID).
		Scan(&repoID, &nodeType, &parentID, &ownerID)
	if err != nil {
		return NodeAccess{}
	}

	var repoRole RepoRole
	if ownerID == userID {
		repoRole = RoleOwner
	} else {
		var rStr string
		_ = q.QueryRow(`SELECT role FROM repo_members WHERE repo_id = ? AND user_id = ?`, repoID, userID).Scan(&rStr)
		repoRole = RepoRole(rStr)
	}
	if repoRole == RoleOwner {
		return NodeAccess{
			EffectiveRole:    RoleOwner,
			RepoRole:         RoleOwner,
			CanManageMembers: true,
			CanEditSubtree:   true,
		}
	}

	eff := repoRole
	canEditSub := repoRole.CanEdit()

	rows, err := q.Query(`WITH RECURSIVE anc(id, parent_id, depth) AS (
  SELECT ?, ?, 0
  UNION ALL
  SELECT p.id, p.parent_id, anc.depth + 1
  FROM anc
  JOIN nodes p ON p.id = anc.parent_id
  WHERE p.deleted_at IS NULL AND anc.depth < 32
)
SELECT anc.depth, nm.role, nm.include_subtree
FROM anc
JOIN node_members nm ON nm.node_id = anc.id
WHERE nm.user_id = ?`, nodeID, parentID, userID)
	if err == nil {
		defer rows.Close()
		for rows.Next() {
			var depth, incSub int
			var roleStr string
			if rows.Scan(&depth, &roleStr, &incSub) != nil {
				continue
			}
			r := RepoRole(roleStr)
			applies := depth == 0 || incSub != 0 || (depth == 1 && nodeType == "record_doc")
			if !applies {
				continue
			}
			eff = maxRepoRole(eff, r)
			if r.CanEdit() && incSub != 0 {
				canEditSub = true
			}
		}
	}

	return NodeAccess{
		EffectiveRole:    eff,
		RepoRole:         repoRole,
		CanManageMembers: false,
		CanEditSubtree:   canEditSub,
	}
}

func (s *Server) nodeRoleAlive(q querier, nodeID, userID string) RepoRole {
	return s.nodeAccessAlive(q, nodeID, userID).EffectiveRole
}

// nodeRoleAny returns RoleOwner even if the repo/node is in trash; for collaborators it requires alive repo & node.
func (s *Server) nodeRoleAny(q querier, nodeID, userID string) RepoRole {
	if nodeID == "" || userID == "" {
		return RoleNone
	}
	var ownerID string
	if err := q.QueryRow(`SELECT r.owner_id FROM nodes n JOIN repos r ON r.id = n.repo_id WHERE n.id = ?`, nodeID).Scan(&ownerID); err != nil {
		return RoleNone
	}
	if ownerID == userID {
		return RoleOwner
	}
	return s.nodeRoleAlive(q, nodeID, userID)
}

func (s *Server) requireNodeRead(q querier, nodeID, userID, notFoundMsg string) (RepoRole, error) {
	role := s.nodeRoleAlive(q, nodeID, userID)
	if !role.CanRead() {
		return RoleNone, errStatus(http.StatusNotFound, notFoundMsg)
	}
	return role, nil
}

func (s *Server) requireNodeEdit(q querier, nodeID, userID, notFoundMsg string) (RepoRole, error) {
	acc := s.nodeAccessAlive(q, nodeID, userID)
	if !acc.EffectiveRole.CanRead() {
		return RoleNone, errStatus(http.StatusNotFound, notFoundMsg)
	}
	if !acc.EffectiveRole.CanEdit() {
		return acc.EffectiveRole, errStatus(http.StatusForbidden, "当前页面为只读权限")
	}
	return acc.EffectiveRole, nil
}

// requireCreateNode checks whether userID can create a node in repoID under parentID.
// Root creation (parentID == nil) requires repo-level edit access; child creation requires
// either repo-level edit access or subtree-enabled editor access on parentID.
func (s *Server) requireCreateNode(q querier, repoID string, parentID *string, userID, notFoundMsg string) error {
	if parentID == nil || strings.TrimSpace(*parentID) == "" {
		_, err := s.requireRepoEdit(q, repoID, userID, notFoundMsg)
		return err
	}
	pid := strings.TrimSpace(*parentID)
	p, err := s.loadNode(q, pid)
	if err != nil || p.RepoID != repoID || !nodeTypes[p.Type] {
		return errStatus(http.StatusBadRequest, "父节点不存在")
	}
	acc := s.nodeAccessAlive(q, pid, userID)
	if !acc.EffectiveRole.CanRead() {
		return errStatus(http.StatusNotFound, notFoundMsg)
	}
	if !acc.CanEditSubtree {
		return errStatus(http.StatusForbidden, "当前页面未开启子页面协作编辑权限")
	}
	return nil
}

// requireStructuralNodeEdit guards deleting, duplicating, or moving a node out of its current parent.
// Allowed if userID can edit the entire repo, OR if the node lives under a parent whose subtree userID can edit.
func (s *Server) requireStructuralNodeEdit(q querier, n *Node, userID, notFoundMsg string) error {
	if n == nil {
		return errStatus(http.StatusNotFound, notFoundMsg)
	}
	if s.repoRoleAlive(q, n.RepoID, userID).CanEdit() {
		return nil
	}
	if n.ParentID != nil && *n.ParentID != "" {
		pAcc := s.nodeAccessAlive(q, *n.ParentID, userID)
		if pAcc.CanEditSubtree {
			return nil
		}
	}
	if s.nodeRoleAlive(q, n.ID, userID).CanRead() {
		return errStatus(http.StatusForbidden, "仅知识库编辑者或上级目录协作者可移动、复制或删除该共享根页面")
	}
	return errStatus(http.StatusNotFound, notFoundMsg)
}

func (s *Server) hasAnyNodeAccessInRepo(q querier, repoID, userID string) bool {
	if repoID == "" || userID == "" {
		return false
	}
	var ok int
	err := q.QueryRow(`SELECT EXISTS(
  SELECT 1 FROM node_members nm
  JOIN nodes n ON n.id = nm.node_id
  JOIN repos r ON r.id = n.repo_id
  WHERE nm.user_id = ? AND n.repo_id = ? AND n.deleted_at IS NULL AND r.deleted_at IS NULL
)`, userID, repoID).Scan(&ok)
	return err == nil && ok == 1
}

// nodeParentPathsForUser resolves "外层目录 / 父目录" strings, hiding any private ancestor titles
// that userID cannot read when userID != "".
func (s *Server) nodeParentPathsForUser(q querier, ids []string, userID string) map[string]string {
	if userID == "" {
		return nodeParentPaths(q, ids)
	}
	out := map[string]string{}
	if len(ids) == 0 {
		return out
	}
	ph := strings.TrimRight(strings.Repeat("?,", len(ids)), ",")
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	rows, err := q.Query(`WITH RECURSIVE anc(target_id, parent_id, depth) AS (
  SELECT id, parent_id, 0 FROM nodes WHERE id IN (`+ph+`) AND parent_id IS NOT NULL
  UNION ALL
  SELECT anc.target_id, p.parent_id, anc.depth + 1
  FROM anc JOIN nodes p ON p.id = anc.parent_id
  WHERE p.deleted_at IS NULL AND anc.depth < 16
)
SELECT anc.target_id, p.id, p.title, p.type
FROM anc JOIN nodes p ON p.id = anc.parent_id
WHERE p.deleted_at IS NULL
ORDER BY anc.target_id, anc.depth DESC`, args...)
	if err != nil {
		return out
	}
	type ancItem struct {
		targetID string
		ancID    string
		title    string
		typ      string
	}
	var items []ancItem
	seenAnc := map[string]bool{}
	for rows.Next() {
		var it ancItem
		if rows.Scan(&it.targetID, &it.ancID, &it.title, &it.typ) == nil {
			items = append(items, it)
			seenAnc[it.ancID] = false
		}
	}
	rows.Close()

	for ancID := range seenAnc {
		seenAnc[ancID] = s.nodeRoleAlive(q, ancID, userID).CanRead()
	}
	parts := map[string][]string{}
	for _, it := range items {
		if seenAnc[it.ancID] {
			parts[it.targetID] = append(parts[it.targetID], nodeDisplayTitle(it.title, it.typ))
		}
	}
	for id, p := range parts {
		out[id] = strings.Join(p, " / ")
	}
	return out
}

// treeNodesForUser builds GET /api/repos/{id}/tree with per-node permission metadata.
// If userID has full repo read access, all alive doc/table nodes are returned with their effective role.
// If userID only has node-level access in repoID, ONLY accessible nodes are returned and unreadable
// parent_ids are rewritten to nil so private parent nodes are never leaked.
func (s *Server) treeNodesForUser(q querier, repoID, userID string) ([]Node, error) {
	repoRole := s.repoRoleAlive(q, repoID, userID)
	hasFullRepo := repoRole.CanRead()
	if !hasFullRepo && !s.hasAnyNodeAccessInRepo(q, repoID, userID) {
		return nil, errStatus(http.StatusNotFound, "知识库不存在")
	}

	all, err := s.treeNodes(repoID)
	if err != nil {
		return nil, err
	}
	if len(all) == 0 {
		return all, nil
	}

	// Load direct node_members in this repo (counts for owner; user's grants for role propagation).
	directCount := map[string]int{}
	if repoRole.IsOwner() {
		cRows, cerr := q.Query(`SELECT nm.node_id, COUNT(*)
FROM node_members nm
JOIN nodes n ON n.id = nm.node_id
WHERE n.repo_id = ? AND n.deleted_at IS NULL
GROUP BY nm.node_id`, repoID)
		if cerr == nil {
			for cRows.Next() {
				var nid string
				var cnt int
				if cRows.Scan(&nid, &cnt) == nil {
					directCount[nid] = cnt
				}
			}
			cRows.Close()
		}
	}

	type nodeGrant struct {
		role           RepoRole
		includeSubtree bool
	}
	userGrants := map[string]nodeGrant{}
	if !repoRole.IsOwner() {
		gRows, gerr := q.Query(`SELECT nm.node_id, nm.role, nm.include_subtree
FROM node_members nm
JOIN nodes n ON n.id = nm.node_id
WHERE nm.user_id = ? AND n.repo_id = ? AND n.deleted_at IS NULL`, userID, repoID)
		if gerr == nil {
			for gRows.Next() {
				var nid, roleStr string
				var inc int
				if gRows.Scan(&nid, &roleStr, &inc) == nil {
					userGrants[nid] = nodeGrant{role: RepoRole(roleStr), includeSubtree: inc != 0}
				}
			}
			gRows.Close()
		}
	}

	byID := make(map[string]*Node, len(all))
	for i := range all {
		byID[all[i].ID] = &all[i]
	}

	resolveNode := func(n *Node) (eff RepoRole, canEditSub bool, hasDirect bool) {
		if repoRole.IsOwner() {
			return RoleOwner, true, directCount[n.ID] > 0
		}
		eff = repoRole
		canEditSub = repoRole.CanEdit()
		cur := n
		for depth := 0; cur != nil && depth < 32; depth++ {
			if g, ok := userGrants[cur.ID]; ok {
				if depth == 0 {
					hasDirect = true
					eff = maxRepoRole(eff, g.role)
					if g.role.CanEdit() && g.includeSubtree {
						canEditSub = true
					}
				} else if g.includeSubtree {
					eff = maxRepoRole(eff, g.role)
					if g.role.CanEdit() {
						canEditSub = true
					}
				}
			}
			if cur.ParentID == nil {
				break
			}
			cur = byID[*cur.ParentID]
		}
		return eff, canEditSub, hasDirect
	}

	readableSet := make(map[string]bool, len(all))
	filtered := make([]Node, 0, len(all))
	for i := range all {
		eff, canEditSub, hasDirect := resolveNode(&all[i])
		if !eff.CanRead() {
			continue
		}
		cp := all[i]
		cp.Role = string(eff)
		cp.CanManageMembers = repoRole.IsOwner()
		cp.CanEditSubtree = canEditSub
		cp.DirectCollab = hasDirect
		cp.MemberCount = directCount[cp.ID]
		cp.RepoAccessible = hasFullRepo
		readableSet[cp.ID] = true
		filtered = append(filtered, cp)
	}

	if !hasFullRepo {
		for i := range filtered {
			if filtered[i].ParentID != nil && !readableSet[*filtered[i].ParentID] {
				filtered[i].ParentID = nil
			}
		}
	}
	return filtered, nil
}

// ---- Node Collaborators (/api/nodes/{id}/members* & /api/shared-with-me) ----

type NodeMember struct {
	UserID         string `json:"user_id"`
	Username       string `json:"username"`
	DisplayName    string `json:"display_name"`
	Avatar         string `json:"avatar"`
	Role           string `json:"role"` // "owner" | "editor" | "viewer"
	IncludeSubtree bool   `json:"include_subtree"`
	Inherited      bool   `json:"inherited"`
	Source         string `json:"source"`                 // "owner" | "repo" | "ancestor" | "direct"
	SourceTitle    string `json:"source_title,omitempty"` // populated when source == "ancestor"
	DirectRole     string `json:"direct_role,omitempty"`  // populated if user has both inherited and direct grant
	CreatedAt      int64  `json:"created_at"`
}

type SharedNodeItem struct {
	ID             string   `json:"id"`
	RepoID         string   `json:"repo_id"`
	RepoName       string   `json:"repo_name,omitempty"`
	RepoAccessible bool     `json:"repo_accessible"`
	Type           string   `json:"type"`
	Title          string   `json:"title"`
	Icon           string   `json:"icon,omitempty"`
	Tags           []string `json:"tags,omitempty"`
	Role           string   `json:"role"`
	IncludeSubtree bool     `json:"include_subtree"`
	OwnerUsername  string   `json:"owner_username"`
	OwnerName      string   `json:"owner_name"`
	OwnerAvatar    string   `json:"owner_avatar,omitempty"`
	SharedAt       int64    `json:"shared_at"`
	UpdatedAt      int64    `json:"updated_at"`
}

func (s *Server) listNodeMembersData(q querier, n *Node, viewerID string) ([]NodeMember, error) {
	var owner NodeMember
	err := q.QueryRow(`SELECT u.id, u.username, u.display_name, u.avatar, r.created_at
FROM repos r
JOIN users u ON u.id = r.owner_id
WHERE r.id = ? AND r.deleted_at IS NULL`, n.RepoID).
		Scan(&owner.UserID, &owner.Username, &owner.DisplayName, &owner.Avatar, &owner.CreatedAt)
	if err != nil {
		return nil, err
	}
	if owner.DisplayName == "" {
		owner.DisplayName = owner.Username
	}
	owner.Role = string(RoleOwner)
	owner.IncludeSubtree = true
	owner.Inherited = true
	owner.Source = "owner"

	byUser := map[string]*NodeMember{
		owner.UserID: &owner,
	}
	order := []string{owner.UserID}

	// 1. Repo-level members
	rRows, err := q.Query(`SELECT u.id, u.username, u.display_name, u.avatar, rm.role, rm.created_at
FROM repo_members rm
JOIN users u ON u.id = rm.user_id
WHERE rm.repo_id = ?
ORDER BY rm.created_at ASC, u.username ASC`, n.RepoID)
	if err != nil {
		return nil, err
	}
	for rRows.Next() {
		var m NodeMember
		if err := rRows.Scan(&m.UserID, &m.Username, &m.DisplayName, &m.Avatar, &m.Role, &m.CreatedAt); err != nil {
			rRows.Close()
			return nil, err
		}
		if m.DisplayName == "" {
			m.DisplayName = m.Username
		}
		m.IncludeSubtree = true
		m.Inherited = true
		m.Source = "repo"
		if _, exists := byUser[m.UserID]; !exists {
			cp := m
			byUser[m.UserID] = &cp
			order = append(order, m.UserID)
		}
	}
	rRows.Close()

	// 2. Ancestor node_members with include_subtree = 1
	if n.ParentID != nil && *n.ParentID != "" {
		aRows, aerr := q.Query(`WITH RECURSIVE anc(id, parent_id, title, typ, depth) AS (
  SELECT id, parent_id, title, type, 1 FROM nodes WHERE id = ? AND deleted_at IS NULL
  UNION ALL
  SELECT p.id, p.parent_id, p.title, p.type, anc.depth + 1
  FROM anc JOIN nodes p ON p.id = anc.parent_id
  WHERE p.deleted_at IS NULL AND anc.depth < 32
)
SELECT anc.id, anc.title, anc.typ, u.id, u.username, u.display_name, u.avatar, nm.role, nm.created_at
FROM anc
JOIN node_members nm ON nm.node_id = anc.id AND nm.include_subtree = 1
JOIN users u ON u.id = nm.user_id
ORDER BY anc.depth DESC, nm.created_at ASC`, *n.ParentID)
		if aerr == nil {
			for aRows.Next() {
				var ancID, ancTitle, ancTyp string
				var m NodeMember
				if aRows.Scan(&ancID, &ancTitle, &ancTyp, &m.UserID, &m.Username, &m.DisplayName, &m.Avatar, &m.Role, &m.CreatedAt) != nil {
					continue
				}
				if m.DisplayName == "" {
					m.DisplayName = m.Username
				}
				srcTitle := nodeDisplayTitle(ancTitle, ancTyp)
				if viewerID != "" && !s.nodeRoleAlive(q, ancID, viewerID).CanRead() {
					srcTitle = "上级页面"
				}
				if ex, exists := byUser[m.UserID]; exists {
					if ex.Role != string(RoleOwner) && repoRoleRank(RepoRole(m.Role)) > repoRoleRank(RepoRole(ex.Role)) {
						ex.Role = m.Role
						ex.Source = "ancestor"
						ex.SourceTitle = srcTitle
					}
				} else {
					m.IncludeSubtree = true
					m.Inherited = true
					m.Source = "ancestor"
					m.SourceTitle = srcTitle
					cp := m
					byUser[m.UserID] = &cp
					order = append(order, m.UserID)
				}
			}
			aRows.Close()
		}
	}

	// 3. Direct node_members on this node
	dRows, err := q.Query(`SELECT u.id, u.username, u.display_name, u.avatar, nm.role, nm.include_subtree, nm.created_at
FROM node_members nm
JOIN users u ON u.id = nm.user_id
WHERE nm.node_id = ?
ORDER BY nm.created_at ASC, u.username ASC`, n.ID)
	if err != nil {
		return nil, err
	}
	defer dRows.Close()
	for dRows.Next() {
		var m NodeMember
		var inc int
		if err := dRows.Scan(&m.UserID, &m.Username, &m.DisplayName, &m.Avatar, &m.Role, &inc, &m.CreatedAt); err != nil {
			return nil, err
		}
		if m.DisplayName == "" {
			m.DisplayName = m.Username
		}
		m.IncludeSubtree = inc != 0
		if ex, exists := byUser[m.UserID]; exists {
			if ex.Role == string(RoleOwner) {
				continue
			}
			// Direct entry becomes editable in UI while effective role remains max(inherited, direct).
			effRole := maxRepoRole(RepoRole(ex.Role), RepoRole(m.Role))
			ex.DirectRole = m.Role
			ex.Role = string(effRole)
			ex.IncludeSubtree = m.IncludeSubtree
			ex.Inherited = false
			ex.Source = "direct"
			ex.CreatedAt = m.CreatedAt
		} else {
			m.Inherited = false
			m.Source = "direct"
			m.DirectRole = m.Role
			cp := m
			byUser[m.UserID] = &cp
			order = append(order, m.UserID)
		}
	}
	if err := dRows.Err(); err != nil {
		return nil, err
	}

	out := make([]NodeMember, 0, len(order))
	for _, uid := range order {
		out = append(out, *byUser[uid])
	}
	return out, nil
}

// GET /api/nodes/{id}/members (requireAuth, requires node viewer+)
func (s *Server) listNodeMembers(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	nodeID := r.PathValue("id")
	n, err := s.loadNode(s.roDB(), nodeID)
	if err != nil || !nodeTypes[n.Type] {
		httpError(w, http.StatusNotFound, "页面不存在")
		return
	}
	acc := s.nodeAccessAlive(s.roDB(), nodeID, cur.ID)
	if !acc.EffectiveRole.CanRead() {
		httpError(w, http.StatusNotFound, "页面不存在")
		return
	}
	members, err := s.listNodeMembersData(s.roDB(), n, cur.ID)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "页面不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"can_manage": acc.CanManageMembers,
		"members":    members,
	})
}

// POST /api/nodes/{id}/members (requireAuth, requires repo owner)
func (s *Server) addNodeMember(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	nodeID := r.PathValue("id")
	n, err := s.loadNode(s.roDB(), nodeID)
	if err != nil || !nodeTypes[n.Type] {
		httpError(w, http.StatusNotFound, "页面不存在")
		return
	}
	if err := s.requireRepoOwner(s.roDB(), n.RepoID, cur.ID, "页面不存在"); err != nil {
		writeError(w, err, r)
		return
	}

	var in struct {
		Username       string `json:"username"`
		UserID         string `json:"user_id"`
		Role           string `json:"role"`
		IncludeSubtree *bool  `json:"include_subtree"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	role := strings.TrimSpace(in.Role)
	if role == "" {
		role = string(RoleEditor)
	}
	if role != string(RoleEditor) && role != string(RoleViewer) {
		httpError(w, http.StatusBadRequest, "无效的协作者角色（仅支持 editor 或 viewer）")
		return
	}
	incSub := true
	if in.IncludeSubtree != nil {
		incSub = *in.IncludeSubtree
	}

	var target *userRecord
	if uid := strings.TrimSpace(in.UserID); uid != "" {
		target, err = s.loadUserByID(s.roDB(), uid)
	} else if uname := strings.TrimSpace(in.Username); uname != "" {
		target, err = s.loadUserByUsername(s.roDB(), uname)
	} else {
		httpError(w, http.StatusBadRequest, "请指定要添加的用户名或用户 ID")
		return
	}
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "用户不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}
	if target.Disabled {
		httpError(w, http.StatusBadRequest, "该用户账号已被禁用")
		return
	}
	if target.ID == cur.ID {
		httpError(w, http.StatusBadRequest, "不能将知识库所有者添加为页面协作者")
		return
	}

	ts := now()
	if _, err := s.db.Exec(`INSERT INTO node_members(node_id, user_id, role, include_subtree, created_at)
VALUES(?, ?, ?, ?, ?)
ON CONFLICT(node_id, user_id) DO UPDATE SET role = excluded.role, include_subtree = excluded.include_subtree`,
		nodeID, target.ID, role, boolInt(incSub), ts); err != nil {
		serverError(w, r, err)
		return
	}
	s.audit(cur.Username, "node.member.add", nodeID, s.clientIP(r), map[string]any{
		"repo_id":         n.RepoID,
		"user_id":         target.ID,
		"username":        target.Username,
		"role":            role,
		"include_subtree": incSub,
	})
	s.emitTreeChanged(n.RepoID, s.clientID(r, ""))
	members, err := s.listNodeMembersData(s.roDB(), n, cur.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"can_manage": true,
		"members":    members,
	})
}

// PATCH /api/nodes/{id}/members/{uid} (requireAuth, requires repo owner)
func (s *Server) updateNodeMember(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	nodeID, uid := r.PathValue("id"), r.PathValue("uid")
	n, err := s.loadNode(s.roDB(), nodeID)
	if err != nil || !nodeTypes[n.Type] {
		httpError(w, http.StatusNotFound, "页面不存在")
		return
	}
	if err := s.requireRepoOwner(s.roDB(), n.RepoID, cur.ID, "页面不存在"); err != nil {
		writeError(w, err, r)
		return
	}

	var in struct {
		Role           *string `json:"role"`
		IncludeSubtree *bool   `json:"include_subtree"`
	}
	if err := readJSON(r, &in); err != nil || (in.Role == nil && in.IncludeSubtree == nil) {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}

	var curRole string
	var curInc int
	err = s.roDB().QueryRow(`SELECT role, include_subtree FROM node_members WHERE node_id = ? AND user_id = ?`, nodeID, uid).
		Scan(&curRole, &curInc)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "页面协作者不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}

	nextRole := curRole
	if in.Role != nil {
		nextRole = strings.TrimSpace(*in.Role)
		if nextRole != string(RoleEditor) && nextRole != string(RoleViewer) {
			httpError(w, http.StatusBadRequest, "无效的协作者角色（仅支持 editor 或 viewer）")
			return
		}
	}
	nextInc := curInc != 0
	if in.IncludeSubtree != nil {
		nextInc = *in.IncludeSubtree
	}

	if _, err := s.db.Exec(`UPDATE node_members SET role = ?, include_subtree = ? WHERE node_id = ? AND user_id = ?`,
		nextRole, boolInt(nextInc), nodeID, uid); err != nil {
		serverError(w, r, err)
		return
	}
	s.audit(cur.Username, "node.member.update", nodeID, s.clientIP(r), map[string]any{
		"repo_id":         n.RepoID,
		"user_id":         uid,
		"role":            nextRole,
		"include_subtree": nextInc,
	})
	s.emitTreeChanged(n.RepoID, s.clientID(r, ""))
	ok(w)
}

// DELETE /api/nodes/{id}/members/{uid} (requireAuth, repo owner OR uid == currentUser.ID)
func (s *Server) removeNodeMember(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	nodeID, uid := r.PathValue("id"), r.PathValue("uid")
	n, err := s.loadNode(s.roDB(), nodeID)
	if err != nil || !nodeTypes[n.Type] {
		httpError(w, http.StatusNotFound, "页面不存在")
		return
	}
	acc := s.nodeAccessAlive(s.roDB(), nodeID, cur.ID)
	if !acc.EffectiveRole.CanRead() {
		httpError(w, http.StatusNotFound, "页面不存在")
		return
	}
	if !acc.CanManageMembers && uid != cur.ID {
		httpError(w, http.StatusForbidden, "仅知识库所有者可移除其他协作者")
		return
	}

	err = s.withTx(func(tx *sql.Tx) error {
		res, err := tx.Exec(`DELETE FROM node_members WHERE node_id = ? AND user_id = ?`, nodeID, uid)
		if err != nil {
			return err
		}
		if cnt, _ := res.RowsAffected(); cnt == 0 {
			return errStatus(http.StatusNotFound, "页面协作者不存在")
		}
		// Clean up any pins in this repo that uid can no longer read after removal.
		pRows, perr := tx.Query(`SELECT p.node_id FROM pins p JOIN nodes pn ON pn.id = p.node_id WHERE p.user_id = ? AND pn.repo_id = ?`, uid, n.RepoID)
		if perr == nil {
			var pinIDs []string
			for pRows.Next() {
				var pid string
				if pRows.Scan(&pid) == nil {
					pinIDs = append(pinIDs, pid)
				}
			}
			pRows.Close()
			for _, pid := range pinIDs {
				if !s.nodeRoleAlive(tx, pid, uid).CanRead() {
					_, _ = tx.Exec(`DELETE FROM pins WHERE user_id = ? AND node_id = ?`, uid, pid)
				}
			}
		}
		return nil
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.audit(cur.Username, "node.member.remove", nodeID, s.clientIP(r), map[string]any{
		"repo_id": n.RepoID,
		"user_id": uid,
	})
	s.emitTreeChanged(n.RepoID, s.clientID(r, ""))
	ok(w)
}

// GET /api/shared-with-me lists alive documents and tables directly shared with the current user.
func (s *Server) listSharedWithMe(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	rows, err := s.roDB().Query(`SELECT n.id, n.repo_id, r.name, n.type, n.title, n.icon, n.updated_at,
  nm.role, nm.include_subtree, nm.created_at,
  COALESCE(u.username, ''), COALESCE(NULLIF(u.display_name, ''), u.username, ''), COALESCE(u.avatar, '')
FROM node_members nm
JOIN nodes n ON n.id = nm.node_id
JOIN repos r ON r.id = n.repo_id
LEFT JOIN users u ON u.id = r.owner_id
WHERE nm.user_id = ? AND r.owner_id != ? AND n.type IN ('doc', 'table') AND n.deleted_at IS NULL AND r.deleted_at IS NULL
ORDER BY n.updated_at DESC, nm.created_at DESC`, cur.ID, cur.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	type rawItem struct {
		it     SharedNodeItem
		dbRole RepoRole
	}
	var rawList []rawItem
	var nodeIDs []string
	repoReadableCache := map[string]bool{}
	for rows.Next() {
		var it SharedNodeItem
		var roleStr, rawRepoName string
		var inc int
		if err := rows.Scan(
			&it.ID, &it.RepoID, &rawRepoName, &it.Type, &it.Title, &it.Icon, &it.UpdatedAt,
			&roleStr, &inc, &it.SharedAt,
			&it.OwnerUsername, &it.OwnerName, &it.OwnerAvatar,
		); err != nil {
			rows.Close()
			serverError(w, r, err)
			return
		}
		it.IncludeSubtree = inc != 0
		rawList = append(rawList, rawItem{it: it, dbRole: RepoRole(roleStr)})
		nodeIDs = append(nodeIDs, it.ID)
		repoReadableCache[it.RepoID] = false
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}

	// Re-read repo names only for repos where the user also has repo-level read access.
	repoNames := map[string]string{}
	for rid := range repoReadableCache {
		if s.repoRoleAlive(s.roDB(), rid, cur.ID).CanRead() {
			repoReadableCache[rid] = true
			var rname string
			_ = s.roDB().QueryRow(`SELECT name FROM repos WHERE id = ?`, rid).Scan(&rname)
			repoNames[rid] = rname
		}
	}

	tagsByID := loadNodeTagsBatch(s.roDB(), nodeIDs)
	out := make([]SharedNodeItem, 0, len(rawList))
	for _, entry := range rawList {
		acc := s.nodeAccessAlive(s.roDB(), entry.it.ID, cur.ID)
		if !acc.EffectiveRole.CanRead() {
			continue
		}
		it := entry.it
		it.Role = string(acc.EffectiveRole)
		it.RepoAccessible = repoReadableCache[it.RepoID]
		if it.RepoAccessible {
			it.RepoName = repoNames[it.RepoID]
		}
		it.Tags = tagsByID[it.ID]
		out = append(out, it)
	}
	slices.SortStableFunc(out, func(a, b SharedNodeItem) int {
		if a.UpdatedAt != b.UpdatedAt {
			if a.UpdatedAt > b.UpdatedAt {
				return -1
			}
			return 1
		}
		return 0
	})
	writeJSON(w, http.StatusOK, map[string]any{"items": out})
}
