package admin

import (
	"context"
	"database/sql"
	"net/http"
	"raydeck/internal/controller/seats"
	"raydeck/internal/protocol"
	"time"
)

func renameNode(ctx context.Context, tx *sql.Tx, old, next string) error {
	// Move the entire FK graph atomically. Keep the certificate name and invalidate unclaimed invites.
	if _, err := tx.ExecContext(ctx, "PRAGMA defer_foreign_keys=ON"); err != nil {
		return err
	}
	var cn string
	if err := tx.QueryRowContext(ctx, `SELECT coalesce((SELECT cn FROM node_certificates WHERE node_id=?1),
 CASE WHEN major>0 OR EXISTS(SELECT 1 FROM agent_enrollment WHERE node=?1 AND fingerprint IS NOT NULL) THEN id ELSE '' END)
 FROM nodes WHERE id=?1`, old).Scan(&cn); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM agent_enrollment WHERE node=? AND fingerprint IS NULL", old); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM node_certificates WHERE node_id=?", old); err != nil {
		return err
	}
	if err := changed(tx.ExecContext(ctx, `UPDATE nodes SET id=? WHERE id=?`, next, old)); err != nil {
		return err
	}
	if cn != "" && cn != next {
		if _, err := tx.ExecContext(ctx, "INSERT INTO node_certificates VALUES(?,?)", next, cn); err != nil {
			return err
		}
	}
	for _, ref := range []struct {
		column string
		tables []string
	}{
		{"node_id", []string{"routes", "managed_nodes", "node_meta", "node_ips", "node_exit_status", "managed_exits", "node_core_status", "node_core_jobs", "node_routing_status", "node_carrier_routes", "node_sni_probes", "node_firewall_status", "node_firewall_takeovers", "node_agent_updates", "outbound_nodes", "routing_rule_nodes", "retired_delivery"}},
		{"node", []string{"agent_enrollment", "publishers", "inbound_publishers", "inbound_v2_publishers", "unlimited_publishers", "inbound_removers", "inbound_removals", "core_publishers", "telemetry_publishers", "sni_probe_publishers", "firewall_publishers", "agent_update_publishers", "routing_publishers", "routing_default_outbound_publishers", "releases", "exit_publishers", "firewall_whitelist_publishers", "exit_edits", "inbound_edits", "routing_edits", "release_errors"}},
		{"source", []string{"legacy_clients"}},
	} {
		for _, table := range ref.tables {
			if _, err := tx.ExecContext(ctx, "UPDATE "+table+" SET "+ref.column+"=? WHERE "+ref.column+"=?", next, old); err != nil {
				return err
			}
		}
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO audit_events(at,action,target,version,result) VALUES(CAST(unixepoch('subsec')*1000 AS INTEGER),'node',?,0,?)`, old, "renamed:"+next)
	return err
}

type nodeMeta struct {
	Region *string `json:"region"`
	Role   *string `json:"role"`
}

func (v nodeMeta) save(ctx context.Context, tx *sql.Tx, id string) error {
	if v.Role != nil && *v.Role != "edge" && *v.Role != "exit" && *v.Role != "both" {
		return ErrInput
	}
	if v.Region != nil {
		region, ok := protocol.NormalizeRegion(*v.Region)
		if !ok {
			return ErrInput
		}
		v.Region = &region
	}
	return changed(tx.ExecContext(ctx, `INSERT INTO node_meta(node_id,region,role,region_manual)
SELECT id,coalesce(?1,''),coalesce(?2,'edge'),coalesce(?1,'')!='' FROM nodes WHERE id=?3
ON CONFLICT(node_id) DO UPDATE SET region=coalesce(?1,region),role=coalesce(?2,role),
region_manual=CASE WHEN ?1 IS NULL THEN region_manual ELSE excluded.region_manual END`, v.Region, v.Role, id))
}

func (s Service) resetDay(w http.ResponseWriter, r *http.Request) {
	v, ok := read[struct {
		Day int `json:"dayOfMonth"`
	}](w, r)
	if !ok {
		return
	}
	if v.Day < 1 || v.Day > 31 {
		fail(w, ErrInput)
		return
	}
	ctx, id := r.Context(), r.PathValue("id")
	done(w, s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		// Materialize the previous window before changing its end, even on an idle seat.
		if err := seats.EnsurePeriod(ctx, tx, id, now); err != nil && err != sql.ErrNoRows {
			return err
		}
		if err := changed(tx.ExecContext(ctx, `INSERT INTO seat_meta SELECT id,? FROM active_seats WHERE id=?
ON CONFLICT(seat_id) DO UPDATE SET reset_day=excluded.reset_day`, v.Day, id)); err != nil {
			return err
		}
		_, reset, err := seats.WindowForDay(now, now, &v.Day)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE usage_periods SET resets_at=?1 WHERE seat_id=?2 AND starts_at<=?3 AND resets_at>?3
 AND opened_at IN (SELECT opened_at FROM terms WHERE seat_id=?2 AND (expires_at=0 OR expires_at>?3))`, reset.UnixMilli(), id, now.UnixMilli())
		if err != nil {
			return err
		}
		return queuePolicy(ctx, tx, id, now)
	}))
}
