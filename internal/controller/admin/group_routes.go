package admin

import (
	"context"
	"crypto/rand"
	"database/sql"
	"net/http"
	"time"

	"raydeck/internal/controller/seats"
)

type groupRoutesRequest struct {
	GroupID       string   `json:"groupId"`
	AddRouteIds   []string `json:"addRouteIds"`
	RemoveSeatIds []string `json:"removeSeatIds"`
	Quota         int64    `json:"quotaBytes"`
	Expires       int64    `json:"expiresAt"`
	IPLimit       *int     `json:"ipLimit"`
	BackupRouteID *string  `json:"backupRouteId"`
	ExitPolicy    string   `json:"exitPolicy"`
}

func (req groupRoutesRequest) valid() bool {
	n := len(req.AddRouteIds)
	if !valid(req.GroupID) || n+len(req.RemoveSeatIds) == 0 || n > 64 || len(req.RemoveSeatIds) > 64 {
		return false
	}
	for _, ids := range [][]string{req.AddRouteIds, req.RemoveSeatIds} {
		seen := make(map[string]bool)
		for _, id := range ids {
			if !valid(id) || seen[id] {
				return false
			}
			seen[id] = true
		}
	}
	if b := req.BackupRouteID; b != nil && (n != 1 || !valid(*b) || *b == req.AddRouteIds[0]) {
		return false
	}
	return n == 0 || req.Quota >= 0 && req.Expires >= 0 && (req.IPLimit == nil || *req.IPLimit > 0) && valid(req.ExitPolicy)
}

func (s Service) groupRouteRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /members/{id}/group-routes", func(w http.ResponseWriter, r *http.Request) {
		req, ok := readInto(w, r, groupRoutesRequest{Quota: -1, Expires: -1})
		if !ok {
			return
		}
		if req.ExitPolicy == "" {
			req.ExitPolicy = "direct"
		}
		if !req.valid() {
			fail(w, ErrInput)
			return
		}
		ctx, member := r.Context(), r.PathValue("id")
		created := make([]string, 0, len(req.AddRouteIds))
		err := s.write(ctx, func(tx *sql.Tx, now time.Time) error {
			var found int
			if err := tx.QueryRowContext(ctx, "SELECT 1 FROM members WHERE id=?", member).Scan(&found); err != nil {
				return err
			}
			for _, seat := range req.RemoveSeatIds {
				if err := tx.QueryRowContext(ctx, "SELECT 1 FROM active_seats WHERE id=? AND member_id=? AND group_id=?", seat, member, req.GroupID).Scan(&found); err != nil {
					return err
				}
				if err := retireSeat(ctx, tx, seat, now.UnixMilli()); err != nil {
					return err
				}
			}
			for _, route := range req.AddRouteIds {
				seat, err := req.add(ctx, tx, member, route, now)
				if err != nil {
					return err
				}
				created = append(created, seat)
			}
			return nil
		})
		if req.RemoveSeatIds == nil {
			req.RemoveSeatIds = []string{}
		}
		result(w, map[string][]string{"createdSeatIds": created, "retiredSeatIds": req.RemoveSeatIds}, err)
	})
}

func checkMemberRoute(ctx context.Context, tx *sql.Tx, member, route, excludeSeat string) error {
	if excludeSeat != "" {
		if err := tx.QueryRowContext(ctx, "SELECT member_id FROM active_seats WHERE id=?", excludeSeat).Scan(&member); err != nil {
			return err
		}
	}
	var occupied bool
	err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM active_seats s WHERE s.member_id=?1 AND s.id!=?2 AND (
 EXISTS(SELECT 1 FROM assignments WHERE seat_id=s.id AND route_id=?3 AND ended_at IS NULL)
 OR EXISTS(SELECT 1 FROM pending_assignments WHERE seat_id=s.id AND route_id=?3)))`, member, excludeSeat, route).Scan(&occupied)
	if err != nil {
		return err
	}
	if occupied {
		return routeConflict("already_assigned")
	}
	return nil
}

func (req groupRoutesRequest) add(ctx context.Context, tx *sql.Tx, member, route string, now time.Time) (string, error) {
	var available bool
	err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM active_routes WHERE group_id=?1 AND id=?2)
 AND (?3 IS NULL OR EXISTS(SELECT 1 FROM active_routes WHERE group_id=?1 AND id=?3))`, req.GroupID, route, req.BackupRouteID).Scan(&available)
	if err != nil {
		return "", err
	}
	if !available {
		return "", ErrInput
	}
	if err = checkMemberRoute(ctx, tx, member, route, ""); err != nil {
		return "", err
	}
	seat := rand.Text()
	if _, err = tx.ExecContext(ctx, `INSERT INTO seats(id,member_id,group_id,quota_bytes,ip_limit) VALUES(?,?,?,?,?)`, seat, member, req.GroupID, req.Quota, req.IPLimit); err != nil {
		return "", err
	}
	if err = seats.Extend(ctx, tx, seat, now, nil, time.UnixMilli(req.Expires)); err != nil {
		return "", err
	}
	proposal := rand.Text()
	if _, err = tx.ExecContext(ctx, `INSERT INTO pending_assignments(id,seat_id,group_id,route_id,backup_route_id,exit_policy,created_at) VALUES(?,?,?,?,?,?,?)`, proposal, seat, req.GroupID, route, req.BackupRouteID, req.ExitPolicy, now.UnixMilli()); err != nil {
		return "", err
	}
	return seat, queueNew(ctx, tx, proposal, now)
}
