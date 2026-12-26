package admin

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"time"

	"github.com/google/uuid"
	"raydeck/internal/controller/seats"
	"raydeck/internal/protocol"
)

var unsupportedUnlimited = errors.New("unlimited policy unsupported")

func satAdd(a, b int64) int64 {
	if a > math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
}

// Never issue a second grant while a previous one still needs revocation.
func queueNew(ctx context.Context, tx *sql.Tx, id string, now time.Time) error {
	var seat, route, exit string
	var managed, owned bool
	err := tx.QueryRowContext(ctx, `SELECT p.seat_id,p.route_id,p.exit_policy,
 EXISTS(SELECT 1 FROM managed_nodes WHERE node_id=r.node_id),
 EXISTS(SELECT 1 FROM connected_policies WHERE seat_id=p.seat_id AND (revoked=0 OR state!='applied'))
 OR EXISTS(SELECT 1 FROM legacy_clients l JOIN active_routes a ON a.id=l.route WHERE l.seat=p.seat_id AND l.route!=p.route_id)
 FROM pending_assignments p JOIN routes r ON r.id=p.route_id WHERE p.id=?`, id).Scan(&seat, &route, &exit, &managed, &owned)
	if err != nil {
		return err
	}
	if owned {
		return ErrConflict
	}
	if !managed {
		return nil
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO policies(assignment,seat_id,route_id,exit_policy,version,payload) VALUES(?,?,?,?,1,'')", id, seat, route, exit)
	if err != nil {
		return err
	}
	return queuePolicy(ctx, tx, seat, now)
}

func queuePolicy(ctx context.Context, tx *sql.Tx, seat string, now time.Time) error {
	for _, staged := range []bool{false, true} {
		if err := queueOne(ctx, tx, seat, now, staged); err != nil {
			return err
		}
	}
	return nil
}

func queueOne(ctx context.Context, tx *sql.Tx, seat string, now time.Time, staged bool) error {
	var p protocol.Policy
	var existing string
	var uStart, periodQuota, carried, upload, download int64
	var unlimited bool
	err := tx.QueryRowContext(ctx, `SELECT p.assignment,r.inbound_tag,p.exit_policy,p.version,p.payload,
 t.opened_at,t.expires_at,s.quota_bytes,coalesce(s.ip_limit,0),s.manual_pause,
 coalesce(u.starts_at,0),coalesce(u.quota_bytes,0),coalesce(u.carried,0),coalesce(u.upload_bytes,0),coalesce(u.download_bytes,0),
 EXISTS(SELECT 1 FROM unlimited_publishers WHERE node=r.node_id)
 FROM policies p JOIN routes r ON r.id=p.route_id JOIN seats s ON s.id=p.seat_id
 JOIN terms t ON t.seat_id=s.id
 LEFT JOIN usage_periods u ON u.seat_id=s.id AND u.opened_at=t.opened_at AND u.starts_at<=? AND u.resets_at>?
 WHERE p.seat_id=? AND p.revoked=0 AND p.staged=? ORDER BY t.opened_at DESC LIMIT 1`, now.UnixMilli(), now.UnixMilli(), seat, staged).Scan(&p.Assignment, &p.Tag, &p.Exit, &p.Version, &existing, &p.Opened, &p.Expires, &p.Quota, &p.IPLimit, &p.Paused, &uStart, &periodQuota, &carried, &upload, &download, &unlimited)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	at := now.UnixMilli()
	if p.Expires > 0 {
		at = min(at, p.Expires-1)
	}
	if uStart > 0 && at >= p.Opened {
		// Agent periods always follow the opening date, even with a custom reset day.
		start, _, err := seats.WindowForDay(time.UnixMilli(p.Opened), time.UnixMilli(at), nil)
		if err != nil {
			return err
		}
		agentStart := start.UnixMilli()
		if periodQuota > 0 {
			var wUpload, wDownload int64
			err = tx.QueryRowContext(ctx, "SELECT upload,download FROM usage_watermarks WHERE assignment=? AND period=?", p.Assignment, agentStart).Scan(&wUpload, &wDownload)
			if err != nil && err != sql.ErrNoRows {
				return err
			}
			rem := remaining(periodQuota, carried, upload, download)
			limit := satAdd(satAdd(wUpload, wDownload), rem)
			if p.Quota == 0 || uStart != agentStart || limit != p.Quota {
				p.OverrideStart, p.OverrideBytes = agentStart, limit
			}
		} else if p.Quota > 0 {
			p.OverrideStart, p.OverrideBytes = agentStart, -1
		}
	}
	if !unlimited && p.RequiresUnlimited() {
		return unsupportedUnlimited
	}
	if existing != "" {
		var old protocol.Policy
		if err = json.Unmarshal([]byte(existing), &old); err != nil {
			return err
		}
		if old == p {
			return nil
		}
		p.Version++
	}
	return storePolicy(ctx, tx, p)
}

func storePolicy(ctx context.Context, tx *sql.Tx, p protocol.Policy) error {
	data, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return changed(tx.ExecContext(ctx, `UPDATE policies SET payload=?,version=?,revoked=?,state='pending',last_sent=0 WHERE assignment=?`, string(data), p.Version, p.Revoked, p.Assignment))
}

func stopPolicy(ctx context.Context, tx *sql.Tx, id string) error {
	var payload string
	err := tx.QueryRowContext(ctx, "SELECT payload FROM policies WHERE assignment=?", id).Scan(&payload)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	var p protocol.Policy
	if err = json.Unmarshal([]byte(payload), &p); err != nil {
		return err
	}
	p.Version++
	p.Revoked = true
	return storePolicy(ctx, tx, p)
}

// AcceptResult handles acknowledgements under the authenticated node identity.
func AcceptResult(ctx context.Context, tx *sql.Tx, node string, result protocol.Result, at int64) error {
	var version, sent int64
	var revoked, staged bool
	var state string
	err := tx.QueryRowContext(ctx, `SELECT version,revoked,state,last_sent,staged FROM policies p JOIN delivery_routes r ON r.id=p.route_id
 WHERE assignment=? AND r.node_id=?`, result.Assignment, node).Scan(&version, &revoked, &state, &sent, &staged)
	if err != nil {
		return err
	}
	if result.Version < 1 || result.Version > version {
		return ErrConflict
	}
	if version != result.Version {
		return nil
	}
	if sent == 0 {
		return ErrConflict
	}
	if result.Applied {
		if !revoked && result.UUID != "" {
			key, e := uuid.Parse(result.UUID)
			if e != nil || key == uuid.Nil || key.String() != result.UUID || (result.Flow != "" && result.Flow != "xtls-rprx-vision") {
				return ErrInput
			}
			if err = changed(tx.ExecContext(ctx, `INSERT INTO identities VALUES(?,?,?) ON CONFLICT(assignment) DO UPDATE SET flow=excluded.flow WHERE identities.uuid=excluded.uuid AND identities.flow=excluded.flow`, result.Assignment, result.UUID, result.Flow)); err != nil {
				return err
			}
		}
		if _, err = tx.ExecContext(ctx, "DELETE FROM refresh_requests WHERE assignment=?", result.Assignment); err != nil {
			return err
		}
	}
	if state == "applied" {
		return nil
	}
	if staged && !revoked {
		var publishable bool
		if err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM policies p JOIN endpoints e ON e.route=p.route_id WHERE p.assignment=? AND (e.protocol!='vless' OR e.client_flow='none' OR ?='' OR e.sni!=''))`, result.Assignment, result.Flow).Scan(&publishable); err != nil {
			return err
		}
		if !result.Applied || result.UUID == "" || !publishable {
			return abortTransfer(ctx, tx, result.Assignment, "failed")
		}
		if err = activateTransfer(ctx, tx, result.Assignment, at); err != nil {
			return err
		}
	}
	if result.Applied && revoked {
		if _, err = tx.ExecContext(ctx, "UPDATE transfers SET state='settled',settled=? WHERE source=? AND state='revoking'", at, result.Assignment); err != nil {
			return err
		}
	}
	state = "failed"
	if result.Applied {
		state = "applied"
		if !revoked {
			_, err = tx.ExecContext(ctx, `INSERT INTO assignments(id,seat_id,group_id,route_id,backup_route_id,exit_policy,started_at)
 SELECT id,seat_id,group_id,route_id,backup_route_id,exit_policy,? FROM pending_assignments WHERE id=?`, at, result.Assignment)
			if err != nil {
				return err
			}
			if _, err = tx.ExecContext(ctx, "DELETE FROM pending_assignments WHERE id=?", result.Assignment); err != nil {
				return err
			}
		}
	}
	return changed(tx.ExecContext(ctx, "UPDATE policies SET state=? WHERE assignment=?", state, result.Assignment))
}
