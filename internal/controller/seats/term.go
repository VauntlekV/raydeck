// Package seats owns entitlement dates and billing boundaries.
package seats

import (
	"context"
	"database/sql"
	"errors"
	"raydeck/internal/shared/billing"
	"time"
)

var ErrStale = errors.New("seat expiry changed")
var ErrDates = billing.ErrDates

func Window(opened, at time.Time) (time.Time, time.Time, error) {
	return billing.Window(opened, at)
}

func WindowForDay(opened, at time.Time, day *int) (time.Time, time.Time, error) {
	return billing.WindowForDay(opened, at, day)
}

// Extend applies an absolute expiry with an optimistic check against the preview.
// A nil expected expiry means first activation. The caller owns the transaction.
func Extend(ctx context.Context, tx *sql.Tx, id string, now time.Time, expected *time.Time, until time.Time) error {
	var opened, expires int64
	err := tx.QueryRowContext(ctx, "SELECT opened_at,expires_at FROM terms WHERE seat_id=? ORDER BY opened_at DESC LIMIT 1", id).Scan(&opened, &expires)
	first := errors.Is(err, sql.ErrNoRows)
	if err != nil && !first {
		return err
	}
	if first != (expected == nil) || (!first && expires != expected.UnixMilli()) {
		return ErrStale
	}
	timestamp, end := now.UnixMilli(), until.UnixMilli()
	if (end != 0 && end <= timestamp) || (!first && (timestamp < opened || end == expires || end != 0 && end < expires)) {
		return ErrDates
	}
	if !first && (expires == 0 || timestamp < expires) {
		_, err = tx.ExecContext(ctx, "UPDATE terms SET expires_at=? WHERE seat_id=? AND opened_at=?", end, id, opened)
		return err
	}
	if !first {
		if _, err = tx.ExecContext(ctx, "UPDATE seats SET ip_block_until=NULL WHERE id=?", id); err != nil {
			return err
		}
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO terms(seat_id,opened_at,expires_at) VALUES(?,?,?)", id, timestamp, end)
	if err != nil {
		return err
	}
	return EnsurePeriod(ctx, tx, id, now)
}

// EnsurePeriod opens a missing monthly ledger without resetting existing usage.
func EnsurePeriod(ctx context.Context, tx *sql.Tx, id string, at time.Time) error {
	var opened, quota int64
	var day *int
	stamp := at.UnixMilli()
	err := tx.QueryRowContext(ctx, `SELECT opened_at, quota_bytes,reset_day FROM terms
 JOIN seats ON seats.id=terms.seat_id
 LEFT JOIN seat_meta m ON m.seat_id=seats.id WHERE terms.seat_id=? AND opened_at<=? AND (expires_at=0 OR expires_at>?)`, id, stamp, stamp).Scan(&opened, &quota, &day)
	if err != nil {
		return err
	}
	if day != nil {
		// A reset-day change preserves the current ledger's original start.
		var exists bool
		err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM usage_periods WHERE seat_id=? AND opened_at=? AND starts_at<=? AND resets_at>?)", id, opened, stamp, stamp).Scan(&exists)
		if err != nil || exists {
			return err
		}
	}
	start, reset, err := WindowForDay(time.UnixMilli(opened), at, day)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO usage_periods(seat_id,opened_at,starts_at,resets_at,quota_bytes)
 VALUES(?,?,?,?,?) ON CONFLICT(seat_id,starts_at) DO NOTHING`, id, opened, start.UnixMilli(), reset.UnixMilli(), quota)
	return err
}
