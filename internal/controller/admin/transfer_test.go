package admin

import (
	"testing"
	"testing/synctest"
	"time"
)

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
