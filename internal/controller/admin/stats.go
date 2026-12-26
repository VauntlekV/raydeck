package admin

import (
	"database/sql"
	"math"
	"net/http"
	"strconv"
	"time"
)

type summary struct {
	At        int64 `json:"at"`
	Members   int   `json:"members"`
	Seats     int   `json:"seats"`
	Effective int   `json:"effective"`
	Expired   int   `json:"expired"`
	Expiring  int   `json:"expiring"`
	Low       int   `json:"low"`
	Paused    int   `json:"paused"`
	Review    int   `json:"review"`
	Revoking  int   `json:"revoking"`
	Moving    int   `json:"moving"`
	Upload    int64 `json:"uploadBytes"`
	Download  int64 `json:"downloadBytes"`
	Carried   int64 `json:"carriedBytes"`
	Remaining int64 `json:"remainingBytes"`
}

func (s Service) summary(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		fail(w, err)
		return
	}
	defer tx.Rollback()
	now := s.Now()
	out := summary{At: now.UnixMilli()}
	err = tx.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM members),
 (SELECT count(*) FROM connected_policies WHERE revoked=1 AND state!='applied'),
 (SELECT count(*) FROM transfers WHERE state='pending')`).Scan(&out.Members, &out.Revoking, &out.Moving)
	if err != nil {
		fail(w, err)
		return
	}
	list, err := listSeats(ctx, tx, "", "", out.At)
	if err != nil {
		fail(w, err)
		return
	}
	out.Seats = len(list)
	for _, v := range list {
		if v.Review {
			out.Review++
		}
		if v.Paused {
			out.Paused++
		}
		if v.Expires > 0 && v.Expires <= out.At {
			out.Expired++
			continue
		}
		if v.EffectiveRoute != nil {
			out.Effective++
		}
		if v.Expires > 0 && v.Expires <= now.Add(7*24*time.Hour).UnixMilli() {
			out.Expiring++
		}
		if v.Quota > 0 && v.Remaining <= v.Quota/10 {
			out.Low++
		}
		if v.Upload > math.MaxInt64-out.Upload || v.Download > math.MaxInt64-out.Download || v.Carried > math.MaxInt64-out.Carried || v.Remaining > math.MaxInt64-out.Remaining {
			fail(w, ErrConflict)
			return
		}
		out.Upload += v.Upload
		out.Download += v.Download
		out.Carried += v.Carried
		out.Remaining += v.Remaining
	}
	if err = tx.Commit(); err != nil {
		fail(w, err)
		return
	}
	respond(w, 200, out)
}

type month struct {
	Month    string `json:"month"`
	Seats    int    `json:"seats"`
	Periods  int    `json:"periods"`
	Quota    int64  `json:"quotaBytes"`
	Upload   int64  `json:"uploadBytes"`
	Download int64  `json:"downloadBytes"`
	Carried  int64  `json:"carriedBytes"`
}

func (s Service) trend(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	months := 12
	if q.Has("months") {
		n, err := strconv.Atoi(q.Get("months"))
		if err != nil || n < 1 || n > 120 {
			fail(w, ErrInput)
			return
		}
		months = n
	}
	now := s.Now().In(time.FixedZone("UTC+8", 8*3600))
	from := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, now.Location()).AddDate(0, 1-months, 0)
	v, e := query(r.Context(), s.DB, `SELECT strftime('%Y-%m',u.starts_at/1000,'unixepoch','+8 hours') AS month,
 count(DISTINCT seat_id),count(*),sum(u.quota_bytes),sum(u.upload_bytes),sum(u.download_bytes),sum(u.carried)
 FROM usage_periods u JOIN seats s ON s.id=u.seat_id WHERE u.starts_at BETWEEN ?1 AND ?2
 AND (?3='' OR s.member_id=?3) AND (?4='' OR s.group_id=?4) AND (?5='' OR s.id=?5)
 GROUP BY month ORDER BY month`, func(rows *sql.Rows, v *month) error {
		return rows.Scan(&v.Month, &v.Seats, &v.Periods, &v.Quota, &v.Upload, &v.Download, &v.Carried)
	}, from.UnixMilli(), now.UnixMilli(), q.Get("memberId"), q.Get("groupId"), q.Get("seatId"))
	result(w, v, e)
}
