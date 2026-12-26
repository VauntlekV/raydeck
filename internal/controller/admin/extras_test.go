package admin

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
)

func TestExtraRoutes(t *testing.T) {
	db, err := migrations.Open(filepath.Join(t.TempDir(), "admin.db"), controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	check := func(q string) {
		t.Helper()
		var ok bool
		if err := db.QueryRow("SELECT " + q).Scan(&ok); err != nil || !ok {
			t.Fatalf("%s: %v", q, err)
		}
	}
	now := time.UnixMilli(1766500000000)
	origin, err := LoadOrigin(db, "https://example.org", "")
	if err != nil {
		t.Fatal(err)
	}
	s := Service{DB: db, Now: func() time.Time { return now }, Revision: "test", Origin: origin}
	h := s.Handler()
	call := func(method, path, body string, status int) string {
		t.Helper()
		out := request(t, h, method, path, body, status)
		if code := map[int]string{400: "invalid_input", 404: "not_found", 409: "constraint"}[status]; code != "" && strings.TrimSpace(out) != `{"error":"`+code+`"}` {
			t.Fatalf("%s: %s", path, out)
		}
		return out
	}
	equalJSON := func(got, want string) {
		t.Helper()
		var a, b any
		if json.Unmarshal([]byte(got), &a) != nil || json.Unmarshal([]byte(want), &b) != nil || !reflect.DeepEqual(a, b) {
			t.Fatalf("got %s want %s", got, want)
		}
	}
	equalJSON(call("GET", "/system", "", 200), `{"agentAutoUpdate":true,"revision":"test","ownerUsername":"","publicOrigin":"https://example.org","publicOriginSource":"env","publicOriginEditable":false,"adminListen":"","publicListen":"","agentMode":"","agentOrigin":"","agentListen":"","backupDir":"","monitorConfigured":false,"enrollmentEnabled":false,"serverTime":1766500000000}`)
	equalJSON(call("GET", "/links", "", 200), `[]`)
	exec(`INSERT INTO console_owner VALUES(1,'owner',zeroblob(16),zeroblob(32),zeroblob(20),1);
 INSERT INTO members VALUES('m','A'),('a','B'),('z','A');
 INSERT INTO access_links VALUES('m','sub','lookup',123),('a','sub2','lookup2',0);
 INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,3,1); INSERT INTO managed_nodes VALUES('n',1);
 INSERT INTO routes VALUES('r','g','n','in'),('b','g','n','backup'),('x','other','n','x'),('free','g','n','free');`)
	s.MonitorOrigin = "https://monitor.example.org"
	s.Invite = func(context.Context, string) (string, error) { return "", nil }
	h = s.Handler()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/system", nil))
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(w.Code, w.Header())
	}
	equalJSON(w.Body.String(), `{"agentAutoUpdate":true,"revision":"test","ownerUsername":"owner","publicOrigin":"https://example.org","publicOriginSource":"env","publicOriginEditable":false,"adminListen":"","publicListen":"","agentMode":"","agentOrigin":"","agentListen":"","backupDir":"","monitorConfigured":true,"enrollmentEnabled":true,"serverTime":1766500000000}`)
	equalJSON(call("GET", "/links", "", 200), `[{"memberId":"m","initialized":true,"fetched":123,"publicOrigin":"https://example.org"},{"memberId":"z","initialized":false,"fetched":0,"publicOrigin":"https://example.org"},{"memberId":"a","initialized":true,"fetched":0,"publicOrigin":"https://example.org"}]`)
	seat, err := s.Open(t.Context(), Opening{MemberID: "m", GroupID: "g", Quota: 100, Expires: now.AddDate(0, 3, 0).UnixMilli()})
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.Propose(t.Context(), seat, Proposal{RouteID: "r", Exit: "direct"})
	if err != nil {
		t.Fatal(err)
	}
	ip, quota := "/seats/"+seat+"/ip-limit", "/seats/"+seat+"/default-quota"
	const backup = "/assignments/current/backup"
	for path, bodies := range map[string][]string{ip: {`null`, `{}`, `[]`, `{"ipLimit":0}`, `{"ipLimit":-1}`, `{"ipLimit":1.5}`}, quota: {`{}`, `{"quotaBytes":null}`, `{"quotaBytes":-1}`}, backup: {`{}`, `{"backupRouteId":""}`, `{"backupRouteId":" b"}`}} {
		for _, body := range bodies {
			call("PUT", path, body, 400)
		}
	}
	call("PUT", "/seats/missing/ip-limit", `{"ipLimit":null}`, 404)
	call("PUT", "/seats/missing/default-quota", `{"quotaBytes":1}`, 404)
	call("PUT", backup, `{"backupRouteId":null}`, 404)
	call("PUT", ip, `{"ipLimit":3}`, 204)
	var raw string
	var p protocol.Policy
	if err := db.QueryRow("SELECT payload FROM policies").Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(raw), &p); err != nil || p.IPLimit != 3 || p.Version != 2 {
		t.Fatal(err, p.IPLimit, p.Version)
	}
	call("PUT", ip, `{"ipLimit":null}`, 204)
	check(`(SELECT ip_limit IS NULL FROM seats) AND (SELECT version=3 FROM policies)`)
	equalJSON(request(t, h, "PUT", quota, `{"quotaBytes":0}`, 409), `{"error":"unlimited_unsupported"}`)
	equalJSON(request(t, h, "PUT", "/seats/"+seat+"/quota", fmt.Sprintf(`{"startsAt":%d,"expectedBytes":100,"quotaBytes":0}`, now.UnixMilli()), 409), `{"error":"unlimited_unsupported"}`)
	equalJSON(request(t, h, "POST", "/seats/"+seat+"/renewals", fmt.Sprintf(`{"expectedExpiresAt":%d,"expiresAt":0}`, now.AddDate(0, 3, 0).UnixMilli()), 409), `{"error":"unlimited_unsupported"}`)
	exec("UPDATE nodes SET minor=4; INSERT INTO unlimited_publishers VALUES('n')")
	call("PUT", quota, `{"quotaBytes":0}`, 204)
	call("PUT", quota, `{"quotaBytes":107374182400}`, 204)
	check(`(SELECT quota_bytes=107374182400 FROM seats) AND (SELECT quota_bytes=100 FROM usage_periods)`)
	call("DELETE", "/members/a", "", 204)
	call("DELETE", "/members/a", "", 404)
	check(`NOT EXISTS(SELECT 1 FROM access_links WHERE member='a')`)
	exec(`UPDATE pending_assignments SET backup_route_id='b'; UPDATE policies SET route_id='free';
 INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES('free','example.org',443,'','','');
 INSERT INTO releases VALUES('n',1,'','applied');INSERT INTO inbound_edits VALUES('n',1,'free','','',443);
 INSERT INTO legacy_clients VALUES('l','','','','','',1,0,0,0,0,0,0,'',NULL,'x',NULL,NULL,NULL)`)
	if !strings.Contains(call("GET", "/routes", "", 200), `"serverPort":443`) {
		t.Fatal("missing applied server port")
	}
	request(t, h, "DELETE", "/nodes/n", `{"routes":["r","b","free","x"]}`, 409)
	call("DELETE", "/routes/x", "", 204)
	check(`EXISTS(SELECT 1 FROM endpoints) AND EXISTS(SELECT 1 FROM inbound_edits)`)
	exec(`UPDATE policies SET route_id='r'; DELETE FROM pending_assignments; INSERT INTO assignments(id,seat_id,group_id,route_id,exit_policy,started_at) VALUES('current',?,'g','r','direct',1)`, seat)
	call("DELETE", "/routes/free", "", 204)
	call("DELETE", "/routes/free", "", 404)
	check(`NOT EXISTS(SELECT 1 FROM endpoints) AND NOT EXISTS(SELECT 1 FROM inbound_edits)`)
	call("PUT", backup, `{"backupRouteId":"b"}`, 204)

	call("PUT", backup, `{"backupRouteId":"r"}`, 409)
	call("PUT", backup, `{"backupRouteId":"x"}`, 409)
	check(`(SELECT backup_route_id='b' FROM assignments)`)
	call("DELETE", "/routes/b", "", 204)
	check(`(SELECT backup_route_id IS NULL FROM assignments)`)
	exec(`UPDATE assignments SET ended_at=2`)
	call("PUT", backup, `{"backupRouteId":"b"}`, 404)
	call("DELETE", "/routes/r", "", 204)
	check(`EXISTS(SELECT 1 FROM retired_routes WHERE route='r') AND EXISTS(SELECT 1 FROM assignments WHERE route_id='r')`)
}
