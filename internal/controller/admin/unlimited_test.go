package admin

import (
	"encoding/json"
	"math"
	"raydeck/internal/controller/seats"
	"strings"
	"testing"
	"time"

	"raydeck/internal/protocol"
)

func TestUnlimitedSeats(t *testing.T) {
	now := time.Date(2026, 1, 10, 0, 0, 0, 0, time.UTC)
	ctx := t.Context()
	s, h := extensionService(t, &now)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	exec := func(q string, args ...any) { t.Helper(); _, err := s.DB.Exec(q, args...); must(err) }
	exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,4,1);
 INSERT INTO routes VALUES('r','g','n','in'); INSERT INTO members VALUES('m','fixture'); INSERT INTO managed_nodes VALUES('n',1); INSERT INTO unlimited_publishers VALUES('n')`)
	for _, body := range []string{`{"memberId":"m","groupId":"g"}`, `{"memberId":"m","groupId":"g","quotaBytes":null,"expiresAt":0}`, `{"memberId":"m","groupId":"g","quotaBytes":-1,"expiresAt":0}`, `{"memberId":"m","groupId":"g","quotaBytes":0,"expiresAt":-1}`} {
		request(t, h, "POST", "/seats", body, 400)
	}
	start := now.UnixMilli()
	end := now.AddDate(0, 2, 0).UnixMilli()
	id, err := s.Open(ctx, Opening{MemberID: "m", GroupID: "g", Quota: 100})
	must(err)
	_, err = s.Open(ctx, Opening{MemberID: "m", GroupID: "quota", Expires: end})
	must(err)
	_, err = s.Open(ctx, Opening{MemberID: "m", GroupID: "both"})
	must(err)
	exec("DELETE FROM unlimited_publishers")
	if !strings.Contains(request(t, h, "POST", "/seats/"+id+"/assignments", `{"routeId":"r","exitPolicy":"direct"}`, 409), "unlimited_unsupported") {
		t.Fatal("legacy assignment accepted")
	}
	exec("INSERT INTO unlimited_publishers VALUES('n')")
	_, err = s.Propose(ctx, id, Proposal{RouteID: "r", Exit: "direct"})
	must(err)
	check := func(quota, period, limit int64) {
		t.Helper()
		var raw string
		var p protocol.Policy
		must(s.DB.QueryRow("SELECT payload FROM policies").Scan(&raw))
		must(json.Unmarshal([]byte(raw), &p))
		if p.Quota != quota || p.OverrideStart != period || p.OverrideBytes != limit || p.Expires != 0 {
			t.Fatalf("unexpected limits: %d %d %d %d", p.Quota, p.OverrideStart, p.OverrideBytes, p.Expires)
		}
	}
	check(100, 0, 0)
	must(s.Adjust(ctx, id, QuotaChange{start, 100, 0}))
	check(100, start, -1)
	path := "/seats/" + id + "/default-quota"
	request(t, h, "PUT", path, `{"quotaBytes":0}`, 204)
	check(0, 0, 0)
	exec("UPDATE usage_periods SET upload_bytes=60,download_bytes=30,carried=10 WHERE seat_id=?", id)
	var stats summary
	must(json.Unmarshal([]byte(request(t, h, "GET", "/stats/summary", "", 200)), &stats))
	if stats.Seats != 3 || stats.Expired != 0 || stats.Expiring != 0 || stats.Low != 0 || stats.Upload != 60 || stats.Download != 30 || stats.Remaining != 0 {
		t.Fatal(stats)
	}
	history, err := s.history(ctx, id)
	must(err)
	if len(history) != 1 || history[0].Remaining != 0 || history[0].Quota != 0 {
		t.Fatal(history)
	}
	must(s.Adjust(ctx, id, QuotaChange{start, 0, 150}))
	check(0, start, 50)
	must(s.Adjust(ctx, id, QuotaChange{start, 150, 100}))
	check(0, start, 0)
	request(t, h, "PUT", path, `{"quotaBytes":100}`, 204)
	check(100, start, 0)
	must(s.Renew(ctx, id, Renewal{0, end}))
	if s.Renew(ctx, id, Renewal{end, end - 1}) == nil || s.Renew(ctx, id, Renewal{end, end}) == nil || s.Renew(ctx, id, Renewal{0, end + 1}) == nil {
		t.Fatal("invalid renewal accepted")
	}
	must(s.Renew(ctx, id, Renewal{end, 0}))
	check(100, start, 0)
	now = now.AddDate(0, 1, 0)
	must(s.Pause(ctx, id, true))
	check(100, 0, 0)
	must(s.Renew(ctx, id, Renewal{0, end}))
	exec("UPDATE seats SET ip_block_until=? WHERE id=?", end+1000, id)
	now = time.UnixMilli(end)
	must(s.Renew(ctx, id, Renewal{end, 0}))
	list, err := s.Seats(ctx, "", id)
	must(err)
	if len(list) != 1 || list[0].Opened != end || list[0].Expires != 0 || list[0].Block != nil || list[0].Remaining != 100 {
		t.Fatal(list)
	}
	opened := now
	for _, tc := range []struct {
		body                   string
		previous, quota, limit int64
	}{
		{`{"quotaBytes":0}`, 100, 0, 100},
		{`{"quotaBytes":100}`, 0, 100, -1},
	} {
		now = now.AddDate(0, 1, 0)
		agentStart, _, err := seats.WindowForDay(opened, now, nil)
		must(err)
		request(t, h, "PUT", path, tc.body, 204)
		var current int64
		must(s.DB.QueryRow("SELECT quota_bytes FROM usage_periods WHERE seat_id=? AND starts_at=?", id, agentStart.UnixMilli()).Scan(&current))
		if current != tc.previous {
			t.Fatal("current period quota changed", current)
		}
		check(tc.quota, agentStart.UnixMilli(), tc.limit)
	}
	request(t, h, "PUT", "/seats/"+id+"/reset-day", `{"dayOfMonth":15}`, 204)
	now = now.AddDate(0, 0, 8)
	day := 15
	period, _, err := seats.WindowForDay(opened, now, &day)
	must(err)
	anchor, _, err := seats.WindowForDay(opened, now, nil)
	must(err)
	exec("INSERT INTO usage_watermarks SELECT assignment,?,1,15,5,?,0 FROM policies", anchor.UnixMilli(), now.UnixMilli())
	must(s.Adjust(ctx, id, QuotaChange{period.UnixMilli(), 100, 80}))
	check(100, anchor.UnixMilli(), 100)
	must(s.Adjust(ctx, id, QuotaChange{period.UnixMilli(), 80, 0}))
	check(100, anchor.UnixMilli(), -1)
	must(s.Adjust(ctx, id, QuotaChange{period.UnixMilli(), 0, math.MaxInt64}))
	check(100, anchor.UnixMilli(), math.MaxInt64)
}

func TestUnlimitedLegacyImport(t *testing.T) {
	now := time.Date(2026, 2, 10, 0, 0, 0, 0, time.UTC)
	s, _ := extensionService(t, &now)
	_, err := s.DB.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,4,1);
 INSERT INTO routes VALUES('r','g','n','in'); INSERT INTO members VALUES('m','fixture');
 INSERT INTO legacy_clients(id,source,account,tags,credential_ref,subscription_ref,enabled,quota,expires,upload,download,ip_limit,external_links,issue)
 VALUES('l','n','account','in','','',1,0,0,20,30,0,0,'')`)
	if err != nil {
		t.Fatal(err)
	}
	id, err := s.confirmImport(t.Context(), "l", ownership{Member: "m", Route: "r", Opened: now.AddDate(0, -1, 0).UnixMilli()})
	if err != nil {
		t.Fatal(err)
	}
	list, err := s.Seats(t.Context(), "", id)
	if err != nil || len(list) != 1 {
		t.Fatal(list, err)
	}
	v := list[0]
	if !v.Paused || v.Quota != 0 || v.Expires != 0 || v.Upload != 20 || v.Download != 30 || v.Remaining != 0 {
		t.Fatal(v)
	}
}

func TestUnlimitedUserInfo(t *testing.T) {
	if got := userInfo([]Seat{{Quota: math.MaxInt64, Upload: math.MaxInt64, Download: math.MaxInt64, Carried: 1}, {Quota: 1, Upload: 1, Download: 1}}, 0); got != "upload=9223372036854775807; download=9223372036854775807; total=9223372036854775807; expire=0" {
		t.Fatal(got)
	}
	seats := []Seat{{Expires: 1000, Quota: 10, Upload: 100}, {Quota: 20, Upload: 3}, {Expires: 5000, Download: 4, Carried: 1}}
	if got := userInfo(seats, 2000); got != "upload=3; download=5; total=0; expire=5" {
		t.Fatal(got)
	}
	if got := userInfo(seats[:2], 2000); got != "upload=3; download=0; total=20; expire=0" {
		t.Fatal(got)
	}
}
