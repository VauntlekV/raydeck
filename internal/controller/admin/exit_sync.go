package admin

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"raydeck/internal/protocol"
)

var unsupportedExit = errors.New("exit_unsupported")

type invalidExitCredential string

func (e invalidExitCredential) Error() string {
	return fmt.Sprintf("invalid exit protocol or credential for %q", string(e))
}

type exitRelease struct {
	Version int    `json:"version"`
	Hash    string `json:"hash"`
}

func exitSpec(ctx context.Context, tx *sql.Tx, node string) (protocol.ExitSync, error) {
	exits, err := query(ctx, tx, `SELECT id,tag,protocol,listen_ip,listen_port,credential,ip_strategy,outbound_ipv4,outbound_ipv6 FROM managed_exits WHERE node_id=? AND enabled ORDER BY tag`, func(r *sql.Rows, x *protocol.ManagedExitSpec) error {
		return r.Scan(&x.ID, &x.Tag, &x.Protocol, &x.ListenIP, &x.ListenPort, &x.Credential, &x.IPStrategy, &x.OutboundIPv4, &x.OutboundIPv6)
	}, node)
	if err != nil {
		return protocol.ExitSync{}, err
	}
	data, err := json.Marshal(exits)
	return protocol.ExitSync{Exits: exits, Hash: fmt.Sprintf("%x", sha256.Sum256(data))}, err
}

func queueExitSync(ctx context.Context, tx *sql.Tx, node string, now int64) (exitRelease, error) {
	var out exitRelease
	var capable, busy bool
	var seen int64
	err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM exit_publishers WHERE node=?1),
 EXISTS(SELECT 1 FROM releases WHERE node=?1 AND state='pending') OR EXISTS(SELECT 1 FROM node_core_jobs WHERE node_id=?1 AND state IN ('pending','running')),last_seen FROM nodes WHERE id=?1`, node).Scan(&capable, &busy, &seen)
	if err != nil {
		return out, err
	}
	if !capable {
		return out, unsupportedExit
	}
	if busy || now > 0 && now-seen >= protocol.ManagedTimeout.Milliseconds() {
		return out, errNodeBusy
	}
	spec, err := exitSpec(ctx, tx, node)
	if err != nil {
		return out, err
	}
	for _, x := range spec.Exits {
		if !validExitCredential(x.Protocol, x.Credential) {
			return out, invalidExitCredential(x.Tag)
		}
	}
	payload, err := json.Marshal(spec)
	if err != nil || len(payload) > (2<<20)-1024 {
		return out, ErrInput
	}
	out.Hash = spec.Hash
	err = tx.QueryRowContext(ctx, `INSERT INTO releases(node,version,body,state) SELECT ?1,coalesce(max(version),0)+1,'','pending' FROM releases WHERE node=?1 RETURNING version`, node).Scan(&out.Version)
	if err != nil {
		return out, err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO exit_edits VALUES(?,?,?,?)", node, out.Version, string(payload), out.Hash)
	return out, err
}

// EnsurePendingExitSync reconciles missed edits, including the last exit removal.
func EnsurePendingExitSync(ctx context.Context, tx *sql.Tx, node string) error {
	var eligible bool
	err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM exit_publishers WHERE node=?1)
 AND NOT EXISTS(SELECT 1 FROM releases WHERE node=?1 AND state='pending')
 AND NOT EXISTS(SELECT 1 FROM node_core_jobs WHERE node_id=?1 AND state IN ('pending','running'))
 AND (EXISTS(SELECT 1 FROM node_exit_status WHERE node_id=?1)
 OR EXISTS(SELECT 1 FROM exit_edits WHERE node=?1)
 OR EXISTS(SELECT 1 FROM managed_exits WHERE node_id=?1 AND enabled=1))`, node).Scan(&eligible)
	if err != nil || !eligible {
		return err
	}
	state, err := exitState(ctx, tx, node)
	if err != nil || state.SyncState != "dirty" {
		return err
	}
	_, err = queueExitSync(ctx, tx, node, 0)
	return err
}

