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

func (s Service) scheduleUpdate(tx *sql.Tx, id, version string, capable bool, now int64) (string, error) {
	if version == s.Revision {
		_, err := tx.Exec(`UPDATE node_agent_updates SET state='succeeded',error='',updated_at=? WHERE node_id=? AND target_version=? AND state!='succeeded'`, now, id, s.Revision)
		return "", err
	}
	if cmp, ok := protocol.CompareSemver(version, s.Revision); !capable || version != "" && (!ok || cmp >= 0) {
		return "", nil
	}
	var target, state string
	var attempts int
	var updated int64
	err := tx.QueryRow(`SELECT target_version,state,attempts,updated_at FROM node_agent_updates WHERE node_id=?`, id).Scan(&target, &state, &attempts, &updated)
	if err != nil && err != sql.ErrNoRows {
		return "", err
	}
	if (state == "updating" || state == "restarting") && now-updated > 300000 {
		_, err = tx.Exec(`UPDATE node_agent_updates SET state='failed',error='更新超时，未收到新版重连',updated_at=? WHERE node_id=?`, now, id)
		return "", err
	}
	if target == s.Revision && state == "pending" {
		_, err = tx.Exec(`UPDATE node_agent_updates SET state='updating',attempts=attempts+1,updated_at=? WHERE node_id=?`, now, id)
		return s.Revision, err
	}
	if target == s.Revision && (state != "failed" || attempts >= 3 || now-updated < 600000) {
		return "", nil
	}
	var auto bool
	if err := tx.QueryRow("SELECT " + admin.AgentAutoUpdateSQL).Scan(&auto); err != nil || !auto {
		return "", err
	}
	if target != s.Revision {
		attempts = 0
	}
	_, err = tx.Exec(`INSERT INTO node_agent_updates(node_id,target_version,state,attempts,requested_at,updated_at)
 VALUES(?,?,'updating',?,?,?) ON CONFLICT(node_id) DO UPDATE SET target_version=excluded.target_version,
 state='updating',error='',attempts=excluded.attempts,requested_at=excluded.requested_at,updated_at=excluded.updated_at`, id, s.Revision, attempts+1, now, now)
	return s.Revision, err
}

func (s Service) agentUpdate(w http.ResponseWriter, r *http.Request) {
	id, ok := clientNode(w, r)
	if !ok {
		return
	}
	var report protocol.AgentUpdateReport
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	dec.DisallowUnknownFields()
	if dec.Decode(&report) != nil || dec.Decode(new(any)) != io.EOF || !report.Valid() {
		w.WriteHeader(400)
		return
	}
	tx, err := s.DB.BeginTx(r.Context(), nil)
	if err != nil {
		w.WriteHeader(500)
		return
	}
	defer tx.Rollback()
	if resolveNode(tx, &id) != nil {
		w.WriteHeader(403)
		return
	}
	var seen int64
	var minor int
	now := s.Now()
	err = tx.QueryRow(`SELECT last_seen,minor FROM nodes JOIN managed_nodes ON node_id=id JOIN agent_update_publishers ON node=id WHERE id=? AND ready=1 AND major=?`, id, protocol.Major).Scan(&seen, &minor)
	if err != nil || now.Sub(time.UnixMilli(seen)) >= nodeTimeout(minor, true) {
		w.WriteHeader(403)
		return
	}
	// A delayed report must not undo a successful reconnect or a manual retry.
	res, err := tx.Exec(`UPDATE node_agent_updates SET state=?,error=?,updated_at=? WHERE node_id=? AND target_version=? AND (state='updating' OR (state='restarting' AND ?!='updating'))`, report.State, report.Error, now.UnixMilli(), id, report.Target, report.State)
	if err != nil {
		w.WriteHeader(500)
		return
	}
	if n, _ := res.RowsAffected(); n == 0 {
		var duplicate bool
		if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM node_agent_updates WHERE node_id=? AND target_version=? AND state=? AND error=?)`, id, report.Target, report.State, report.Error).Scan(&duplicate); err != nil || !duplicate {
			w.WriteHeader(409)
			return
		}
	}
	if tx.Commit() != nil {
		w.WriteHeader(500)
		return
	}
	w.WriteHeader(204)
}
