package admin

import (
	"encoding/json"
	"testing"
	"testing/synctest"
	"time"
)

func TestTransferMemberRouteConflict(t *testing.T) {
	now := time.Now()
	s, h := extensionService(t, &now)
	portalExec(t, s, `INSERT INTO members VALUES('m','member');
 INSERT INTO nodes(id,major,minor,last_seen) VALUES('na',1,4,?1),('nb',1,4,?1),('nc',1,4,?1);
 INSERT INTO managed_nodes VALUES('na',1),('nb',1),('nc',1);
 INSERT INTO routes VALUES('a','g','na','a'),('b','g','nb','b'),('c','g','nc','c');
 INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES('a','a.invalid',443,'','',''),('c','c.invalid',443,'','','')`, now.UnixMilli())
	for _, route := range []string{"a", "b"} {
		seat, err := s.Open(t.Context(), Opening{MemberID: "m", GroupID: "g", Quota: 100, Expires: now.AddDate(0, 1, 0).UnixMilli()})
		if err != nil {
			t.Fatal(err)
		}
		portalExec(t, s, `INSERT INTO assignments VALUES(?1,?2,'g',?1,NULL,'direct',1,NULL);
 INSERT INTO policies(assignment,seat_id,route_id,exit_policy,state,payload) VALUES(?1,?2,?1,'direct','applied','{}')`, route, seat)
	}
	body := request(t, h, "POST", "/transfers", `[
 {"request":"occupied","source":"b","route":"a","exit":"direct"},
 {"request":"valid","source":"b","route":"c","exit":"direct"},
 {"request":"duplicate","source":"a","route":"c","exit":"direct"}]`, 200)
	var out []Outcome
	if err := json.Unmarshal([]byte(body), &out); err != nil || len(out) != 3 || out[0].State != "rejected" || out[1].State != "pending" || out[2].State != "rejected" {
		t.Fatal(body, err)
	}
	var ok bool
	if err := s.DB.QueryRow(`SELECT (SELECT count(*) FROM pending_assignments)=1
 AND (SELECT count(*) FROM transfers)=1
 AND EXISTS(SELECT 1 FROM pending_assignments p JOIN transfers t ON t.target=p.id WHERE t.request='valid' AND p.route_id='c')`).Scan(&ok); err != nil || !ok {
		t.Fatal("unexpected staged assignments", err)
	}
}

func TestRefreshBatch(t *testing.T) {
	now := time.Now()
	s, _ := extensionService(t, &now)
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,4,?)`, now.UnixMilli())
	exec(`INSERT INTO managed_nodes VALUES('n',1); INSERT INTO routes VALUES('r','g','n','in');
 INSERT INTO members VALUES('a','first'),('b','second')`)
	moves := []Move{{Source: "a"}, {Source: "b"}}
	for _, m := range moves {
		seat, err := s.Open(t.Context(), Opening{MemberID: m.Source, GroupID: "g", Quota: 100, Expires: now.AddDate(0, 1, 0).UnixMilli()})
		if err != nil {
			t.Fatal(err)
		}
		exec(`INSERT INTO assignments(id,seat_id,group_id,route_id,exit_policy,started_at) VALUES(?,?,'g','r','direct',1)`, m.Source, seat)
		exec(`INSERT INTO policies(assignment,seat_id,route_id,exit_policy,payload) VALUES(?,?,'r','direct','{}')`, m.Source, seat)
	}
	synctest.Test(t, func(t *testing.T) {
		started := make(chan struct{})
		s.Notify = func() { close(started) }
		done := make(chan error, 1)
		go func() { done <- s.refresh(t.Context(), moves) }()
		<-started
		exec("DELETE FROM refresh_requests WHERE assignment='a'")
		time.Sleep(75 * time.Millisecond)
		select {
		case err := <-done:
			t.Fatalf("returned while b was pending: %v", err)
		default:
		}
		exec("INSERT INTO refresh_requests VALUES('a'); DELETE FROM refresh_requests WHERE assignment='b'")
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(50 * time.Millisecond):
			t.Fatal("waited for a new request outside the original batch")
		}
	})
}
