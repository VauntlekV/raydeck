package admin

import (
	"context"
	"crypto/rand"
	"database/sql"
)

type routeBeforeChange struct {
	NewRoute
	publishing, hasEndpoint bool
}

func loadRouteBeforeChange(ctx context.Context, tx *sql.Tx, id string) (routeBeforeChange, error) {
	var old routeBeforeChange
	err := tx.QueryRowContext(ctx, `SELECT group_id,node_id,inbound_tag,
 EXISTS(SELECT 1 FROM inbound_edits JOIN releases USING(node,version) WHERE route=?1 AND state='pending'),
 EXISTS(SELECT 1 FROM endpoints WHERE route=?1)
 FROM active_routes WHERE id=?1`, id).Scan(&old.GroupID, &old.NodeID, &old.InboundTag, &old.publishing, &old.hasEndpoint)
	return old, err
}

func changeRoute(ctx context.Context, tx *sql.Tx, id string, next *NewRoute, at int64) error {
	old, err := loadRouteBeforeChange(ctx, tx, id)
	if err != nil {
		return err
	}
	return old.change(ctx, tx, id, next, at)
}

// A changed destination gets a fresh route so old results still reach the original node.
func (old routeBeforeChange) change(ctx context.Context, tx *sql.Tx, id string, next *NewRoute, at int64) error {
	if next != nil {
		if !valid(next.GroupID, next.NodeID) || !validInboundTag(next.InboundTag) {
			return ErrInput
		}
		if old.NewRoute == *next {
			return nil
		}
	}
	if old.publishing {
		return routeConflict("publishing")
	}
	targets, err := query(ctx, tx, `SELECT target FROM transfers t WHERE state='pending' AND EXISTS(
 SELECT 1 FROM policies WHERE assignment IN (t.source,t.target) AND route_id=?)`, scanString, id)
	if err != nil {
		return err
	}
	for _, target := range targets {
		if err := abortTransfer(ctx, tx, target, "canceled"); err != nil {
			return err
		}
	}
	grants, err := query(ctx, tx, `SELECT assignment FROM policies WHERE route_id=? AND revoked=0`, scanString, id)
	if err != nil {
		return err
	}
	for _, grant := range grants {
		if err := stopPolicy(ctx, tx, grant); err != nil {
			return err
		}
	}
	if err := endAssignments(ctx, tx, `UPDATE assignments SET ended_at=max(started_at,?) WHERE ended_at IS NULL AND route_id=?`, at, id, false); err != nil {
		return err
	}
	for _, q := range []string{
		`UPDATE legacy_clients SET route=NULL WHERE route=?`,
		`DELETE FROM pending_assignments WHERE route_id=?`,
		`UPDATE assignments SET backup_route_id=NULL WHERE ended_at IS NULL AND backup_route_id=?`,
		`UPDATE pending_assignments SET backup_route_id=NULL WHERE backup_route_id=?`,
		`DELETE FROM identities WHERE assignment IN (SELECT assignment FROM policies WHERE route_id=?)`,
		`DELETE FROM refresh_requests WHERE assignment IN (SELECT assignment FROM policies WHERE route_id=?)`,
	} {
		if _, err = tx.ExecContext(ctx, q, id); err != nil {
			return err
		}
	}
	if next != nil && old.NodeID == next.NodeID && old.InboundTag == next.InboundTag {
		return changed(tx.ExecContext(ctx, "UPDATE routes SET group_id=? WHERE id=?", next.GroupID, id))
	}
	if err = queueInboundRemoval(ctx, tx, old.NewRoute); err != nil {
		return err
	}
	if err = archiveRoutes(ctx, tx, old.NodeID, id, at); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO retired_delivery SELECT route,node FROM retired_routes WHERE route=?`, id); err != nil {
		return err
	}
	if next == nil {
		return nil
	}
	return changed(tx.ExecContext(ctx, `INSERT INTO routes SELECT ?,?,id,? FROM nodes WHERE id=? AND major>0`, rand.Text(), next.GroupID, next.InboundTag, next.NodeID))
}

func queueInboundRemoval(ctx context.Context, tx *sql.Tx, old NewRoute) error {
	var enabled, busy bool
	err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM inbound_publishers WHERE node=?1),
 EXISTS(SELECT 1 FROM releases WHERE node=?1 AND state='pending') OR
 EXISTS(SELECT 1 FROM node_core_jobs WHERE node_id=?1 AND state IN ('pending','running'))`, old.NodeID).Scan(&enabled, &busy)
	if err != nil || !enabled {
		return err
	}
	if busy {
		return errNodeBusy
	}
	var version int
	err = tx.QueryRowContext(ctx, `INSERT INTO releases SELECT ?1,coalesce(max(version),0)+1,'','pending'
 FROM releases WHERE node=?1 RETURNING version`, old.NodeID).Scan(&version)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO inbound_removals VALUES(?,?,?)", old.NodeID, version, old.InboundTag)
	return err
}
