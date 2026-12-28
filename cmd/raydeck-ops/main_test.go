package main

import (
	"database/sql"
	"encoding/json"
	"io/fs"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"raydeck/internal/controller/admin"
	"raydeck/migrations"
	"raydeck/migrations/agent"
	"raydeck/migrations/controller"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func exec(t *testing.T, db *sql.DB, q string) { t.Helper(); _, err := db.Exec(q); must(t, err) }
func TestRecovery(t *testing.T) {
	for role, files := range map[string]fs.FS{"agent": agent.Files, "controller": controller.Files} {
		t.Run(role, func(t *testing.T) {
			dir := t.TempDir()
			src := filepath.Join(dir, "live.db")
			backup := filepath.Join(dir, "backup")
			restored := filepath.Join(dir, "restore")
			db, err := migrations.Open(src, files)
			must(t, err)
			defer db.Close()
			exec(t, db, "PRAGMA journal_mode=WAL")
			if role == "controller" {
				exec(t, db, `INSERT INTO members VALUES('a','demo');INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('s','a','g',100);INSERT INTO terms VALUES('s',1,999);INSERT INTO usage_periods VALUES('s',1,1,100,100,3,4,0)`)
			} else {
				exec(t, db, `INSERT INTO grants VALUES('a',1,1,999,100,0,0,0,0,0);INSERT INTO totals(assignment,period,upload,download,sampled,seq,review) VALUES('a',1,3,4,2,1,0)`)
			}
			must(t, run([]string{"backup", role, src, backup}))
			if role == "controller" {
				exec(t, db, "UPDATE usage_periods SET upload_bytes=77")
			} else {
				exec(t, db, "UPDATE totals SET upload=77")
			}
			restore := []string{"restore", role, backup, restored}
			must(t, run(restore))
			if run(restore) == nil {
				t.Fatal("overwrote a restored database")
			}
			b, err := os.ReadFile(filepath.Join(restored, "manifest.json"))
			must(t, err)
			var m manifest
			must(t, json.Unmarshal(b, &m))
			if m.Upload != 3 || m.Download != 4 {
				t.Fatal(m)
			}
			must(t, os.WriteFile(filepath.Join(backup, role+".db"), []byte("corrupt"), 0600))
			restore[3] = filepath.Join(dir, "bad")
			if run(restore) == nil {
				t.Fatal("accepted damaged backup")
			}
			if _, err = os.Stat(restore[3]); !os.IsNotExist(err) {
				t.Fatal("partial restore left behind")
			}
		})
	}
}
func TestAgentHistoricalRecovery(t *testing.T) {
	names, err := fs.Glob(agent.Files, "*.sql")
	must(t, err)
	files := fstest.MapFS{}
	for i, name := range names[:len(names)-1] {
		data, err := agent.Files.ReadFile(name)
		must(t, err)
		files[name] = &fstest.MapFile{Data: data}
		version := i + 1
		if version < 5 {
			continue
		}
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "live.db")
			db, err := migrations.Open(path, files)
			must(t, err)
			exec(t, db, "INSERT INTO grants VALUES('a',1,1,999,100,0,0,0,0,0)")
			must(t, db.Close())
			backup, restore := filepath.Join(dir, "backup"), filepath.Join(dir, "restore")
			must(t, run([]string{"backup", "agent", path, backup}))
			must(t, run([]string{"restore", "agent", backup, restore}))
			db, err = standalone(filepath.Join(restore, "agent.db"))
			must(t, err)
			defer db.Close()
			var schema, quota int
			must(t, db.QueryRow("SELECT user_version, quota FROM pragma_user_version, grants WHERE assignment='a'").Scan(&schema, &quota))
			if schema != version || quota != 100 {
				t.Fatalf("restored schema=%d quota=%d", schema, quota)
			}
		})
	}
}

