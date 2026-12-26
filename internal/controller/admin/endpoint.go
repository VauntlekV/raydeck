package admin

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"raydeck/internal/protocol"
	"time"
)

var unsupportedInbound = errors.New("inbound publisher unavailable")

func (s Service) endpointRoutes(m *http.ServeMux) {
	m.HandleFunc("PUT /routes/{id}/endpoint", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			protocol.InboundEdit
			Version int `json:"version"`
		}](w, r)
		if !ok {
			return
		}
		if v.Transport == "" {
			v.Transport = "tcp"
		}
		if !v.Valid() || v.Tag != "" {
			fail(w, ErrInput)
			return
		}
		ctx, route := r.Context(), r.PathValue("id")
		err := s.write(ctx, func(tx *sql.Tx, _ time.Time) error {
			var node string
			var capable, busy bool
			var version int
			err := tx.QueryRowContext(ctx, `SELECT node_id,inbound_tag,
   EXISTS(SELECT 1 FROM inbound_publishers WHERE node=active_routes.node_id),
   EXISTS(SELECT 1 FROM releases WHERE node=active_routes.node_id AND state='pending') OR
   EXISTS(SELECT 1 FROM node_core_jobs WHERE node_id=active_routes.node_id AND state IN ('pending','running')),
   coalesce((SELECT max(version) FROM releases WHERE node=active_routes.node_id),0) FROM active_routes WHERE id=?`, route).Scan(&node, &v.Tag, &capable, &busy, &version)
			if err != nil {
				return err
			}
			if !capable {
				return unsupportedInbound
			}
			if busy {
				return errNodeBusy
			}
			if version != v.Version {
				return ErrConflict
			}
			data, err := json.Marshal(v.InboundEdit)
			if err != nil {
				return err
			}
			if _, err = tx.ExecContext(ctx, "INSERT INTO releases VALUES(?,?,'','pending')", node, version+1); err != nil {
				return err
			}
			_, err = tx.ExecContext(ctx, "INSERT INTO inbound_edits VALUES(?,?,?,?,?,?)", node, version+1, route, string(data), v.Listen, v.ServerPort)
			return err
		})
		if err == unsupportedInbound {
			respond(w, 409, map[string]string{"error": "inbound_unsupported"})
			return
		}
		done(w, err)
	})
	m.HandleFunc("GET /routes/{id}/endpoint", func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			protocol.Endpoint
			Version    int    `json:"version"`
			PortError  string `json:"portError,omitempty"`
			State      string `json:"state"`
			NodeBusy   bool   `json:"nodeBusy,omitempty"`
			Listen     string `json:"listen"`
			ServerPort int    `json:"serverPort"`
		}
		ctx, route := r.Context(), r.PathValue("id")
		tx, err := s.DB.BeginTx(ctx, nil)
		if err != nil {
			fail(w, err)
			return
		}
		defer tx.Rollback()
		err = tx.QueryRowContext(ctx, `SELECT coalesce((SELECT max(version) FROM releases WHERE node=active_routes.node_id),0),
   coalesce((SELECT state FROM inbound_edits JOIN releases USING(node,version) WHERE route=?1 ORDER BY version DESC LIMIT 1),''),
   coalesce((SELECT reason FROM inbound_edits LEFT JOIN release_errors USING(node,version) WHERE route=?1 ORDER BY version DESC LIMIT 1),''),
   EXISTS(SELECT 1 FROM releases WHERE node=active_routes.node_id AND state='pending'
     AND NOT EXISTS(SELECT 1 FROM inbound_edits i WHERE i.node=releases.node AND i.version=releases.version AND i.route=?1))
   OR EXISTS(SELECT 1 FROM node_core_jobs WHERE node_id=active_routes.node_id AND state IN ('pending','running'))
   FROM active_routes WHERE id=?1`, route).Scan(&v.Version, &v.State, &v.PortError, &v.NodeBusy)
		if err != nil {
			fail(w, err)
			return
		}
		err = tx.QueryRowContext(ctx, `SELECT host,port,sni,public_key,short_id,transport,client_flow,x_path,x_host,x_mode,coalesce(a.listen,''),coalesce(a.server_port,0)
  FROM endpoints LEFT JOIN (SELECT * FROM inbound_edits JOIN releases USING(node,version) WHERE route=?1 AND state='applied' ORDER BY version DESC LIMIT 1) a USING(route) WHERE route=?1`, route).Scan(&v.Host, &v.Port, &v.SNI, &v.PublicKey, &v.ShortID, &v.Transport, &v.ClientFlow, &v.XPath, &v.XHost, &v.XMode, &v.Listen, &v.ServerPort)
		if err == sql.ErrNoRows {
			err = nil
		}
		result(w, v, err)
	})
}

// FinishInbound is part of the same transaction as the release acknowledgement.
func FinishInbound(ctx context.Context, tx *sql.Tx, node string, version int, applied bool) error {
	var route, payload string
	err := tx.QueryRowContext(ctx, "SELECT route,payload FROM inbound_edits WHERE node=? AND version=?", node, version).Scan(&route, &payload)
	if err == sql.ErrNoRows {
		return nil
	}
	if err != nil || payload == "" {
		return err
	}
	if applied {
		var v protocol.InboundEdit
		if err = json.Unmarshal([]byte(payload), &v); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO endpoints(route,host,port,sni,public_key,short_id,transport,client_flow,x_path,x_host,x_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(route) DO UPDATE SET host=excluded.host,port=excluded.port,sni=excluded.sni,public_key=excluded.public_key,short_id=excluded.short_id,transport=excluded.transport,client_flow=excluded.client_flow,x_path=excluded.x_path,x_host=excluded.x_host,x_mode=excluded.x_mode`, route, v.Host, v.Port, v.SNI, v.PublicKey, v.ShortID, v.Transport, v.ClientFlow, v.XPath, v.XHost, v.XMode)
		if err != nil {
			return err
		}
		if v.ClientFlow != "" {
			flow := v.ClientFlow
			if flow == "none" {
				flow = ""
			}
			if _, err = tx.ExecContext(ctx, "UPDATE identities SET flow=? WHERE assignment IN (SELECT assignment FROM policies WHERE route_id=?)", flow, route); err != nil {
				return err
			}
		}
	}
	_, err = tx.ExecContext(ctx, "UPDATE inbound_edits SET payload='' WHERE node=? AND version=?", node, version)
	return err
}
