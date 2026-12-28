package nodes

import (
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"raydeck/internal/controller/admin"
	"raydeck/internal/protocol"
	"slices"
	"time"
)

type Service struct {
	Revision string
	DB       *sql.DB
	Now      func() time.Time
	Signal   *Signal
}
type Node struct {
	admin.AgentStatus
	admin.NodeNetwork
	SNIProbeCapable   bool            `json:"sniProbeCapable"`
	FirewallCapable   bool            `json:"firewallCapable"`
	FirewallState     string          `json:"firewallState"`
	FirewallConflicts json.RawMessage `json:"firewallConflicts"`
	CertificateID     string          `json:"certificateId,omitempty"`
	Region            string          `json:"region"`
	RegionManual      bool            `json:"regionManual,omitempty"`
	Role              string          `json:"role"`
	CoreCapable       bool            `json:"coreCapable"`
	RoutingCapable    bool            `json:"routingCapable"`
	Managed           bool            `json:"managed"`
	Publisher         bool            `json:"publisher"`
	ID                string          `json:"id"`
	Major             int             `json:"major"`
	Minor             int             `json:"minor"`
	LastSeen          int64           `json:"lastSeen"`
	Status            string          `json:"status"`
}

// The authenticated certificate keeps its original CN across panel ID changes.
func resolveNode(tx *sql.Tx, node *string) error {
	return tx.QueryRow(`SELECT coalesce((SELECT node_id FROM node_certificates WHERE cn=?1),?1)
 WHERE NOT EXISTS(SELECT 1 FROM node_certificates WHERE node_id=?1 AND cn!=?1)`, *node).Scan(node)
}

func clientNode(w http.ResponseWriter, r *http.Request) (string, bool) {
	if r.TLS == nil || len(r.TLS.VerifiedChains) == 0 || len(r.TLS.VerifiedChains[0]) == 0 {
		http.Error(w, "certificate required", 403)
		return "", false
	}
	id := r.TLS.VerifiedChains[0][0].Subject.CommonName
	if id == "" {
		http.Error(w, "missing identity", 403)
		return "", false
	}
	return id, true
}

