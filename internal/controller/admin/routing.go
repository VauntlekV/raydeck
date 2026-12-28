package admin

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"raydeck/internal/protocol"
	"slices"
	"time"
)

var unsupportedDefaultOutbound = errors.New("default outbound unavailable")
var unsupportedRouting = errors.New("routing publisher unavailable")

type outbound struct {
	Source        string   `json:"source"`
	ManagedExitID string   `json:"managedExitId,omitempty"`
	SortOrder     int      `json:"sortOrder"`
	Credential    string   `json:"credential,omitempty"`
	ID            string   `json:"id"`
	Tag           string   `json:"tag"`
	Name          string   `json:"name"`
	Protocol      string   `json:"protocol"`
	Address       string   `json:"address"`
	Port          int      `json:"port"`
	ConfigJSON    string   `json:"configJson"`
	Remark        string   `json:"remark"`
	NodeIDs       []string `json:"nodeIds"`
	UpdatedAt     int64    `json:"updatedAt"`
	RuleCount     int      `json:"ruleCount"`
}
type routingRule struct {
	ID                 string   `json:"id"`
	Name               string   `json:"name"`
	Enabled            bool     `json:"enabled"`
	Priority           int      `json:"priority"`
	OutboundTag        string   `json:"outboundTag"`
	Domains            []string `json:"domains"`
	IPs                []string `json:"ips"`
	Ports              string   `json:"ports"`
	Network            string   `json:"network"`
	Protocols          []string `json:"protocols"`
	InboundTags        []string `json:"inboundTags"`
	Remark             string   `json:"remark"`
	NodeIDs            []string `json:"nodeIds"`
	MemberIDs          []string `json:"memberIds"`
	UpdatedAt          int64    `json:"updatedAt"`
	AutoAttachOutbound bool     `json:"autoAttachOutbound,omitempty"`
}
type desiredRule struct {
	routingRule
	MemberNames   []string `json:"memberNames"`
	ResolvedUsers []string `json:"resolvedUsers"`
	ActiveOnNode  bool     `json:"activeOnNode"`
	SkipReason    string   `json:"skipReason"`
}
type desiredOutbound struct {
	ID       string `json:"id"`
	Tag      string `json:"tag"`
	Name     string `json:"name"`
	Protocol string `json:"protocol"`
	Address  string `json:"address"`
	Port     int    `json:"port"`
	Builtin  bool   `json:"builtin"`
}
type routingView struct {
	DefaultOutbound           string                      `json:"defaultOutbound"`
	DefaultOutboundActive     bool                        `json:"defaultOutboundActive"`
	DefaultOutboundSkipReason string                      `json:"defaultOutboundSkipReason,omitempty"`
	NodeID                    string                      `json:"nodeId"`
	RoutingCapable            bool                        `json:"routingCapable"`
	DefaultOutboundCapable    bool                        `json:"defaultOutboundCapable"`
	SyncState                 string                      `json:"syncState"`
	DesiredHash               string                      `json:"desiredHash"`
	AppliedHash               string                      `json:"appliedHash"`
	ReleaseVersion            int                         `json:"releaseVersion"`
	LastError                 string                      `json:"lastError"`
	ReportedAt                int64                       `json:"reportedAt"`
	ProbePending              bool                        `json:"probePending"`
	DesiredOutbounds          []desiredOutbound           `json:"desiredOutbounds"`
	LiveOutbounds             []protocol.OutboundProbe    `json:"liveOutbounds"`
	DesiredRules              []desiredRule               `json:"desiredRules"`
	LiveRules                 []protocol.ActiveRuleReport `json:"liveRules"`
}

