package server

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
)

type Repo struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Description string  `json:"description"`
	Icon        string  `json:"icon"`
	HomeDocID   string  `json:"home_doc_id"`
	Sort        float64 `json:"sort"`
	DocCount    int     `json:"doc_count"`
	CreatedAt   int64   `json:"created_at"`
	UpdatedAt   int64   `json:"updated_at"`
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
	Sort              float64  `json:"sort"`
	CreatedAt         int64    `json:"created_at"`
	UpdatedAt         int64    `json:"updated_at"`
}

const repoHomeDocExpr = `COALESCE((SELECT h.id FROM nodes h WHERE h.id = r.home_doc_id AND h.repo_id = r.id AND h.type = 'doc' AND h.deleted_at IS NULL), '')`

func (s *Server) listRepos(w http.ResponseWriter, r *http.Request) {
	rows, err := s.roDB().Query(`
SELECT r.id, r.name, r.description, r.icon, ` + repoHomeDocExpr + `, r.sort, r.created_at, r.updated_at,
  (SELECT COUNT(*) FROM nodes n WHERE n.repo_id = r.id AND n.type = 'doc' AND n.deleted_at IS NULL)
FROM repos r WHERE r.deleted_at IS NULL ORDER BY r.sort, r.created_at`)
	if err != nil {
		serverError(w, r, err)
		return
	}
	defer rows.Close()
	out := []Repo{}
	for rows.Next() {
		var x Repo
		if err := rows.Scan(&x.ID, &x.Name, &x.Description, &x.Icon, &x.HomeDocID, &x.Sort, &x.CreatedAt, &x.UpdatedAt, &x.DocCount); err != nil {
			serverError(w, r, err)
			return
		}
		out = append(out, x)
	}
	if err := rows.Err(); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) loadRepo(id string) (*Repo, error) {
	var x Repo
	err := s.roDB().QueryRow(`SELECT r.id, r.name, r.description, r.icon, `+repoHomeDocExpr+`, r.sort, r.created_at, r.updated_at,
  (SELECT COUNT(*) FROM nodes n WHERE n.repo_id = r.id AND n.type = 'doc' AND n.deleted_at IS NULL)
FROM repos r WHERE r.id = ? AND r.deleted_at IS NULL`, id).
		Scan(&x.ID, &x.Name, &x.Description, &x.Icon, &x.HomeDocID, &x.Sort, &x.CreatedAt, &x.UpdatedAt, &x.DocCount)
	if err != nil {
		return nil, err
	}
	return &x, nil
}

func (s *Server) getRepo(w http.ResponseWriter, r *http.Request) {
	x, err := s.loadRepo(r.PathValue("id"))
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
	var in repoInput
	if err := readJSON(r, &in); err != nil || in.Name == nil || strings.TrimSpace(*in.Name) == "" {
		httpError(w, http.StatusBadRequest, "请填写知识库名称")
		return
	}
	x := Repo{ID: newID(), Name: strings.TrimSpace(*in.Name), CreatedAt: now()}
	x.UpdatedAt = x.CreatedAt
	if in.Description != nil {
		x.Description = *in.Description
	}
	if in.Icon != nil {
		x.Icon = *in.Icon
	}
	err := s.db.QueryRow(`INSERT INTO repos(id, name, description, icon, sort, created_at, updated_at)
VALUES(?, ?, ?, ?, (SELECT COALESCE(MAX(sort), 0) + 1 FROM repos), ?, ?) RETURNING sort`,
		x.ID, x.Name, x.Description, x.Icon, x.CreatedAt, x.UpdatedAt).Scan(&x.Sort)
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, x)
}

func (s *Server) updateRepo(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var in repoInput
	if err := readJSON(r, &in); err != nil {
		httpError(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	x, err := s.loadRepo(id)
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
		cur := x.HomeDocID
		homeDocPtr = &cur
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
	if _, err := s.db.Exec(`UPDATE repos SET name=?, description=?, icon=?, home_doc_id=?, updated_at=? WHERE id=?`,
		x.Name, x.Description, x.Icon, homeDocPtr, x.UpdatedAt, id); err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, x)
}

func (s *Server) deleteRepo(w http.ResponseWriter, r *http.Request) {
	res, err := s.db.Exec(`UPDATE repos SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL`, now(), r.PathValue("id"))
	if err != nil {
		serverError(w, r, err)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		httpError(w, http.StatusNotFound, "知识库不存在")
		return
	}
	ok(w)
}

func (s *Server) repoTree(w http.ResponseWriter, r *http.Request) {
	nodes, err := s.treeNodes(r.PathValue("id"))
	if err != nil {
		serverError(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, nodes)
}

func (s *Server) treeNodes(repoID string) ([]Node, error) {
	rows, err := s.roDB().Query(`SELECT id, repo_id, parent_id, type, title, icon, sort, created_at, updated_at FROM nodes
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
		tagRows, err := s.roDB().Query(`SELECT nt.node_id, nt.tag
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
