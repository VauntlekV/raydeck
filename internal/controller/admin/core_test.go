package admin_test

import (
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"raydeck/internal/controller/admin"
	"raydeck/internal/controller/nodes"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"strings"
	"testing"
	"time"
)

type releaseTransport func(*http.Request) (*http.Response, error)

func (f releaseTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestCoreReleases(t *testing.T) {
	old := http.DefaultClient
	t.Cleanup(func() { http.DefaultClient = old })
	calls := 0
	http.DefaultClient = &http.Client{Transport: releaseTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.URL.Host != "api.github.com" || r.URL.Query().Get("per_page") != "10" {
			t.Fatal(r.URL)
		}
		if calls > 1 {
			return nil, fmt.Errorf("offline")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`[{"tag_name":"v1.2.3","published_at":"today","prerelease":true}]`))}, nil
	})}
	now := time.Now()
	h := admin.Service{Now: func() time.Time { return now }}.Handler()
	get := func() string {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", "/core/releases", nil))
		if w.Code != 200 {
			t.Fatal(w.Code)
		}
		return w.Body.String()
	}
	first := get()
	if !strings.Contains(first, `"tag":"v1.2.3"`) || get() != first || calls != 1 {
		t.Fatal(first, calls)
	}
	now = now.Add(10 * time.Minute)
	if body := get(); !strings.Contains(body, `"releases":[]`) || strings.Contains(body, `"error":""`) || calls != 2 {
		t.Fatal(body)
	}
}

