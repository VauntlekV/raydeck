package admin

import (
	"context"
	"database/sql"
	"time"

	"raydeck/internal/controller/seats"
)

type reader interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func scanString(rows *sql.Rows, value *string) error {
	return rows.Scan(value)
}

func query[T any](ctx context.Context, db reader, q string, scan func(*sql.Rows, *T) error, args ...any) ([]T, error) {
	rows, err := db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []T{}
	for rows.Next() {
		var item T
		if err = scan(rows, &item); err != nil {
			return nil, err
		}
		list = append(list, item)
	}
	return list, rows.Err()
}

func (s Service) Members(ctx context.Context) ([]Member, error) {
	return query(ctx, s.DB, "SELECT id,nickname,coalesce(note,''),coalesce(created_at,0) FROM members LEFT JOIN member_meta ON member_id=id ORDER BY nickname,id", func(r *sql.Rows, m *Member) error { return r.Scan(&m.ID, &m.Nickname, &m.Note, &m.CreatedAt) })
}

func (s Service) Routes(ctx context.Context) ([]Route, error) {
	return query(ctx, s.DB, "SELECT id,group_id,node_id,inbound_tag,coalesce((SELECT server_port FROM inbound_edits JOIN releases USING(node,version) WHERE route=r.id AND state='applied' ORDER BY version DESC LIMIT 1),0),coalesce(e.host,''),coalesce(e.port,0),coalesce(e.transport,''),coalesce(e.client_flow,''),coalesce(e.sni,''),coalesce(e.public_key,''),coalesce(e.short_id,''),coalesce(e.x_path,''),coalesce(e.x_host,''),coalesce(e.x_mode,''),"+endpointV2Columns+" FROM active_routes r LEFT JOIN endpoints e ON e.route=r.id ORDER BY group_id,node_id,inbound_tag", func(r *sql.Rows, m *Route) error {
		return r.Scan(append([]any{&m.ID, &m.GroupID, &m.NodeID, &m.InboundTag, &m.ServerPort, &m.Host, &m.Port, &m.Transport, &m.ClientFlow, &m.SNI, &m.PublicKey, &m.ShortID, &m.XPath, &m.XHost, &m.XMode}, endpointV2Scan(&m.Endpoint)...)...)
	})
}

type Assignment struct {
	ID string `json:"id"`
	Proposal
}

type Seat struct {
	DefaultQuota   int64       `json:"defaultQuotaBytes"`
	ResetDay       *int        `json:"resetDay"`
	SyncState      string      `json:"syncState"`
	LastSampled    int64       `json:"lastSampled"`
	Review         bool        `json:"review"`
	ID             string      `json:"id"`
	MemberID       string      `json:"memberId"`
	GroupID        string      `json:"groupId"`
	IPLimit        *int        `json:"ipLimit"`
	Block          *int64      `json:"ipBlockUntil"`
	Paused         bool        `json:"paused"`
	Opened         int64       `json:"openedAt"`
	Expires        int64       `json:"expiresAt"`
	Start          int64       `json:"startsAt"`
	Reset          int64       `json:"resetsAt"`
	Quota          int64       `json:"quotaBytes"`
	Upload         int64       `json:"uploadBytes"`
	Download       int64       `json:"downloadBytes"`
	Carried        int64       `json:"carriedBytes"`
	Remaining      int64       `json:"remainingBytes"`
	Current        *Assignment `json:"current"`
	Pending        *Assignment `json:"pending"`
	Reasons        []string    `json:"reasons"`
	EffectiveRoute *string     `json:"effectiveRouteId"`
}

func remaining(quota, carried, upload, download int64) int64 {
	if quota == 0 {
		return 0
	}
	return max(0, max(0, max(0, quota-carried)-upload)-download)
}

func (v *Seat) evaluate(now int64) error {
	// Expired seats display the final period rather than a fresh allowance.
	at := now
	if v.Expires > 0 {
		at = min(now, v.Expires-1)
	}
	start, reset, err := seats.WindowForDay(time.UnixMilli(v.Opened), time.UnixMilli(at), v.ResetDay)
	if err != nil {
		return err
	}
	if v.ResetDay == nil || v.Reset == 0 {
		v.Start, v.Reset = start.UnixMilli(), reset.UnixMilli()
	}
	v.Remaining = remaining(v.Quota, v.Carried, v.Upload, v.Download)
	v.Reasons = []string{}
	if v.Paused {
		v.Reasons = append(v.Reasons, "paused")
	}
	if v.Expires > 0 && now >= v.Expires {
		v.Reasons = append(v.Reasons, "expired")
	}
	if v.Block != nil && *v.Block > now {
		v.Reasons = append(v.Reasons, "ip_blocked")
	}
	if v.Quota > 0 && v.Remaining == 0 {
		v.Reasons = append(v.Reasons, "exhausted")
	}
	if v.Current == nil {
		v.Reasons = append(v.Reasons, "unassigned")
	}
	if len(v.Reasons) == 0 {
		v.EffectiveRoute = &v.Current.RouteID
	}
	return nil
}

