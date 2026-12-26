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
	owner := admin.Service{DB: db, Now: time.Now, Notify: signal.Notify}.Handler()
	agent := nodes.Service{DB: db, Now: time.Now, Signal: signal}.Handler()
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
	hello.Capabilities = []string{protocol.Managed}
	data, _ = json.Marshal(hello)
	check(agent, "a", protocol.Path, string(data), 200)
	if !strings.Contains(check(owner, "", jobs, action, 409), "core_unsupported") {
		t.Fatal("unsupported")
	}
	check(agent, "a", protocol.CoreJobsPath, "", 403)
}
