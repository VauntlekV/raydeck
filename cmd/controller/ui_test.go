package main

import (
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"raydeck/frontend"
	"raydeck/internal/controller/admin"
	"raydeck/internal/controller/enroll"
	"raydeck/internal/controller/nodes"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"testing"
	"time"
)

func TestBrowserM2(t *testing.T) {
	if os.Getenv("RAYDECK_BROWSER_TEST") != "1" {
		t.Skip("run make check-ui")
	}
	db, err := migrations.Open(filepath.Join(t.TempDir(), "test.db"), controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec("INSERT INTO nodes(id,major,minor,last_seen) VALUES ('demo',1,0,?),('remove-me',1,3,1)", time.Now().UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec("INSERT INTO routes VALUES('detach','g','remove-me','test-in')"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec("INSERT INTO nodes(id,major,minor,last_seen,agent_version) VALUES('managed',1,4,?,'v0.3.0'); INSERT INTO managed_nodes VALUES('managed',1); INSERT INTO telemetry_publishers VALUES('managed'); INSERT INTO agent_update_publishers VALUES('managed')", time.Now().UnixMilli()); err != nil {
		t.Fatal(err)
	}
	ui, err := frontend.Handler()
	if err != nil {
		t.Fatal(err)
	}
	authority, err := enroll.Open(db, "https://127.0.0.1:18444", filepath.Join(t.TempDir(), "ca"))
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(consoleHandler(ui, nodes.Service{DB: db, Now: time.Now}, admin.Service{DB: db, Now: time.Now, Invite: authority.Invite}.Handler(), "fixture", newUpdateChecker(t.TempDir()+"/missing.sock")))
	defer srv.Close()
	out, err := exec.Command("node", "../../frontend/check.cjs", srv.URL).CombinedOutput()
	t.Log(string(out))
	if err != nil {
		t.Fatal(err)
	}
}
