package admin

import (
	"database/sql"
	"errors"
	"net/http"
	"raydeck/internal/protocol"
	"time"
)

var unsupportedAgentUpdate = errors.New("agent update unsupported")

const AgentAutoUpdateSQL = `coalesce((SELECT value FROM controller_settings WHERE key='agent_auto_update'),'1')!='0'`

type AgentStatus struct {
	TelemetryCapable   bool   `json:"telemetryCapable"`
	AgentUpdateCapable bool   `json:"agentUpdateCapable"`
	AgentVersion       string `json:"agentVersion"`
	AgentUpdateState   string `json:"agentUpdateState"`
	AgentUpdateTarget  string `json:"agentUpdateTarget"`
	AgentUpdateError   string `json:"agentUpdateError"`
	AgentUpdateAt      int64  `json:"agentUpdateAt"`
}

const AgentStatusSQL = `EXISTS(SELECT 1 FROM telemetry_publishers WHERE node=nodes.id),
 EXISTS(SELECT 1 FROM agent_update_publishers WHERE node=nodes.id),nodes.agent_version,
 coalesce(u.state,''),coalesce(u.target_version,''),coalesce(u.error,''),coalesce(u.updated_at,0)`

func (s Service) setAgentAutoUpdate(w http.ResponseWriter, r *http.Request) {
	v, ok := read[struct {
		Enabled *bool `json:"enabled"`
	}](w, r)
	if !ok {
		return
	}
	if v.Enabled == nil {
		fail(w, ErrInput)
		return
	}
	value := "1"
	if !*v.Enabled {
		value = "0"
		s.Notify = nil
	}
	done(w, s.write(r.Context(), func(tx *sql.Tx, t time.Time) error {
		if _, err := tx.Exec(`INSERT INTO controller_settings VALUES('agent_auto_update',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, value); err != nil {
			return err
		}
		_, err := tx.Exec(`INSERT INTO audit_events(at,action,target,version,result) VALUES(?,'settings','agent_auto_update',0,?)`, t.UnixMilli(), value)
		return err
	}))
}

func (s Service) queueAgentUpdate(w http.ResponseWriter, r *http.Request) {
	if !protocol.IsReleaseTag(s.Revision) {
		respond(w, 409, map[string]string{"error": "agent_update_unavailable"})
		return
	}
	id := r.PathValue("id")
	queued, skipped := []string{}, []string{}
	err := s.write(r.Context(), func(tx *sql.Tx, t time.Time) error {
		now := t.UnixMilli()
		if id != "" {
			var capable bool
			var version string
			if err := tx.QueryRow("SELECT agent_version,EXISTS(SELECT 1 FROM agent_update_publishers WHERE node=id) FROM nodes WHERE id=?", id).Scan(&version, &capable); err != nil {
				return err
			}
			if !capable {
				return unsupportedAgentUpdate
			}
			if version == s.Revision {
				return nil
			}
			queued = append(queued, id)
		} else {
			rows, err := tx.Query(`SELECT id,coalesce(u.state IN ('updating','restarting') AND u.updated_at>=?,0)
 FROM nodes JOIN agent_update_publishers ON node=id LEFT JOIN node_agent_updates u ON u.node_id=id
 WHERE agent_version!=? ORDER BY id`, now-300000, s.Revision)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var node string
				var busy bool
				if err := rows.Scan(&node, &busy); err != nil {
					return err
				}
				if busy {
					skipped = append(skipped, node)
				} else {
					queued = append(queued, node)
				}
			}
			if err := rows.Err(); err != nil {
				return err
			}
		}
		for _, node := range queued {
			if _, err := tx.Exec(`INSERT INTO node_agent_updates(node_id,target_version,state,requested_at,updated_at) VALUES(?,?,'pending',?,?)
 ON CONFLICT(node_id) DO UPDATE SET target_version=excluded.target_version,state='pending',error='',attempts=0,requested_at=excluded.requested_at,updated_at=excluded.updated_at`, node, s.Revision, now, now); err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT INTO audit_events(at,action,target,version,result) VALUES(?,'agent-update',?,0,?)`, now, node, s.Revision); err != nil {
				return err
			}
		}
		return nil
	})
	if id != "" {
		done(w, err)
		return
	}
	result(w, map[string][]string{"queued": queued, "skipped": skipped}, err)
}
