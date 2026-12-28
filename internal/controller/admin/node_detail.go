package admin

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"
	"time"

	"raydeck/internal/protocol"
)

type NodeNetwork struct {
	InboundV2Capable         bool            `json:"inboundV2Capable"`
	PublicIPs                json.RawMessage `json:"publicIps"`
	LocalIPs                 json.RawMessage `json:"localIps"`
	ExitCapable              bool            `json:"exitCapable"`
	FirewallWhitelistCapable bool            `json:"firewallWhitelistCapable"`
}

const NodeNetworkSQL = `CAST(coalesce((SELECT public_ips_json FROM node_ips WHERE node_id=nodes.id),'[]') AS BLOB),
 CAST(coalesce((SELECT local_ips_json FROM node_ips WHERE node_id=nodes.id),'[]') AS BLOB),
 EXISTS(SELECT 1 FROM inbound_v2_publishers WHERE node=nodes.id), EXISTS(SELECT 1 FROM exit_publishers WHERE node=nodes.id),EXISTS(SELECT 1 FROM firewall_whitelist_publishers WHERE node=nodes.id)`

type nodeDetail struct {
	NodeNetwork
	Firewall firewallView `json:"firewall"`
	AgentStatus
	ID             string                 `json:"id"`
	CertificateID  string                 `json:"certificateId,omitempty"`
	Region         string                 `json:"region"`
	RegionManual   bool                   `json:"regionManual,omitempty"`
	Role           string                 `json:"role"`
	Status         string                 `json:"status"`
	Major          int                    `json:"major"`
	Minor          int                    `json:"minor"`
	LastSeen       int64                  `json:"lastSeen"`
	Managed        bool                   `json:"managed"`
	Publisher      bool                   `json:"publisher"`
	RoutingCapable bool                   `json:"routingCapable"`
	CoreCapable    bool                   `json:"coreCapable"`
	Inbounds       []nodeDetailInbound    `json:"inbounds"`
	Outbounds      []nodeDetailOutbound   `json:"outbounds"`
	HostedExits    []nodeDetailHostedExit `json:"hostedExits"`
	Routing        nodeDetailRouting      `json:"routing"`
	Members        []nodeDetailMember     `json:"members"`
}

type nodeDetailInbound struct {
	Protocol       string `json:"protocol"`
	RouteID        string `json:"routeId"`
	GroupID        string `json:"groupId"`
	InboundTag     string `json:"inboundTag"`
	Host           string `json:"host"`
	Port           int    `json:"port"`
	Listen         string `json:"listen"`
	ServerPort     int    `json:"serverPort"`
	Transport      string `json:"transport"`
	ClientFlow     string `json:"clientFlow"`
	SNI            string `json:"sni"`
	PublishState   string `json:"publishState"`
	PublishVersion int    `json:"publishVersion"`
	PortError      string `json:"portError"`
	ActiveSeats    int    `json:"activeSeats"`
	BackupSeats    int    `json:"backupSeats"`
}

type nodeDetailOutbound struct {
	Loss    *float64 `json:"loss,omitempty"`
	Samples int      `json:"samples,omitempty"`
	TxBps   *int64   `json:"txBps,omitempty"`
	RxBps   *int64   `json:"rxBps,omitempty"`
	desiredOutbound
	Source        string `json:"source"`
	ManagedExitID string `json:"managedExitId,omitempty"`
	ExitNodeID    string `json:"exitNodeId,omitempty"`
	Probed        bool   `json:"probed"`
	Reachable     bool   `json:"reachable"`
	LatencyMs     int64  `json:"latencyMs"`
	CheckedAt     int64  `json:"checkedAt"`
	Error         string `json:"error,omitempty"`
}

type nodeDetailHostedExit struct {
	exitNetwork
	EffectiveWhitelistIPs []string `json:"effectiveWhitelistIps"`
	SyncState             string   `json:"syncState"`
	ID                    string   `json:"id"`
	Name                  string   `json:"name"`
	Tag                   string   `json:"tag"`
	Protocol              string   `json:"protocol"`
	ListenPort            int      `json:"listenPort"`
	Address               string   `json:"address"`
	IPStrategy            string   `json:"ipStrategy"`
	Enabled               bool     `json:"enabled"`
	DeployedEdgeIDs       []string `json:"deployedEdgeIds"`
}

