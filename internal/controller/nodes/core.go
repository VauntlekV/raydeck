package nodes

import (
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"raydeck/internal/controller/admin"
	"raydeck/internal/protocol"
	"time"
)

func (s Service) core(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	node, ok := clientNode(w, r)
	if !ok {
		return
	}
	var status *protocol.CoreStatus
	var out protocol.CoreJobResult
	if r.Method == "POST" {
		d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20))
		d.DisallowUnknownFields()
		var dst any = &out
		if r.URL.Path == protocol.CoreStatusPath {
			dst = &status
		}
		if d.Decode(dst) != nil || d.Decode(new(any)) != io.EOF {
			w.WriteHeader(400)
			return
		}
		if r.URL.Path == protocol.CoreJobsPath {
			if out.ID == "" || len(out.Logs) > 32<<10 || len(out.ConfigBody) > 256<<10 {
				w.WriteHeader(400)
				return
			}
			status = out.Status
		} else if status == nil {
			w.WriteHeader(400)
			return
		}
	}
	ctx := r.Context()
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		w.WriteHeader(500)
		return
	}
	defer tx.Rollback()
	if err := resolveNode(tx, &node); err != nil {
		w.WriteHeader(403)
		return
	}
	now := s.Now()
	var seen int64
	err = tx.QueryRowContext(ctx, `SELECT last_seen FROM nodes JOIN managed_nodes ON node_id=id JOIN core_publishers ON node=id WHERE id=? AND ready=1 AND major=?`, node, protocol.Major).Scan(&seen)
	if err != nil || now.Sub(time.UnixMilli(seen)) >= protocol.ManagedTimeout {
		w.WriteHeader(403)
		return
	}
	if err := admin.ExpireCoreJobs(ctx, tx, node, now); err != nil {
		w.WriteHeader(500)
		return
	}
	code := http.StatusNoContent
	var reply any = struct{}{}
	if r.Method == "GET" {
		var j protocol.CoreJob
		var params string
		err = tx.QueryRowContext(ctx, `UPDATE node_core_jobs SET state='running',updated_at=? WHERE id=(SELECT id FROM node_core_jobs WHERE node_id=? AND state='pending' ORDER BY created_at,rowid LIMIT 1) RETURNING id,action,params_json`, now.UnixMilli(), node).Scan(&j.ID, &j.Action, &params)
		if err == sql.ErrNoRows {
			err = nil
		} else if err == nil {
			err = json.Unmarshal([]byte(params), &j)
			reply = j
		}
	} else if out.ID != "" {
		state := "failed"
		if out.Success {
			state = "succeeded"
		}
		data, _ := json.Marshal(out)
		var id string
		err = tx.QueryRowContext(ctx, `UPDATE node_core_jobs SET state=?,output_json=?,error=?,updated_at=? WHERE id=? AND node_id=? AND state='running' RETURNING id`, state, string(data), out.Error, now.UnixMilli(), out.ID, node).Scan(&id)
		if err == sql.ErrNoRows {
			// 重传只确认相同的终态，不重放状态更新。
			status = nil
			var same bool
			err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM node_core_jobs WHERE id=? AND node_id=? AND state=? AND output_json=?)`, out.ID, node, state, string(data)).Scan(&same)
			if !same {
				code = http.StatusConflict
			}
		}
	}
	if err == nil && status != nil {
		data, _ := json.Marshal(status)
		_, err = tx.ExecContext(ctx, `INSERT INTO node_core_status VALUES(?,?,?) ON CONFLICT(node_id) DO UPDATE SET reported_at=excluded.reported_at,payload_json=excluded.payload_json WHERE excluded.reported_at>=reported_at`, node, status.ReportedAt, string(data))
	}
	if err != nil || tx.Commit() != nil {
		w.WriteHeader(500)
		return
	}
	if r.Method == "GET" {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(reply)
		return
	}
	w.WriteHeader(code)
}
