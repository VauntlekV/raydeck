package admin

import (
	"database/sql"
	"testing"
	"time"

	"raydeck/internal/controller/usage"
	"raydeck/internal/protocol"
)

func TestDeleteMemberWithSeats(t *testing.T) {
	now := time.Date(2026, 12, 24, 1, 0, 0, 0, time.UTC)
	ctx := t.Context()
	s, h := extensionService(t, &now)
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	check := func(q string) {
		t.Helper()
		var ok bool
		if err := s.DB.QueryRow("SELECT " + q).Scan(&ok); err != nil || !ok {
			t.Fatal(q, err)
		}
	}
	exec(`INSERT INTO members VALUES('m','fixture'),('other','second');
 INSERT INTO access_links VALUES('m','ABCDEFGHIJKLMNOPQRSTUVWXYZ','BCDEFGHIJKLMNOPQRSTUVWXYZA',0),('other','other-sub','other-query',0);
 INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,3,1); INSERT INTO managed_nodes VALUES('n',1);
 INSERT INTO routes VALUES('r','g','n','entry'),('wait','w','n','other');
 INSERT INTO routing_rule_members VALUES('default-block-bt','m')`)
	open := func(group string) string {
		t.Helper()
		id, err := s.Open(ctx, Opening{MemberID: "m", GroupID: group, Quota: 100, Expires: now.AddDate(0, 1, 0).UnixMilli()})
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	old := open("expired")
	now = now.AddDate(0, 2, 0)
	live := open("g")
	pending := open("w")
	id, err := s.Propose(ctx, live, Proposal{RouteID: "r", Exit: "direct"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Propose(ctx, pending, Proposal{RouteID: "wait", Exit: "direct"}); err != nil {
		t.Fatal(err)
	}
	exec("UPDATE policies SET last_sent=1")
	ack := func(version int64) {
		t.Helper()
		if err := s.write(ctx, func(tx *sql.Tx, at time.Time) error {
			_, err := AcceptResult(ctx, tx, "n", protocol.Result{Assignment: id, Version: version, Applied: true}, at.UnixMilli())
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	ack(1)
	exec(`CREATE TRIGGER break_member BEFORE DELETE ON members BEGIN SELECT RAISE(ABORT,'rollback'); END`)
	request(t, h, "DELETE", "/members/m", "", 409)
	check(`(SELECT count(*)=3 FROM active_seats) AND EXISTS(SELECT 1 FROM current_assignments) AND EXISTS(SELECT 1 FROM access_links WHERE member='m') AND NOT EXISTS(SELECT 1 FROM policies WHERE revoked=1)`)
	exec("DROP TRIGGER break_member")
	request(t, h, "DELETE", "/members/m", "", 204)
	request(t, h, "DELETE", "/members/m", "", 404)
	request(t, h, "GET", "/seats/"+old, "", 404)
	request(t, h, "GET", "/seats/"+live, "", 404)
	request(t, h, "GET", "/seats/"+pending, "", 404)
	request(t, h, "PUT", "/seats/"+live+"/pause", `{"paused":false}`, 404)
	request(t, s.Public(), "GET", "/sub/ABCDEFGHIJKLMNOPQRSTUVWXYZ", "", 404)
	request(t, s.Public(), "GET", "/lookup/BCDEFGHIJKLMNOPQRSTUVWXYZA", "", 404)
	check(`(SELECT count(*)=3 FROM retired_seats) AND NOT EXISTS(SELECT 1 FROM current_assignments)
 AND NOT EXISTS(SELECT 1 FROM pending_assignments) AND EXISTS(SELECT 1 FROM access_links WHERE member='other')
 AND (SELECT enabled=0 FROM routing_rules WHERE id='default-block-bt')
 AND (SELECT count(*)=2 FROM policies WHERE revoked=1 AND version=2 AND state='pending')`)
	ack(1)
	check(`NOT EXISTS(SELECT 1 FROM current_assignments)`)
	request(t, h, "DELETE", "/routes/r", "", 204)
	exec("UPDATE policies SET last_sent=2")
	if err = s.write(ctx, func(tx *sql.Tx, at time.Time) error {
		return usage.Record(ctx, tx, "n", protocol.Usage{Assignment: id, Sequence: 1, Period: at.UnixMilli(), Sampled: at.UnixMilli(), Upload: 31}, at)
	}); err != nil {
		t.Fatal(err)
	}
	ack(2)
	request(t, h, "DELETE", "/routes/r", "", 404)
	check(`(SELECT sum(upload_bytes)=31 FROM usage_periods) AND NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)`)
}

func TestDeleteSingleSeat(t *testing.T) {
	now := time.Now()
	s, h := extensionService(t, &now)
	if _, err := s.DB.Exec(`INSERT INTO members VALUES('m','test'); INSERT INTO access_links VALUES('m','ABCDEFGHIJKLMNOPQRSTUVWXYZ','BCDEFGHIJKLMNOPQRSTUVWXYZA',0)`); err != nil {
		t.Fatal(err)
	}
	o := Opening{MemberID: "m", GroupID: "g", Quota: 100, Expires: now.AddDate(0, 1, 0).UnixMilli()}
	id, err := s.Open(t.Context(), o)
	if err != nil {
		t.Fatal(err)
	}
	request(t, h, "DELETE", "/seats/"+id, "", 204)
	request(t, h, "DELETE", "/seats/"+id, "", 404)
	request(t, s.Public(), "GET", "/sub/ABCDEFGHIJKLMNOPQRSTUVWXYZ", "", 200)
	if _, err = s.Open(t.Context(), o); err != nil {
		t.Fatal(err)
	}
	request(t, h, "GET", "/seats/"+id, "", 404)
}