func listOutbounds(ctx context.Context, db reader) ([]outbound, error) {
	return query(ctx, db, `SELECT id,tag,name,protocol,address,port,config_json,remark,updated_at,
 (SELECT count(*) FROM routing_rules WHERE outbound_tag=o.tag),
 (SELECT json_group_array(node_id ORDER BY node_id) FROM outbound_nodes WHERE outbound_id=o.id)
 ,coalesce(m.source,'external'),coalesce(m.managed_exit_id,''),coalesce(m.sort_order,0),coalesce(m.credential,'')
FROM outbounds o LEFT JOIN outbound_meta m ON m.outbound_id=o.id ORDER BY coalesce(m.sort_order,0),o.tag`, func(r *sql.Rows, o *outbound) error {
		var nodes string
		if err := r.Scan(&o.ID, &o.Tag, &o.Name, &o.Protocol, &o.Address, &o.Port, &o.ConfigJSON, &o.Remark, &o.UpdatedAt, &o.RuleCount, &nodes, &o.Source, &o.ManagedExitID, &o.SortOrder, &o.Credential); err != nil {
			return err
		}
		return json.Unmarshal([]byte(nodes), &o.NodeIDs)
	})
}
func listRules(ctx context.Context, db reader) ([]routingRule, error) {
	return query(ctx, db, `SELECT id,name,enabled,priority,outbound_tag,ports,network,remark,updated_at,
 domains_json,ips_json,protocols_json,inbound_tags_json,
 (SELECT json_group_array(node_id ORDER BY node_id) FROM routing_rule_nodes WHERE rule_id=r.id),
 (SELECT json_group_array(member_id ORDER BY member_id) FROM routing_rule_members WHERE rule_id=r.id)
 FROM routing_rules r ORDER BY priority,id`, func(r *sql.Rows, v *routingRule) error {
		var a, b, c, d, n, m string
		if err := r.Scan(&v.ID, &v.Name, &v.Enabled, &v.Priority, &v.OutboundTag, &v.Ports, &v.Network, &v.Remark, &v.UpdatedAt, &a, &b, &c, &d, &n, &m); err != nil {
			return err
		}
		for dst, raw := range map[*[]string]string{&v.Domains: a, &v.IPs: b, &v.Protocols: c, &v.InboundTags: d, &v.NodeIDs: n, &v.MemberIDs: m} {
			if err := json.Unmarshal([]byte(raw), dst); err != nil {
				return err
			}
		}
		return nil
	})
}
func stringList(list []string) string {
	if len(list) == 0 {
		return "[]"
	}
	data, _ := json.Marshal(list)
	return string(data)
}
func saveOutbound(ctx context.Context, tx *sql.Tx, v outbound, create bool, now int64) error {
	if v.ConfigJSON == "" {
		config, err := generateOutbound(v)
		if err != nil {
			return err
		}
		v.ConfigJSON = config
	}
	var raw map[string]json.RawMessage
	if !protocol.CustomTag(v.Tag) || !valid(v.Name) || v.Port < 0 || v.Port > 65535 || json.Unmarshal([]byte(v.ConfigJSON), &raw) != nil || raw == nil {
		return ErrInput
	}
	var proto string
	if p, ok := raw["protocol"]; ok {
		if json.Unmarshal(p, &proto) != nil || v.Protocol != "" && xrayProtocol(v.Protocol) != proto {
			return ErrInput
		}
		if v.Protocol == "" {
			v.Protocol = proto
		}
	}
	if !valid(v.Protocol) {
		return ErrInput
	}
	raw["tag"], _ = json.Marshal(v.Tag)
	raw["protocol"], _ = json.Marshal(xrayProtocol(v.Protocol))
	data, _ := json.Marshal(raw)
	if create {
		if _, err := tx.ExecContext(ctx, "INSERT INTO outbounds VALUES(?,?,?,?,?,?,?,?,?,?)", v.ID, v.Tag, v.Name, v.Protocol, v.Address, v.Port, string(data), v.Remark, now, now); err != nil {
			return err
		}
	} else {
		var old string
		if err := tx.QueryRowContext(ctx, "SELECT tag FROM outbounds WHERE id=?", v.ID).Scan(&old); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE outbounds SET tag=?,name=?,protocol=?,address=?,port=?,config_json=?,remark=?,updated_at=? WHERE id=?", v.Tag, v.Name, v.Protocol, v.Address, v.Port, string(data), v.Remark, now, v.ID); err != nil {
			return err
		}
		if old != v.Tag {
			if _, err := tx.ExecContext(ctx, "UPDATE node_meta SET default_outbound=? WHERE default_outbound=?", v.Tag, old); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, "UPDATE routing_rules SET outbound_tag=?,updated_at=? WHERE outbound_tag=?", v.Tag, now, old); err != nil {
				return err
			}
		}
		if v.ManagedExitID != "" {
			return nil
		}
	}
	return saveOutboundNodes(ctx, tx, v.ID, v.NodeIDs, create)
}