type nodeDetailRouting struct {
	DefaultOutboundCapable    bool          `json:"defaultOutboundCapable"`
	DefaultOutbound           string        `json:"defaultOutbound"`
	DefaultOutboundActive     bool          `json:"defaultOutboundActive"`
	DefaultOutboundSkipReason string        `json:"defaultOutboundSkipReason,omitempty"`
	RoutingCapable            bool          `json:"routingCapable"`
	SyncState                 string        `json:"syncState"`
	ReleaseVersion            int           `json:"releaseVersion"`
	ReportedAt                int64         `json:"reportedAt"`
	ProbePending              bool          `json:"probePending"`
	LastError                 string        `json:"lastError"`
	Rules                     []desiredRule `json:"rules"`
}

type nodeDetailMember struct {
	MemberID       string   `json:"memberId"`
	Nickname       string   `json:"nickname"`
	Note           string   `json:"note"`
	SeatID         string   `json:"seatId"`
	GroupID        string   `json:"groupId"`
	RouteID        string   `json:"routeId"`
	InboundTag     string   `json:"inboundTag"`
	Binding        string   `json:"binding"`
	ExitPolicy     string   `json:"exitPolicy"`
	SyncState      string   `json:"syncState"`
	Paused         bool     `json:"paused"`
	Reasons        []string `json:"reasons"`
	QuotaBytes     int64    `json:"quotaBytes"`
	RemainingBytes int64    `json:"remainingBytes"`
	UploadBytes    int64    `json:"uploadBytes"`
	DownloadBytes  int64    `json:"downloadBytes"`
	ExpiresAt      int64    `json:"expiresAt"`
}

func (s Service) nodeDetail(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		fail(w, err)
		return
	}
	var d nodeDetail
	err = d.load(ctx, tx, r.PathValue("id"), s.Now())
	tx.Rollback()
	result(w, d, err)
}

func (d *nodeDetail) setStatus(now time.Time) {
	// Keep precedence and timeouts aligned with nodes.Service.List.
	timeout := protocol.Timeout
	if d.Managed && d.Minor >= 2 {
		timeout = protocol.ManagedTimeout
	}
	switch {
	case d.Major == 0 && d.Minor == 0 && d.LastSeen == 0:
		d.Status = "waiting"
	case now.Sub(time.UnixMilli(d.LastSeen)) >= timeout:
		d.Status = "offline"
	case d.Major != protocol.Major:
		d.Status = "incompatible"
	default:
		d.Status = "online"
	}
}