func TestUpgradeRollback(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "old.db")
	v11 := fstest.MapFS{}
	names, err := fs.Glob(controller.Files, "*.sql")
	must(t, err)
	for _, name := range names[:11] {
		b, e := controller.Files.ReadFile(name)
		must(t, e)
		v11[name] = &fstest.MapFile{Data: b}
	}
	old, err := migrations.Open(path, v11)
	must(t, err)
	exec(t, old, "INSERT INTO members VALUES('before','old')")
	must(t, old.Close())
	backup, restore := filepath.Join(dir, "backup"), filepath.Join(dir, "restore")
	must(t, run([]string{"backup", "controller", path, backup}))
	upgraded, err := migrations.Open(path, controller.Files)
	must(t, err)
	exec(t, upgraded, "INSERT INTO members VALUES('after','new')")
	must(t, upgraded.Close())
	must(t, run([]string{"restore", "controller", backup, restore}))
	old, err = migrations.Open(filepath.Join(restore, "controller.db"), v11)
	must(t, err)
	defer old.Close()
	var accounts string
	must(t, old.QueryRow("SELECT group_concat(id) FROM members").Scan(&accounts))
	if accounts != "before" {
		t.Fatal(accounts)
	}
}
func TestStageValidation(t *testing.T) {
	dir := t.TempDir()
	target, source := filepath.Join(dir, "controller.db"), filepath.Join(dir, "source.db")
	db, err := migrations.Open(target, controller.Files)
	must(t, err)
	defer db.Close()
	exec(t, db, `INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,3,0);
 INSERT INTO members VALUES('m','owner');
 INSERT INTO routes VALUES('r','g','n','in')`)
	old, err := sql.Open("sqlite", source)
	must(t, err)
	exec(t, old, `CREATE TABLE inbounds(tag,settings);
 INSERT INTO inbounds VALUES('in','{"clients":[{"email":"a","enable":true,"totalGB":100,"expiryTime":9000}]}');
 CREATE TABLE client_traffics(email,enable,total,expiry_time,up,down);
 INSERT INTO client_traffics VALUES('a',1,100,9000,0,0)`)
	must(t, old.Close())
	must(t, stage(target, "n", source))
	var id string
	must(t, db.QueryRow("SELECT id FROM legacy_clients WHERE issue=''").Scan(&id))
	for _, version := range []string{"24", "25", "26", "27", "28", "29", "30", "31", "32", "33"} {
		exec(t, db, "PRAGMA user_version="+version)
		must(t, validate(db, &manifest{Role: "controller"}))
		must(t, stage(target, "n", source))
	}
	must(t, db.QueryRow("SELECT id FROM legacy_clients WHERE issue=''").Scan(&id))
	for _, version := range []string{"11", "34"} {
		exec(t, db, "PRAGMA user_version="+version)
		if stage(target, "n", source) == nil {
			t.Fatal("accepted unsupported version", version)
		}
		var current string
		must(t, db.QueryRow("SELECT id FROM legacy_clients").Scan(&current))
		if current != id {
			t.Fatal("replaced staged candidate on version mismatch")
		}
	}
	exec(t, db, "PRAGMA user_version=12")
	h := admin.Service{DB: db, Now: func() time.Time { return time.UnixMilli(5000) }}.Handler()
	for _, field := range []string{"total", "expiry_time", "up", "down"} {
		old, err := sql.Open("sqlite", source)
		must(t, err)
		exec(t, old, "UPDATE client_traffics SET total=100,expiry_time=9000,up=0,down=0; UPDATE client_traffics SET "+field+"=NULL")
		must(t, old.Close())
		must(t, stage(target, "n", source))
		must(t, db.QueryRow("SELECT id FROM legacy_clients WHERE issue='missing_traffic' AND quota=100 AND expires=9000").Scan(&id))
		r := httptest.NewRequest("POST", "/imports/"+id+"/confirm", strings.NewReader(`{"memberId":"m","routeId":"r","openedAt":1000,"quotaBytes":100,"expiresAt":9000,"externalLinks":0}`))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 409 {
			t.Fatalf("NULL %s: got %d", field, w.Code)
		}
	}
}

