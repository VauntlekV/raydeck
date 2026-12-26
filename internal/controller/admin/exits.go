package admin

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"raydeck/internal/protocol"
	"slices"
	"strings"
	"time"
	"unicode"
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

type exitNetwork struct {
	ListenIP          string   `json:"listenIp"`
	OutboundIPv4      string   `json:"outboundIpv4"`
	OutboundIPv6      string   `json:"outboundIpv6"`
	WhitelistEnabled  *bool    `json:"whitelistEnabled"`
	WhitelistMode     string   `json:"whitelistMode"`
	WhitelistExtraIPs []string `json:"whitelistExtraIps"`
}
type managedExit struct {
	exitNetwork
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

func validExitCredential(proto, credential string) bool {
	if credential == "" || strings.IndexFunc(credential, func(c rune) bool { return unicode.IsSpace(c) || unicode.IsControl(c) }) >= 0 {
		return false
	}
	if proto == "socks" {
		user, pass, ok := strings.Cut(credential, ":")
		return ok && user != "" && pass != ""
	}
	return proto == "ss2022" || proto == "vless"
}

func (v managedExit) save(ctx context.Context, tx *sql.Tx, create bool, now int64) error {
	if !validExitCredential(v.Protocol, v.Credential) {
		return ErrInput
	}
	if v.IPStrategy == "" {
		v.IPStrategy = "auto"
	}
	if !valid(v.Name) || !protocol.CustomTag(v.Tag) || v.ListenPort < 1 || v.ListenPort > 65535 ||
		!slices.Contains([]string{"auto", "ipv4_only", "ipv6_only", "ipv4_first", "ipv6_first", "warp"}, v.IPStrategy) {
		return ErrInput
	}
	for _, field := range []*string{&v.ListenIP, &v.OutboundIPv4, &v.OutboundIPv6} {
		if *field == "" {
			continue
		}
		ip, ok := protocol.UnicastIP(*field)
		if !ok || field == &v.OutboundIPv4 && !ip.Is4() || field == &v.OutboundIPv6 && !ip.Is6() {
			return ErrInput
		}
		*field = ip.String()
	}
	if v.Address == "" {
		v.Address = v.ListenIP
	}
	if v.IPStrategy == "ipv4_only" && v.OutboundIPv6 != "" || v.IPStrategy == "ipv6_only" && v.OutboundIPv4 != "" || len(v.WhitelistExtraIPs) > 64 {
		return ErrInput
	}
	extra, ok := protocol.NormalizeWhitelistIPs(v.WhitelistExtraIPs)
	if !ok {
		return ErrInput
	}
	if v.WhitelistMode == "" {
		v.WhitelistMode = "all_edges"
		if v.WhitelistEnabled == nil {
			v.WhitelistEnabled = v.AllowOnlyDeployedEdges
			if v.WhitelistEnabled != nil && *v.WhitelistEnabled {
				v.WhitelistMode = "deployed_edges"
			}
		}
	}
	if v.WhitelistMode != "all_edges" && v.WhitelistMode != "deployed_edges" {
		return ErrInput
	}
	restricted := v.WhitelistEnabled == nil || *v.WhitelistEnabled
	var node string
	if err := tx.QueryRowContext(ctx, "SELECT id FROM nodes WHERE id=?", v.NodeID).Scan(&node); err != nil {
		return err
	}
	// Every supported exit protocol listens on TCP.
	if v.Enabled == nil || *v.Enabled {
		var conflict bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM managed_exits WHERE node_id=?1 AND id!=?2 AND enabled=1 AND listen_port=?3 AND (listen_ip='' OR ?4='' OR listen_ip=?4))`, v.NodeID, v.ID, v.ListenPort, v.ListenIP).Scan(&conflict); err != nil {
			return err
		}
		if conflict {
			return ErrConflict
		}
	}
	o := outbound{ManagedExitID: v.ID, Name: v.Name, Tag: v.Tag, Protocol: v.Protocol, Address: v.Address, Port: v.ListenPort, Credential: v.Credential}
	if create {
		o.ID = rand.Text()
	} else {
		if err := tx.QueryRowContext(ctx, "SELECT outbound_id,node_id FROM outbound_meta JOIN managed_exits ON managed_exit_id=id WHERE managed_exit_id=?", v.ID).Scan(&o.ID, &node); err != nil {
			return err
		}
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO managed_exits(id,node_id,name,tag,protocol,listen_port,address,credential,ip_strategy,allow_only_deployed_edges,enabled,updated_at,
 listen_ip,outbound_ipv4,outbound_ipv6,whitelist_enabled,whitelist_mode,whitelist_extra_ips_json)
 VALUES(?,?,?,?,?,?,?,?,?,?,coalesce(?,1),?,?,?,?,?,?,?)
ON CONFLICT(id) DO UPDATE SET node_id=excluded.node_id,name=excluded.name,tag=excluded.tag,protocol=excluded.protocol,
listen_port=excluded.listen_port,address=excluded.address,credential=excluded.credential,ip_strategy=excluded.ip_strategy,
listen_ip=excluded.listen_ip,outbound_ipv4=excluded.outbound_ipv4,outbound_ipv6=excluded.outbound_ipv6,
 whitelist_enabled=excluded.whitelist_enabled,whitelist_mode=excluded.whitelist_mode,whitelist_extra_ips_json=excluded.whitelist_extra_ips_json,
 allow_only_deployed_edges=excluded.allow_only_deployed_edges,enabled=excluded.enabled,updated_at=excluded.updated_at`,
		v.ID, v.NodeID, v.Name, v.Tag, v.Protocol, v.ListenPort, v.Address, v.Credential, v.IPStrategy, restricted && v.WhitelistMode == "deployed_edges", v.Enabled, now,
		v.ListenIP, v.OutboundIPv4, v.OutboundIPv6, restricted, v.WhitelistMode, stringList(extra))
	if err != nil {
		return err
	}
	if err = saveOutbound(ctx, tx, o, create, now); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO outbound_meta(outbound_id,source,managed_exit_id,credential) VALUES(?,'managed',?,?)
 ON CONFLICT(outbound_id) DO UPDATE SET credential=excluded.credential`, o.ID, v.ID, v.Credential)
	if err == nil && node != v.NodeID {
		err = autoExitSync(ctx, tx, node, now)
	}
	if err != nil {
		return err
	}
	return autoExitSync(ctx, tx, v.NodeID, now)
}
func autoExitSync(ctx context.Context, tx *sql.Tx, node string, now int64) error {
	state, err := exitState(ctx, tx, node)
	if err != nil {
		return err
	}
	if state.SyncState != "dirty" && state.SyncState != "failed" {
		return nil
	}
	_, err = queueExitSync(ctx, tx, node, now)
	if errors.Is(err, unsupportedExit) || errors.Is(err, errNodeBusy) {
		return nil
	}
	return err
}

func (s Service) exitRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /exits", func(w http.ResponseWriter, r *http.Request) {
		tx, err := s.DB.BeginTx(r.Context(), nil)
		if err != nil {
			fail(w, err)
			return
		}
		defer tx.Rollback()
		v, err := listExits(r.Context(), tx)
		result(w, v, err)
	})
	m.HandleFunc("POST /nodes/{id}/exits/sync", func(w http.ResponseWriter, r *http.Request) {
		var reply exitRelease
		err := s.write(r.Context(), func(tx *sql.Tx, t time.Time) error {
			var err error
			reply, err = queueExitSync(r.Context(), tx, r.PathValue("id"), 0)
			return err
		})
		result(w, reply, err)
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
		done(w, s.write(ctx, func(tx *sql.Tx, t time.Time) error {
			var node string
			if err := tx.QueryRowContext(ctx, "DELETE FROM managed_exits WHERE id=? RETURNING node_id", id).Scan(&node); err != nil {
				return err
			}
			return autoExitSync(ctx, tx, node, t.UnixMilli())
		}))
	})
}
