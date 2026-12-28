package admin

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"time"

	"raydeck/internal/controller/seats"
)

type linkStatus struct {
	MemberID     string `json:"memberId"`
	Initialized  bool   `json:"initialized"`
	Fetched      int64  `json:"fetched"`
	PublicOrigin string `json:"publicOrigin"`
}

type routeConflict string

func (e routeConflict) Error() string { return "route_" + string(e) }

func (s Service) extraRoutes(mux *http.ServeMux) {
	s.groupRouteRoutes(mux)
	mux.HandleFunc("PUT /settings/public-origin", s.putOrigin)
	mux.HandleFunc("GET /system", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		var backupDir string
		if s.Backups != nil {
			backupDir = s.Backups.dir
		}
		var owner string
		var auto bool
		err := s.DB.QueryRowContext(r.Context(), `SELECT coalesce((SELECT username FROM console_owner WHERE id=1),''),`+AgentAutoUpdateSQL).Scan(&owner, &auto)
		o := s.origin()
		result(w, map[string]any{"adminListen": s.AdminListen, "publicListen": s.PublicListen, "agentMode": s.AgentMode, "agentOrigin": s.AgentOrigin, "agentListen": s.AgentListen, "publicOriginSource": o.Source, "publicOriginEditable": o.Editable, "agentAutoUpdate": auto, "revision": s.Revision, "ownerUsername": owner, "publicOrigin": o.Origin,
			"backupDir": backupDir, "monitorConfigured": s.MonitorOrigin != "", "enrollmentEnabled": s.Invite != nil, "serverTime": s.Now().UnixMilli()}, err)
	})
	mux.HandleFunc("GET /links", func(w http.ResponseWriter, r *http.Request) {
		origin := s.origin().Origin
		links, err := query(r.Context(), s.DB, `SELECT m.id,l.member IS NOT NULL,coalesce(l.fetched,0)
 FROM members m LEFT JOIN access_links l ON l.member=m.id ORDER BY m.nickname,m.id`, func(rows *sql.Rows, v *linkStatus) error {
			v.PublicOrigin = origin
			return rows.Scan(&v.MemberID, &v.Initialized, &v.Fetched)
		})
		result(w, links, err)
	})
	mux.HandleFunc("PUT /seats/{id}/ip-limit", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			Limit json.RawMessage `json:"ipLimit"`
		}](w, r)
		if !ok {
			return
		}
		var limit *int
		if json.Unmarshal(v.Limit, &limit) != nil || limit != nil && *limit <= 0 {
			fail(w, ErrInput)
			return
		}
		ctx, id := r.Context(), r.PathValue("id")
		done(w, s.write(ctx, func(tx *sql.Tx, now time.Time) error {
			if err := changed(tx.ExecContext(ctx, "UPDATE seats SET ip_limit=? WHERE id=? AND member_id IS NOT NULL", limit, id)); err != nil {
				return err
			}
			return queuePolicy(ctx, tx, id, now)
		}))
	})
	mux.HandleFunc("PUT /seats/{id}/default-quota", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			Quota *int64 `json:"quotaBytes"`
		}](w, r)
		if !ok {
			return
		}
		if v.Quota == nil || *v.Quota < 0 {
			fail(w, ErrInput)
			return
		}
		ctx := r.Context()
		id := r.PathValue("id")
		done(w, s.write(ctx, func(tx *sql.Tx, now time.Time) error {
			if err := seats.EnsurePeriod(ctx, tx, id, now); err != nil && err != sql.ErrNoRows {
				return err
			}
			if err := changed(tx.ExecContext(ctx, "UPDATE seats SET quota_bytes=? WHERE id=? AND member_id IS NOT NULL", *v.Quota, id)); err != nil {
				return err
			}
			return queuePolicy(ctx, tx, id, now)
		}))
	})
	mux.HandleFunc("PUT /assignments/{id}/backup", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			Backup json.RawMessage `json:"backupRouteId"`
		}](w, r)
		if !ok {
			return
		}
		var backup *string
		if json.Unmarshal(v.Backup, &backup) != nil || backup != nil && !valid(*backup) {
			fail(w, ErrInput)
			return
		}
		ctx := r.Context()
		done(w, s.write(ctx, func(tx *sql.Tx, _ time.Time) error {
			return changed(tx.ExecContext(ctx, "UPDATE assignments SET backup_route_id=? WHERE id=? AND ended_at IS NULL", backup, r.PathValue("id")))
		}))
	})
	mux.HandleFunc("DELETE /seats/{id}", func(w http.ResponseWriter, r *http.Request) {
		done(w, s.write(r.Context(), func(tx *sql.Tx, now time.Time) error {
			return retireSeat(r.Context(), tx, r.PathValue("id"), now.UnixMilli())
		}))
	})
	mux.HandleFunc("DELETE /members/{id}", func(w http.ResponseWriter, r *http.Request) {
		ctx, id := r.Context(), r.PathValue("id")
		done(w, s.write(ctx, func(tx *sql.Tx, now time.Time) error {
			seats, err := query(ctx, tx, "SELECT id FROM seats WHERE member_id=?", scanString, id)
			if err != nil {
				return err
			}
			for _, seat := range seats {
				if err := retireSeat(ctx, tx, seat, now.UnixMilli()); err != nil {
					return err
				}
			}
			if _, err := tx.ExecContext(ctx, "DELETE FROM access_links WHERE member=?", id); err != nil {
				return err
			}
			return changed(tx.ExecContext(ctx, "DELETE FROM members WHERE id=?", id))
		}))
	})
	mux.HandleFunc("PATCH /routes/{id}", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := read[NewRoute](w, r); ok {
			done(w, s.write(r.Context(), func(tx *sql.Tx, now time.Time) error {
				return changeRoute(r.Context(), tx, r.PathValue("id"), &v, now.UnixMilli())
			}))
		}
	})
	mux.HandleFunc("PATCH /seats/{id}", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			MemberID string `json:"memberId"`
			GroupID  string `json:"groupId"`
		}](w, r)
		if !ok {
			return
		}
		if !valid(v.MemberID, v.GroupID) {
			fail(w, ErrInput)
			return
		}
		ctx, id := r.Context(), r.PathValue("id")
		done(w, s.write(ctx, func(tx *sql.Tx, now time.Time) error {
			var same bool
			if err := tx.QueryRowContext(ctx, "SELECT member_id=? AND group_id=? FROM active_seats WHERE id=?", v.MemberID, v.GroupID, id).Scan(&same); err != nil || same {
				return err
			}
			if err := detachSeat(ctx, tx, id, now.UnixMilli()); err != nil {
				return err
			}
			return changed(tx.ExecContext(ctx, "UPDATE seats SET member_id=?, group_id=? WHERE id=?", v.MemberID, v.GroupID, id))
		}))
	})
	mux.HandleFunc("DELETE /routes/{id}", func(w http.ResponseWriter, r *http.Request) {
		ctx, id := r.Context(), r.PathValue("id")
		done(w, s.write(ctx, func(tx *sql.Tx, now time.Time) error {
			return changeRoute(ctx, tx, id, nil, now.UnixMilli())
		}))
	})
}