func (d *nodeDetail) load(ctx context.Context, tx *sql.Tx, id string, now time.Time) error {
	err := tx.QueryRowContext(ctx, `SELECT nodes.id,nodes.major,nodes.minor,nodes.last_seen,coalesce(m.ready,0),
 EXISTS(SELECT 1 FROM publishers WHERE node=nodes.id),EXISTS(SELECT 1 FROM core_publishers WHERE node=nodes.id),
 coalesce(meta.region,''),coalesce(meta.region_manual,0),coalesce(meta.role,'edge'),coalesce(c.cn,''),`+AgentStatusSQL+`,`+FirewallSQL+`,`+NodeNetworkSQL+`,CAST(coalesce(json_extract(f.payload_json,'$.whitelistedPorts'),'[]') AS BLOB),coalesce(f.reported_at,0),coalesce(f.error,''),CAST(coalesce(json_extract(f.payload_json,'$.managedPorts'),'[]') AS BLOB)
 FROM nodes LEFT JOIN node_firewall_status f ON f.node_id=nodes.id LEFT JOIN node_agent_updates u ON u.node_id=nodes.id LEFT JOIN managed_nodes m ON m.node_id=nodes.id LEFT JOIN node_meta meta ON meta.node_id=nodes.id
 LEFT JOIN node_certificates c ON c.node_id=nodes.id WHERE nodes.id=?`, id).Scan(&d.ID, &d.Major, &d.Minor, &d.LastSeen, &d.Managed, &d.Publisher, &d.CoreCapable, &d.Region, &d.RegionManual, &d.Role, &d.CertificateID, &d.TelemetryCapable, &d.AgentUpdateCapable, &d.AgentVersion, &d.AgentUpdateState, &d.AgentUpdateTarget, &d.AgentUpdateError, &d.AgentUpdateAt, &d.Firewall.Capable, &d.Firewall.State, &d.Firewall.Conflicts, &d.PublicIPs, &d.LocalIPs, &d.InboundV2Capable, &d.ExitCapable, &d.FirewallWhitelistCapable, &d.Firewall.WhitelistedPorts, &d.Firewall.ReportedAt, &d.Firewall.Error, &d.Firewall.ManagedPorts)
	if err != nil {
		return err
	}
	d.setStatus(now)
	v, _, err := compileRouting(ctx, tx, id, now.UnixMilli())
	if err != nil {
		return err
	}
	d.RoutingCapable = v.RoutingCapable
	d.Routing = nodeDetailRouting{
		DefaultOutboundCapable: v.DefaultOutboundCapable, DefaultOutbound: v.DefaultOutbound, DefaultOutboundActive: v.DefaultOutboundActive, DefaultOutboundSkipReason: v.DefaultOutboundSkipReason,
		RoutingCapable: v.RoutingCapable, SyncState: v.SyncState, ReleaseVersion: v.ReleaseVersion, ReportedAt: v.ReportedAt, ProbePending: v.ProbePending, LastError: v.LastError, Rules: v.DesiredRules}
	if err = d.loadOutbounds(ctx, tx, v); err != nil {
		return err
	}
	d.HostedExits, err = query(ctx, tx, `SELECT e.id,e.name,e.tag,e.protocol,e.listen_port,e.address,e.ip_strategy,e.enabled,e.listen_ip,e.outbound_ipv4,e.outbound_ipv6,e.whitelist_enabled,e.whitelist_mode,e.whitelist_extra_ips_json,
 (SELECT json_group_array(n.node_id ORDER BY n.node_id) FROM outbound_meta m JOIN outbound_nodes n USING(outbound_id) WHERE m.managed_exit_id=e.id)
 FROM managed_exits e WHERE e.node_id=? ORDER BY e.tag`, func(r *sql.Rows, e *nodeDetailHostedExit) error {
		var edges, extra string
		if err := r.Scan(&e.ID, &e.Name, &e.Tag, &e.Protocol, &e.ListenPort, &e.Address, &e.IPStrategy, &e.Enabled, &e.ListenIP, &e.OutboundIPv4, &e.OutboundIPv6, &e.WhitelistEnabled, &e.WhitelistMode, &extra, &edges); err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(extra), &e.WhitelistExtraIPs); err != nil {
			return err
		}
		return json.Unmarshal([]byte(edges), &e.DeployedEdgeIDs)
	}, id)
	if err != nil {
		return err
	}
	if len(d.HostedExits) > 0 {
		status, err := exitState(ctx, tx, id)
		if err != nil {
			return err
		}
		for i := range d.HostedExits {
			e := &d.HostedExits[i]
			e.SyncState = status.SyncState
			e.EffectiveWhitelistIPs, err = computeExitWhitelist(ctx, tx, e.ID, e.exitNetwork)
			if err != nil {
				return err
			}
		}
	}
	d.Inbounds, err = query(ctx, tx, `SELECT r.id,r.group_id,r.inbound_tag,coalesce(e.host,''),coalesce(e.port,0),
 coalesce(a.listen,''),coalesce(a.server_port,0),coalesce(e.protocol,'vless'),coalesce(e.transport,''),coalesce(e.client_flow,''),coalesce(e.sni,''),
 coalesce(l.state,''),coalesce(l.version,0),coalesce(err.reason,''),
 (SELECT count(*) FROM assignments WHERE route_id=r.id AND ended_at IS NULL),
 (SELECT count(*) FROM (SELECT seat_id FROM assignments WHERE backup_route_id=r.id AND ended_at IS NULL
 UNION SELECT seat_id FROM pending_assignments WHERE backup_route_id=r.id))
 FROM active_routes r LEFT JOIN endpoints e ON e.route=r.id
 LEFT JOIN releases l ON l.node=r.node_id AND l.version=(
 SELECT max(version) FROM inbound_edits WHERE node=r.node_id AND route=r.id)
 LEFT JOIN release_errors err ON err.node=l.node AND err.version=l.version
 LEFT JOIN inbound_edits a ON a.node=r.node_id AND a.version=(
 SELECT max(version) FROM inbound_edits JOIN releases USING(node,version) WHERE node=r.node_id AND route=r.id AND state='applied')
 WHERE r.node_id=? ORDER BY r.group_id,r.inbound_tag`, func(r *sql.Rows, i *nodeDetailInbound) error {
		return r.Scan(&i.RouteID, &i.GroupID, &i.InboundTag, &i.Host, &i.Port, &i.Listen, &i.ServerPort, &i.Protocol, &i.Transport, &i.ClientFlow, &i.SNI, &i.PublishState, &i.PublishVersion, &i.PortError, &i.ActiveSeats, &i.BackupSeats)
	}, id)
	if err != nil {
		return err
	}
	return d.loadMembers(ctx, tx, now.UnixMilli())
}

