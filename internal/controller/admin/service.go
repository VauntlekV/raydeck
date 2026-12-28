// Package admin coordinates controller use cases in local transactions.
package admin

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"strings"
	"time"
	"unicode"

	"raydeck/internal/controller/seats"
	"raydeck/internal/protocol"
)

type Service struct {
	Backups  *BackupManager
	Revision string
	Invite   func(context.Context, string) (string, error)
	Runtime
	Origin        *OriginSettings
	MonitorOrigin string
	DB            *sql.DB
	Now           func() time.Time
	Notify        func()
}

var (
	ErrInput    = errors.New("invalid input")
	ErrConflict = errors.New("state changed")
)

func (s Service) write(ctx context.Context, fn func(*sql.Tx, time.Time) error) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = fn(tx, s.Now().Truncate(time.Millisecond)); err != nil {
		return err
	}
	if err = tx.Commit(); err == nil && s.Notify != nil {
		s.Notify()
	}
	return err
}

func valid(values ...string) bool {
	for _, v := range values {
		if v == "" || strings.TrimSpace(v) != v || strings.ContainsRune(v, 0) || len(v) > 256 {
			return false
		}
	}
	return true
}

func validInboundTag(tag string) bool {
	return valid(tag) && len(tag) <= 128 && tag != "api" && !strings.HasPrefix(tag, "raydeck-exit-in:") &&
		strings.IndexFunc(tag, func(r rune) bool {
			return unicode.IsSpace(r) || unicode.IsControl(r) || r == '>'
		}) < 0
}

func changed(r sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := r.RowsAffected()
	if err == nil && n == 0 {
		return sql.ErrNoRows
	}
	return err
}

type Member struct {
	Note      string `json:"note"`
	CreatedAt int64  `json:"createdAt"`
	ID        string `json:"id"`
	Nickname  string `json:"nickname"`
}

type Route struct {
	protocol.Endpoint
	ServerPort int    `json:"serverPort,omitempty"`
	ID         string `json:"id"`
	GroupID    string `json:"groupId"`
	NodeID     string `json:"nodeId"`
	InboundTag string `json:"inboundTag"`
}

func (s Service) AddMember(ctx context.Context, nickname string) (string, error) {
	return s.addMember(ctx, nickname, nil)
}
func (s Service) addMember(ctx context.Context, nickname string, note *string) (string, error) {
	if !valid(nickname) {
		return "", ErrInput
	}
	id := rand.Text()
	err := s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		if _, err := tx.ExecContext(ctx, "INSERT INTO members(id,nickname) VALUES(?,?)", id, nickname); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, "INSERT INTO member_meta VALUES(?,coalesce(?,''),?)", id, note, now.UnixMilli())
		return err
	})
	return id, err
}

func (s Service) rename(ctx context.Context, id, name string, note *string) error {
	if !valid(name) {
		return ErrInput
	}
	return s.write(ctx, func(tx *sql.Tx, _ time.Time) error {
		if err := changed(tx.ExecContext(ctx, "UPDATE members SET nickname=? WHERE id=?", name, id)); err != nil || note == nil {
			return err
		}
		_, err := tx.ExecContext(ctx, "INSERT INTO member_meta(member_id,note) VALUES(?,?) ON CONFLICT(member_id) DO UPDATE SET note=excluded.note", id, note)
		return err
	})
}

type NewRoute struct {
	GroupID    string `json:"groupId"`
	NodeID     string `json:"nodeId"`
	InboundTag string `json:"inboundTag"`
}

func (s Service) AddRoute(ctx context.Context, r NewRoute) (string, error) {
	if !valid(r.GroupID, r.NodeID) || !validInboundTag(r.InboundTag) {
		return "", ErrInput
	}
	id := rand.Text()
	err := changed(s.DB.ExecContext(ctx, "INSERT INTO routes(id,group_id,node_id,inbound_tag) SELECT ?,?,id,? FROM nodes WHERE id=? AND major>0", id, r.GroupID, r.InboundTag, r.NodeID))
	return id, err
}

