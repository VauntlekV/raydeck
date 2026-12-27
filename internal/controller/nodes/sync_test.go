package nodes

import (
	"slices"
	"strings"
	"testing"
	"time"

	"raydeck/migrations"
	"raydeck/migrations/controller"
)

func TestPullPolicies(t *testing.T) {
	db, err := migrations.Open(":memory:", controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query("EXPLAIN QUERY PLAN "+pullPolicies, "n", 3)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			t.Fatal(err)
		}
		plan = append(plan, detail)
	}
	if err := rows.Err(); err != nil || !strings.Contains(strings.Join(plan, "\n"), "policies_pending_by_route") {
		t.Fatal(err, plan)
	}
	now := time.Now()
	s := Service{DB: db, Now: func() time.Time { return now }}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,2,?)`, now.UnixMilli())
	exec(`INSERT INTO managed_nodes VALUES('n',1); INSERT INTO routes VALUES('r','g','n','in');
 INSERT INTO members VALUES('m','member'); INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('s','m','g',100);
 INSERT INTO policies(assignment,seat_id,route_id,exit_policy,state,last_sent,revoked,payload)
 SELECT column1,'s','r','direct',column2,column3,1,json_object('assignment',column1,'quota',100,'expires',1000,'revoked',json('true'))
 FROM (VALUES('c','pending',5),('b','applied',5),('a','failed',8),('d','applied',1),('e','pending',2));
 INSERT INTO refresh_requests VALUES('b'),('c')`)
	for _, tc := range []struct {
		minor int
		want  []string
	}{{2, []string{"e", "c", "a"}}, {3, []string{"e", "b", "c", "a"}}} {
		exec("UPDATE nodes SET minor=?", tc.minor)
		exec("UPDATE policies SET last_sent=CASE assignment WHEN 'e' THEN 2 WHEN 'a' THEN 8 ELSE 5 END")
		list, _, err := s.transact(t.Context(), "n", nil, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, p := range list {
			got = append(got, p.Assignment)
		}
		if !slices.Equal(got, tc.want) {
			t.Fatalf("minor %d: got %v, want %v", tc.minor, got, tc.want)
		}
	}
}
