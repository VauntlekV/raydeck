package tests

import (
	"database/sql"
	"encoding/json"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"raydeck/internal/controller/admin"
	"raydeck/internal/controller/nodes"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/agent"
	"raydeck/migrations/controller"
	"strings"
	"testing"
	"time"
)

func TestRegistration(t *testing.T) {
	dir := t.TempDir()
	pki := filepath.Join(dir, "pki")
	if out, err := exec.Command("sh", "certs.sh", pki).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	open := func(name string, files fs.FS) *sql.DB {
		db, err := migrations.Open(filepath.Join(dir, name), files)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Close() })
		return db
	}
	now := time.Now().Truncate(time.Millisecond)
	s := nodes.Service{DB: open("controller.db", controller.Files), Now: func() time.Time { return now }}
	start := func() *httptest.Server {
		mux := http.NewServeMux()
		mux.HandleFunc("POST "+protocol.Path, s.Register)
		srv := httptest.NewUnstartedServer(mux)
		cfg, err := protocol.TLS(pki, "controller")
		if err != nil {
			t.Fatal(err)
		}
		srv.TLS = cfg
		srv.StartTLS()
		t.Cleanup(srv.Close)
		return srv
	}
	srv := start()
	cfg, err := protocol.TLS(pki, "agent")
	if err != nil {
		t.Fatal(err)
	}
	noCert := cfg.Clone()
	noCert.Certificates = nil
	adb := open("agent.db", agent.Files)
	h := protocol.Local()
	testNode(t, srv.URL, noCert).exchange(protocol.Path, h, nil, 0)
	c := testNode(t, srv.URL, cfg)
	check := func(status string) {
		t.Helper()
		w := httptest.NewRecorder()
		s.List(w, httptest.NewRequest("GET", "/api/nodes", nil))
		var rows []nodes.Node
		if err := json.Unmarshal(w.Body.Bytes(), &rows); err != nil || len(rows) != 1 || rows[0].ID != "demo-01" || rows[0].Status != status {
			t.Fatalf("want %s, got %s", status, w.Body)
		}
	}
	send := func() {
		t.Helper()
		reply := c.hello(h)
		if _, err := adb.Exec("INSERT OR REPLACE INTO registration(id,negotiated_minor,last_ack) VALUES(?,?,?)", "demo-01", reply.Minor, now.UnixMilli()); err != nil {
			t.Fatal(err)
		}
		check("online")
	}
	panel := admin.Service{DB: s.DB, Now: s.Now}.Handler()
	register := func(method, path string, want int) {
		body := ""
		if method == "POST" {
			body = `{"id":"demo-01"}`
		}
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		panel.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s got %d", method, path, w.Code)
		}
	}
	register("POST", "/nodes", 201)
	check("waiting")
	register("DELETE", "/nodes/demo-01", 404)
	register("POST", "/nodes", 409)
	register("DELETE", "/nodes/demo-01/registration", 204)
	register("POST", "/nodes", 201)
	h.Minor++
	send()
	register("DELETE", "/nodes/demo-01/registration", 404)
	send()
	if _, err := s.DB.Exec("INSERT INTO releases VALUES('demo-01',1,'','pending')"); err != nil {
		t.Fatal(err)
	}
	register("DELETE", "/nodes/demo-01", 409)
	check("online")
	if _, err := s.DB.Exec("UPDATE releases SET state='applied'"); err != nil {
		t.Fatal(err)
	}
	register("DELETE", "/nodes/demo-01", 204)
	c.exchange(protocol.Path, h, nil, 403)
	register("DELETE", "/nodes/demo-01", 404)
	register("POST", "/nodes", 201)
	send()
	srv.Close()
	c.exchange(protocol.Path, h, nil, 0)
	s.DB.Close()
	s.DB = open("controller.db", controller.Files)
	now = now.Add(protocol.Timeout)
	check("offline")
	c.url = start().URL
	send()
	h.Major++
	var conflict protocol.Hello
	c.exchange(protocol.Path, h, &conflict, 409)
	if conflict.Major != protocol.Major {
		t.Fatalf("conflict: %+v", conflict)
	}
	check("incompatible")
	h = protocol.Local()
	send()
	var count, minor int
	if err := adb.QueryRow("SELECT count(*),max(negotiated_minor) FROM registration").Scan(&count, &minor); err != nil || count != 1 || minor != protocol.Minor {
		t.Fatalf("registration %d %d %v", count, minor, err)
	}
}