type Opening struct {
	MemberID string `json:"memberId"`
	GroupID  string `json:"groupId"`
	Quota    int64  `json:"quotaBytes"`
	IPLimit  *int   `json:"ipLimit"`
	Expires  int64  `json:"expiresAt"`
}

func (s Service) Open(ctx context.Context, o Opening) (string, error) {
	if !valid(o.MemberID, o.GroupID) || o.Quota < 0 || o.Expires < 0 || o.IPLimit != nil && *o.IPLimit <= 0 {
		return "", ErrInput
	}
	id := rand.Text()
	err := s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO seats(id,member_id,group_id,quota_bytes,ip_limit) VALUES(?,?,?,?,?)`, id, o.MemberID, o.GroupID, o.Quota, o.IPLimit)
		if err != nil {
			return err
		}
		return seats.Extend(ctx, tx, id, now, nil, time.UnixMilli(o.Expires))
	})
	return id, err
}

type Renewal struct {
	Expected int64 `json:"expectedExpiresAt"`
	Expires  int64 `json:"expiresAt"`
}

func (s Service) Renew(ctx context.Context, id string, r Renewal) error {
	if r.Expected < 0 || r.Expires < 0 || r.Expected == r.Expires {
		return ErrInput
	}
	return s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		var exists int
		if err := tx.QueryRowContext(ctx, "SELECT 1 FROM active_seats WHERE id=?", id).Scan(&exists); err != nil {
			return err
		}
		expected := time.UnixMilli(r.Expected)
		err := seats.Extend(ctx, tx, id, now, &expected, time.UnixMilli(r.Expires))
		if err != nil {
			return err
		}
		return queuePolicy(ctx, tx, id, now)
	})
}

func (s Service) Pause(ctx context.Context, id string, paused bool) error {
	return s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		if err := changed(tx.ExecContext(ctx, "UPDATE seats SET manual_pause=? WHERE id=? AND member_id IS NOT NULL", paused, id)); err != nil {
			return err
		}
		return queuePolicy(ctx, tx, id, now)
	})
}

type QuotaChange struct {
	Start    int64 `json:"startsAt"`
	Expected int64 `json:"expectedBytes"`
	Quota    int64 `json:"quotaBytes"`
}

func (s Service) Adjust(ctx context.Context, id string, q QuotaChange) error {
	if q.Start <= 0 || q.Expected < 0 || q.Quota < 0 || q.Expected == q.Quota {
		return ErrInput
	}
	return s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		if err := seats.EnsurePeriod(ctx, tx, id, now); err != nil {
			return err
		}
		err := changed(tx.ExecContext(ctx, `UPDATE usage_periods SET quota_bytes=?
 WHERE seat_id=? AND starts_at=? AND quota_bytes=? AND starts_at<=? AND resets_at>?
 AND seat_id IN (SELECT id FROM active_seats)
 AND opened_at=(SELECT max(opened_at) FROM terms WHERE seat_id=?)`, q.Quota, id, q.Start, q.Expected, now.UnixMilli(), now.UnixMilli(), id))
		if errors.Is(err, sql.ErrNoRows) {
			return ErrConflict
		}
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO quota_changes(seat_id,starts_at,changed_at,previous_bytes,new_bytes) VALUES(?,?,?,?,?)`, id, q.Start, now.UnixMilli(), q.Expected, q.Quota)
		if err != nil {
			return err
		}
		return queuePolicy(ctx, tx, id, now)
	})
}

type Proposal struct {
	RouteID string  `json:"routeId"`
	Backup  *string `json:"backupRouteId"`
	Exit    string  `json:"exitPolicy"`
}

