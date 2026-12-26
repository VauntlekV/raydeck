package admin

import (
	"context"
	"crypto/rand"
	"database/sql"
	"net/http"
	"time"

	"raydeck/internal/controller/seats"
)

type legacyClient struct {
	ID               string `json:"id"`
	Source           string `json:"source"`
	Account          string `json:"account"`
	Tags             string `json:"tags"`
	Enabled          bool   `json:"enabled"`
	Quota            int64  `json:"quotaBytes"`
	Expires          int64  `json:"expiresAt"`
	Upload           int64  `json:"uploadBytes"`
	Download         int64  `json:"downloadBytes"`
	Limit            int64  `json:"ipLimit"`
	LatestUpload     *int64 `json:"latestUploadBytes"`
	LatestDownload   *int64 `json:"latestDownloadBytes"`
	External         int    `json:"externalLinks"`
	Issue            string `json:"issue"`
	SameAccount      bool   `json:"sameAccount"`
	SameCredential   bool   `json:"sameCredential"`
	SameSubscription bool   `json:"sameSubscription"`
	Seat             string `json:"seatId"`
	Route            string `json:"routeId"`
	Member           string `json:"memberId"`
}
type ownership struct {
	External int    `json:"externalLinks"`
	Member   string `json:"memberId"`
	Route    string `json:"routeId"`
	Opened   int64  `json:"openedAt"`
	Quota    int64  `json:"quotaBytes"`
	Expires  int64  `json:"expiresAt"`
}

func (s Service) importRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /imports", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		v, e := query(r.Context(), s.DB, `SELECT c.id,c.source,c.account,c.tags,c.enabled,c.quota,c.expires,c.upload,c.download,c.ip_limit,c.external_links,c.latest_upload,c.latest_download,c.issue,
 EXISTS(SELECT 1 FROM legacy_clients x WHERE x.id!=c.id AND x.account=c.account),
 EXISTS(SELECT 1 FROM legacy_clients x WHERE x.id!=c.id AND x.credential_ref=c.credential_ref AND x.credential_ref!=''),
 EXISTS(SELECT 1 FROM legacy_clients x WHERE x.id!=c.id AND x.subscription_ref=c.subscription_ref AND x.subscription_ref!=''),
 coalesce(c.seat,''),coalesce(c.route,''),coalesce(s.member_id,'') FROM legacy_clients c LEFT JOIN seats s ON s.id=c.seat ORDER BY c.account,c.source`, func(rows *sql.Rows, v *legacyClient) error {
			return rows.Scan(&v.ID, &v.Source, &v.Account, &v.Tags, &v.Enabled, &v.Quota, &v.Expires, &v.Upload, &v.Download, &v.Limit, &v.External, &v.LatestUpload, &v.LatestDownload, &v.Issue, &v.SameAccount, &v.SameCredential, &v.SameSubscription, &v.Seat, &v.Route, &v.Member)
		})
		result(w, v, e)
	})
	m.HandleFunc("POST /imports/{id}/confirm", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := readInto(w, r, ownership{Quota: -1, Expires: -1}); ok {
			seat, e := s.confirmImport(r.Context(), r.PathValue("id"), v)
			created(w, seat, e)
		}
	})
}
func (s Service) confirmImport(ctx context.Context, id string, v ownership) (string, error) {
	seat := rand.Text()
	err := s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		if !valid(v.Member, v.Route) || v.Opened <= 0 || v.Opened > now.UnixMilli() || v.Quota < 0 || v.Expires != 0 && v.Expires <= v.Opened {
			return ErrInput
		}
		var up, down, quota, expires int64
		err := changed(tx.ExecContext(ctx, `INSERT INTO seats(id,member_id,group_id,quota_bytes,ip_limit,manual_pause)
 SELECT ?,?,r.group_id,?,nullif(c.ip_limit,0),1 FROM legacy_clients c JOIN routes r ON r.node_id=c.source
 WHERE c.id=? AND r.id=? AND c.issue='' AND c.seat IS NULL AND c.external_links=?
 AND NOT EXISTS(SELECT 1 FROM legacy_clients x JOIN active_seats s ON s.id=x.seat WHERE x.account=c.account AND s.group_id=r.group_id)`, seat, v.Member, v.Quota, id, v.Route, v.External))
		if err == sql.ErrNoRows {
			return ErrConflict
		}
		if err != nil {
			return err
		}
		err = tx.QueryRowContext(ctx, `UPDATE legacy_clients SET seat=?,route=?,confirmed=? WHERE id=? RETURNING upload,download,quota,expires`, seat, v.Route, now.UnixMilli(), id).Scan(&up, &down, &quota, &expires)
		if err != nil {
			return err
		}
		if quota > 0 && quota != v.Quota || expires > 0 && expires != v.Expires {
			return ErrConflict
		}
		// Only the last known period has counters in a legacy snapshot.
		if _, err = tx.ExecContext(ctx, "INSERT INTO terms(seat_id,opened_at,expires_at) VALUES(?,?,?)", seat, v.Opened, v.Expires); err != nil {
			return err
		}
		at := now.UnixMilli()
		if v.Expires > 0 {
			at = min(at, v.Expires-1)
		}
		if err = seats.EnsurePeriod(ctx, tx, seat, time.UnixMilli(at)); err != nil {
			return err
		}
		return changed(tx.ExecContext(ctx, `UPDATE usage_periods SET upload_bytes=?,download_bytes=? WHERE seat_id=? AND starts_at<=? AND resets_at>?`, up, down, seat, at, at))
	})
	return seat, err
}
