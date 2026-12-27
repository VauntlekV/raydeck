package admin

import (
	"database/sql"
	"encoding/json"
	"testing"
	"testing/synctest"
	"time"

	"raydeck/internal/controller/usage"
	"raydeck/internal/protocol"
)

func TestCustomResetDayPolicy(t *testing.T) {
	const gib = 1 << 30
	ctx := t.Context()
	opened := time.Date(2026, 3, 1, 0, 0, 0, 0, time.FixedZone("UTC+8", 8*3600))
	now := opened
	s, h := extensionService(t, &now)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err := s.DB.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,3,1);
 INSERT INTO routes VALUES('r','g','n','in'); INSERT INTO members VALUES('m','fixture'); INSERT INTO managed_nodes VALUES('n',1)`)
	must(err)
	seat, err := s.Open(ctx, Opening{MemberID: "m", GroupID: "g", Quota: 100 * gib, Expires: opened.AddDate(0, 4, 0).UnixMilli()})
	must(err)
	id, err := s.Propose(ctx, seat, Proposal{RouteID: "r", Exit: "direct"})
	must(err)
	reset := "/seats/" + seat + "/reset-day"
	request(t, h, "PUT", reset, `{"dayOfMonth":15}`, 204)
	// A second seat lost unlimited support after its node reconnected.
	_, err = s.DB.Exec("INSERT INTO unlimited_publishers VALUES('n'); INSERT INTO members VALUES('other','other')")
	must(err)
	other, err := s.Open(ctx, Opening{MemberID: "other", GroupID: "g"})
	must(err)
	_, err = s.Propose(ctx, other, Proposal{RouteID: "r", Exit: "direct"})
	must(err)
	request(t, h, "PUT", "/seats/"+other+"/reset-day", `{"dayOfMonth":15}`, 204)
	_, err = s.DB.Exec("DELETE FROM unlimited_publishers")
	must(err)
	report := func(seq, used int64) {
		t.Helper()
		must(s.write(ctx, func(tx *sql.Tx, at time.Time) error {
			u := protocol.Usage{Assignment: id, Period: opened.UnixMilli(), Sampled: at.UnixMilli(), Sequence: seq, Upload: used * gib}
			if err := usage.Record(ctx, tx, "n", u, at); err != nil {
				return err
			}
			_, err := ReconcileUsage(ctx, tx, id, at)
			return err
		}))
	}
	check := func(version int64, anchor time.Time, limit int64) {
		t.Helper()
		var raw, state string
		var p protocol.Policy
		must(s.DB.QueryRow("SELECT payload,state FROM policies WHERE assignment=?", id).Scan(&raw, &state))
		must(json.Unmarshal([]byte(raw), &p))
		if state != "pending" || p.Version != version || p.OverrideStart != anchor.UnixMilli() || p.OverrideBytes != limit*gib {
			t.Fatalf("unexpected %s policy: %+v", state, p)
		}
	}
	now = opened.AddDate(0, 0, 13)
	report(1, 100)
	wakes := 0
	s.Notify = func() { wakes++ }
	now = opened.AddDate(0, 0, 14)
	must(s.SyncCustomResetDays(ctx))
	check(2, opened, 200)
	if wakes != 1 {
		t.Fatal(wakes)
	}
	now = now.AddDate(0, 0, 1)
	report(2, 130)
	wakes = 0
	april := opened.AddDate(0, 1, 0)
	now = april
	synctest.Test(t, func(t *testing.T) {
		s.StartResetDaySync(t.Context())
		synctest.Wait()
		if wakes != 1 {
			t.Fatal("missing startup sync")
		}
	})
	check(3, april, 70)
	must(s.SyncCustomResetDays(ctx))
	check(3, april, 70)
	if wakes != 1 {
		t.Fatal(wakes)
	}
	// Change the day just as the previous custom period ends, before the next tick.
	now = april.AddDate(0, 0, 14)
	_, err = s.DB.Exec("UPDATE policies SET state='applied'")
	must(err)
	request(t, h, "PUT", reset, `{"dayOfMonth":20}`, 204)
	check(4, april, 100)
}
