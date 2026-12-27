package admin

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"raydeck/internal/controller/usage"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
)

func request(t *testing.T, h http.Handler, method, path, body string, status int) string {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
	}
	return w.Body.String()
}
func TestSettlement(t *testing.T) {
	ctx := t.Context()
	db, err := migrations.Open(filepath.Join(t.TempDir(), "ops.db"), controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	start := time.Date(2026, 1, 31, 16, 0, 0, 0, time.UTC)
	now := start
	s := Service{DB: db, Now: func() time.Time { return now }}
	h := s.Handler()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	exec := func(q string, args ...any) { t.Helper(); _, e := db.Exec(q, args...); must(e) }
	exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,3,1);INSERT INTO routes VALUES('r','g','n','in');INSERT INTO members VALUES('m','hidden-name');INSERT INTO managed_nodes VALUES('n',1)`)
	seat, err := s.Open(ctx, Opening{MemberID: "m", GroupID: "g", Quota: 100, Expires: start.AddDate(0, 4, 0).UnixMilli()})
	must(err)
	id, err := s.Propose(ctx, seat, Proposal{RouteID: "r", Exit: "direct"})
	must(err)
	exec(`UPDATE policies SET last_sent=1`)
	must(s.write(ctx, func(tx *sql.Tx, at time.Time) error {
		_, err := AcceptResult(ctx, tx, "n", protocol.Result{Assignment: id, Version: 1, Applied: true}, at.UnixMilli())
		return err
	}))
	record := func(seq, up int64) {
		t.Helper()
		must(s.write(ctx, func(tx *sql.Tx, at time.Time) error {
			return usage.Record(ctx, tx, "n", protocol.Usage{Assignment: id, Period: start.UnixMilli(), Sampled: start.UnixMilli(), Sequence: seq, Upload: up}, at)
		}))
	}
	record(1, 95)
	record(2, 5)
	now = start.AddDate(0, 0, 30)
	get := func(path string) string { return request(t, h, "GET", path, "", 200) }
	var v []review
	must(json.Unmarshal([]byte(get("/reviews")), &v))
	if len(v) != 1 || v[0].RejectedUpload != 5 || v[0].Upload != 95 || v[0].Anomalies != 1 {
		t.Fatal(v)
	}
	settle := func(count, delta int, status int) {
		t.Helper()
		request(t, h, "POST", "/settlements", fmt.Sprintf(`{"assignment":%q,"period":%d,"sequence":1,"anomalies":%d,"addUploadBytes":0,"addDownloadBytes":%d}`, id, start.UnixMilli(), count, delta), status)
	}
	for _, fields := range []string{"", `,"addUploadBytes":0`, `,"addDownloadBytes":0`, `,"addUploadBytes":null,"addDownloadBytes":0`, `,"addUploadBytes":0,"addDownloadBytes":null`} {
		request(t, h, "POST", "/settlements", fmt.Sprintf(`{"assignment":%q,"period":%d,"sequence":1,"anomalies":1%s}`, id, start.UnixMilli(), fields), 400)
	}
	settle(1, -1, 400)
	record(3, 4)
	settle(1, 10, 409)
	exec(`CREATE TRIGGER break_update BEFORE UPDATE ON policies BEGIN SELECT RAISE(ABORT,'rollback'); END`)
	settle(2, 10, 409)
	exec(`DROP TRIGGER break_update`)
	if strings.TrimSpace(get("/settlements")) != "[]" {
		t.Fatal("settlement survived rollback")
	}
	settle(2, 10, 204)
	settle(2, 10, 409)
	record(3, 4)
	if strings.TrimSpace(get("/reviews")) != "[]" {
		t.Fatal("duplicate anomaly reopened")
	}
	list, err := s.Seats(ctx, "", seat)
	must(err)
	if list[0].Carried != 5 || list[0].Remaining != 95 || list[0].Review {
		t.Fatal(list)
	}
	var p protocol.Policy
	var raw string
	must(db.QueryRow("SELECT payload FROM policies").Scan(&raw))
	must(json.Unmarshal([]byte(raw), &p))
	if p.OverrideBytes != 95 {
		t.Fatal(p)
	}
	record(4, 96)
	list, err = s.Seats(ctx, "", seat)
	must(err)
	if list[0].Carried != 6 {
		t.Fatal("watermark moved", list)
	}
	exec(`INSERT INTO releases VALUES('n',1,'hidden-config','pending');UPDATE releases SET state='failed'`)
	audit := get("/audit")
	if strings.Contains(audit, "hidden") || !strings.Contains(audit, `"result":"failed"`) || !strings.Contains(audit, `"result":"applied"`) || strings.Count(audit, `"action":"settle"`) != 1 {
		t.Fatal(audit)
	}
	if strings.TrimSpace(get("/audit?before=1")) != "[]" {
		t.Fatal("invalid cursor")
	}
	request(t, h, "GET", "/audit?before=no", "", 400)
	var totals summary
	must(json.Unmarshal([]byte(get("/stats/summary")), &totals))
	if totals.Members != 1 || totals.Effective != 1 || totals.Review != 0 || totals.Carried != 6 || totals.Remaining != 94 || totals.Upload != 0 {
		t.Fatal(totals)
	}
	var months []month
	must(json.Unmarshal([]byte(get("/stats/trend?months=2&groupId=g&memberId=m&seatId="+seat)), &months))
	if len(months) != 2 || months[0].Month != "2026-02" || months[0].Upload != 96 || months[0].Download != 10 || months[1].Month != "2026-03" || months[1].Carried != 6 {
		t.Fatal(months)
	}
	if strings.TrimSpace(get("/stats/trend?groupId=other")) != "[]" {
		t.Fatal("group filter")
	}
	record(5, 4)
	request(t, h, "POST", "/settlements", fmt.Sprintf(`{"assignment":%q,"period":%d,"sequence":4,"anomalies":3,"addUploadBytes":0,"addDownloadBytes":0}`, id, start.UnixMilli()), 204)
	if strings.TrimSpace(get("/reviews")) != "[]" {
		t.Fatal("explicit zero settlement did not clear review")
	}
	request(t, h, "GET", "/stats/trend?months=121", "", 400)
}