func TestStageAndConfirm(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "controller.db")
	db, err := migrations.Open(target, controller.Files)
	must(t, err)
	defer db.Close()
	exec(t, db, `INSERT INTO members VALUES('m','owner');INSERT INTO members VALUES('m2','other')`)
	for i, node := range []string{"node-a", "node-b", "node-c", "node-d"} {
		group := node
		if i < 2 {
			group = "grp-a"
		}
		_, err = db.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES(?,1,3,0)`, node)
		must(t, err)
		_, err = db.Exec(`INSERT INTO routes VALUES(?,?,?,'in')`, node, group, node)
		must(t, err)
		src := filepath.Join(dir, node+".db")
		old, err := sql.Open("sqlite", src)
		must(t, err)
		exec(t, old, `CREATE TABLE inbounds(id,tag,settings);INSERT INTO inbounds VALUES(1,'in','{"clients":[{"email":"a","id":"demo-key","subId":"demo-sub","enable":true,"limitIp":2}]}');CREATE TABLE client_traffics(email,enable,total,expiry_time,up,down);INSERT INTO client_traffics VALUES('a',1,100,9000,10,25)`)
		if i%2 == 1 {
			exec(t, old, `CREATE TABLE clients(id,email,uuid,sub_id,limit_ip,enable);INSERT INTO clients VALUES(1,'a','demo-key','demo-sub',2,1);CREATE TABLE client_inbounds(client_id,inbound_id);INSERT INTO client_inbounds VALUES(1,1);CREATE TABLE client_external_links(client_id,value);INSERT INTO client_external_links VALUES(1,'hidden-link')`)
		}
		must(t, old.Close())
		before, err := digest(src)
		must(t, err)
		must(t, os.Chmod(src, 0400))
		must(t, run([]string{"stage", target, node, src}))
		after, err := digest(src)
		must(t, err)
		if before != after {
			t.Fatal("source modified")
		}
	}
	h := admin.Service{DB: db, Now: func() time.Time { return time.UnixMilli(5000) }}.Handler()
	call := func(method, path, body string, status int) string {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatal(w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	list := call("GET", "/imports", "", 200)
	if strings.Contains(list, "hidden-link") || strings.Count(list, `"externalLinks":1`) != 2 || strings.Contains(list, "demo-key") || strings.Contains(list, "demo-sub") || strings.Count(list, `"sameCredential":true`) != 4 {
		t.Fatal("conflicts or redaction")
	}
	confirm := func(node, member, route string, status int) {
		var id string
		must(t, db.QueryRow("SELECT id FROM legacy_clients WHERE source=?", node).Scan(&id))
		call("POST", "/imports/"+id+"/confirm", `{"memberId":"`+member+`","routeId":"`+route+`","openedAt":1000,"quotaBytes":100,"expiresAt":9000}`, status)
	}
	confirm("node-b", "m", "node-b", 409)
	confirm("node-a", "m", "node-b", 409)
	confirm("node-a", "m", "node-a", 201)
	must(t, run([]string{"stage", target, "node-a", filepath.Join(dir, "node-a.db")}))
	confirm("node-a", "m", "node-a", 409)
	changed := filepath.Join(dir, "changed.db")
	b, err := os.ReadFile(filepath.Join(dir, "node-a.db"))
	must(t, err)
	must(t, os.WriteFile(changed, b, 0600))
	old, err := sql.Open("sqlite", changed)
	must(t, err)
	exec(t, old, "UPDATE client_traffics SET up=55")
	must(t, old.Close())
	must(t, run([]string{"stage", target, "node-a", changed}))
	if !strings.Contains(call("GET", "/imports", "", 200), `"issue":"counter_changed"`) {
		t.Fatal("missing drift warning")
	}
	confirm("node-b", "m2", "node-b", 409)
	confirm("node-c", "m2", "node-c", 409)
	var items []admin.Seat
	must(t, json.Unmarshal([]byte(call("GET", "/seats", "", 200)), &items))
	if len(items) != 1 || !items[0].Paused || items[0].Remaining != 65 || items[0].Current != nil || items[0].Pending != nil {
		t.Fatal(items)
	}
	call("POST", "/seats/"+items[0].ID+"/assignments", `{"routeId":"node-b","exitPolicy":"direct"}`, 409)
}