func (d *nodeDetail) loadOutbounds(ctx context.Context, tx *sql.Tx, v routingView) error {
	rows, err := tx.QueryContext(ctx, `SELECT m.outbound_id,m.managed_exit_id,e.node_id FROM outbound_nodes n
 JOIN outbound_meta m USING(outbound_id) JOIN managed_exits e ON e.id=m.managed_exit_id
 WHERE n.node_id=? AND m.source='managed'`, d.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	managed := map[string]nodeDetailOutbound{}
	for rows.Next() {
		var id string
		o := nodeDetailOutbound{Source: "managed"}
		if err := rows.Scan(&id, &o.ManagedExitID, &o.ExitNodeID); err != nil {
			return err
		}
		managed[id] = o
	}
	if err := rows.Err(); err != nil {
		return err
	}
	probes := map[string]protocol.OutboundProbe{}
	for _, p := range v.LiveOutbounds {
		probes[p.Tag] = p
	}
	d.Outbounds = make([]nodeDetailOutbound, 0, len(v.DesiredOutbounds))
	for _, want := range v.DesiredOutbounds {
		o, ok := managed[want.ID]
		if want.Builtin {
			o.Source = "builtin"
		} else if !ok {
			o.Source = "external"
		}
		o.desiredOutbound = want
		if p, ok := probes[want.Tag]; ok {
			o.Probed = true
			o.Loss, o.Samples, o.TxBps, o.RxBps = p.Loss, p.Samples, p.TxBps, p.RxBps
			o.Reachable, o.LatencyMs, o.CheckedAt, o.Error = p.Reachable, p.LatencyMs, p.CheckedAt, p.Error
		}
		d.Outbounds = append(d.Outbounds, o)
	}
	return nil
}

func (d *nodeDetail) loadMembers(ctx context.Context, tx *sql.Tx, now int64) error {
	d.Members = []nodeDetailMember{}
	if len(d.Inbounds) == 0 {
		return nil
	}
	tags := map[string]string{}
	for _, i := range d.Inbounds {
		tags[i.RouteID] = i.InboundTag
	}
	members, err := query(ctx, tx, `SELECT id,nickname,coalesce(note,'') FROM members LEFT JOIN member_meta ON member_id=id`, func(r *sql.Rows, m *Member) error { return r.Scan(&m.ID, &m.Nickname, &m.Note) })
	if err != nil {
		return err
	}
	byID := map[string]Member{}
	for _, m := range members {
		byID[m.ID] = m
	}
	seats, err := listSeats(ctx, tx, "", "", now)
	if err != nil {
		return err
	}
	for _, s := range seats {
		m := byID[s.MemberID]
		seen := map[string]bool{}
		add := func(a *Assignment, route, binding string) {
			tag, ok := tags[route]
			if !ok || binding == "backup" && seen[route] {
				return
			}
			seen[route] = true
			d.Members = append(d.Members, nodeDetailMember{
				MemberID: s.MemberID, Nickname: m.Nickname, Note: m.Note, SeatID: s.ID, GroupID: s.GroupID, RouteID: route, InboundTag: tag,
				Binding: binding, ExitPolicy: a.Exit, SyncState: s.SyncState, Paused: s.Paused, Reasons: s.Reasons,
				QuotaBytes: s.Quota, RemainingBytes: s.Remaining, UploadBytes: s.Upload, DownloadBytes: s.Download, ExpiresAt: s.Expires,
			})
		}
		if s.Current != nil {
			add(s.Current, s.Current.RouteID, "main")
		}
		if s.Pending != nil {
			add(s.Pending, s.Pending.RouteID, "pending")
		}
		for _, a := range []*Assignment{s.Current, s.Pending} {
			if a != nil && a.Backup != nil {
				add(a, *a.Backup, "backup")
			}
		}
	}
	priority := map[string]int{"main": 0, "pending": 1, "backup": 2}
	slices.SortStableFunc(d.Members, func(a, b nodeDetailMember) int {
		return cmp.Or(cmp.Compare(priority[a.Binding], priority[b.Binding]), cmp.Compare(a.Nickname, b.Nickname), cmp.Compare(a.GroupID, b.GroupID), cmp.Compare(a.InboundTag, b.InboundTag))
	})
	return nil
}