func saveOutboundNodes(ctx context.Context, tx *sql.Tx, id string, nodes []string, create bool) error {
	if !create {
		if _, err := tx.ExecContext(ctx, "DELETE FROM outbound_nodes WHERE outbound_id=?", id); err != nil {
			return err
		}
	}
	if len(nodes) == 0 {
		return nil
	}
	_, err := tx.ExecContext(ctx, "INSERT INTO outbound_nodes SELECT ?,value FROM json_each(?)", id, stringList(nodes))
	return err
}

func saveRule(ctx context.Context, tx *sql.Tx, v routingRule, create bool, now int64) error {
	if !valid(v.Name) || !valid(v.Domains...) || !valid(v.IPs...) || !valid(v.Protocols...) || !valid(v.InboundTags...) {
		return ErrInput
	}
	nodes := stringList(v.NodeIDs)
	if v.OutboundTag != "direct" && v.OutboundTag != "block" {
		var id string
		if err := tx.QueryRowContext(ctx, "SELECT id FROM outbounds WHERE tag=?", v.OutboundTag).Scan(&id); err != nil {
			if err == sql.ErrNoRows {
				return ErrInput
			}
			return err
		}
		if v.AutoAttachOutbound {
			if _, err := tx.ExecContext(ctx, "INSERT INTO outbound_nodes SELECT ?,value FROM json_each(?) WHERE true ON CONFLICT DO NOTHING", id, nodes); err != nil {
				return err
			}
		}
	}
	if v.Priority <= 0 {
		if err := tx.QueryRowContext(ctx, "SELECT coalesce((SELECT priority FROM routing_rules WHERE id=?),max(priority)+1,1) FROM routing_rules", v.ID).Scan(&v.Priority); err != nil {
			return err
		}
	}
	args := []any{v.Name, v.Enabled, v.Priority, v.OutboundTag, stringList(v.Domains), stringList(v.IPs), v.Ports, v.Network, stringList(v.Protocols), stringList(v.InboundTags), v.Remark, now, v.ID}
	if create {
		if _, err := tx.ExecContext(ctx, `INSERT INTO routing_rules(name,enabled,priority,outbound_tag,domains_json,ips_json,ports,network,protocols_json,inbound_tags_json,remark,updated_at,id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, append(args, now)...); err != nil {
			return err
		}
	} else {
		if err := changed(tx.ExecContext(ctx, `UPDATE routing_rules SET name=?,enabled=?,priority=?,outbound_tag=?,domains_json=?,ips_json=?,ports=?,network=?,protocols_json=?,inbound_tags_json=?,remark=?,updated_at=? WHERE id=?`, args...)); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM routing_rule_nodes WHERE rule_id=?", v.ID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "DELETE FROM routing_rule_members WHERE rule_id=?", v.ID); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO routing_rule_nodes SELECT ?,value FROM json_each(?)", v.ID, nodes); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, "INSERT INTO routing_rule_members SELECT ?,value FROM json_each(?)", v.ID, stringList(v.MemberIDs))
	return err
}

func (s Service) routingRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /outbounds", func(w http.ResponseWriter, r *http.Request) {
		v, e := listOutbounds(r.Context(), s.DB)
		result(w, v, e)
	})
	m.HandleFunc("GET /routing-rules", func(w http.ResponseWriter, r *http.Request) { v, e := listRules(r.Context(), s.DB); result(w, v, e) })
	for _, create := range []bool{true, false} {
		method, suffix := "PUT ", "/{id}"
		if create {
			method, suffix = "POST ", ""
		}
		m.HandleFunc(method+"/outbounds"+suffix, func(w http.ResponseWriter, r *http.Request) {
			input, ok := read[struct {
				outbound
				Credential *string `json:"credential"`
			}](w, r)
			if !ok {
				return
			}
			v := input.outbound
			if input.Credential != nil {
				v.Credential = *input.Credential
			}
			v.ID = r.PathValue("id")
			if create {
				v.ID = rand.Text()
			}
			ctx := r.Context()
			err := s.write(ctx, func(tx *sql.Tx, t time.Time) error {
				v.ManagedExitID = ""
				if !create {
					var managed bool
					var previous string
					if err := tx.QueryRowContext(ctx, "SELECT coalesce(m.source='managed',0),coalesce(m.credential,'') FROM outbounds o LEFT JOIN outbound_meta m ON m.outbound_id=o.id WHERE o.id=?", v.ID).Scan(&managed, &previous); err != nil {
						return err
					}
					if managed {
						return ErrConflict
					}
					if input.Credential == nil {
						v.Credential = previous
					}
				}
				if err := saveOutbound(ctx, tx, v, create, t.UnixMilli()); err != nil {
					return err
				}
				_, err := tx.ExecContext(ctx, "INSERT INTO outbound_meta(outbound_id,credential) VALUES(?,?) ON CONFLICT(outbound_id) DO UPDATE SET credential=excluded.credential", v.ID, v.Credential)
				return err
			})
			if create {
				created(w, v.ID, err)
			} else {
				done(w, err)
			}
		})
		m.HandleFunc(method+"/routing-rules"+suffix, func(w http.ResponseWriter, r *http.Request) {
			input, ok := read[struct {
				routingRule
				Enabled *bool `json:"enabled"`
			}](w, r)
			if !ok {
				return
			}
			v := input.routingRule
			v.Enabled = input.Enabled == nil || *input.Enabled
			v.ID = r.PathValue("id")
			if create {
				v.ID = rand.Text()
			}
			ctx := r.Context()
			err := s.write(ctx, func(tx *sql.Tx, t time.Time) error { return saveRule(ctx, tx, v, create, t.UnixMilli()) })
			if create {
				created(w, v.ID, err)
			} else {
				done(w, err)
			}
		})
	}
	m.HandleFunc("PUT /outbounds/{id}/nodes", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			NodeIDs []string `json:"nodeIds"`
		}](w, r)
		if !ok {
			return
		}
		if v.NodeIDs == nil || !valid(v.NodeIDs...) {
			done(w, ErrInput)
			return
		}
		seen := make(map[string]bool, len(v.NodeIDs))
		nodes := v.NodeIDs[:0]
		for _, nid := range v.NodeIDs {
			if !seen[nid] {
				seen[nid] = true
				nodes = append(nodes, nid)
			}
		}
		ctx, id := r.Context(), r.PathValue("id")
		err := s.write(ctx, func(tx *sql.Tx, t time.Time) error {
			var exists int
			if err := tx.QueryRowContext(ctx, "SELECT 1 FROM outbounds WHERE id=?", id).Scan(&exists); err != nil {
				return err
			}
			if err := saveOutboundNodes(ctx, tx, id, nodes, false); err != nil {
				return err
			}
			_, err := tx.ExecContext(ctx, "UPDATE outbounds SET updated_at=? WHERE id=?", t.UnixMilli(), id)
			return err
		})
		done(w, err)
	})
	m.HandleFunc("DELETE /outbounds/{id}", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		err := s.write(ctx, func(tx *sql.Tx, t time.Time) error {
			return changed(tx.ExecContext(ctx, "DELETE FROM outbounds WHERE id=? AND NOT EXISTS(SELECT 1 FROM outbound_meta WHERE outbound_id=outbounds.id AND source='managed')", r.PathValue("id")))
		})
		done(w, err)
	})
	m.HandleFunc("DELETE /routing-rules/{id}", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		done(w, s.write(ctx, func(tx *sql.Tx, t time.Time) error {
			return changed(tx.ExecContext(ctx, "DELETE FROM routing_rules WHERE id=?", r.PathValue("id")))
		}))
	})
	m.HandleFunc("POST /routing-rules/reorder", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			RuleIDs []string `json:"ruleIds"`
		}](w, r)
		if !ok {
			return
		}
		ctx := r.Context()
		done(w, s.write(ctx, func(tx *sql.Tx, t time.Time) error {
			if len(v.RuleIDs) == 0 {
				return ErrInput
			}
			ids := stringList(v.RuleIDs)
			res, err := tx.ExecContext(ctx, `UPDATE routing_rules SET priority=j.key+1,updated_at=? FROM json_each(?) j WHERE routing_rules.id=j.value`, t.UnixMilli(), ids)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); int(n) != len(v.RuleIDs) {
				return ErrInput
			}
			return nil
		}))
	})
	s.routingNodeRoutes(m)
}

func compileRouting(ctx context.Context, tx *sql.Tx, node string, now int64) (routingView, protocol.RoutingSync, error) {
	v := routingView{NodeID: node, DesiredRules: []desiredRule{}, DesiredOutbounds: []desiredOutbound{
		{Tag: "direct", Name: "直连", Protocol: "freedom", Builtin: true}, {Tag: "block", Name: "阻断", Protocol: "blackhole", Builtin: true},
	}}
	spec := protocol.RoutingSync{Outbounds: []protocol.OutboundSpec{}, Rules: []protocol.RoutingRuleSpec{}}
	var payload, state, lastHash string
	err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM routing_publishers WHERE node=?1),EXISTS(SELECT 1 FROM routing_default_outbound_publishers WHERE node=?1),coalesce(s.reported_at,0),
 coalesce(s.probe_requested_at>s.reported_at,0),coalesce(s.applied_hash,''),coalesce(s.payload_json,'{}'),
 coalesce(e.version,0),coalesce(r.state,''),coalesce(e.hash,''),coalesce(nullif(meta.default_outbound,''),'direct')
 FROM nodes n LEFT JOIN node_meta meta ON meta.node_id=n.id LEFT JOIN node_routing_status s ON s.node_id=n.id
 LEFT JOIN routing_edits e ON e.node=n.id AND e.version=(SELECT max(version) FROM routing_edits WHERE node=?1)
 LEFT JOIN releases r ON r.node=e.node AND r.version=e.version WHERE n.id=?1`, node).Scan(&v.RoutingCapable, &v.DefaultOutboundCapable, &v.ReportedAt, &v.ProbePending, &v.AppliedHash, &payload, &v.ReleaseVersion, &state, &lastHash, &v.DefaultOutbound)
	if err != nil {
		return v, spec, err
	}
	var live protocol.RoutingStatusReport
	if err = json.Unmarshal([]byte(payload), &live); err != nil {
		return v, spec, err
	}
	v.LiveOutbounds = append([]protocol.OutboundProbe{}, live.Outbounds...)
	v.LiveRules = append([]protocol.ActiveRuleReport{}, live.Rules...)
	outs, err := listOutbounds(ctx, tx)
	if err != nil {
		return v, spec, err
	}
	attached := map[string]bool{"direct": true, "block": true}
	for _, o := range outs {
		if !slices.Contains(o.NodeIDs, node) {
			continue
		}
		attached[o.Tag] = true
		v.DesiredOutbounds = append(v.DesiredOutbounds, desiredOutbound{ID: o.ID, Tag: o.Tag, Name: o.Name, Address: o.Address, Port: o.Port, Protocol: o.Protocol})
		spec.Outbounds = append(spec.Outbounds, protocol.OutboundSpec{Tag: o.Tag, Protocol: xrayProtocol(o.Protocol), Address: o.Address, Port: o.Port, Raw: json.RawMessage(o.ConfigJSON)})
	}
	rules, err := listRules(ctx, tx)
	if err != nil {
		return v, spec, err
	}
	users := map[string][]string{}
	names := map[string]string{}
	for _, r := range rules {
		if !slices.Contains(r.NodeIDs, node) {
			continue
		}
		d := desiredRule{routingRule: r, ResolvedUsers: []string{}, MemberNames: []string{}}
		for _, id := range r.MemberIDs {
			if _, ok := names[id]; !ok {
				var name string
				if err = tx.QueryRowContext(ctx, "SELECT nickname FROM members WHERE id=?", id).Scan(&name); err != nil {
					return v, spec, err
				}
				names[id] = name
				seats, err := listSeats(ctx, tx, id, "", now)
				if err != nil {
					return v, spec, err
				}
				for _, seat := range seats {
					if seat.EffectiveRoute == nil {
						continue
					}
					var local bool
					if err = tx.QueryRowContext(ctx, "SELECT node_id=? FROM routes WHERE id=?", node, *seat.EffectiveRoute).Scan(&local); err != nil {
						return v, spec, err
					}
					if local {
						users[id] = append(users[id], "raydeck-"+seat.Current.ID+"@local.invalid")
					}
				}
			}
			d.MemberNames = append(d.MemberNames, names[id])
			d.ResolvedUsers = append(d.ResolvedUsers, users[id]...)
		}
		switch {
		case !r.Enabled:
			d.SkipReason = "规则已停用"
		case len(r.MemberIDs) > 0 && len(d.ResolvedUsers) == 0:
			d.SkipReason = "本机无有效车友分配"
		case !attached[r.OutboundTag]:
			d.SkipReason = "本机未分配该出口"
		default:
			d.ActiveOnNode = true
			spec.Rules = append(spec.Rules, protocol.RoutingRuleSpec{RuleID: r.ID, Name: r.Name, OutboundTag: r.OutboundTag, Domain: r.Domains, IP: r.IPs, Port: r.Ports, Network: r.Network, Protocol: r.Protocols, InboundTag: r.InboundTags, User: d.ResolvedUsers})
		}
		v.DesiredRules = append(v.DesiredRules, d)
	}
	v.DefaultOutboundActive = attached[v.DefaultOutbound]
	if !v.DefaultOutboundActive {
		v.DefaultOutboundSkipReason = "本机未分配该出口"
	} else if v.DefaultOutbound != "direct" {
		spec.Rules = append(spec.Rules, protocol.RoutingRuleSpec{
			RuleID: "default-outbound", Name: "默认出口", OutboundTag: v.DefaultOutbound, Network: "tcp,udp",
		})
	}
	raw, err := json.Marshal(spec)
	if err != nil {
		return v, spec, err
	}
	spec.Hash = fmt.Sprintf("%x", sha256.Sum256(raw))
	v.DesiredHash = spec.Hash
	switch {
	case !v.RoutingCapable || (!v.DefaultOutboundCapable && spec.RequiresDefaultOutbound()):
		v.SyncState = "unsupported"
	case state == "pending":
		v.SyncState = "pending"
	case state == "failed" && lastHash == spec.Hash:
		v.SyncState = "failed"
		v.LastError = "Agent 发布失败"
	case v.AppliedHash == spec.Hash:
		v.SyncState = "applied"
	default:
		v.SyncState = "dirty"
	}
	return v, spec, nil
}

func queueRouting(ctx context.Context, tx *sql.Tx, node string, spec protocol.RoutingSync) (int, error) {
	data, err := json.Marshal(spec)
	if err != nil {
		return 0, err
	}
	if len(data) > (2<<20)-1024 {
		return 0, ErrInput
	}
	var version int
	err = tx.QueryRowContext(ctx, `INSERT INTO releases SELECT ?1,coalesce(max(version),0)+1,'','pending' FROM releases WHERE node=?1 RETURNING version`, node).Scan(&version)
	if err != nil {
		return 0, err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO routing_edits VALUES(?,?,?,?)", node, version, string(data), spec.Hash)
	return version, err
}

func FinishRouting(ctx context.Context, tx *sql.Tx, node string, version int, applied bool) error {
	var hash string
	err := tx.QueryRowContext(ctx, "UPDATE routing_edits SET payload='' WHERE node=? AND version=? AND payload!='' RETURNING hash", node, version).Scan(&hash)
	if err == sql.ErrNoRows {
		return nil
	}
	if err != nil || !applied {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO node_routing_status(node_id,applied_hash) VALUES(?,?)
 ON CONFLICT(node_id) DO UPDATE SET applied_hash=excluded.applied_hash`, node, hash)
	return err
}

func (s Service) routingNodeRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /routing/nodes", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		tx, err := s.DB.BeginTx(ctx, nil)
		if err != nil {
			fail(w, err)
			return
		}
		defer tx.Rollback()
		ids, err := query(ctx, tx, "SELECT id FROM nodes ORDER BY id", scanString)
		if err != nil {
			fail(w, err)
			return
		}
		views := make([]routingView, 0, len(ids))
		now := s.Now().UnixMilli()
		for _, id := range ids {
			v, _, err := compileRouting(ctx, tx, id, now)
			if err != nil {
				fail(w, err)
				return
			}
			views = append(views, v)
		}
		result(w, views, nil)
	})
	m.HandleFunc("POST /outbounds/reorder", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			IDs []string `json:"outboundIds"`
		}](w, r)
		if !ok {
			return
		}
		if v.IDs == nil {
			fail(w, ErrInput)
			return
		}
		ctx := r.Context()
		done(w, s.write(ctx, func(tx *sql.Tx, _ time.Time) error {
			seen := map[string]bool{}
			for i, id := range v.IDs {
				if seen[id] {
					return ErrInput
				}
				seen[id] = true
				if err := changed(tx.ExecContext(ctx, `INSERT INTO outbound_meta(outbound_id,sort_order) SELECT id,? FROM outbounds WHERE id=? ON CONFLICT(outbound_id) DO UPDATE SET sort_order=excluded.sort_order`, i, id)); err != nil {
					return err
				}
			}
			return nil
		}))
	})
	m.HandleFunc("PUT /nodes/{id}/routing/default-outbound", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			OutboundTag        string `json:"outboundTag"`
			AutoAttachOutbound bool   `json:"autoAttachOutbound"`
		}](w, r)
		if !ok {
			return
		}
		ctx, node := r.Context(), r.PathValue("id")
		done(w, s.write(ctx, func(tx *sql.Tx, now time.Time) error {
			var exists int
			if err := tx.QueryRowContext(ctx, "SELECT 1 FROM nodes WHERE id=?", node).Scan(&exists); err != nil {
				return err
			}
			if v.OutboundTag != "direct" && v.OutboundTag != "block" {
				var id string
				if err := tx.QueryRowContext(ctx, "SELECT id FROM outbounds WHERE tag=?", v.OutboundTag).Scan(&id); err != nil {
					if err == sql.ErrNoRows {
						return ErrInput
					}
					return err
				}
				if v.AutoAttachOutbound {
					if _, err := tx.ExecContext(ctx, "INSERT INTO outbound_nodes(outbound_id,node_id) VALUES(?,?) ON CONFLICT DO NOTHING", id, node); err != nil {
						return err
					}
				}
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO node_meta(node_id,default_outbound) VALUES(?,?)
 ON CONFLICT(node_id) DO UPDATE SET default_outbound=excluded.default_outbound`, node, v.OutboundTag); err != nil {
				return err
			}
			_, err := tx.ExecContext(ctx, "INSERT INTO audit_events(at,action,target,version,result) VALUES(?,'routing',?,0,?)", now.UnixMilli(), node, "default:"+v.OutboundTag)
			return err
		}))
	})
	m.HandleFunc("GET /nodes/{id}/routing", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		tx, err := s.DB.BeginTx(ctx, nil)
		if err != nil {
			fail(w, err)
			return
		}
		defer tx.Rollback()
		v, _, err := compileRouting(ctx, tx, r.PathValue("id"), s.Now().UnixMilli())
		result(w, v, err)
	})
	m.HandleFunc("POST /nodes/{id}/routing/probe", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		done(w, s.write(ctx, func(tx *sql.Tx, t time.Time) error {
			var capable bool
			if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM routing_publishers WHERE node=nodes.id) FROM nodes WHERE id=?", r.PathValue("id")).Scan(&capable); err != nil {
				return err
			}
			if !capable {
				return unsupportedRouting
			}
			return changed(tx.ExecContext(ctx, `INSERT INTO node_routing_status(node_id,probe_requested_at) VALUES(?,?)
 ON CONFLICT(node_id) DO UPDATE SET probe_requested_at=max(excluded.probe_requested_at,reported_at+1)`, r.PathValue("id"), t.UnixMilli()))
		}))
	})
	m.HandleFunc("POST /nodes/{id}/routing/sync", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		node := r.PathValue("id")
		var version int
		var hash string
		err := s.write(ctx, func(tx *sql.Tx, t time.Time) error {
			v, spec, err := compileRouting(ctx, tx, node, t.UnixMilli())
			if err != nil {
				return err
			}
			if !v.RoutingCapable {
				return unsupportedRouting
			}
			if spec.RequiresDefaultOutbound() && !v.DefaultOutboundCapable {
				return unsupportedDefaultOutbound
			}
			hash = spec.Hash
			version, err = queueRouting(ctx, tx, node, spec)
			return err
		})
		result(w, map[string]any{"version": version, "hash": hash}, err)
	})
	m.HandleFunc("POST /routing/sync-all", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		synced, skipped := []string{}, []string{}
		err := s.write(ctx, func(tx *sql.Tx, t time.Time) error {
			nodes, err := query(ctx, tx, "SELECT id FROM nodes ORDER BY id", scanString)
			if err != nil {
				return err
			}
			for _, id := range nodes {
				var available bool
				if err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM routing_publishers WHERE node=?1) AND NOT EXISTS(SELECT 1 FROM releases WHERE node=?1 AND state='pending')`, id).Scan(&available); err != nil {
					return err
				}
				if !available {
					skipped = append(skipped, id)
					continue
				}
				v, spec, err := compileRouting(ctx, tx, id, t.UnixMilli())
				if err != nil {
					return err
				}
				if v.AppliedHash == spec.Hash || (spec.RequiresDefaultOutbound() && !v.DefaultOutboundCapable) {
					skipped = append(skipped, id)
					continue
				}
				if _, err = queueRouting(ctx, tx, id, spec); err != nil {
					return err
				}
				synced = append(synced, id)
			}
			return nil
		})
		result(w, map[string][]string{"synced": synced, "skipped": skipped}, err)
	})
}
