package admin

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"raydeck/internal/protocol"
)

const (
	relocatePath = "/routes/r/relocate"
	relocateBody = `{"groupId":"g","nodeId":"b","inboundTag":"new","endpoint":{"host":"example.org","port":443,"protocol":"vless"}}`
)

func relocationFixture(t *testing.T) (Service, http.Handler, func(string)) {
	t.Helper()
	now := time.Now()
	s, h := extensionService(t, &now)
	exec := func(q string) {
		t.Helper()
		if _, err := s.DB.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('a',1,4,0),('b',1,4,0);
 INSERT INTO managed_nodes VALUES('a',1),('b',1);
 INSERT INTO publishers VALUES('a'),('b');
 INSERT INTO inbound_publishers VALUES('a'),('b');
 INSERT INTO inbound_removers VALUES('a');
 INSERT INTO routes VALUES('r','g','a','old')`)
	if _, err := s.DB.Exec(`UPDATE nodes SET last_seen=?`, now.UnixMilli()); err != nil {
		t.Fatal(err)
	}
	return s, h, exec
}

func relocationResult(t *testing.T, body string) RouteRelocationStatus {
	t.Helper()
	var st RouteRelocationStatus
	if err := json.Unmarshal([]byte(body), &st); err != nil || st.ID == "" || strings.Contains(body, "privateKey") || strings.Contains(body, "vlessDecryption") || strings.Contains(body, "example.org") {
		t.Fatal(err, body)
	}
	return st
}

func awaitRelocation(t *testing.T, h http.Handler, id, stage string) RouteRelocationStatus {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		st := relocationResult(t, request(t, h, "GET", "/routes/relocations/"+id, "", 200))
		if st.Stage == stage && (stage != "syncing_new" || st.SyncState == "pending") {
			return st
		}
		if st.Status != "running" || time.Now().After(deadline) {
			t.Fatalf("want %s: %+v", stage, st)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestRelocationPreflight(t *testing.T) {
	s, h, _ := relocationFixture(t)
	for _, body := range []string{`{`, `{"extra":1}`, `{"groupId":"g","nodeId":"a","inboundTag":"old"}`, strings.Replace(relocateBody, `"port"`, `"tag":"bad","port"`, 1), strings.Replace(relocateBody, "new", "api", 1)} {
		if !strings.Contains(request(t, h, "POST", relocatePath, body, 400), "RD-RM-101") {
			t.Fatal(body)
		}
	}
	if !strings.Contains(request(t, h, "POST", "/routes/missing/relocate", relocateBody, 404), "RD-RM-102") {
		t.Fatal("missing route")
	}
	for _, tc := range []struct{ setup, code, slug string }{
		{`UPDATE nodes SET major=0 WHERE id='b'`, "103", "target_node_not_found"},
		{`INSERT INTO routes VALUES('other','g','b','new')`, "104", "target_tag_conflict"},
		{`INSERT INTO releases VALUES('b',1,'','pending');INSERT INTO inbound_removals VALUES('b',1,'new')`, "104", "target_tag_conflict"},
		{`INSERT INTO releases VALUES('a',1,'','pending');INSERT INTO inbound_edits VALUES('a',1,'r','','',0)`, "105", "route_publishing"},
		{`INSERT INTO releases VALUES('a',1,'','pending')`, "106", "source_node_busy"},
		{`INSERT INTO node_core_jobs(id,node_id,action,params_json,created_at,updated_at) VALUES('j','b','restart_xray','{}',1,1)`, "107", "target_node_busy"},
		{`UPDATE nodes SET last_seen=0 WHERE id='a'`, "108", "source_node_offline"},
		{`UPDATE nodes SET major=2 WHERE id='b'`, "109", "target_node_offline"},
		{`DELETE FROM inbound_removers`, "110", "source_remove_unsupported"},
		{`DELETE FROM inbound_publishers WHERE node='b'`, "111", "inbound_unsupported"},
		{``, "112", "inbound_v2_unsupported"},
	} {
		t.Run(tc.slug, func(t *testing.T) {
			s, h, exec := relocationFixture(t)
			exec(tc.setup)
			body, status := relocateBody, 409
			if tc.code == "103" {
				status = 404
			}
			if tc.code == "112" {
				body = strings.Replace(body, "vless", "trojan", 1)
			}
			got := request(t, h, "POST", relocatePath, body, status)
			if !strings.Contains(got, "RD-RM-"+tc.code) || !strings.Contains(got, `"error":"`+tc.slug+`"`) {
				t.Fatal(got)
			}
			var id string
			if err := s.DB.QueryRow(`SELECT id FROM active_routes WHERE node_id='a' AND inbound_tag='old'`).Scan(&id); err != nil || id != "r" {
				t.Fatal(err, id)
			}
		})
	}
	if _, err := s.DB.Exec(`DELETE FROM inbound_publishers`); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{`{"groupId":"other","nodeId":"a","inboundTag":"old"}`, `{"groupId":"other","nodeId":"b","inboundTag":"new"}`} {
		st := relocationResult(t, request(t, h, "POST", relocatePath, body, 200))
		if st.Status != "succeeded" || st.Stage != "done" || st.RemovalState != "skipped" || st.SyncState != "skipped" || (st.NewRouteID == "r") != (st.TargetNodeID == "a") {
			t.Fatal(st)
		}
	}
}

func TestRelocationSyncRetry(t *testing.T) {
	s, h, exec := relocationFixture(t)
	st := relocationResult(t, request(t, h, "POST", relocatePath, relocateBody, 202))
	if st.RemovalVersion != 1 || st.SyncVersion != 0 || st.SyncState != "waiting" || st.NewRouteID == "r" || st.NewRouteID == "" {
		t.Fatal(st)
	}
	_, other, _ := relocationFixture(t)
	path := "/routes/relocations/" + st.ID
	request(t, other, "GET", path, "", 404)
	retry := path + "/retry-sync"
	request(t, h, "POST", retry, "", 409)
	var count int
	if err := s.DB.QueryRow("SELECT count(*) FROM inbound_edits").Scan(&count); err != nil || count != 0 {
		t.Fatal(err, count)
	}
	exec(`UPDATE releases SET state='applied' WHERE node='a'`)
	st = awaitRelocation(t, h, st.ID, "syncing_new")
	if st.RemovalState != "applied" || st.SyncVersion != 1 {
		t.Fatal(st)
	}
	var payload string
	if err := s.DB.QueryRow(`SELECT payload FROM inbound_edits WHERE node='b' AND version=1 AND route=?`, st.NewRouteID).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	var e protocol.InboundEdit
	if json.Unmarshal([]byte(payload), &e) != nil || e.Tag != "new" || e.Transport != "tcp" || e.Protocol != "" {
		t.Fatal(payload)
	}
	exec(`BEGIN;INSERT INTO release_errors VALUES('b',1,'tcp/443/other');UPDATE releases SET state='failed' WHERE node='b';COMMIT`)
	st = awaitRelocation(t, h, st.ID, "failed")
	if !st.CanRetrySync || st.PortError != "tcp/443/other" || st.ErrorCode != "RD-RM-302" {
		t.Fatal(st)
	}
	exec(`UPDATE nodes SET major=2 WHERE id='b'`)
	if !strings.Contains(request(t, h, "POST", retry, "", 409), "RD-RM-109") {
		t.Fatal("offline retry")
	}
	exec(`UPDATE nodes SET major=1 WHERE id='b'`)
	codes := make(chan int, 2)
	for range 2 {
		go func() {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest("POST", retry, nil))
			codes <- w.Code
		}()
	}
	if a, b := <-codes, <-codes; !(a == 202 && b == 409 || a == 409 && b == 202) {
		t.Fatal(a, b)
	}
	exec(`UPDATE releases SET state='applied' WHERE node='b' AND version=2`)
	st = awaitRelocation(t, h, st.ID, "done")
	if st.SyncVersion != 2 || st.SyncState != "applied" || st.CanRetrySync || st.PortError != "" || st.ErrorCode != "" {
		t.Fatal(st)
	}
	request(t, h, "POST", retry, "", 409)
	value, _ := relocations.Load(relocationKey{s.DB, st.ID})
	op := value.(*relocation)
	op.mu.Lock()
	defer op.mu.Unlock()
	if op.endpoint != nil {
		t.Fatal("retained endpoint")
	}
}

func TestRelocationSameNode(t *testing.T) {
	for _, syncNew := range []bool{false, true} {
		_, h, exec := relocationFixture(t)
		body := `{"groupId":"g","nodeId":"a","inboundTag":"new"}`
		if syncNew {
			body = strings.Replace(relocateBody, `"b"`, `"a"`, 1)
		}
		st := relocationResult(t, request(t, h, "POST", relocatePath, body, 202))
		if st.RemovalVersion != 1 || st.SyncRequired != syncNew {
			t.Fatal(st)
		}
		exec(`UPDATE releases SET state='applied' WHERE version=1`)
		if syncNew {
			st = awaitRelocation(t, h, st.ID, "syncing_new")
			if st.SyncVersion != 2 {
				t.Fatal(st)
			}
			exec(`UPDATE releases SET state='applied' WHERE version=2`)
		}
		st = awaitRelocation(t, h, st.ID, "done")
		if st.RemovalState != "applied" || st.Status != "succeeded" || !syncNew && st.SyncState != "skipped" {
			t.Fatal(st)
		}
	}
}

func TestRelocationLateAcknowledgement(t *testing.T) {
	for _, phase := range []string{"remove", "sync", "resume", "rejected", "observed"} {
		t.Run(phase, func(t *testing.T) {
			s, h, exec := relocationFixture(t)
			if phase == "sync" {
				exec("DELETE FROM inbound_publishers WHERE node='a'")
			}
			old := relocatePhaseTimeout
			relocatePhaseTimeout = 40 * time.Millisecond
			defer func() { relocatePhaseTimeout = old }()
			st := relocationResult(t, request(t, h, "POST", relocatePath, relocateBody, 202))
			relocatePhaseTimeout = old
			st = awaitRelocation(t, h, st.ID, "failed")
			path := "/routes/relocations/" + st.ID
			retry := path + "/retry-sync"
			if phase == "sync" {
				if st.ErrorCode != "RD-RM-304" {
					t.Fatal(st)
				}
				exec("UPDATE releases SET state='applied' WHERE node='b'")
				st = relocationResult(t, request(t, h, "POST", retry, "", 200))
			} else {
				if st.ErrorCode != "RD-RM-203" || st.RemovalState != "pending" || !st.CanRetrySync {
					t.Fatal(st)
				}
				switch phase {
				case "rejected":
					exec("INSERT INTO release_errors VALUES('a',1,'invalid');UPDATE releases SET state='failed'")
					got := request(t, h, "POST", retry, "", 409)
					if !strings.Contains(got, "RD-RM-202") || !strings.Contains(got, `"portError":"invalid"`) {
						t.Fatal(got)
					}
					st = relocationResult(t, request(t, h, "GET", path, "", 200))
					if st.CanRetrySync || st.RemovalState != "failed" {
						t.Fatal(st)
					}
					return
				case "resume":
					exec("UPDATE nodes SET major=2 WHERE id='a'")
					if !strings.Contains(request(t, h, "POST", retry, "", 409), "RD-RM-108") {
						t.Fatal("offline source")
					}
					exec("UPDATE nodes SET major=1 WHERE id='a'")
					st = relocationResult(t, request(t, h, "POST", retry, "", 202))
					if st.Stage != "removing_old" || st.RemovalVersion != 1 {
						t.Fatal(st)
					}
					exec("UPDATE releases SET state='applied' WHERE node='a'")
				default:
					exec("UPDATE releases SET state='applied' WHERE node='a'")
					if phase == "observed" {
						st = relocationResult(t, request(t, h, "GET", path, "", 200))
						if st.RemovalState != "applied" || st.SyncVersion != 0 || !st.CanRetrySync {
							t.Fatal(st)
						}
					}
					request(t, h, "POST", retry, "", 202)
				}
				st = awaitRelocation(t, h, st.ID, "syncing_new")
				if st.RemovalState != "applied" || st.SyncVersion != 1 {
					t.Fatal(st)
				}
				exec("UPDATE releases SET state='applied' WHERE node='b'")
				st = awaitRelocation(t, h, st.ID, "done")
			}
			var count int
			if err := s.DB.QueryRow("SELECT count(*) FROM inbound_edits").Scan(&count); err != nil || count != 1 || st.Status != "succeeded" || st.Stage != "done" || st.SyncState != "applied" || st.ErrorCode != "" || st.CanRetrySync {
				t.Fatal(err, count, st)
			}
		})
	}
}

func TestRelocationNewerEdit(t *testing.T) {
	s, h, exec := relocationFixture(t)
	exec("DELETE FROM inbound_publishers WHERE node='a'")
	st := relocationResult(t, request(t, h, "POST", relocatePath, relocateBody, 202))
	exec("UPDATE releases SET state='failed' WHERE node='b'")
	st = awaitRelocation(t, h, st.ID, "failed")
	request(t, h, "PUT", "/routes/"+st.NewRouteID+"/endpoint", `{"version":1,"host":"new.example.org","port":8443}`, 204)
	path := "/routes/relocations/" + st.ID
	if got := request(t, h, "POST", path+"/retry-sync", "", 409); !strings.Contains(got, "RD-RM-113") {
		t.Fatal(got)
	}
	st = relocationResult(t, request(t, h, "GET", path, "", 200))
	if st.CanRetrySync || st.ErrorCode != "RD-RM-113" {
		t.Fatal(st)
	}
	var count int
	var host string
	if err := s.DB.QueryRow(`SELECT count(*),json_extract(payload,'$.host') FROM inbound_edits WHERE version>1`).Scan(&count, &host); err != nil || count != 1 || host != "new.example.org" {
		t.Fatal(err, count, host)
	}
	value, _ := relocations.Load(relocationKey{s.DB, st.ID})
	op := value.(*relocation)
	op.mu.Lock()
	defer op.mu.Unlock()
	if op.endpoint != nil {
		t.Fatal("retained stale endpoint")
	}
}

func TestRelocationConfiguredRoute(t *testing.T) {
	s, h, exec := relocationFixture(t)
	exec(`INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES('r','old.example.org',443,'','','');
 INSERT INTO routes VALUES('relocations','g','a','reserved')`)
	request(t, h, "GET", "/routes/relocations/endpoint", "", 200)
	for _, body := range []string{
		`{"groupId":"g","nodeId":"b","inboundTag":"new","endpoint":null}`,
		`{"groupId":"g","nodeId":"a","inboundTag":"new","endpoint":{"host":"example.org","port":443,"sni":"example.org","publicKey":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}}`,
		relocateBody + `{}`, strings.Replace(relocateBody, `"port"`, `"extra":1,"port"`, 1),
	} {
		if got := request(t, h, "POST", relocatePath, body, 400); !strings.Contains(got, "RD-RM-101") {
			t.Fatal(got)
		}
	}
	var count int
	if err := s.DB.QueryRow(`SELECT count(*) FROM active_routes JOIN endpoints ON route=id WHERE id='r' AND node_id='a' AND inbound_tag='old'`).Scan(&count); err != nil || count != 1 {
		t.Fatal(err, count)
	}
	request(t, h, "POST", relocatePath, `{"groupId":"other","nodeId":"a","inboundTag":"old"}`, 200)
}

func TestRelocationRemovalDBError(t *testing.T) {
	s, _, _ := relocationFixture(t)
	endpoint := &protocol.InboundEdit{}
	op := &relocation{endpoint: endpoint}
	st := RouteRelocationStatus{
		ID: "db-error", SourceNodeID: "a", RemovalRequired: true, RemovalVersion: 1,
		RemovalState: "pending", SyncRequired: true, SyncState: "waiting",
	}
	// A missing release makes the poll fail without a definitive node acknowledgement.
	s.coordinate(op, st, time.Second, time.Millisecond)
	defer op.expiry.expire()
	if op.status.ErrorCode != "RD-RM-500" || op.status.RemovalState != "pending" ||
		!op.status.CanRetrySync || op.endpoint != endpoint {
		t.Fatalf("removal must remain retryable: %+v", op.status)
	}
}

func TestRelocationRetention(t *testing.T) {
	s, _, _ := relocationFixture(t)
	var first *relocation
	for i := range 65 {
		st := RouteRelocationStatus{ID: strconv.Itoa(i), Status: "failed", CanRetrySync: true}
		op := &relocation{endpoint: &protocol.InboundEdit{}}
		if i == 0 {
			first = op
		}
		relocations.Store(relocationKey{s.DB, st.ID}, op)
		op.finish(s.DB, st)
	}
	if _, ok := relocations.Load(relocationKey{s.DB, "0"}); ok || first.endpoint != nil {
		t.Fatal("oldest operation retained")
	}
	if _, ok := relocations.Load(relocationKey{s.DB, "1"}); !ok {
		t.Fatal("unexpected eviction")
	}
	if code, _ := s.waitRelocation("a", 999, true, time.Second, time.Millisecond); code != 500 {
		t.Fatal(code)
	}
}

func TestRelocationPhases(t *testing.T) {
	for _, tc := range []struct {
		code, setup, after string
		retryable          bool
	}{
		{"201", "", `UPDATE releases SET state='failed'`, false},
		{"202", "", `INSERT INTO release_errors VALUES('a',1,'invalid');UPDATE releases SET state='failed'`, false},
		{"203", "", "", true},
		{"204", "", `UPDATE nodes SET last_seen=0`, true},
		{"301", "", `INSERT INTO releases VALUES('b',1,'','pending');UPDATE releases SET state='applied' WHERE node='a'`, true},
		{"303", `DELETE FROM inbound_publishers WHERE node='a'`, `UPDATE releases SET state='failed'`, true},
		{"304", `DELETE FROM inbound_publishers WHERE node='a'`, "", true},
		{"305", `DELETE FROM inbound_publishers WHERE node='a'`, `UPDATE nodes SET last_seen=0`, true},
		{"306", "", `DELETE FROM inbound_publishers WHERE node='b';UPDATE releases SET state='applied'`, true},
	} {
		t.Run(tc.code, func(t *testing.T) {
			_, h, exec := relocationFixture(t)
			exec(tc.setup)
			if tc.after == "" {
				old := relocatePhaseTimeout
				relocatePhaseTimeout = 40 * time.Millisecond
				defer func() { relocatePhaseTimeout = old }()
			}
			st := relocationResult(t, request(t, h, "POST", relocatePath, relocateBody, 202))
			if tc.setup != "" && (st.SyncVersion != 1 || st.RemovalState != "skipped") {
				t.Fatal(st)
			}
			exec(tc.after)
			st = awaitRelocation(t, h, st.ID, "failed")
			if st.ErrorCode != "RD-RM-"+tc.code || st.CanRetrySync != tc.retryable {
				t.Fatal(st)
			}
			if !tc.retryable {
				request(t, h, "POST", "/routes/relocations/"+st.ID+"/retry-sync", "", 409)
			}
		})
	}
}
