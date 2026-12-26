// Package usage owns controller-side cumulative snapshot watermarks.
package usage

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"raydeck/internal/controller/seats"
	"raydeck/internal/protocol"
)

var ErrInvalid = errors.New("invalid usage snapshot")

func Record(ctx context.Context, tx *sql.Tx, node string, u protocol.Usage, now time.Time) error {
	if u.Sequence <= 0 || u.Upload < 0 || u.Download < 0 || u.Period <= 0 || u.Sampled < u.Period || u.Sampled > now.Add(time.Minute).UnixMilli() {
		return ErrInvalid
	}
	var seat string
	var opened, expires int64
	var frozen bool
	var day *int
	err := tx.QueryRowContext(ctx, `SELECT p.seat_id,t.opened_at,t.expires_at,m.reset_day,EXISTS(SELECT 1 FROM transfers WHERE source=p.assignment AND state='lost')
 FROM policies p JOIN delivery_routes r ON r.id=p.route_id JOIN terms t ON t.seat_id=p.seat_id
 LEFT JOIN seat_meta m ON m.seat_id=p.seat_id WHERE p.assignment=? AND r.node_id=? AND t.opened_at<=? AND (t.expires_at=0 OR t.expires_at>?)`, u.Assignment, node, u.Period, u.Period).Scan(&seat, &opened, &expires, &day, &frozen)
	if err != nil {
		return err
	}
	if frozen {
		return nil
	}
	at := u.Sampled
	if expires > 0 {
		at = min(at, expires-1)
	}
	start, reset, err := seats.Window(time.UnixMilli(opened), time.UnixMilli(at))
	if err != nil || start.UnixMilli() != u.Period {
		return ErrInvalid
	}
	var seq, up, down, sampled int64
	err = tx.QueryRowContext(ctx, `SELECT seq,upload,download,sampled FROM usage_watermarks WHERE assignment=? AND period=?`, u.Assignment, u.Period).Scan(&seq, &up, &down, &sampled)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if u.Sequence < seq {
		return nil
	}
	if u.Sequence == seq && u.Upload == up && u.Download == down && sampled == u.Sampled {
		return nil
	}
	if u.Sequence == seq || u.Upload < up || u.Download < down || u.Sampled < sampled {
		// Commit the anomaly for review without moving the accepted baseline.
		res, err := tx.ExecContext(ctx, `INSERT INTO usage_anomalies VALUES(?,?,?,?,?,?)
 ON CONFLICT(assignment,period,seq) DO NOTHING`, u.Assignment, u.Period, u.Sequence, u.Upload, u.Download, u.Sampled)
		if err != nil {
			return err
		}
		if n, e := res.RowsAffected(); e != nil || n == 0 {
			return e
		}
		_, err = tx.ExecContext(ctx, `UPDATE usage_watermarks SET review=1 WHERE assignment=? AND period=?`, u.Assignment, u.Period)
		return err
	}
	// Agent counters retain their original anchor. Charge each delta to the controller period at sampling.
	period := u.Period
	if day != nil {
		start = time.UnixMilli(at)
	}
	if err = seats.EnsurePeriod(ctx, tx, seat, start); err != nil {
		return err
	}
	if day != nil {
		var end int64
		if err = tx.QueryRowContext(ctx, "SELECT starts_at,resets_at FROM usage_periods WHERE seat_id=? AND opened_at=? AND starts_at<=? AND resets_at>?", seat, opened, start.UnixMilli(), start.UnixMilli()).Scan(&period, &end); err != nil {
			return err
		}
		reset = time.UnixMilli(end)
	}
	if err = AddDelta(ctx, tx, seat, opened, expires, period, reset, u.Upload-up, u.Download-down, now); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO usage_watermarks(assignment,period,seq,upload,download,sampled,review)
 VALUES(?,?,?,?,?,?,?) ON CONFLICT(assignment,period) DO UPDATE SET
 seq=excluded.seq,upload=excluded.upload,download=excluded.download,sampled=excluded.sampled,review=max(review,excluded.review)`,
		u.Assignment, u.Period, u.Sequence, u.Upload, u.Download, u.Sampled, u.Review)
	return err
}

// AddDelta applies new usage without advancing an agent's cumulative counters.
func AddDelta(ctx context.Context, tx *sql.Tx, seat string, opened, expires, period int64, reset time.Time, upload, download int64, now time.Time) error {
	if upload < 0 || download < 0 {
		return ErrInvalid
	}
	var err error
	if !now.Before(reset) && (expires == 0 || now.UnixMilli() < expires) {
		// Only the new part above the historical allowance is owed this month.
		var debt int64
		err = tx.QueryRowContext(ctx, `SELECT CASE WHEN quota_bytes=0 THEN 0 ELSE max(0,upload_bytes+download_bytes+carried+?+?-quota_bytes)
 -max(0,upload_bytes+download_bytes+carried-quota_bytes) END FROM usage_periods WHERE seat_id=? AND starts_at=?`, upload, download, seat, period).Scan(&debt)
		if err != nil {
			return err
		}
		if debt > 0 {
			if err = seats.EnsurePeriod(ctx, tx, seat, now); err != nil {
				return err
			}
			_, err = tx.ExecContext(ctx, `UPDATE usage_periods SET carried=carried+? WHERE seat_id=? AND opened_at=? AND starts_at<=? AND resets_at>?`, debt, seat, opened, now.UnixMilli(), now.UnixMilli())
			if err != nil {
				return err
			}
		}
	}
	_, err = tx.ExecContext(ctx, `UPDATE usage_periods SET upload_bytes=upload_bytes+?, download_bytes=download_bytes+?
 WHERE seat_id=? AND starts_at=?`, upload, download, seat, period)
	return err
}