func TestCoreLifecycle(t *testing.T) {
	db, err := migrations.Open(filepath.Join(t.TempDir(), "core.db"), controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	signal := new(nodes.Signal)
	now := time.Now().Truncate(time.Millisecond)
	clock := func() time.Time { return now }
	owner := admin.Service{DB: db, Now: clock, Notify: signal.Notify}.Handler()
	agent := nodes.Service{DB: db, Now: clock, Signal: signal}.Handler()
	request := func(h http.Handler, node, path, body string) *httptest.ResponseRecorder {
		method := "GET"
		if body != "" {
			method = "POST"
		}
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		if node != "" {
			r.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{{Subject: pkix.Name{CommonName: node}}}}}
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	check := func(h http.Handler, node, path, body string, code int) string {
		t.Helper()
		w := request(h, node, path, body)
		if w.Code != code {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body)
		}
		return w.Body.String()
	}
	hello := protocol.Local()
	hello.Capabilities = append(hello.Capabilities, protocol.Managed, protocol.CoreManager)
	data, _ := json.Marshal(hello)
	for _, node := range []string{"a", "b"} {
		check(agent, node, protocol.Path, string(data), 200)
	}
	const jobs = "/nodes/a/core/jobs"
	const action = `{"action":"restart_xray"}`
	check(agent, "", protocol.CoreJobsPath, "", 403)
	check(agent, "a", protocol.CoreStatusPath, `{"reportedAt":1}`, 204)
	check(owner, "", jobs, `{"action":"upgrade_xray","version":"../evil"}`, 400)
	check(owner, "", jobs, `{"action":"fetch_logs","service":"sshd"}`, 400)
	check(owner, "", jobs, `{"action":"fetch_logs","lines":0}`, 400)
	check(owner, "", jobs, `{"action":"inspect","version":"latest"}`, 400)
	ch := make(chan int, 2)
	for range 2 {
		go func() { ch <- request(owner, "", jobs, action).Code }()
	}
	if a, b := <-ch, <-ch; a+b != 610 || a == b {
		t.Fatal(a, b)
	}
	var job protocol.CoreJob
	if json.Unmarshal([]byte(check(agent, "a", protocol.CoreJobsPath, "", 200)), &job) != nil || job.ID == "" || job.Action != "restart_xray" {
		t.Fatal(job)
	}
	if strings.TrimSpace(check(agent, "a", protocol.CoreJobsPath, "", 200)) != "{}" {
		t.Fatal("duplicate job")
	}
	check(owner, "", jobs, `{"action":"update_geodata"}`, 409)
	out := fmt.Sprintf(`{"id":%q,"success":true,"message":"ok","status":{"reportedAt":2,"xrayVersion":"26.12.22"}}`, job.ID)
	check(agent, "b", protocol.CoreJobsPath, out, 409)
	for range 2 {
		check(agent, "a", protocol.CoreJobsPath, out, 204)
	}
	for _, path := range []string{jobs, "/core/jobs/" + job.ID, "/core/nodes"} {
		body := check(owner, "", path, "", 200)
		if !strings.Contains(body, `"state":"succeeded"`) || !strings.Contains(body, `"message":"ok"`) {
			t.Fatal(body)
		}
		if path == "/core/nodes" && (!strings.Contains(body, `"coreCapable":true`) || !strings.Contains(body, "26.12.22")) {
			t.Fatal(body)
		}
	}
	var count int
	if err = db.QueryRow("SELECT count(*) FROM audit_events WHERE action='core'").Scan(&count); err != nil || count != 3 {
		t.Fatal(count, err)
	}
	running := func(id, node, action string, age time.Duration) {
		t.Helper()
		_, err := db.Exec(`INSERT INTO node_core_jobs(id,node_id,action,state,created_at,updated_at) VALUES(?,?,?,'running',?,?)`,
			id, node, action, now.Add(-time.Hour).UnixMilli(), now.Add(-age).UnixMilli())
		if err != nil {
			t.Fatal(err)
		}
	}
	expired := func(id string) {
		t.Helper()
		var state, message string
		var updated int64
		if err := db.QueryRow("SELECT state,error,updated_at FROM node_core_jobs WHERE id=?", id).Scan(&state, &message, &updated); err != nil ||
			state != "failed" || message != "任务执行超时，未收到节点回执" || updated != now.UnixMilli() {
			t.Fatal(id, state, message, updated, err)
		}
	}
	remove := func(want int) {
		t.Helper()
		w := httptest.NewRecorder()
		owner.ServeHTTP(w, httptest.NewRequest("DELETE", "/nodes/b", nil))
		if w.Code != want {
			t.Fatal(w.Code, w.Body)
		}
	}
	running("late", "a", "inspect", 4*time.Minute)
	running("busy", "a", "upgrade_xray", 14*time.Minute)
	running("other", "b", "fetch_logs", 4*time.Minute)
	check(agent, "a", protocol.CoreJobsPath, `{"id":"late","success":true}`, 409)
	expired("late")
	check(owner, "", jobs, action, 409)
	running("config", "a", "fetch_config", 4*time.Minute)
	if body := check(owner, "", jobs, "", 200); !strings.Contains(body, `"state":"running"`) || !strings.Contains(body, "任务执行超时，未收到节点回执") {
		t.Fatal(body)
	}
	expired("config")
	var state string
	if err := db.QueryRow("SELECT state FROM node_core_jobs WHERE id='other'").Scan(&state); err != nil || state != "running" {
		t.Fatal(state, err)
	}
	check(owner, "", "/core/nodes", "", 200)
	expired("other")
	running("remove", "b", "update_geodata", 14*time.Minute)
	remove(409)
	now = now.Add(2 * time.Minute)
	remove(204)
	check(owner, "", jobs, action, 201)
	expired("busy")
	check(agent, "a", protocol.Path, string(data), 200)
	if err := json.Unmarshal([]byte(check(agent, "a", protocol.CoreJobsPath, "", 200)), &job); err != nil || job.Action != "restart_xray" {
		t.Fatal(job, err)
	}
	now = now.Add(16 * time.Minute)
	check(agent, "a", protocol.Path, string(data), 200)
	if body := check(agent, "a", protocol.CoreJobsPath, "", 200); strings.TrimSpace(body) != "{}" {
		t.Fatal("replayed expired job", body)
	}
	expired(job.ID)
	hello.Capabilities = []string{protocol.Managed}
	data, _ = json.Marshal(hello)
	check(agent, "a", protocol.Path, string(data), 200)
	if !strings.Contains(check(owner, "", jobs, action, 409), "core_unsupported") {
		t.Fatal("unsupported")
	}
	check(agent, "a", protocol.CoreJobsPath, "", 403)
}
