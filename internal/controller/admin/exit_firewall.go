package admin

import (
	"context"
	"database/sql"
	"encoding/json"
	"raydeck/internal/protocol"
	"slices"
)

func computeExitWhitelist(ctx context.Context, db reader, id string, v exitNetwork) ([]string, error) {
	if v.WhitelistEnabled != nil && !*v.WhitelistEnabled {
		return []string{}, nil
	}
	hosts, err := query(ctx, db, `WITH candidates AS (
 SELECT n.id,coalesce(i.public_ips_json,'[]') AS ips FROM nodes n LEFT JOIN node_meta m ON m.node_id=n.id LEFT JOIN node_ips i ON i.node_id=n.id
 WHERE (?1='all_edges' AND coalesce(m.role,'edge') IN ('edge','both'))
 OR (?1='deployed_edges' AND n.id IN (SELECT node_id FROM outbound_nodes JOIN outbound_meta USING(outbound_id) WHERE managed_exit_id=?2)))
 SELECT value FROM candidates,json_each(ips)
 UNION SELECT e.host FROM candidates c JOIN active_routes r ON r.node_id=c.id JOIN endpoints e ON e.route=r.id WHERE json_array_length(c.ips)=0 ORDER BY 1`, scanString, v.WhitelistMode, id)
	if err != nil {
		return nil, err
	}
	ips := slices.Clone(v.WhitelistExtraIPs)
	for _, host := range hosts {
		if ip, ok := protocol.NormalizePublicIPs([]string{host}); ok {
			ips = append(ips, ip[0])
		}
	}
	return normalizedSources(ips)
}
func normalizedSources(ips []string) ([]string, error) {
	out, ok := protocol.AggregateWhitelistIPs(ips)
	if !ok {
		return nil, ErrInput
	}
	return out, nil
}

func NodeFirewallPolicies(ctx context.Context, db *sql.Tx, node string, syncing bool) ([]protocol.FirewallPortPolicy, error) {
	exits, err := query(ctx, db, `SELECT id,listen_port,protocol,listen_ip,whitelist_enabled,whitelist_mode,whitelist_extra_ips_json FROM managed_exits WHERE node_id=? AND enabled ORDER BY listen_port,listen_ip,tag`, func(r *sql.Rows, x *managedExit) error {
		var extra string
		if err := r.Scan(&x.ID, &x.ListenPort, &x.Protocol, &x.ListenIP, &x.WhitelistEnabled, &x.WhitelistMode, &extra); err != nil {
			return err
		}
		return json.Unmarshal([]byte(extra), &x.WhitelistExtraIPs)
	}, node)
	if err != nil {
		return nil, err
	}
	out := []protocol.FirewallPortPolicy{}
	type key struct {
		port      int
		proto, ip string
	}
	if !syncing && len(exits) > 0 {
		state, err := exitState(ctx, db, node)
		if err != nil {
			return nil, err
		}
		if state.SyncState != "applied" {
			exits = slices.DeleteFunc(exits, func(x managedExit) bool { return !*x.WhitelistEnabled })
		}
	}
	indexes := map[key]int{}
	for _, x := range exits {
		ips, err := computeExitWhitelist(ctx, db, x.ID, x.exitNetwork)
		if err != nil {
			return nil, err
		}
		if !*x.WhitelistEnabled {
			ips = nil
		}
		for _, proto := range []string{"tcp", "udp"} {
			if proto == "udp" && x.Protocol == "vless" {
				continue
			}
			k := key{x.ListenPort, proto, x.ListenIP}
			if i, ok := indexes[k]; ok {
				out[i].Restricted = out[i].Restricted || *x.WhitelistEnabled
				out[i].Sources, err = normalizedSources(append(slices.Clone(out[i].Sources), ips...))
				if err != nil {
					return nil, err
				}
				continue
			}
			indexes[k] = len(out)
			out = append(out, protocol.FirewallPortPolicy{Port: k.port, Protocol: proto, ListenIP: k.ip, Restricted: *x.WhitelistEnabled, Sources: ips})
		}
	}
	return out, nil
}
