package admin

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"net/http"
	"raydeck/internal/protocol"
	"slices"
	"strings"
	"time"
)

func xrayProtocol(name string) string {
	if name == "ss2022" {
		return "shadowsocks"
	}
	return name
}
func generateOutbound(v outbound) (string, error) {
	if v.Port < 1 || v.Port > 65535 {
		return "", ErrInput
	}
	server := map[string]any{"address": v.Address, "port": v.Port}
	switch v.Protocol {
	case "socks", "http":
		if v.Credential != "" {
			user, pass, _ := strings.Cut(v.Credential, ":")
			server["user"], server["pass"] = user, pass
		}
	case "vless":
		server["id"], server["encryption"] = v.Credential, "none"
	case "ss2022", "shadowsocks":
		server["method"] = "2022-blake3-aes-256-gcm"
		server["password"] = v.Credential
	case "trojan":
		server["password"] = v.Credential
	default:
		return "", ErrInput
	}
	data, err := json.Marshal(map[string]any{"tag": v.Tag, "protocol": xrayProtocol(v.Protocol), "settings": server})
	return string(data), err
}

type managedExit struct {
	ID                     string `json:"id"`
	NodeID                 string `json:"nodeId"`
	Name                   string `json:"name"`
	Tag                    string `json:"tag"`
	Protocol               string `json:"protocol"`
	ListenPort             int    `json:"listenPort"`
	Address                string `json:"address"`
	Credential             string `json:"credential"`
	IPStrategy             string `json:"ipStrategy"`
	AllowOnlyDeployedEdges *bool  `json:"allowOnlyDeployedEdges"`
	Enabled                *bool  `json:"enabled"`
	UpdatedAt              int64  `json:"updatedAt"`
}

func (v managedExit) save(ctx context.Context, tx *sql.Tx, create bool, now int64) error {
	if v.IPStrategy == "" {
		v.IPStrategy = "auto"
	}
	if !valid(v.Name) || !protocol.CustomTag(v.Tag) || v.ListenPort < 1 || v.ListenPort > 65535 ||
		!slices.Contains([]string{"ss2022", "vless", "socks"}, v.Protocol) ||
		!slices.Contains([]string{"auto", "ipv4_only", "ipv6_only", "ipv4_first", "ipv6_first", "warp"}, v.IPStrategy) {
		return ErrInput
	}
	var node string
	if err := tx.QueryRowContext(ctx, "SELECT id FROM nodes WHERE id=?", v.NodeID).Scan(&node); err != nil {
		return err
	}
	o := outbound{ManagedExitID: v.ID, Name: v.Name, Tag: v.Tag, Protocol: v.Protocol, Address: v.Address, Port: v.ListenPort, Credential: v.Credential}
	if create {
		o.ID = rand.Text()
	} else {
		if err := tx.QueryRowContext(ctx, "SELECT outbound_id FROM outbound_meta WHERE managed_exit_id=?", v.ID).Scan(&o.ID); err != nil {
			return err
		}
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO managed_exits VALUES(?,?,?,?,?,?,?,?,?,coalesce(?,1),coalesce(?,1),?)
ON CONFLICT(id) DO UPDATE SET node_id=excluded.node_id,name=excluded.name,tag=excluded.tag,protocol=excluded.protocol,
listen_port=excluded.listen_port,address=excluded.address,credential=excluded.credential,ip_strategy=excluded.ip_strategy,
allow_only_deployed_edges=excluded.allow_only_deployed_edges,enabled=excluded.enabled,updated_at=excluded.updated_at`,
		v.ID, v.NodeID, v.Name, v.Tag, v.Protocol, v.ListenPort, v.Address, v.Credential, v.IPStrategy, v.AllowOnlyDeployedEdges, v.Enabled, now)
	if err != nil {
		return err
	}
	if err = saveOutbound(ctx, tx, o, create, now); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO outbound_meta(outbound_id,source,managed_exit_id,credential) VALUES(?,'managed',?,?)
 ON CONFLICT(outbound_id) DO UPDATE SET credential=excluded.credential`, o.ID, v.ID, v.Credential)
	return err
}
func (s Service) exitRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /exits", func(w http.ResponseWriter, r *http.Request) {
		v, err := query(r.Context(), s.DB, `SELECT id,node_id,name,tag,protocol,listen_port,address,credential,ip_strategy,allow_only_deployed_edges,enabled,updated_at FROM managed_exits ORDER BY tag`, func(rows *sql.Rows, x *managedExit) error {
			return rows.Scan(&x.ID, &x.NodeID, &x.Name, &x.Tag, &x.Protocol, &x.ListenPort, &x.Address, &x.Credential, &x.IPStrategy, &x.AllowOnlyDeployedEdges, &x.Enabled, &x.UpdatedAt)
		})
		result(w, v, err)
	})
	for _, pattern := range []string{"POST /exits", "PUT /exits/{id}"} {
		m.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			v, ok := read[managedExit](w, r)
			if !ok {
				return
			}
			create := r.Method == "POST"
			v.ID = r.PathValue("id")
			if create {
				v.ID = rand.Text()
			}
			err := s.write(r.Context(), func(tx *sql.Tx, t time.Time) error { return v.save(r.Context(), tx, create, t.UnixMilli()) })
			if create {
				created(w, v.ID, err)
			} else {
				done(w, err)
			}
		})
	}
	m.HandleFunc("DELETE /exits/{id}", func(w http.ResponseWriter, r *http.Request) {
		ctx, id := r.Context(), r.PathValue("id")
		done(w, s.write(ctx, func(tx *sql.Tx, _ time.Time) error {
			return changed(tx.ExecContext(ctx, "DELETE FROM managed_exits WHERE id=?", id))
		}))
	})
}
