package admin

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"raydeck/internal/protocol"
	"sync"
	"time"
)

var unsupportedCore = errors.New("core unsupported")

func (s Service) coreRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /core/nodes", s.coreNodes)
	m.HandleFunc("POST /nodes/{id}/core/jobs", s.enqueueCore)
	m.HandleFunc("GET /nodes/{id}/core/jobs", s.coreJobs)
	m.HandleFunc("GET /core/jobs/{jobId}", s.coreJobs)
	var mu sync.Mutex
	var cached []coreRelease
	var expires time.Time
	m.HandleFunc("GET /core/releases", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		msg := ""
		if !s.Now().Before(expires) {
			var err error
			cached, err = loadCoreReleases(r.Context())
			if err != nil {
				cached = []coreRelease{}
				msg = "无法获取 GitHub 发布列表"
			} else {
				expires = s.Now().Add(10 * time.Minute)
			}
		}
		respond(w, 200, map[string]any{"releases": cached, "error": msg})
	})
}

type coreRelease struct {
	Tag         string `json:"tag"`
	PublishedAt string `json:"publishedAt"`
	Prerelease  bool   `json:"prerelease"`
}

func loadCoreReleases(ctx context.Context) ([]coreRelease, error) {
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", "https://api.github.com/repos/XTLS/Xray-core/releases?per_page=10", nil)
	if err != nil {
		return nil, err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, errors.New(resp.Status)
	}
	var data []struct {
		Tag        string `json:"tag_name"`
		Published  string `json:"published_at"`
		Prerelease bool
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&data); err != nil {
		return nil, err
	}
	releases := []coreRelease{}
	for _, v := range data[:min(len(data), 10)] {
		releases = append(releases, coreRelease{v.Tag, v.Published, v.Prerelease})
	}
	return releases, nil
}

// ExpireCoreJobs never replays a job whose side effects are unknown.
func ExpireCoreJobs(ctx context.Context, db interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}, node string, now time.Time) error {
	q := `UPDATE node_core_jobs SET state='failed',updated_at=?,error='任务执行超时，未收到节点回执'
 WHERE state='running' AND (
 (action IN ('inspect','fetch_config','fetch_logs') AND updated_at<=?) OR
 (action IN ('restart_xray','update_geodata','upgrade_xray') AND updated_at<=?))`
	args := []any{now.UnixMilli(), now.Add(-3 * time.Minute).UnixMilli(), now.Add(-15 * time.Minute).UnixMilli()}
	if node != "" {
		q += " AND node_id=?"
		args = append(args, node)
	}
	_, err := db.ExecContext(ctx, q, args...)
	return err
}

func (s Service) enqueueCore(w http.ResponseWriter, r *http.Request) {
	type coreParams struct {
		Version *string `json:"version,omitempty"`
		Service *string `json:"service,omitempty"`
		Lines   *int    `json:"lines,omitempty"`
	}
	v, ok := read[struct {
		Action string `json:"action"`
		coreParams
	}](w, r)
	if !ok {
		return
	}
	valid := false
	switch v.Action {
	case "inspect", "fetch_config", "restart_xray", "update_geodata":
		valid = v.coreParams == (coreParams{})
	case "upgrade_xray":
		valid = v.Service == nil && v.Lines == nil && v.Version != nil && (*v.Version == "latest" || protocol.CoreTag.MatchString(*v.Version))
	case "fetch_logs":
		valid = v.Version == nil && (v.Service == nil || *v.Service == "agent" || *v.Service == "xray") && (v.Lines == nil || *v.Lines >= 10 && *v.Lines <= 200)
	}
	if !valid {
		fail(w, ErrInput)
		return
	}
	change := v.Action == "restart_xray" || v.Action == "upgrade_xray" || v.Action == "update_geodata"
	node, id := r.PathValue("id"), rand.Text()
	params, _ := json.Marshal(v.coreParams)
	err := s.write(r.Context(), func(tx *sql.Tx, now time.Time) error {
		if err := ExpireCoreJobs(r.Context(), tx, node, now); err != nil {
			return err
		}
		var enabled, busy bool
		err := tx.QueryRowContext(r.Context(), `SELECT EXISTS(SELECT 1 FROM core_publishers WHERE node=?),EXISTS(SELECT 1 FROM node_core_jobs WHERE node_id=? AND state IN ('pending','running') AND action IN ('restart_xray','upgrade_xray','update_geodata')) OR EXISTS(SELECT 1 FROM releases WHERE node=? AND state='pending')`, node, node, node).Scan(&enabled, &busy)
		if err != nil {
			return err
		}
		if !enabled {
			return unsupportedCore
		}
		if change && busy {
			return ErrConflict
		}
		_, err = tx.ExecContext(r.Context(), `INSERT INTO node_core_jobs(id,node_id,action,params_json,created_at,updated_at) VALUES(?,?,?,?,?,?)`, id, node, v.Action, string(params), now.UnixMilli(), now.UnixMilli())
		return err
	})
	created(w, id, err)
}

