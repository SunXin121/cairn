package server

import (
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"strings"
)

type RepoRole string

const (
	RoleNone   RepoRole = ""
	RoleViewer RepoRole = "viewer"
	RoleEditor RepoRole = "editor"
	RoleOwner  RepoRole = "owner"
)

func (r RepoRole) CanRead() bool {
	return r == RoleOwner || r == RoleEditor || r == RoleViewer
}

func (r RepoRole) CanEdit() bool {
	return r == RoleOwner || r == RoleEditor
}

func (r RepoRole) IsOwner() bool {
	return r == RoleOwner
}

func repoReadableSQL(repoAlias string) string {
	return fmt.Sprintf(`(%s.owner_id = ? OR EXISTS(SELECT 1 FROM repo_members rm WHERE rm.repo_id = %s.id AND rm.user_id = ?))`, repoAlias, repoAlias)
}

func repoEditableSQL(repoAlias string) string {
	return fmt.Sprintf(`(%s.owner_id = ? OR EXISTS(SELECT 1 FROM repo_members rm WHERE rm.repo_id = %s.id AND rm.user_id = ? AND rm.role = 'editor'))`, repoAlias, repoAlias)
}

func (s *Server) repoRoleAlive(q querier, repoID, userID string) RepoRole {
	if repoID == "" || userID == "" {
		return RoleNone
	}
	if s != nil && s.db != nil && q == s.roDB() {
		if snap, err := s.getRepoTreeSnap(q, repoID); err == nil && snap != nil {
			return snap.roleOf(userID)
		} else if errors.Is(err, sql.ErrNoRows) {
			return RoleNone
		}
	}
	var role string
	err := q.QueryRow(`SELECT CASE
  WHEN r.owner_id = ? THEN 'owner'
  ELSE COALESCE((SELECT rm.role FROM repo_members rm WHERE rm.repo_id = r.id AND rm.user_id = ?), '')
END
FROM repos r
WHERE r.id = ? AND r.deleted_at IS NULL`, userID, userID, repoID).Scan(&role)
	if err != nil {
		return RoleNone
	}
	return RepoRole(role)
}

// repoRoleAny returns 'owner' even if the repo is soft-deleted in trash; for collaborators it requires deleted_at IS NULL.
func (s *Server) repoRoleAny(q querier, repoID, userID string) RepoRole {
	if repoID == "" || userID == "" {
		return RoleNone
	}
	var role string
	err := q.QueryRow(`SELECT CASE
  WHEN r.owner_id = ? THEN 'owner'
  WHEN r.deleted_at IS NULL THEN COALESCE((SELECT rm.role FROM repo_members rm WHERE rm.repo_id = r.id AND rm.user_id = ?), '')
  ELSE ''
END
FROM repos r
WHERE r.id = ?`, userID, userID, repoID).Scan(&role)
	if err != nil {
		return RoleNone
	}
	return RepoRole(role)
}

func (s *Server) requireRepoRead(q querier, repoID, userID, notFoundMsg string) (RepoRole, error) {
	role := s.repoRoleAlive(q, repoID, userID)
	if !role.CanRead() {
		return RoleNone, errStatus(http.StatusNotFound, notFoundMsg)
	}
	return role, nil
}

func (s *Server) requireRepoEdit(q querier, repoID, userID, notFoundMsg string) (RepoRole, error) {
	role := s.repoRoleAlive(q, repoID, userID)
	if !role.CanRead() {
		return RoleNone, errStatus(http.StatusNotFound, notFoundMsg)
	}
	if !role.CanEdit() {
		return role, errStatus(http.StatusForbidden, "当前知识库为只读权限")
	}
	return role, nil
}

func (s *Server) requireRepoOwner(q querier, repoID, userID, notFoundMsg string) error {
	role := s.repoRoleAlive(q, repoID, userID)
	if !role.CanRead() {
		return errStatus(http.StatusNotFound, notFoundMsg)
	}
	if !role.IsOwner() {
		return errStatus(http.StatusForbidden, "仅知识库所有者可执行此操作")
	}
	return nil
}

