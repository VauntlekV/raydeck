package admin

import (
	"context"
	"database/sql"
)

// Recheck both the assignment and its role in the same transaction as removal.
const nodeBindings = `WITH local AS (SELECT id FROM routes WHERE node_id=?1)
 SELECT 'main:'||id FROM assignments WHERE ended_at IS NULL AND route_id IN local
 UNION ALL SELECT 'pending:'||id FROM pending_assignments WHERE route_id IN local
 UNION ALL SELECT 'backup:'||id FROM assignments WHERE ended_at IS NULL AND backup_route_id IN local
 UNION ALL SELECT 'backup:'||id FROM pending_assignments WHERE backup_route_id IN local
 ORDER BY 1`

func retireRoutes(ctx context.Context, tx *sql.Tx, node string, at int64, settle bool) error {
	// Cancel the target even when it belongs to another node. Never promote a backup.
	targets, err := query(ctx, tx, `SELECT target FROM transfers t WHERE state='pending' AND EXISTS(
 SELECT 1 FROM policies p JOIN routes r ON r.id=p.route_id
 WHERE p.assignment IN (t.source,t.target) AND r.node_id=?)`, scanString, node)
	if err != nil {
		return err
	}
	for _, target := range targets {
		if err := abortTransfer(ctx, tx, target, "canceled"); err != nil {
			return err
		}
	}
	result, err := tx.ExecContext(ctx, `UPDATE transfers SET state='lost',settled=?
 WHERE state='revoking' AND source IN (SELECT assignment FROM policies p JOIN delivery_routes r ON r.id=p.route_id WHERE r.node_id=?)`, at, node)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil {
		return err
	} else if n > 0 && !settle {
		return ErrConflict
	}
	if err := endAssignments(ctx, tx, `UPDATE assignments SET ended_at=max(started_at,?)
 WHERE ended_at IS NULL AND route_id IN (SELECT id FROM routes WHERE node_id=?)`, at, node, false); err != nil {
		return err
	}
	for _, q := range []string{
		`DELETE FROM pending_assignments WHERE route_id IN local`,
		`UPDATE assignments SET backup_route_id=NULL WHERE ended_at IS NULL AND backup_route_id IN local`,
		`UPDATE pending_assignments SET backup_route_id=NULL WHERE backup_route_id IN local`,
		`DELETE FROM identities WHERE assignment IN (SELECT assignment FROM policies WHERE route_id IN local)`,
		`DELETE FROM refresh_requests WHERE assignment IN (SELECT assignment FROM policies WHERE route_id IN local)`,
		`UPDATE policies SET revoked=1 WHERE route_id IN local`,
	} {
		if _, err := tx.ExecContext(ctx, `WITH local AS (SELECT id FROM routes WHERE node_id=?) `+q, node); err != nil {
			return err
		}
	}
	return archiveRoutes(ctx, tx, node, "", at)
}

// The caller must first release or verify the absence of every active binding.
func archiveRoutes(ctx context.Context, tx *sql.Tx, node, route string, at int64) error {
	const local = "WITH local AS (SELECT id FROM routes WHERE node_id=?1 AND (?2='' OR id=?2)) "
	for _, q := range []string{
		`DELETE FROM endpoints WHERE route IN local`,
		`DELETE FROM inbound_edits WHERE route IN local`,
		`DELETE FROM routes WHERE id IN local
 AND NOT EXISTS(SELECT 1 FROM assignments WHERE route_id=routes.id OR backup_route_id=routes.id)
 AND NOT EXISTS(SELECT 1 FROM policies WHERE route_id=routes.id)
 AND NOT EXISTS(SELECT 1 FROM legacy_clients WHERE route=routes.id)`,
	} {
		if _, err := tx.ExecContext(ctx, local+q, node, route); err != nil {
			return err
		}
	}
	// Keep the original foreign keys for metering and audit, never reuse a retired route ID.
	if _, err := tx.ExecContext(ctx, local+`INSERT INTO retired_routes SELECT id,node_id,?3 FROM routes WHERE id IN local`, node, route, at); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, local+`UPDATE routes SET node_id=NULL WHERE id IN local`, node, route)
	return err
}