const coreJobSummary = `'id',j.id,'nodeId',j.node_id,'action',j.action,'state',j.state,'message',coalesce(json_extract(j.output_json,'$.message'),''),'error',j.error,'createdAt',j.created_at,'updatedAt',j.updated_at`

func (s Service) coreJobs(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if err := ExpireCoreJobs(r.Context(), s.DB, r.PathValue("id"), s.Now()); err != nil {
		fail(w, err)
		return
	}
	const query = `SELECT json_object(` + coreJobSummary + `, 'params',json(j.params_json),'logs',coalesce(json_extract(j.output_json,'$.logs'),''),'configBody',coalesce(json_extract(j.output_json,'$.configBody'),'')) FROM node_core_jobs j WHERE `
	if id := r.PathValue("jobId"); id != "" {
		var data string
		err := s.DB.QueryRowContext(r.Context(), query+"id=?", id).Scan(&data)
		result(w, json.RawMessage(data), err)
		return
	}
	rows, err := s.DB.QueryContext(r.Context(), query+"node_id=? ORDER BY created_at DESC,rowid DESC LIMIT 20", r.PathValue("id"))
	if err != nil {
		fail(w, err)
		return
	}
	defer rows.Close()
	list := []json.RawMessage{}
	for rows.Next() {
		var data string
		if err = rows.Scan(&data); err != nil {
			fail(w, err)
			return
		}
		list = append(list, json.RawMessage(data))
	}
	result(w, list, rows.Err())
}

func (s Service) coreNodes(w http.ResponseWriter, r *http.Request) {
	now := s.Now()
	if err := ExpireCoreJobs(r.Context(), s.DB, "", now); err != nil {
		fail(w, err)
		return
	}
	rows, err := s.DB.QueryContext(r.Context(), `SELECT n.id,n.major,n.minor,n.last_seen,coalesce(m.ready,0),
 n.id IN (SELECT node FROM publishers),n.id IN (SELECT node FROM routing_publishers),n.id IN (SELECT node FROM core_publishers),
 coalesce(c.reported_at,0),coalesce(c.payload_json,'null'),coalesce((SELECT json_object(`+coreJobSummary+`) FROM node_core_jobs j WHERE j.node_id=n.id ORDER BY created_at DESC,rowid DESC LIMIT 1),'null')
 FROM nodes n LEFT JOIN managed_nodes m ON n.id=m.node_id LEFT JOIN node_core_status c ON n.id=c.node_id ORDER BY n.id`)
	if err != nil {
		fail(w, err)
		return
	}
	defer rows.Close()
	list := []map[string]any{}
	for rows.Next() {
		var id, status, job string
		var major, minor int
		var seen, at int64
		var managed, publisher, routing, core bool
		if err = rows.Scan(&id, &major, &minor, &seen, &managed, &publisher, &routing, &core, &at, &status, &job); err != nil {
			fail(w, err)
			return
		}
		timeout := protocol.Timeout
		if managed && minor >= 2 {
			timeout = protocol.ManagedTimeout
		}
		state := "online"
		switch {
		case major == 0 && minor == 0 && seen == 0:
			state = "waiting"
		case now.Sub(time.UnixMilli(seen)) >= timeout:
			state = "offline"
		case major != protocol.Major:
			state = "incompatible"
		}
		list = append(list, map[string]any{"nodeId": id, "nodeStatus": state, "managed": managed, "publisher": publisher, "routingCapable": routing, "coreCapable": core, "reportedAt": at, "status": json.RawMessage(status), "latestJob": json.RawMessage(job)})
	}
	result(w, list, rows.Err())
}
