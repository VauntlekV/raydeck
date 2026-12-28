package admin

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestProposeMemberRouteConflict(t *testing.T) {
	now := time.Now()
	s, h := extensionService(t, &now)
	portalExec(t, s, `INSERT INTO members VALUES('m','member');
 INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,4,1);
 INSERT INTO routes VALUES('a','g','n','a'),('b','g','n','b');
 INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('first','m','g',100),('empty','m','g',100)`)
	backup := "b"
	id, err := s.Propose(t.Context(), "first", Proposal{RouteID: "a", Backup: &backup, Exit: "direct"})
	if err != nil {
		t.Fatal(err)
	}
	const path = "/seats/empty/assignments"
	reject := func() {
		t.Helper()
		body := request(t, h, "POST", path, `{"routeId":"a","exitPolicy":"direct"}`, 409)
		if !strings.Contains(body, "route_already_assigned") {
			t.Fatal(body)
		}
		var occupied bool
		if err := s.DB.QueryRow(`SELECT EXISTS(SELECT 1 FROM pending_assignments WHERE seat_id='empty')
 OR EXISTS(SELECT 1 FROM assignments WHERE seat_id='empty')`).Scan(&occupied); err != nil || occupied {
			t.Fatal("unexpected binding", err)
		}
	}
	reject()
	if err := s.ConfirmLocal(t.Context(), id); err != nil {
		t.Fatal(err)
	}
	reject()
	request(t, h, "POST", path, `{"routeId":"b","backupRouteId":"a","exitPolicy":"direct"}`, 201)
}

func TestGroupRoutes(t *testing.T) {
	now := time.Now()
	s, _ := extensionService(t, &now)
	portalExec(t, s, `INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,4,1),('old',1,4,1);
 INSERT INTO routes VALUES('a','g','n','a'),('b','g','n','b'),('c','g','n','c'),('d','other','n','d'),('legacy','g','old','e');
 INSERT INTO members VALUES('m','member'),('other','other'); INSERT INTO managed_nodes VALUES('n',1),('old',1); INSERT INTO unlimited_publishers VALUES('n')`)
	notifications := 0
	s.Notify = func() { notifications++ }
	h := s.Handler()
	post := func(member, body string, status int) string {
		t.Helper()
		return request(t, h, "POST", "/members/"+member+"/group-routes", body, status)
	}
	const add = `{"groupId":"g","addRouteIds":["a","b"],"quotaBytes":0,"expiresAt":0,"ipLimit":2}`
	post("missing", add, 404)
	for _, body := range []string{
		`{}`,
		`{"groupId":"g"}`,
		`{"groupId":"g","removeSeatIds":["a","a"]}`,
		`{"groupId":"g","addRouteIds":["a"],"expiresAt":0}`,
		`{"groupId":"g","addRouteIds":["a"],"quotaBytes":0}`,
		`{"groupId":"g","addRouteIds":["a"],"backupRouteId":"a","quotaBytes":0,"expiresAt":0}`,
		`{"groupId":"g","addRouteIds":["a"],"backupRouteId":"d","quotaBytes":0,"expiresAt":0}`,
		strings.Replace(add, `"b"`, `"a"`, 1),
		strings.Replace(add, `"b"`, `"d"`, 1),
		strings.Replace(add, `"ipLimit":2`, `"ipLimit":0`, 1),
		strings.Replace(add, `"ipLimit":2`, `"exitPolicy":" "`, 1),
		strings.Replace(add, `"ipLimit":2`, `"backupRouteId":"c"`, 1),
	} {
		if !strings.Contains(post("m", body, 400), "invalid_input") {
			t.Fatal(body)
		}
	}
	if !strings.Contains(post("m", strings.Replace(add, `"b"`, `"legacy"`, 1), 409), "unlimited_unsupported") {
		t.Fatal("legacy node accepted")
	}
	var res struct{ CreatedSeatIds, RetiredSeatIds []string }
	if err := json.Unmarshal([]byte(post("m", add, 200)), &res); err != nil || len(res.CreatedSeatIds) != 2 || res.RetiredSeatIds == nil || notifications != 1 {
		t.Fatal(res, err, notifications)
	}
	a, b := res.CreatedSeatIds[0], res.CreatedSeatIds[1]
	check := func(q string, args ...any) {
		t.Helper()
		var ok bool
		if err := s.DB.QueryRow(q, args...).Scan(&ok); err != nil || !ok {
			t.Fatal(q, err)
		}
	}
	check(`SELECT count(*)=2 FROM active_seats s JOIN pending_assignments p ON p.seat_id=s.id WHERE s.ip_limit=2 AND p.exit_policy='direct'`)
	remove := fmt.Sprintf(`{"groupId":"g","removeSeatIds":[%q]}`, a)
	post("other", remove, 404)
	post("m", strings.Replace(remove, `"g"`, `"other"`, 1), 404)
	replace := fmt.Sprintf(`{"groupId":"g","removeSeatIds":[%q],"addRouteIds":["c","b"],"quotaBytes":0,"expiresAt":0}`, a)
	for i := 0; i < 2; i++ {
		if !strings.Contains(post("m", replace, 409), "route_already_assigned") {
			t.Fatal("duplicate accepted")
		}
		check(`SELECT count(*)=2 AND sum(manual_pause)=0 FROM seats`)
		if i == 0 {
			portalExec(t, s, `INSERT INTO assignments SELECT *,NULL FROM pending_assignments WHERE seat_id=?; DELETE FROM pending_assignments WHERE seat_id=?`, b, b)
		}
	}
	if notifications != 1 {
		t.Fatal(notifications)
	}
	body := fmt.Sprintf(`{"groupId":"g","removeSeatIds":[%q],"addRouteIds":["b"],"backupRouteId":"c","exitPolicy":"custom","quotaBytes":100,"expiresAt":0}`, b)
	if err := json.Unmarshal([]byte(post("m", body, 200)), &res); err != nil || len(res.CreatedSeatIds) != 1 || res.CreatedSeatIds[0] == b || len(res.RetiredSeatIds) != 1 || res.RetiredSeatIds[0] != b {
		t.Fatal(res, err)
	}
	check(`SELECT backup_route_id='c' AND exit_policy='custom' FROM pending_assignments WHERE seat_id=?`, res.CreatedSeatIds[0])
	if !strings.Contains(post("m", remove, 200), `"createdSeatIds":[]`) {
		t.Fatal("missing empty list")
	}
	post("m", remove, 404)
	check(`SELECT count(*)=2 FROM retired_seats r JOIN usage_periods u ON r.seat=u.seat_id JOIN policies p ON p.seat_id=r.seat WHERE p.revoked=1`)
}
