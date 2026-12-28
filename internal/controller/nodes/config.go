package nodes

import (
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"raydeck/internal/controller/admin"
	"raydeck/internal/protocol"
	"strconv"
	"time"
)

func (s Service) configuration(w http.ResponseWriter, r *http.Request) {
	node, ok := clientNode(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	var routes protocol.CarrierRouteReport
	var routingStatus protocol.RoutingStatusReport
	var probeResult protocol.SNIProbeResult
	var firewall protocol.FirewallStatusReport
	var v protocol.ConfigResult
	var bodySize int64
	// Defer bad-request responses until node and capability checks have passed.
	decode := func(dst any, limit int64) bool {
		body := &io.LimitedReader{R: http.MaxBytesReader(w, r.Body, limit), N: limit + 1}
		d := json.NewDecoder(body)
		d.DisallowUnknownFields()
		ok := d.Decode(dst) == nil && d.Decode(new(any)) == io.EOF
		bodySize = limit + 1 - body.N
		return ok
	}
	valid := true
	switch r.URL.Path {
	case protocol.CarrierRoutesPath:
		valid = decode(&routes, 16<<10) && routes.Valid()
	case protocol.SNIProbePath:
		valid = decode(&probeResult, 32<<10) && probeResult.Valid() && probeResult.RequestedAt > 0 &&
			probeResult.ProbedAt >= probeResult.RequestedAt && probeResult.ProbedAt <= s.Now().Add(5*time.Minute).UnixMilli()
	case protocol.FirewallStatusPath:
		var whitelist bool
		if err := s.DB.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM firewall_whitelist_publishers
 WHERE node=coalesce((SELECT node_id FROM node_certificates WHERE cn=?1),?1))`, node).Scan(&whitelist); err != nil {
			w.WriteHeader(500)
			return
		}
		limit := int64(64 << 10)
		if whitelist {
			limit = 4 << 20
		}
		// Recheck the actual size if capabilities change while reading.
		valid = decode(&firewall, limit) && firewall.Valid()
	case protocol.RoutingStatusPath:
		valid = decode(&routingStatus, 2<<20) && routingStatus.ReportedAt > 0
		for _, p := range routingStatus.Outbounds {
			if p.Loss != nil && (*p.Loss < 0 || *p.Loss > 100) ||
				p.Samples < 0 || p.Samples > 20 || p.TxBps != nil && *p.TxBps < 0 || p.RxBps != nil && *p.RxBps < 0 {
				valid = false
				break
			}
		}
	default:
		if r.Method != "GET" {
			valid = decode(&v, 1024) && v.Version >= 1 && (v.PortError == "" || !v.Applied && v.PortError.Valid())
		}
	}
	wakeSeq := s.Signal.Seq()
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		w.WriteHeader(500)
		return
	}
	defer tx.Rollback()
	if err := resolveNode(tx, &node); err != nil {
		w.WriteHeader(403)
		return
	}
	var seen int64
	var minor int
	e = tx.QueryRowContext(ctx, "SELECT last_seen,minor FROM nodes JOIN managed_nodes ON id=node_id WHERE id=? AND ready=1 AND major=? AND (? OR (minor>=3 AND id IN (SELECT node FROM publishers)))", node, protocol.Major, r.URL.Path == protocol.CarrierRoutesPath || r.URL.Path == protocol.SNIProbePath).Scan(&seen, &minor)
	if e != nil || s.Now().Sub(time.UnixMilli(seen)) >= nodeTimeout(minor, true) {
		w.WriteHeader(403)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Path == protocol.CarrierRoutesPath {
		report := routes
		if !valid {
			w.WriteHeader(400)
			return
		}
		data, _ := json.Marshal(report)
		_, e = tx.ExecContext(ctx, `INSERT INTO node_carrier_routes(node_id,probed_at,payload_json) VALUES(?,?,?)
 ON CONFLICT(node_id) DO UPDATE SET probed_at=excluded.probed_at,payload_json=excluded.payload_json WHERE excluded.probed_at>=probed_at`, node, report.ProbedAt, string(data))
		if e != nil || tx.Commit() != nil {
			w.WriteHeader(500)
			return
		}
		w.WriteHeader(204)
		return
	}
	if r.URL.Path == protocol.SNIProbePath {
		s.sniStatus(w, r, tx, node, probeResult, valid)
		return
	}
	if r.URL.Path == protocol.FirewallStatusPath {
		firewallStatus(w, tx, node, firewall, bodySize, valid)
		return
	}
	var capable, defaultOutbound, probe, carrier bool
	var sni int64
	if tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM routing_publishers WHERE node=?1),EXISTS(SELECT 1 FROM routing_default_outbound_publishers WHERE node=?1),EXISTS(SELECT 1 FROM node_routing_status WHERE node_id=?1 AND probe_requested_at>reported_at),
 EXISTS(SELECT 1 FROM node_carrier_routes WHERE node_id=?1 AND probe_requested_at>probed_at AND EXISTS(SELECT 1 FROM telemetry_publishers WHERE node=?1)),
 coalesce((SELECT probe_requested_at FROM node_sni_probes JOIN sni_probe_publishers ON node=node_id WHERE node_id=?1 AND probe_requested_at>probed_at),0)`, node).Scan(&capable, &defaultOutbound, &probe, &carrier, &sni) != nil {
		w.WriteHeader(500)
		return
	}
	if r.URL.Path == protocol.RoutingStatusPath {
		if !capable {
			w.WriteHeader(403)
			return
		}
		if !valid {
			w.WriteHeader(400)
			return
		}
		report := routingStatus
		data, _ := json.Marshal(report)
		_, e = tx.ExecContext(ctx, `INSERT INTO node_routing_status(node_id,reported_at,applied_hash,payload_json) VALUES(?,?,?,?)
 ON CONFLICT(node_id) DO UPDATE SET reported_at=excluded.reported_at,applied_hash=excluded.applied_hash,payload_json=excluded.payload_json WHERE excluded.reported_at>reported_at`, node, report.ReportedAt, report.AppliedHash, string(data))
		if e != nil || tx.Commit() != nil {
			w.WriteHeader(500)
			return
		}
		w.WriteHeader(204)
		return
	}
	if r.Method == "GET" {
		if admin.EnsurePendingExitSync(ctx, tx, node) != nil {
			w.WriteHeader(500)
			return
		}
		w.Header().Set(wakeHeader, strconv.FormatUint(wakeSeq, 10))
		w.Header().Set("Raydeck-Port-Errors", "1")
		var v protocol.Release
		v.ProbeRequested = capable && probe
		v.CarrierTraceRequested = carrier
		v.SNIProbeRequested = sni > 0
		v.SNIProbeRequestedAt = sni
		v.FirewallTakeovers, e = pendingFirewall(tx, node)
		if e != nil {
			w.WriteHeader(500)
			return
		}
		var whitelist bool
		if tx.QueryRow("SELECT EXISTS(SELECT 1 FROM firewall_whitelist_publishers WHERE node=?)", node).Scan(&whitelist) != nil {
			w.WriteHeader(500)
			return
		}
		var data, routing, exits string
		e = tx.QueryRowContext(ctx, `SELECT version,body,coalesce(i.payload,''),coalesce(r.payload,''),coalesce(d.tag,''),coalesce(x.payload,'') FROM releases LEFT JOIN exit_edits x USING(node,version) LEFT JOIN inbound_removals d USING(node,version) LEFT JOIN inbound_edits i USING(node,version) LEFT JOIN routing_edits r USING(node,version)
 WHERE node=?1 AND state='pending' AND (x.node IS NULL OR EXISTS(SELECT 1 FROM exit_publishers WHERE node=?1)) AND (d.node IS NULL OR EXISTS(SELECT 1 FROM inbound_removers WHERE node=?1)) AND (r.node IS NULL OR ?2) AND (route IS NULL OR EXISTS(SELECT 1 FROM inbound_publishers WHERE node=?1))`, node, capable).Scan(&v.Version, &v.Body, &data, &routing, &v.RemoveInbound, &exits)
		if e == nil && exits != "" {
			e = json.Unmarshal([]byte(exits), &v.ExitSync)
		}
		if e == nil && routing != "" {
			e = json.Unmarshal([]byte(routing), &v.Routing)
			if e == nil && !defaultOutbound && v.Routing != nil && v.Routing.RequiresDefaultOutbound() {
				v.Version = 0
				v.Routing = nil
			}
		}
		if e == nil && data != "" {
			e = json.Unmarshal([]byte(data), &v.Inbound)
			if e == nil && v.Inbound != nil && v.Inbound.RequiresV2() {
				var supported bool
				e = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM inbound_v2_publishers WHERE node=?)", node).Scan(&supported)
				if !supported {
					v.Version = 0
					v.Inbound = nil
				}
			}
		}
		if e != nil && e != sql.ErrNoRows {
			w.WriteHeader(500)
			return
		}
		if whitelist {
			v.FirewallPolicies, e = admin.NodeFirewallPolicies(ctx, tx, node, v.ExitSync != nil)
			if e != nil {
				w.WriteHeader(500)
				return
			}
		}
		if tx.Commit() != nil {
			w.WriteHeader(500)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if whitelist && len(v.FirewallPolicies) == 0 {
			json.NewEncoder(w).Encode(struct {
				protocol.Release
				Policies []protocol.FirewallPortPolicy `json:"firewallPolicies"`
			}{v, v.FirewallPolicies})
		} else {
			json.NewEncoder(w).Encode(v)
		}
		return
	}
	if !valid {
		w.WriteHeader(400)
		return
	}
	// A reconnect may have downgraded capabilities since this edit was fetched.
	var payload string
	e = tx.QueryRowContext(ctx, `SELECT payload FROM inbound_edits JOIN releases USING(node,version)
 WHERE node=?1 AND version=?2 AND state='pending'
 AND NOT EXISTS(SELECT 1 FROM inbound_v2_publishers WHERE node=?1)`, node, v.Version).Scan(&payload)
	if e != nil && e != sql.ErrNoRows {
		w.WriteHeader(500)
		return
	}
	if e == nil {
		var edit protocol.InboundEdit
		if json.Unmarshal([]byte(payload), &edit) != nil {
			w.WriteHeader(500)
			return
		}
		if edit.RequiresV2() {
			w.WriteHeader(409)
			return
		}
	}
	if !defaultOutbound {
		e = tx.QueryRowContext(ctx, `SELECT payload FROM routing_edits JOIN releases USING(node,version)
 WHERE node=? AND version=? AND state='pending'`, node, v.Version).Scan(&payload)
		if e != nil && e != sql.ErrNoRows {
			w.WriteHeader(500)
			return
		}
		if e == nil {
			var edit protocol.RoutingSync
			if json.Unmarshal([]byte(payload), &edit) != nil {
				w.WriteHeader(500)
				return
			}
			if edit.RequiresDefaultOutbound() {
				w.WriteHeader(409)
				return
			}
		}
	}
	state := "failed"
	if v.Applied {
		state = "applied"
	}
	res, e := tx.ExecContext(ctx, `UPDATE releases SET state=? WHERE node=? AND version=? AND state IN ('pending',?)
 AND (EXISTS(SELECT 1 FROM exit_publishers WHERE node=releases.node) OR NOT EXISTS(SELECT 1 FROM exit_edits x WHERE x.node=releases.node AND x.version=releases.version))
 AND (EXISTS(SELECT 1 FROM inbound_removers WHERE node=releases.node)
 OR NOT EXISTS(SELECT 1 FROM inbound_removals d WHERE d.node=releases.node AND d.version=releases.version))`, state, node, v.Version, state)
	if e != nil {
		w.WriteHeader(500)
		return
	}
	if n, _ := res.RowsAffected(); n != 1 {
		w.WriteHeader(409)
		return
	}
	if v.PortError != "" {
		if _, e = tx.ExecContext(ctx, "INSERT OR IGNORE INTO release_errors VALUES(?,?,?)", node, v.Version, v.PortError); e != nil {
			w.WriteHeader(500)
			return
		}
	}
	if admin.FinishExitSync(ctx, tx, node, v.Version, v.Applied) != nil || admin.FinishInbound(ctx, tx, node, v.Version, v.Applied) != nil || admin.FinishRouting(ctx, tx, node, v.Version, v.Applied) != nil || tx.Commit() != nil {
		w.WriteHeader(500)
		return
	}
	w.WriteHeader(204)
}
