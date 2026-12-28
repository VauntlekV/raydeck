package tests

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"raydeck/internal/controller/admin"
	"raydeck/migrations"
	"raydeck/migrations/controller"
)

func TestAdminWorkflow(t *testing.T) {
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
	exec("INSERT INTO nodes(id,major,minor,last_seen) VALUES ('demo',1,0,0)")
	var clock atomic.Int64
	start := time.Date(2026, 1, 31, 6, 0, 0, 0, time.UTC)
	clock.Store(start.UnixMilli())
	service := admin.Service{DB: db, Now: func() time.Time { return time.UnixMilli(clock.Load()) }}
	const token = "synthetic"
	mux := http.NewServeMux()
	mux.Handle("127.0.0.1/api/admin/", http.StripPrefix("/api/admin", admin.Protect(db, token, "fixture-setup", time.Now, service.Handler())))
	server := httptest.NewServer(mux)
	defer server.Close()
	call := func(method, path string, body any, status int) []byte {
		t.Helper()
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequest(method, server.URL+"/api/admin"+path, bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		if status != 401 {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		req.Header.Set("Content-Type", "application/json")
		res, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		response, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != status {
			t.Fatalf("%s %s: %d want %d: %s %v", method, path, res.StatusCode, status, response, err)
		}
		return response
	}
	type obj = map[string]any
	create := func(path string, body obj) string {
		t.Helper()
		var v struct{ ID string }
		if err := json.Unmarshal(call("POST", path, body, 201), &v); err != nil || v.ID == "" {
			t.Fatal("missing id", err)
		}
		return v.ID
	}
	call("GET", "/members", nil, 401)
	call("POST", "/members", obj{"nickname": "owner"}, 401)
	call("POST", "/members", obj{"unknown": 1}, 400)
	member := create("/members", obj{"nickname": "A"})
	call("PATCH", "/members/"+member, obj{"nickname": "B"}, 204)
	var members []admin.Member
	if err = json.Unmarshal(call("GET", "/members", nil, 200), &members); err != nil || len(members) != 1 || members[0].Nickname != "B" {
		t.Fatal(members, err)
	}
	route := func(group, tag string) string {
		return create("/routes", obj{"nodeId": "demo", "inboundTag": tag, "groupId": group})
	}
	a, b, c := route("grp-a", "edge-1"), route("grp-a", "edge-2"), route("grp-b", "edge-3")
	call("GET", "/routes", nil, 200)
	opening := obj{"memberId": member, "groupId": "grp-a", "quotaBytes": 100, "expiresAt": 1}
	call("POST", "/seats", opening, 400)
	expiry := start.AddDate(0, 2, 0)
	opening["expiresAt"] = expiry.UnixMilli()
	id := create("/seats", opening)
	if secondID := create("/seats", opening); secondID == id {
		t.Fatal("same-group seats must have distinct IDs")
	}
	path := "/seats/" + id
	get := func() admin.Seat {
		t.Helper()
		var v admin.Seat
		if err := json.Unmarshal(call("GET", path, nil, 200), &v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	check := func(route string, reasons ...string) {
		t.Helper()
		v := get()
		actual := ""
		if v.EffectiveRoute != nil {
			actual = *v.EffectiveRoute
		}
		if actual != route || !slices.Equal(v.Reasons, reasons) {
			t.Fatalf("want %q %v got %q %v", route, reasons, actual, v.Reasons)
		}
	}
	call("GET", "/seats?memberId="+member, nil, 200)
	call("POST", path+"/assignments", obj{"routeId": c, "exitPolicy": "direct"}, 409)
	propose := func(primary, backup string) string {
		return create(path+"/assignments", obj{"routeId": primary, "backupRouteId": backup, "exitPolicy": "direct"})
	}
	confirm := func(id string, status int) { call("POST", "/proposals/"+id+"/simulate-confirm", nil, status) }
	first := propose(a, b)
	check("", "unassigned")
	confirm(first, 204)
	confirm(first, 204)
	check(a)
	pending := propose(b, a)
	check(a)
	call("DELETE", "/proposals/"+pending, nil, 204)
	confirm(pending, 404)
	second := propose(b, a)
	exec("CREATE TRIGGER abort_demo BEFORE INSERT ON assignments BEGIN SELECT RAISE(ABORT,'simulation'); END")
	confirm(second, 409)
	check(a)
	exec("DROP TRIGGER abort_demo")
	confirm(second, 204)
	check(b)
	confirm(first, 404)

	call("PUT", path+"/pause", obj{}, 400)
	call("PUT", path+"/pause", obj{"paused": true}, 204)
	exec("UPDATE seats SET ip_block_until=?", start.Add(time.Hour).UnixMilli())
	exec("UPDATE usage_periods SET upload_bytes=50,download_bytes=51")
	check("", "paused", "ip_blocked", "exhausted")
	call("PUT", path+"/pause", obj{"paused": false}, 204)
	check("", "ip_blocked", "exhausted")
	q := obj{"expectedBytes": 100, "quotaBytes": 150, "startsAt": start.UnixMilli()}
	call("PUT", path+"/quota", q, 204)
	call("PUT", path+"/quota", q, 409)
	check("", "ip_blocked")
	clock.Store(start.Add(time.Hour).UnixMilli())
	check(b)
	later := expiry.AddDate(0, 1, 0)
	renewal := obj{"expectedExpiresAt": expiry.UnixMilli(), "expiresAt": later.UnixMilli()}
	call("POST", path+"/renewals", renewal, 204)
	call("POST", path+"/renewals", renewal, 409)
	if v := get(); v.Remaining != 49 {
		t.Fatal(v)
	}
	call("GET", path+"/history", nil, 401)
	call("GET", "/seats/missing/history", nil, 404)
	exec(`INSERT INTO policies(assignment,seat_id,route_id,exit_policy,payload,revoked,state) VALUES(?,?,?,'direct','',1,'applied')`, first, id, a)
	exec(`INSERT INTO usage_watermarks VALUES(?,?,1,50,51,?,1)`, first, start.UnixMilli(), clock.Load())
	if v := get(); v.LastSampled != clock.Load() || !v.Review {
		t.Fatal(v)
	}
	clock.Store(start.AddDate(0, 0, 30).UnixMilli())
	if v := get(); v.Remaining != 100 || v.LastSampled != 0 || !v.Review {
		t.Fatal(v)
	}
	call("PUT", path+"/quota", q, 409)
	clock.Store(later.UnixMilli())
	check("", "expired")
	call("POST", path+"/renewals", obj{"expectedExpiresAt": later.UnixMilli(), "expiresAt": later.AddDate(0, 1, 0).UnixMilli()}, 204)
	check(b)
	pending = propose(a, b)
	call("DELETE", fmt.Sprintf("/assignments/%s", second), nil, 204)
	confirm(pending, 404)
	check("", "unassigned")
	opening["groupId"], opening["expiresAt"] = "grp-b", later.AddDate(0, 1, 0).UnixMilli()
	other := create("/seats", opening)
	exec(`UPDATE usage_periods SET carried=4 WHERE seat_id=? AND starts_at=?`, id, clock.Load())
	exec(`INSERT INTO policies(assignment,seat_id,route_id,exit_policy,payload,revoked,state) VALUES(?,?,?,'direct','',1,'applied')`, second, id, b)
	exec(`INSERT INTO usage_watermarks VALUES(?,?,1,0,0,?,0)`, second, start.UnixMilli(), start.Add(2*time.Hour).UnixMilli())
	for _, quota := range []int{120, 130} {
		call("PUT", path+"/quota", obj{"startsAt": clock.Load(), "expectedBytes": get().Quota, "quotaBytes": quota}, 204)
	}
	var history []struct {
		admin.Seat
		Changes []struct{ ChangedAt, PreviousBytes, NewBytes int64 }
	}
	if err := json.Unmarshal(call("GET", "/seats/"+other+"/history", nil, 200), &history); err != nil || len(history) != 1 || history[0].Changes == nil || len(history[0].Changes) != 0 || history[0].Remaining != 100 {
		t.Fatal(history, err)
	}
	if err := json.Unmarshal(call("GET", path+"/history", nil, 200), &history); err != nil || len(history) != 2 {
		t.Fatal(history, err)
	}
	current, old := history[0], history[1]
	if current.Start != clock.Load() || current.LastSampled != 0 || current.Review || current.Carried != 4 || current.Remaining != 126 {
		t.Fatal(current)
	}
	if len(current.Changes) != 2 || current.Changes[0].NewBytes != 120 || current.Changes[1].PreviousBytes != 120 || current.Changes[1].ChangedAt != clock.Load() {
		t.Fatal(current)
	}
	if old.Start != start.UnixMilli() || old.LastSampled != start.Add(2*time.Hour).UnixMilli() || !old.Review || old.Remaining != 49 || len(old.Changes) != 1 || old.Changes[0].NewBytes != 150 {
		t.Fatal(old)
	}
}