func FinishExitSync(ctx context.Context, tx *sql.Tx, node string, version int, applied bool) error {
	var hash string
	err := tx.QueryRowContext(ctx, "UPDATE exit_edits SET payload='' WHERE node=? AND version=? AND payload!='' RETURNING hash", node, version).Scan(&hash)
	if err == sql.ErrNoRows {
		if applied {
			_, err = tx.ExecContext(ctx, `DELETE FROM node_exit_status WHERE node_id=?1 AND EXISTS(SELECT 1 FROM releases WHERE node=?1 AND version=?2 AND body!='')
 AND NOT EXISTS(SELECT 1 FROM releases WHERE node=?1 AND version>?2 AND state='applied')`, node, version)
			return err
		}
		return nil
	}
	if err != nil || !applied {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO node_exit_status VALUES(?,?,CAST(unixepoch('subsec')*1000 AS INTEGER))
 ON CONFLICT(node_id) DO UPDATE SET applied_hash=excluded.applied_hash,updated_at=excluded.updated_at`, node, hash)
	return err
}

type exitStatus struct {
	SyncState                string `json:"syncState"`
	LastError                string `json:"lastError"`
	ExitCapable              bool   `json:"exitCapable"`
	FirewallWhitelistCapable bool   `json:"firewallWhitelistCapable"`
}

func exitState(ctx context.Context, tx *sql.Tx, node string) (exitStatus, error) {
	var v exitStatus
	var hash, applied, state, reason string
	err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM exit_publishers WHERE node=?1),EXISTS(SELECT 1 FROM firewall_whitelist_publishers WHERE node=?1),
 coalesce(s.applied_hash,''),coalesce(e.hash,''),coalesce(r.state,''),coalesce(f.reason,'')
 FROM nodes n LEFT JOIN node_exit_status s ON s.node_id=n.id
 LEFT JOIN exit_edits e ON e.node=n.id AND e.version=(SELECT max(version) FROM exit_edits WHERE node=?1)
 LEFT JOIN releases r USING(node,version) LEFT JOIN release_errors f USING(node,version) WHERE n.id=?1`, node).Scan(&v.ExitCapable, &v.FirewallWhitelistCapable, &applied, &hash, &state, &reason)
	if err != nil {
		return v, err
	}
	if !v.ExitCapable {
		v.SyncState = "unsupported"
		return v, nil
	}
	spec, err := exitSpec(ctx, tx, node)
	if err != nil {
		return v, err
	}
	switch {
	case hash == spec.Hash && state == "pending":
		v.SyncState = "pending"
	case hash == spec.Hash && state == "failed":
		v.SyncState = "failed"
		v.LastError = reason
		if reason == "" {
			v.LastError = "Agent 发布失败"
		}
	case applied == spec.Hash && state != "pending":
		v.SyncState = "applied"
	default:
		v.SyncState = "dirty"
	}
	return v, nil
}

type exitView struct {
	managedExit
	exitStatus
	EffectiveWhitelistIPs []string `json:"effectiveWhitelistIps"`
}

func listExits(ctx context.Context, tx *sql.Tx) ([]exitView, error) {
	exits, err := query(ctx, tx, `SELECT id,node_id,name,tag,protocol,listen_port,address,credential,ip_strategy,allow_only_deployed_edges,enabled,updated_at,
 listen_ip,outbound_ipv4,outbound_ipv6,whitelist_enabled,whitelist_mode,whitelist_extra_ips_json FROM managed_exits ORDER BY tag`, func(r *sql.Rows, x *exitView) error {
		var extra string
		if err := r.Scan(&x.ID, &x.NodeID, &x.Name, &x.Tag, &x.Protocol, &x.ListenPort, &x.Address, &x.Credential, &x.IPStrategy, &x.AllowOnlyDeployedEdges, &x.Enabled, &x.UpdatedAt, &x.ListenIP, &x.OutboundIPv4, &x.OutboundIPv6, &x.WhitelistEnabled, &x.WhitelistMode, &extra); err != nil {
			return err
		}
		return json.Unmarshal([]byte(extra), &x.WhitelistExtraIPs)
	})
	if err != nil {
		return nil, err
	}
	states := map[string]exitStatus{}
	for i := range exits {
		x := &exits[i]
		if _, ok := states[x.NodeID]; !ok {
			states[x.NodeID], err = exitState(ctx, tx, x.NodeID)
			if err != nil {
				return nil, err
			}
		}
		x.exitStatus = states[x.NodeID]
		x.EffectiveWhitelistIPs, err = computeExitWhitelist(ctx, tx, x.ID, x.exitNetwork)
		if err != nil {
			return nil, err
		}
	}
	return exits, nil
}