func (s Service) Propose(ctx context.Context, seat string, p Proposal) (string, error) {
	if !valid(p.RouteID, p.Exit) || p.Backup != nil && (!valid(*p.Backup) || *p.Backup == p.RouteID) {
		return "", ErrInput
	}
	id := rand.Text()
	err := s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		if err := checkMemberRoute(ctx, tx, "", p.RouteID, seat); err != nil {
			return err
		}
		err := changed(tx.ExecContext(ctx, `INSERT INTO pending_assignments(id,seat_id,group_id,route_id,backup_route_id,exit_policy,created_at)
 SELECT ?,id,group_id,?,?,?,? FROM active_seats WHERE id=?`, id, p.RouteID, p.Backup, p.Exit, now.UnixMilli(), seat))
		if err != nil {
			return err
		}
		return queueNew(ctx, tx, id, now)
	})
	return id, err
}

// End assignments and clear their temporary blocks in the same transaction.
func endAssignments(ctx context.Context, tx *sql.Tx, statement string, at int64, id string, requireOne bool) error {
	seats, err := query(ctx, tx, statement+" RETURNING seat_id", scanString, at, id)
	if err != nil {
		return err
	}
	if requireOne && len(seats) != 1 {
		return sql.ErrNoRows
	}
	for _, seat := range seats {
		if _, err = tx.ExecContext(ctx, "UPDATE seats SET ip_block_until=NULL WHERE id=? AND ip_block_until IS NOT NULL", seat); err != nil {
			return err
		}
	}
	return nil
}

// ConfirmLocal simulates a successful node acknowledgement for the local demo only.
func (s Service) ConfirmLocal(ctx context.Context, id string) error {
	return s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		var managed bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM policies WHERE assignment=?)
 OR EXISTS(SELECT 1 FROM pending_assignments p JOIN routes r ON p.route_id=r.id JOIN managed_nodes m ON m.node_id=r.node_id WHERE p.id=?)`, id, id).Scan(&managed); err != nil {
			return err
		}
		if managed {
			return ErrConflict
		}
		var seat string
		if err := tx.QueryRowContext(ctx, "SELECT seat_id FROM pending_assignments WHERE id=?", id).Scan(&seat); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return tx.QueryRowContext(ctx, "SELECT seat_id FROM current_assignments WHERE id=?", id).Scan(&seat)
			}
			return err
		}
		if err := endAssignments(ctx, tx, "UPDATE assignments SET ended_at=? WHERE seat_id=? AND ended_at IS NULL", now.UnixMilli(), seat, false); err != nil {
			return err
		}
		err := changed(tx.ExecContext(ctx, `INSERT INTO assignments(id,seat_id,group_id,route_id,backup_route_id,exit_policy,started_at)
 SELECT id,seat_id,group_id,route_id,backup_route_id,exit_policy,? FROM pending_assignments WHERE id=?`, now.UnixMilli(), id))
		if err != nil {
			return err
		}
		return changed(tx.ExecContext(ctx, "DELETE FROM pending_assignments WHERE id=?", id))
	})
}

func (s Service) Cancel(ctx context.Context, id string) error {
	return s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		var moving bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM transfers WHERE target=? AND state='pending')", id).Scan(&moving); err != nil {
			return err
		}
		if moving {
			return abortTransfer(ctx, tx, id, "canceled")
		}
		if err := changed(tx.ExecContext(ctx, "DELETE FROM pending_assignments WHERE id=?", id)); err != nil {
			return err
		}
		return stopPolicy(ctx, tx, id)
	})
}

func (s Service) Revoke(ctx context.Context, id string) error {
	return s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		var target string
		e := tx.QueryRowContext(ctx, "SELECT target FROM transfers WHERE source=? AND state='pending'", id).Scan(&target)
		if e == nil {
			if err := abortTransfer(ctx, tx, target, "canceled"); err != nil {
				return err
			}
		} else if e != sql.ErrNoRows {
			return e
		}
		err := endAssignments(ctx, tx, "UPDATE assignments SET ended_at=? WHERE id=? AND ended_at IS NULL", now.UnixMilli(), id, true)
		if err != nil {
			return err
		}
		if err = stopPolicy(ctx, tx, id); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, "DELETE FROM pending_assignments WHERE seat_id=(SELECT seat_id FROM assignments WHERE id=?)", id)
		return err
	})
}