func (s Service) Register(w http.ResponseWriter, r *http.Request) {
	id, ok := clientNode(w, r)
	if !ok {
		return
	}
	var h protocol.Hello
	data := http.MaxBytesReader(w, r.Body, 16<<10)
	dec := json.NewDecoder(data)
	if dec.Decode(&h) != nil || dec.Decode(new(any)) != io.EOF || h.Major < 1 || h.Minor < 0 {
		http.Error(w, "invalid hello", 400)
		return
	}
	tx, err := s.DB.BeginTx(r.Context(), nil)
	if err != nil {
		http.Error(w, "storage unavailable", 500)
		return
	}
	defer tx.Rollback()
	if err := resolveNode(tx, &id); err != nil {
		w.WriteHeader(403)
		return
	}
	now := s.Now().UnixMilli()
	result, err := tx.ExecContext(r.Context(), `INSERT INTO nodes(id,major,minor,last_seen)
 SELECT ?1,?2,?3,?4 WHERE NOT EXISTS(SELECT 1 FROM deleted_nodes WHERE id=?1) OR EXISTS(SELECT 1 FROM nodes WHERE id=?1)
 ON CONFLICT(id) DO UPDATE SET major=excluded.major, minor=excluded.minor,last_seen=excluded.last_seen`, id, h.Major, h.Minor, now)
	if err != nil {
		http.Error(w, "storage unavailable", 500)
		return
	}
	if n, err := result.RowsAffected(); err != nil {
		http.Error(w, "storage unavailable", 500)
		return
	} else if n == 0 {
		http.Error(w, "node removed", http.StatusForbidden)
		return
	}
	if region, valid := protocol.NormalizeRegion(h.Region); h.Major == protocol.Major && valid && region != "" {
		if _, err := tx.ExecContext(r.Context(), `INSERT INTO node_meta(node_id,region,role,region_manual) VALUES(?,?,'edge',0)
 ON CONFLICT(node_id) DO UPDATE SET region=excluded.region WHERE region_manual=0 AND region!=excluded.region`, id, region); err != nil {
			http.Error(w, "storage unavailable", 500)
			return
		}
	}
	changed := false
	if h.Major == protocol.Major && (h.PublicIPs != nil || h.LocalIPs != nil) {
		pub, ok := protocol.NormalizePublicIPs(h.PublicIPs)
		local, valid := protocol.NormalizePublicIPs(h.LocalIPs)
		if !ok || !valid {
			w.WriteHeader(400)
			return
		}
		var old string
		if err := tx.QueryRow("SELECT coalesce((SELECT public_ips_json FROM node_ips WHERE node_id=?),'[]')", id).Scan(&old); err != nil {
			w.WriteHeader(500)
			return
		}
		publicJSON, _ := json.Marshal(pub)
		localJSON, _ := json.Marshal(local)
		changed = h.PublicIPs != nil && old != string(publicJSON)
		if _, err := tx.Exec(`INSERT INTO node_ips VALUES(?,?,?,?) ON CONFLICT(node_id) DO UPDATE SET
 public_ips_json=CASE WHEN ? THEN excluded.public_ips_json ELSE public_ips_json END,
 local_ips_json=CASE WHEN ? THEN excluded.local_ips_json ELSE local_ips_json END,updated_at=excluded.updated_at`, id, string(publicJSON), string(localJSON), now, h.PublicIPs != nil, h.LocalIPs != nil); err != nil {
			w.WriteHeader(500)
			return
		}
	}
	reply := protocol.Local()
	managed := h.Major == protocol.Major && h.Minor >= 1 && slices.Contains(h.Capabilities, protocol.Managed)
	sni := managed && h.Minor >= 4 && slices.Contains(h.Capabilities, protocol.SNIProbeCap)
	telemetry := managed && slices.Contains(h.Capabilities, protocol.Telemetry)
	if managed {
		reply.Capabilities = append(reply.Capabilities, protocol.Managed)

		_, err = tx.ExecContext(r.Context(), "INSERT INTO managed_nodes VALUES(?,1) ON CONFLICT(node_id) DO UPDATE SET ready=1", id)
	} else {
		_, err = tx.ExecContext(r.Context(), "UPDATE managed_nodes SET ready=0 WHERE node_id=?", id)
	}
	updater := managed && slices.Contains(h.Capabilities, protocol.AgentUpdater)
	pub := managed && h.Minor >= 3 && slices.Contains(h.Capabilities, protocol.Publisher)
	for _, cap := range []struct {
		ok          bool
		table, name string
	}{
		{managed && h.Minor >= 4 && slices.Contains(h.Capabilities, protocol.UnlimitedPolicy), "unlimited_publishers", protocol.UnlimitedPolicy},
		{telemetry, "telemetry_publishers", protocol.Telemetry},
		{sni, "sni_probe_publishers", protocol.SNIProbeCap},
		{updater, "agent_update_publishers", protocol.AgentUpdater},
		{pub, "publishers", protocol.Publisher},
		{pub && h.Minor >= 4 && slices.Contains(h.Capabilities, protocol.ExitPublisher), "exit_publishers", protocol.ExitPublisher},
		{pub && h.Minor >= 4 && slices.Contains(h.Capabilities, protocol.FirewallManager) && slices.Contains(h.Capabilities, protocol.FirewallWhitelist), "firewall_whitelist_publishers", protocol.FirewallWhitelist},
		{pub && slices.Contains(h.Capabilities, protocol.FirewallManager), "firewall_publishers", protocol.FirewallManager},
		{pub && slices.Contains(h.Capabilities, protocol.InboundPublisher), "inbound_publishers", protocol.InboundPublisher},
		{pub && h.Minor >= 4 && slices.Contains(h.Capabilities, protocol.InboundPublisher) && slices.Contains(h.Capabilities, protocol.InboundV2Publisher), "inbound_v2_publishers", protocol.InboundV2Publisher},
		{pub && h.Minor >= 4 && slices.Contains(h.Capabilities, protocol.InboundPublisher) && slices.Contains(h.Capabilities, protocol.InboundRemover), "inbound_removers", protocol.InboundRemover},
		{pub && slices.Contains(h.Capabilities, protocol.RoutingPublisher), "routing_publishers", protocol.RoutingPublisher},
		{pub && slices.Contains(h.Capabilities, protocol.RoutingPublisher) && slices.Contains(h.Capabilities, protocol.RoutingDefaultOutboundPublisher), "routing_default_outbound_publishers", protocol.RoutingDefaultOutboundPublisher},
		{managed && slices.Contains(h.Capabilities, protocol.CoreManager), "core_publishers", protocol.CoreManager},
	} {
		if err != nil {
			break
		}
		if cap.ok {
			_, err = tx.ExecContext(r.Context(), "INSERT OR IGNORE INTO "+cap.table+" VALUES(?)", id)
			reply.Capabilities = append(reply.Capabilities, cap.name)
		} else {
			_, err = tx.ExecContext(r.Context(), "DELETE FROM "+cap.table+" WHERE node=?", id)
		}
	}
	var target string
	if version, valid := protocol.NormalizeAgentVersion(h.AgentVersion); err == nil && h.Major == protocol.Major && valid {
		_, err = tx.Exec("UPDATE nodes SET agent_version=? WHERE id=? AND agent_version!=?", version, id, version)
		if err == nil && protocol.IsReleaseTag(s.Revision) {
			target, err = s.scheduleUpdate(tx, id, version, updater, now)
		}
	}
	var targets *protocol.CarrierTraceTargets
	if err == nil && telemetry {
		var current protocol.CarrierTraceTargets
		current, err = admin.LoadCarrierTraceTargets(r.Context(), tx)
		targets = &current
	}
	// Managed nodes without a publisher never fetch /v1/config.
	var carrier bool
	var pendingSNI int64
	if err == nil && sni && !pub {
		err = tx.QueryRowContext(r.Context(), "SELECT coalesce((SELECT probe_requested_at FROM node_sni_probes WHERE node_id=? AND probe_requested_at>probed_at),0)", id).Scan(&pendingSNI)
	}
	if err == nil && telemetry && !pub {
		err = tx.QueryRowContext(r.Context(), `SELECT EXISTS(SELECT 1 FROM node_carrier_routes WHERE node_id=? AND probe_requested_at>probed_at)`, id).Scan(&carrier)
	}
	if err != nil || tx.Commit() != nil {
		http.Error(w, "storage unavailable", 500)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	if changed && s.Signal != nil {
		s.Signal.Notify()
	}
	if h.Major != reply.Major {
		w.WriteHeader(http.StatusConflict)
	} else {
		reply.Minor = min(h.Minor, reply.Minor)
	}
	json.NewEncoder(w).Encode(struct {
		protocol.Hello
		AgentUpdateTarget     string                        `json:"agentUpdateTarget,omitempty"`
		SNIProbeRequested     bool                          `json:"sniProbeRequested,omitempty"`
		SNIProbeRequestedAt   int64                         `json:"sniProbeRequestedAt,omitempty"`
		CarrierTraceRequested bool                          `json:"carrierTraceRequested,omitempty"`
		CarrierTraceTargets   *protocol.CarrierTraceTargets `json:"carrierTraceTargets,omitempty"`
	}{reply, target, pendingSNI > 0, pendingSNI, carrier, targets})
}

func (s Service) List(w http.ResponseWriter, r *http.Request) {
	rows, err := s.DB.QueryContext(r.Context(), "SELECT id, major, minor, last_seen, coalesce(ready,0), EXISTS(SELECT 1 FROM publishers WHERE node=nodes.id), EXISTS(SELECT 1 FROM routing_publishers WHERE node=nodes.id), EXISTS(SELECT 1 FROM core_publishers WHERE node=nodes.id),coalesce(meta.region,''),coalesce(meta.region_manual,0),coalesce(meta.role,'edge'),coalesce((SELECT cn FROM node_certificates WHERE node_id=nodes.id),'') ,"+admin.AgentStatusSQL+","+admin.FirewallSQL+","+admin.NodeNetworkSQL+",EXISTS(SELECT 1 FROM sni_probe_publishers WHERE node=nodes.id) FROM nodes LEFT JOIN node_firewall_status f ON f.node_id=nodes.id LEFT JOIN node_agent_updates u ON u.node_id=nodes.id LEFT JOIN managed_nodes ON managed_nodes.node_id=id LEFT JOIN node_meta meta ON meta.node_id=id ORDER BY id")
	if err != nil {
		http.Error(w, "storage unavailable", 500)
		return
	}
	defer rows.Close()
	now := s.Now()
	list := []Node{}
	for rows.Next() {
		var n Node

		if err := rows.Scan(&n.ID, &n.Major, &n.Minor, &n.LastSeen, &n.Managed, &n.Publisher, &n.RoutingCapable, &n.CoreCapable, &n.Region, &n.RegionManual, &n.Role, &n.CertificateID, &n.TelemetryCapable, &n.AgentUpdateCapable, &n.AgentVersion, &n.AgentUpdateState, &n.AgentUpdateTarget, &n.AgentUpdateError, &n.AgentUpdateAt, &n.FirewallCapable, &n.FirewallState, &n.FirewallConflicts, &n.PublicIPs, &n.LocalIPs, &n.InboundV2Capable, &n.ExitCapable, &n.FirewallWhitelistCapable, &n.SNIProbeCapable); err != nil {
			http.Error(w, "invalid row", 500)
			return
		}
		n.Status = "online"
		if n.Major == 0 && n.Minor == 0 && n.LastSeen == 0 {
			n.Status = "waiting"
		} else if now.Sub(time.UnixMilli(n.LastSeen)) >= nodeTimeout(n.Minor, n.Managed) {
			n.Status = "offline"
		} else if n.Major != protocol.Major {
			n.Status = "incompatible"
		}
		list = append(list, n)
	}
	if rows.Err() != nil {
		http.Error(w, "storage unavailable", 500)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(list)
}

func nodeTimeout(minor int, managed bool) time.Duration {
	if managed && minor >= 2 {
		return protocol.ManagedTimeout
	}
	return protocol.Timeout
}