type Repo struct {
	ID            string  `json:"id"`
	OwnerID       string  `json:"owner_id"`
	OwnerUsername string  `json:"owner_username"`
	OwnerName     string  `json:"owner_name"`
	Role          string  `json:"role"`
	MemberCount   int     `json:"member_count"`
	Name          string  `json:"name"`
	Description   string  `json:"description"`
	Icon          string  `json:"icon"`
	HomeDocID     string  `json:"home_doc_id"`
	Sort          float64 `json:"sort"`
	DocCount      int     `json:"doc_count"`
	CreatedAt     int64   `json:"created_at"`
	UpdatedAt     int64   `json:"updated_at"`
}

type RepoMember struct {
	UserID      string `json:"user_id"`
	Username    string `json:"username"`
	DisplayName string `json:"display_name"`
	Avatar      string `json:"avatar"`
	Role        string `json:"role"` // "owner" | "editor" | "viewer"
	CreatedAt   int64  `json:"created_at"`
}

type Node struct {
	ID                string   `json:"id"`
	RepoID            string   `json:"repo_id"`
	ParentID          *string  `json:"parent_id"`
	Type              string   `json:"type"`
	Title             string   `json:"title"`
	Icon              string   `json:"icon,omitempty"`
	Tags              []string `json:"tags,omitempty"`
	DefaultTemplateID string   `json:"default_template_id,omitempty"`
	Role              string   `json:"role,omitempty"`
	CanManageMembers  bool     `json:"can_manage_members,omitempty"`
	CanEditSubtree    bool     `json:"can_edit_subtree,omitempty"`
	DirectCollab      bool     `json:"direct_collab,omitempty"`
	MemberCount       int      `json:"member_count,omitempty"`
	RepoAccessible    bool     `json:"repo_accessible,omitempty"`
	Sort              float64  `json:"sort"`
	CreatedAt         int64    `json:"created_at"`
	UpdatedAt         int64    `json:"updated_at"`
}

const repoHomeDocExpr = `COALESCE((SELECT h.id FROM nodes h WHERE h.id = r.home_doc_id AND h.repo_id = r.id AND h.type = 'doc' AND h.deleted_at IS NULL), '')`

