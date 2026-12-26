package admin

import (
	"context"
	"database/sql"
	"net/http"
	"strconv"
	"time"

	"raydeck/internal/controller/usage"
)

type event struct {
	ID      int64  `json:"id"`
	At      int64  `json:"at"`
	Action  string `json:"action"`
	Target  string `json:"target"`
	Version int64  `json:"version"`
	Result  string `json:"result"`
}
type reviewKey struct {
	Assignment string `json:"assignment"`
	Period     int64  `json:"period"`
	Sequence   int64  `json:"sequence"`
	Anomalies  int64  `json:"anomalies"`
}
type review struct {
	reviewKey
	Seat             string `json:"seatId"`
	Upload           int64  `json:"uploadBytes"`
	Download         int64  `json:"downloadBytes"`
	Sampled          int64  `json:"sampled"`
	RejectedSequence int64  `json:"rejectedSequence"`
	RejectedUpload   int64  `json:"rejectedUploadBytes"`
	RejectedDownload int64  `json:"rejectedDownloadBytes"`
	RejectedSampled  int64  `json:"rejectedSampled"`
}
type settlement struct {
	reviewKey
	AddUpload   int64 `json:"addUploadBytes"`
	AddDownload int64 `json:"addDownloadBytes"`
	Settled     int64 `json:"settledAt"`
}

func (s Service) accountingRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /audit", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		var before int64
		if q.Has("before") {
			var err error
			before, err = strconv.ParseInt(q.Get("before"), 10, 64)
			if err != nil || before <= 0 {
				fail(w, ErrInput)
				return
			}
		}
		v, e := query(r.Context(), s.DB, `SELECT id,at,action,target,version,result FROM audit_events
 WHERE (?1=0 OR id<?1) AND (?2='' OR target=?2) AND (?3='' OR action=?3) ORDER BY id DESC LIMIT 100`, func(rows *sql.Rows, v *event) error {
			return rows.Scan(&v.ID, &v.At, &v.Action, &v.Target, &v.Version, &v.Result)
		}, before, q.Get("target"), q.Get("action"))
		result(w, v, e)
	})
	m.HandleFunc("GET /reviews", func(w http.ResponseWriter, r *http.Request) {
		v, e := query(r.Context(), s.DB, `SELECT w.assignment,w.period,w.seq,count(a.seq) OVER(PARTITION BY w.assignment,w.period),p.seat_id,w.upload,w.download,w.sampled,
 coalesce(a.seq,0),coalesce(a.upload,0),coalesce(a.download,0),coalesce(a.sampled,0)
 FROM usage_watermarks w JOIN policies p USING(assignment) LEFT JOIN usage_anomalies a USING(assignment,period)
 WHERE w.review=1 AND (?1='' OR p.seat_id=?1) ORDER BY w.period DESC,w.assignment,a.seq DESC`, func(rows *sql.Rows, v *review) error {
			return rows.Scan(&v.Assignment, &v.Period, &v.Sequence, &v.Anomalies, &v.Seat, &v.Upload, &v.Download, &v.Sampled, &v.RejectedSequence, &v.RejectedUpload, &v.RejectedDownload, &v.RejectedSampled)
		}, r.URL.Query().Get("seatId"))
		result(w, v, e)
	})
	m.HandleFunc("GET /settlements", func(w http.ResponseWriter, r *http.Request) {
		v, e := query(r.Context(), s.DB, `SELECT s.assignment,s.period,s.seq,s.anomalies,s.upload,s.download,s.settled FROM settlements s JOIN policies p USING(assignment) WHERE (?1='' OR p.seat_id=?1) ORDER BY s.settled DESC,s.assignment,s.period,s.seq DESC,s.anomalies DESC`, func(rows *sql.Rows, v *settlement) error {
			return rows.Scan(&v.Assignment, &v.Period, &v.Sequence, &v.Anomalies, &v.AddUpload, &v.AddDownload, &v.Settled)
		}, r.URL.Query().Get("seatId"))
		result(w, v, e)
	})
	m.HandleFunc("POST /settlements", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			reviewKey
			AddUpload   *int64 `json:"addUploadBytes"`
			AddDownload *int64 `json:"addDownloadBytes"`
		}](w, r)
		if !ok {
			return
		}
		if v.AddUpload == nil || v.AddDownload == nil {
			fail(w, ErrInput)
			return
		}
		done(w, s.settle(r.Context(), settlement{reviewKey: v.reviewKey, AddUpload: *v.AddUpload, AddDownload: *v.AddDownload}))
	})
}
func (s Service) settle(ctx context.Context, v settlement) error {
	if !valid(v.Assignment) || v.Period <= 0 || v.Sequence <= 0 || v.Anomalies < 0 || v.AddUpload < 0 || v.AddDownload < 0 {
		return ErrInput
	}
	return s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		var seat string
		var opened, expires, reset, ledgerStart int64
		err := tx.QueryRowContext(ctx, `SELECT p.seat_id,u.opened_at,t.expires_at,u.resets_at,u.starts_at FROM usage_watermarks w JOIN policies p USING(assignment)
 LEFT JOIN seat_meta m ON m.seat_id=p.seat_id
 JOIN usage_periods u ON u.seat_id=p.seat_id AND ((m.reset_day IS NULL AND u.starts_at=w.period)
 OR (m.reset_day IS NOT NULL AND w.sampled>=u.starts_at AND w.sampled<u.resets_at))
 JOIN terms t ON t.seat_id=u.seat_id AND t.opened_at=u.opened_at
 WHERE w.assignment=?1 AND w.period=?2 AND w.seq=?3 AND w.review=1
 AND (SELECT count(*) FROM usage_anomalies WHERE assignment=?1 AND period=?2)=?4`, v.Assignment, v.Period, v.Sequence, v.Anomalies).Scan(&seat, &opened, &expires, &reset, &ledgerStart)
		if err == sql.ErrNoRows {
			return ErrConflict
		}
		if err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO settlements VALUES(?,?,?,?,?,?,?)`, v.Assignment, v.Period, v.Sequence, v.Anomalies, v.AddUpload, v.AddDownload, now.UnixMilli()); err != nil {
			return err
		}
		if v.AddUpload != 0 || v.AddDownload != 0 {
			if err = usage.AddDelta(ctx, tx, seat, opened, expires, ledgerStart, time.UnixMilli(reset), v.AddUpload, v.AddDownload, now); err != nil {
				return err
			}
			if err = queuePolicy(ctx, tx, seat, now); err != nil {
				return err
			}
		}
		return changed(tx.ExecContext(ctx, `UPDATE usage_watermarks SET review=0 WHERE assignment=? AND period=?`, v.Assignment, v.Period))
	})
}
