package admin

import (
	"context"
	"database/sql"
)

// Keep policies until the Agent confirms revocation and reports its last usage.
func retireSeat(ctx context.Context, tx *sql.Tx, seat string, at int64) error {
	if err := changed(tx.ExecContext(ctx, "INSERT INTO retired_seats SELECT id,member_id,? FROM active_seats WHERE id=?", at, seat)); err != nil {
		return err
	}
	if err := detachSeat(ctx, tx, seat, at); err != nil {
		return err
	}
	return changed(tx.ExecContext(ctx, "UPDATE seats SET member_id=NULL,manual_pause=1 WHERE id=?", seat))
}

func detachSeat(ctx context.Context, tx *sql.Tx, seat string, at int64) error {
	grants, err := query(ctx, tx, "SELECT assignment FROM connected_policies WHERE seat_id=? AND revoked=0",
		scanString, seat)
	if err != nil {
		return err
	}
	for _, id := range grants {
		if err = stopPolicy(ctx, tx, id); err != nil {
			return err
		}
	}
	if err := endAssignments(ctx, tx, "UPDATE assignments SET ended_at=max(started_at,?) WHERE seat_id=? AND ended_at IS NULL", at, seat, false); err != nil {
		return err
	}
	for _, q := range []string{
		"UPDATE transfers SET state='canceled' WHERE state='pending' AND target IN (SELECT assignment FROM policies WHERE seat_id=?)",
		"DELETE FROM pending_assignments WHERE seat_id=?",
		"UPDATE legacy_clients SET route=NULL WHERE seat=?",
		"DELETE FROM identities WHERE assignment IN (SELECT assignment FROM policies WHERE seat_id=?)",
		"DELETE FROM refresh_requests WHERE assignment IN (SELECT assignment FROM policies WHERE seat_id=?)",
	} {
		if _, err = tx.ExecContext(ctx, q, seat); err != nil {
			return err
		}
	}
	return nil
}