func (s *Server) listReposForUser(q querier, userID string) ([]Repo, error) {
	rows, err := q.Query(`
SELECT r.id, r.owner_id, COALESCE(u.username, ''), COALESCE(NULLIF(u.display_name, ''), u.username, ''),
  CASE WHEN r.owner_id = ? THEN 'owner'
       ELSE COALESCE((SELECT rm.role FROM repo_members rm WHERE rm.repo_id = r.id AND rm.user_id = ?), '')
  END AS user_role,
  1 + (SELECT COUNT(*) FROM repo_members rm WHERE rm.repo_id = r.id) AS member_count,
  r.name, r.description, r.icon, `+repoHomeDocExpr+`, r.sort, r.created_at, r.updated_at,
  (SELECT COUNT(*) FROM nodes n WHERE n.repo_id = r.id AND n.type = 'doc' AND n.deleted_at IS NULL)
FROM repos r
LEFT JOIN users u ON u.id = r.owner_id
WHERE r.deleted_at IS NULL AND `+repoReadableSQL("r")+`
ORDER BY (CASE WHEN r.owner_id = ? THEN 0 ELSE 1 END), r.sort, r.created_at`,
		userID, userID, userID, userID, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Repo{}
	for rows.Next() {
		var x Repo
		if err := rows.Scan(
			&x.ID, &x.OwnerID, &x.OwnerUsername, &x.OwnerName,
			&x.Role, &x.MemberCount,
			&x.Name, &x.Description, &x.Icon, &x.HomeDocID, &x.Sort, &x.CreatedAt, &x.UpdatedAt, &x.DocCount,
		); err != nil {
			return nil, err
		}
		out = append(out, x)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Server) listRepos(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	out, err := s.listReposForUser(s.roDB(), cur.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) loadRepoForUser(q querier, id, userID string) (*Repo, error) {
	if id == "" || userID == "" {
		return nil, sql.ErrNoRows
	}
	var x Repo
	err := q.QueryRow(`
SELECT r.id, r.owner_id, COALESCE(u.username, ''), COALESCE(NULLIF(u.display_name, ''), u.username, ''),
  CASE WHEN r.owner_id = ? THEN 'owner'
       ELSE COALESCE((SELECT rm.role FROM repo_members rm WHERE rm.repo_id = r.id AND rm.user_id = ?), '')
  END AS user_role,
  1 + (SELECT COUNT(*) FROM repo_members rm WHERE rm.repo_id = r.id) AS member_count,
  r.name, r.description, r.icon, `+repoHomeDocExpr+`, r.sort, r.created_at, r.updated_at,
  (SELECT COUNT(*) FROM nodes n WHERE n.repo_id = r.id AND n.type = 'doc' AND n.deleted_at IS NULL)
FROM repos r
LEFT JOIN users u ON u.id = r.owner_id
WHERE r.id = ? AND r.deleted_at IS NULL`, userID, userID, id).
		Scan(
			&x.ID, &x.OwnerID, &x.OwnerUsername, &x.OwnerName,
			&x.Role, &x.MemberCount,
			&x.Name, &x.Description, &x.Icon, &x.HomeDocID, &x.Sort, &x.CreatedAt, &x.UpdatedAt, &x.DocCount,
		)
	if err != nil {
		return nil, err
	}
	if !RepoRole(x.Role).CanRead() {
		return nil, sql.ErrNoRows
	}
	return &x, nil
}

// loadRepo loads an alive repo without user filtering (strictly for public share/SEO views authorized by share token).
func (s *Server) loadRepo(id string) (*Repo, error) {
	var x Repo
	err := s.roDB().QueryRow(`
SELECT r.id, r.owner_id, COALESCE(u.username, ''), COALESCE(NULLIF(u.display_name, ''), u.username, ''),
  1 + (SELECT COUNT(*) FROM repo_members rm WHERE rm.repo_id = r.id) AS member_count,
  r.name, r.description, r.icon, `+repoHomeDocExpr+`, r.sort, r.created_at, r.updated_at,
  (SELECT COUNT(*) FROM nodes n WHERE n.repo_id = r.id AND n.type = 'doc' AND n.deleted_at IS NULL)
FROM repos r
LEFT JOIN users u ON u.id = r.owner_id
WHERE r.id = ? AND r.deleted_at IS NULL`, id).
		Scan(
			&x.ID, &x.OwnerID, &x.OwnerUsername, &x.OwnerName,
			&x.MemberCount,
			&x.Name, &x.Description, &x.Icon, &x.HomeDocID, &x.Sort, &x.CreatedAt, &x.UpdatedAt, &x.DocCount,
		)
	if err != nil {
		return nil, err
	}
	return &x, nil
}

func (s *Server) getRepo(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	x, err := s.loadRepoForUser(s.roDB(), r.PathValue("id"), cur.ID)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "知识库不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, x)
}

type repoInput struct {
	Name        *string `json:"name"`
	Description *string `json:"description"`
	Icon        *string `json:"icon"`
	HomeDocID   *string `json:"home_doc_id"`
}

func (s *Server) createRepo(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	var in repoInput
	if err := readJSON(r, &in); err != nil || in.Name == nil || strings.TrimSpace(*in.Name) == "" {
		httpError(w, http.StatusBadRequest, "请填写知识库名称")
		return
	}
	ts := now()
	x := Repo{
		ID:            newID(),
		OwnerID:       cur.ID,
		OwnerUsername: cur.Username,
		OwnerName:     nonEmpty(cur.DisplayName, cur.Username),
		Role:          string(RoleOwner),
		MemberCount:   1,
		Name:          strings.TrimSpace(*in.Name),
		CreatedAt:     ts,
		UpdatedAt:     ts,
	}
	if in.Description != nil {
		x.Description = *in.Description
	}
	if in.Icon != nil {
		x.Icon = *in.Icon
	}
	err := s.db.QueryRow(`INSERT INTO repos(id, owner_id, name, description, icon, sort, created_at, updated_at)
VALUES(?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort), 0) + 1 FROM repos WHERE owner_id = ?), ?, ?) RETURNING sort`,
		x.ID, cur.ID, x.Name, x.Description, x.Icon, cur.ID, x.CreatedAt, x.UpdatedAt).Scan(&x.Sort)
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, x)
}

func (s *Server) updateRepo(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	var in repoInput
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if _, err := s.requireRepoEdit(s.roDB(), id, cur.ID, "知识库不存在"); err != nil {
		writeError(w, err, r)
		return
	}
	x, err := s.loadRepoForUser(s.roDB(), id, cur.ID)
	if err != nil {
		httpError(w, http.StatusNotFound, "知识库不存在")
		return
	}
	if in.Name != nil && strings.TrimSpace(*in.Name) != "" {
		x.Name = strings.TrimSpace(*in.Name)
	}
	if in.Description != nil {
		x.Description = *in.Description
	}
	if in.Icon != nil {
		x.Icon = *in.Icon
	}
	var homeDocPtr *string
	if x.HomeDocID != "" {
		curHome := x.HomeDocID
		homeDocPtr = &curHome
	}
	if in.HomeDocID != nil {
		hid := strings.TrimSpace(*in.HomeDocID)
		if hid == "" {
			homeDocPtr = nil
			x.HomeDocID = ""
		} else {
			var docID string
			if err := s.roDB().QueryRow(`SELECT id FROM nodes WHERE id = ? AND repo_id = ? AND type = 'doc' AND deleted_at IS NULL`, hid, id).Scan(&docID); err != nil {
				httpError(w, http.StatusBadRequest, "导读首页文档不存在或不属于该知识库")
				return
			}
			homeDocPtr = &hid
			x.HomeDocID = hid
		}
	}
	x.UpdatedAt = now()
	if _, err := s.db.Exec(`UPDATE repos SET name=?, description=?, icon=?, home_doc_id=?, tree_ver=tree_ver+1, updated_at=? WHERE id=?`,
		x.Name, x.Description, x.Icon, homeDocPtr, x.UpdatedAt, id); err != nil {
		serverError(w, r, err)
		return
	}
	s.invalidateRepoCaches(id)
	writeJSON(w, http.StatusOK, x)
}

func (s *Server) deleteRepo(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	if err := s.requireRepoOwner(s.roDB(), id, cur.ID, "知识库不存在"); err != nil {
		writeError(w, err, r)
		return
	}
	res, err := s.db.Exec(`UPDATE repos SET deleted_at = ?, tree_ver = tree_ver + 1 WHERE id = ? AND owner_id = ? AND deleted_at IS NULL`, now(), id, cur.ID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		httpError(w, http.StatusNotFound, "知识库不存在")
		return
	}
	s.invalidateRepoCaches(id)
	ok(w)
}

func (s *Server) repoTree(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	id := r.PathValue("id")
	nodes, err := s.treeNodesForUser(s.roDB(), id, cur.ID)
	if err != nil {
		writeError(w, err, r)
		return
	}
	writeJSON(w, http.StatusOK, nodes)
}

func (s *Server) treeNodes(repoID string) ([]Node, error) {
	if s != nil && s.db != nil {
		snap, err := s.getRepoTreeSnap(s.roDB(), repoID)
		if err == nil && snap != nil {
			return snap.cloneNodes(), nil
		}
		if errors.Is(err, sql.ErrNoRows) {
			return []Node{}, nil
		}
	}
	return loadTreeNodesUncached(s.roDB(), repoID)
}

func loadTreeNodesUncached(q querier, repoID string) ([]Node, error) {
	rows, err := q.Query(`SELECT id, repo_id, parent_id, type, title, icon, sort, created_at, updated_at FROM nodes
WHERE repo_id = ? AND type IN ('doc', 'table') AND deleted_at IS NULL ORDER BY sort, created_at`, repoID)
	if err != nil {
		return nil, err
	}
	out := []Node{}
	idxByID := map[string]int{}
	for rows.Next() {
		var n Node
		if err := rows.Scan(&n.ID, &n.RepoID, &n.ParentID, &n.Type, &n.Title, &n.Icon, &n.Sort, &n.CreatedAt, &n.UpdatedAt); err != nil {
			rows.Close()
			return nil, err
		}
		idxByID[n.ID] = len(out)
		out = append(out, n)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(out) > 0 {
		tagRows, err := q.Query(`SELECT nt.node_id, nt.tag
FROM node_tags nt
JOIN nodes n ON n.id = nt.node_id
WHERE n.repo_id = ? AND n.type IN ('doc', 'table') AND n.deleted_at IS NULL
ORDER BY nt.tag`, repoID)
		if err != nil {
			return nil, err
		}
		defer tagRows.Close()
		for tagRows.Next() {
			var nid, tag string
			if err := tagRows.Scan(&nid, &tag); err != nil {
				return nil, err
			}
			if idx, ok := idxByID[nid]; ok {
				out[idx].Tags = append(out[idx].Tags, tag)
			}
		}
		if err := tagRows.Err(); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// ---- Repo Collaborators (/api/repos/{id}/members*) ----

func (s *Server) listRepoMembersData(q querier, repoID string) ([]RepoMember, error) {
	var owner RepoMember
	err := q.QueryRow(`SELECT u.id, u.username, u.display_name, u.avatar, r.created_at
FROM repos r
JOIN users u ON u.id = r.owner_id
WHERE r.id = ? AND r.deleted_at IS NULL`, repoID).
		Scan(&owner.UserID, &owner.Username, &owner.DisplayName, &owner.Avatar, &owner.CreatedAt)
	if err != nil {
		return nil, err
	}
	if owner.DisplayName == "" {
		owner.DisplayName = owner.Username
	}
	owner.Role = string(RoleOwner)

	out := []RepoMember{owner}
	rows, err := q.Query(`SELECT u.id, u.username, u.display_name, u.avatar, rm.role, rm.created_at
FROM repo_members rm
JOIN users u ON u.id = rm.user_id
WHERE rm.repo_id = ?
ORDER BY rm.created_at ASC, u.username ASC`, repoID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var m RepoMember
		if err := rows.Scan(&m.UserID, &m.Username, &m.DisplayName, &m.Avatar, &m.Role, &m.CreatedAt); err != nil {
			return nil, err
		}
		if m.DisplayName == "" {
			m.DisplayName = m.Username
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// GET /api/repos/{id}/members (requireAuth, requires viewer+)
func (s *Server) listRepoMembers(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	repoID := r.PathValue("id")
	if _, err := s.requireRepoRead(s.roDB(), repoID, cur.ID, "知识库不存在"); err != nil {
		writeError(w, err, r)
		return
	}
	members, err := s.listRepoMembersData(s.roDB(), repoID)
	if errors.Is(err, sql.ErrNoRows) {
		httpError(w, http.StatusNotFound, "知识库不存在")
		return
	} else if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"members": members})
}

// POST /api/repos/{id}/members (requireAuth, requires owner)
func (s *Server) addRepoMember(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	repoID := r.PathValue("id")
	if err := s.requireRepoOwner(s.roDB(), repoID, cur.ID, "知识库不存在"); err != nil {
		writeError(w, err, r)
		return
	}

	var in struct {
		Username string `json:"username"`
		UserID   string `json:"user_id"`
		Role     string `json:"role"`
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

	var (
		target *userRecord
		err    error
	)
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
		httpError(w, http.StatusBadRequest, "不能将知识库所有者添加为协作者")
		return
	}

	ts := now()
	if _, err := s.db.Exec(`INSERT INTO repo_members(repo_id, user_id, role, created_at)
VALUES(?, ?, ?, ?)
ON CONFLICT(repo_id, user_id) DO UPDATE SET role = excluded.role`,
		repoID, target.ID, role, ts); err != nil {
		serverError(w, r, err)
		return
	}
	s.invalidateRepoCaches(repoID)
	s.audit(cur.Username, "repo.member.add", repoID, s.clientIP(r), map[string]any{
		"user_id":  target.ID,
		"username": target.Username,
		"role":     role,
	})
	members, err := s.listRepoMembersData(s.roDB(), repoID)
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"members": members,
	})
}

// PATCH /api/repos/{id}/members/{uid} (requireAuth, requires owner)
func (s *Server) updateRepoMember(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	repoID, uid := r.PathValue("id"), r.PathValue("uid")
	if err := s.requireRepoOwner(s.roDB(), repoID, cur.ID, "知识库不存在"); err != nil {
		writeError(w, err, r)
		return
	}
	var in struct {
		Role string `json:"role"`
	}
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	role := strings.TrimSpace(in.Role)
	if role != string(RoleEditor) && role != string(RoleViewer) {
		httpError(w, http.StatusBadRequest, "无效的协作者角色（仅支持 editor 或 viewer）")
		return
	}
	if uid == cur.ID {
		httpError(w, http.StatusBadRequest, "不能修改知识库所有者的角色")
		return
	}
	res, err := s.db.Exec(`UPDATE repo_members SET role = ? WHERE repo_id = ? AND user_id = ?`, role, repoID, uid)
	if err != nil {
		serverError(w, r, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		httpError(w, http.StatusNotFound, "协作者不存在")
		return
	}
	s.invalidateRepoCaches(repoID)
	s.audit(cur.Username, "repo.member.update", repoID, s.clientIP(r), map[string]any{
		"user_id": uid,
		"role":    role,
	})
	ok(w)
}

// DELETE /api/repos/{id}/members/{uid} (requireAuth, owner OR uid == currentUser.ID)
func (s *Server) removeRepoMember(w http.ResponseWriter, r *http.Request) {
	cur := s.currentUser(r)
	repoID, uid := r.PathValue("id"), r.PathValue("uid")
	role := s.repoRoleAlive(s.roDB(), repoID, cur.ID)
	if !role.CanRead() {
		httpError(w, http.StatusNotFound, "知识库不存在")
		return
	}
	if role.IsOwner() {
		if uid == cur.ID {
			httpError(w, http.StatusBadRequest, "知识库所有者不能退出自己的知识库")
			return
		}
	} else if uid != cur.ID {
		httpError(w, http.StatusForbidden, "仅知识库所有者可移除其他协作者")
		return
	}

	err := s.withTx(func(tx *sql.Tx) error {
		res, err := tx.Exec(`DELETE FROM repo_members WHERE repo_id = ? AND user_id = ?`, repoID, uid)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return errStatus(http.StatusNotFound, "协作者不存在")
		}
		_, err = tx.Exec(`DELETE FROM pins WHERE user_id = ? AND node_id IN (SELECT id FROM nodes WHERE repo_id = ?)`, uid, repoID)
		return err
	})
	if err != nil {
		writeError(w, err, r)
		return
	}
	s.invalidateRepoCaches(repoID)
	s.audit(cur.Username, "repo.member.remove", repoID, s.clientIP(r), map[string]any{"user_id": uid})
	ok(w)
}