func (s Service) Seats(ctx context.Context, member, id string) ([]Seat, error) {
	return listSeats(ctx, s.DB, member, id, s.Now().UnixMilli())
}
func listSeats(ctx context.Context, db reader, member, id string, now int64) ([]Seat, error) {
	return query(ctx, db, `SELECT s.id,s.member_id,s.group_id,s.ip_limit,s.ip_block_until,s.manual_pause,
 t.opened_at,t.expires_at,s.quota_bytes,sm.reset_day,coalesce(u.starts_at,0),coalesce(u.resets_at,0),coalesce(u.quota_bytes,s.quota_bytes),coalesce(u.upload_bytes,0),coalesce(u.download_bytes,0),coalesce(u.carried,0),
 coalesce(a.id,''),coalesce(a.route_id,''),a.backup_route_id,coalesce(a.exit_policy,''),
 coalesce(p.id,''),coalesce(p.route_id,''),p.backup_route_id,coalesce(p.exit_policy,''),
 CASE WHEN pol.revoked=1 THEN 'revoking'
 WHEN pol.assignment IS NOT NULL THEN pol.state
 WHEN EXISTS(SELECT 1 FROM routes r JOIN managed_nodes m ON m.node_id=r.node_id WHERE r.id=p.route_id) THEN 'resubmit'
 ELSE '' END,
 coalesce((SELECT max(w.sampled) FROM usage_watermarks w JOIN policies x ON w.assignment=x.assignment WHERE x.seat_id=s.id AND ((sm.reset_day IS NULL AND w.period=u.starts_at) OR (sm.reset_day IS NOT NULL AND w.sampled>=u.starts_at AND w.sampled<u.resets_at))),0),
 EXISTS(SELECT 1 FROM usage_watermarks w JOIN policies x ON w.assignment=x.assignment WHERE x.seat_id=s.id AND w.review=1)
 FROM active_seats s JOIN terms t ON t.seat_id=s.id AND t.opened_at=(SELECT max(opened_at) FROM terms WHERE seat_id=s.id)
 LEFT JOIN seat_meta sm ON sm.seat_id=s.id
 LEFT JOIN usage_periods u ON u.seat_id=s.id AND u.opened_at=t.opened_at
 AND u.starts_at<=CASE WHEN t.expires_at=0 THEN ?1 ELSE min(?1,t.expires_at-1) END
 AND u.resets_at>CASE WHEN t.expires_at=0 THEN ?1 ELSE min(?1,t.expires_at-1) END
 LEFT JOIN assignments a ON a.seat_id=s.id AND a.ended_at IS NULL
 LEFT JOIN pending_assignments p ON p.seat_id=s.id
 LEFT JOIN policies pol ON pol.assignment=(SELECT assignment FROM connected_policies WHERE seat_id=s.id AND (revoked=0 OR state!='applied') ORDER BY revoked,staged DESC,assignment LIMIT 1)
 WHERE (?2='' OR s.member_id=?2) AND (?3='' OR s.id=?3) ORDER BY s.member_id, s.group_id, s.id`,
		func(r *sql.Rows, v *Seat) error {
			var a, p Assignment
			err := r.Scan(&v.ID, &v.MemberID, &v.GroupID, &v.IPLimit, &v.Block, &v.Paused, &v.Opened, &v.Expires, &v.DefaultQuota, &v.ResetDay, &v.Start, &v.Reset, &v.Quota, &v.Upload, &v.Download, &v.Carried,
				&a.ID, &a.RouteID, &a.Backup, &a.Exit, &p.ID, &p.RouteID, &p.Backup, &p.Exit, &v.SyncState, &v.LastSampled, &v.Review)
			if err != nil {
				return err
			}
			if a.ID != "" {
				v.Current = &a
			}
			if p.ID != "" {
				v.Pending = &p
			}
			return v.evaluate(now)
		}, now, member, id)
}
