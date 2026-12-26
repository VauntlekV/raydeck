package admin

import (
	"context"
	"database/sql"
)

type adjustment struct {
	Changed  int64 `json:"changedAt"`
	Previous int64 `json:"previousBytes"`
	New      int64 `json:"newBytes"`
}

type period struct {
	Opened      int64        `json:"openedAt"`
	Expires     int64        `json:"expiresAt"`
	Start       int64        `json:"startsAt"`
	Reset       int64        `json:"resetsAt"`
	Quota       int64        `json:"quotaBytes"`
	Upload      int64        `json:"uploadBytes"`
	Download    int64        `json:"downloadBytes"`
	Carried     int64        `json:"carriedBytes"`
	Remaining   int64        `json:"remainingBytes"`
	LastSampled int64        `json:"lastSampled"`
	Review      bool         `json:"review"`
	Changes     []adjustment `json:"changes"`
}

func (s Service) history(ctx context.Context, seat string) ([]period, error) {
	// Aggregate across assignments before joining adjustments so transfers don't duplicate changes.
	rows, err := s.DB.QueryContext(ctx, `WITH samples AS (
 SELECT u.starts_at AS period,max(w.sampled) AS sampled,max(w.review) AS review
 FROM policies p JOIN usage_watermarks w ON w.assignment=p.assignment
 LEFT JOIN seat_meta m ON m.seat_id=p.seat_id
 JOIN usage_periods u ON u.seat_id=p.seat_id AND ((m.reset_day IS NULL AND w.period=u.starts_at)
 OR (m.reset_day IS NOT NULL AND w.sampled>=u.starts_at AND w.sampled<u.resets_at))
 WHERE p.seat_id=?1 GROUP BY u.starts_at
 )
 SELECT u.opened_at,t.expires_at,u.starts_at,u.resets_at,u.quota_bytes,u.upload_bytes,u.download_bytes,u.carried,
 coalesce(s.sampled,0),coalesce(s.review,0),c.changed_at,c.previous_bytes,c.new_bytes
 FROM usage_periods u JOIN terms t USING(seat_id,opened_at)
 LEFT JOIN samples s ON s.period=u.starts_at
 LEFT JOIN quota_changes c ON c.seat_id=u.seat_id AND c.starts_at=u.starts_at
 WHERE u.seat_id=?1 ORDER BY u.starts_at DESC,c.changed_at,c.id`, seat)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var history []period
	for rows.Next() {
		var p period
		var changed, previous, next sql.NullInt64
		if err := rows.Scan(&p.Opened, &p.Expires, &p.Start, &p.Reset, &p.Quota, &p.Upload, &p.Download, &p.Carried, &p.LastSampled, &p.Review, &changed, &previous, &next); err != nil {
			return nil, err
		}
		if len(history) == 0 || history[len(history)-1].Start != p.Start {
			p.Remaining = remaining(p.Quota, p.Carried, p.Upload, p.Download)
			p.Changes = []adjustment{}
			history = append(history, p)
		}
		if changed.Valid {
			current := &history[len(history)-1]
			current.Changes = append(current.Changes, adjustment{changed.Int64, previous.Int64, next.Int64})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// Opening a seat always creates the first ledger in the same transaction.
	if len(history) == 0 {
		return nil, sql.ErrNoRows
	}
	return history, nil
}
