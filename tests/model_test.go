package tests

import (
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"raydeck/internal/controller/seats"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"testing"
	"testing/fstest"
	"time"
)

func TestRegionUpgrade(t *testing.T) {
	path := filepath.Join(t.TempDir(), "controller.db")
	files := fstest.MapFS{}
	for i := 1; i <= 21; i++ {
		name := fmt.Sprintf("%03d.sql", i)
		data, err := controller.Files.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		files[name] = &fstest.MapFile{Data: data}
	}
	db, err := migrations.Open(path, files)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('a',1,4,0),('b',1,4,0),('c',1,4,0),('d',1,4,0);
 INSERT INTO managed_exits(id,node_id,name,tag,protocol,listen_port,allow_only_deployed_edges) VALUES('old','b','old','old','socks',1080,1),('open','b','open','open','socks',1081,0);
 INSERT INTO node_meta VALUES('a','HK','both'),('b','  ','exit'),('c',char(9,12288,160,8195,8239),'edge'),('d',' 日本 ','edge')`)
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	db, err = migrations.Open(path, controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int
	if err := db.QueryRow("SELECT count(*) FROM managed_exits WHERE ((id='old' AND whitelist_enabled=1 AND whitelist_mode='deployed_edges') OR (id='open' AND whitelist_enabled=0 AND whitelist_mode='all_edges')) AND whitelist_extra_ips_json='[]' AND listen_ip='' AND outbound_ipv4='' AND outbound_ipv6=''").Scan(&n); err != nil || n != 2 {
		t.Fatal(n, err)
	}
	if err := db.QueryRow("SELECT count(*) FROM node_meta WHERE default_outbound='direct' AND region_manual=(node_id IN ('a','d'))").Scan(&n); err != nil || n != 4 {
		t.Fatal(n, err)
	}
}

func TestUpgradeAndSeatModel(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "controller.db")
	v1, err := controller.Files.ReadFile("001.sql")
	if err != nil {
		t.Fatal(err)
	}
	open := func(files fs.FS) *sql.DB {
		db, err := migrations.Open(path, files)
		if err != nil {
			t.Fatal(err)
		}
		return db
	}
	db := open(fstest.MapFS{"001.sql": {Data: v1}})
	run := func(q string) {
		t.Helper()
		if _, e := db.Exec(q); e != nil {
			t.Fatal(q, e)
		}
	}
	reject := func(q string) {
		t.Helper()
		if _, e := db.Exec(q); e == nil {
			t.Fatalf("accepted %s", q)
		}
	}
	count := func(q string, want int) {
		t.Helper()
		var got int
		if e := db.QueryRow(q).Scan(&got); e != nil || got != want {
			t.Fatalf("%s: want %d got %d (%v)", q, want, got, e)
		}
	}
	run("INSERT INTO nodes(id,major,minor,last_seen) VALUES('old',1,0,123)")
	db.Close()
	db = open(controller.Files)
	defer db.Close()
	db.SetMaxIdleConns(0)
	count("PRAGMA user_version", 32)
	count("SELECT last_seen FROM nodes WHERE id='old'", 123)
	count("PRAGMA foreign_keys", 1)
	run("INSERT INTO members VALUES('m','A'),('m2','A')")
	run("INSERT INTO nodes(id,major,minor,last_seen) VALUES('other',1,0,456)")
	run("INSERT INTO routes VALUES('r1','grp-a','old','main'),('r2','grp-a','other','main'),('r3','grp-b','other','second')")
	run("INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('v','m','grp-a',100),('a','m','grp-b',200)")
	reject("INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('v2','m','grp-a',100)")
	reject("INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('x','unknown','grp-a',100)")
	run("INSERT INTO assignments VALUES('one','v','grp-a','r1','r2','direct',1,NULL)")
	reject("INSERT INTO assignments VALUES('two','v','grp-a','r2',NULL,'direct',2,NULL)")
	reject("INSERT INTO assignments VALUES('bad','a','grp-b','r1',NULL,'direct',2,NULL)")
	reject("INSERT INTO assignments VALUES('bad','a','grp-b','r3','r3','direct',2,NULL)")
	count("SELECT count(*) FROM current_assignments WHERE route_id='r2'", 0)
	run("UPDATE assignments SET ended_at=2 WHERE id='one'; INSERT INTO assignments VALUES('two','v','grp-a','r2',NULL,'direct',2,NULL)")
	count("SELECT count(*) FROM current_assignments WHERE route_id='r2'", 1)
	count("SELECT count(*) FROM assignments WHERE seat_id='v'", 2)

	apply := func(id string, now time.Time, prev *time.Time, end time.Time) error {
		tx, err := db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if err = seats.Extend(ctx, tx, id, now, prev, end); err != nil {
			return err
		}
		return tx.Commit()
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	start := time.Date(2026, 1, 31, 6, 0, 0, 0, time.UTC)
	expiry := start.AddDate(0, 0, 5)
	next := expiry.AddDate(0, 2, 0)
	must(apply("v", start, nil, expiry))
	must(apply("a", start, nil, expiry))
	run("UPDATE usage_periods SET upload_bytes=15, download_bytes=27 WHERE seat_id='v'")
	run("UPDATE seats SET manual_pause=1,ip_block_until=9999999999999 WHERE id='v'")
	must(apply("v", start.Add(time.Hour), &expiry, next))
	if !errors.Is(apply("v", start.Add(time.Hour), &expiry, next), seats.ErrStale) {
		t.Fatal("stale renewal accepted")
	}
	count("SELECT upload_bytes+download_bytes FROM usage_periods WHERE seat_id='v'", 42)
	count("SELECT count(*) FROM terms WHERE seat_id='a' AND expires_at=(SELECT expires_at FROM terms WHERE seat_id='v')", 0)
	tx, err := db.Begin()
	must(err)
	for range 2 {
		must(seats.EnsurePeriod(ctx, tx, "v", start.AddDate(0, 0, 30)))
	}
	must(tx.Commit())
	count("SELECT count(*) FROM usage_periods WHERE seat_id='v'", 2)
	count("SELECT count(*) FROM seats WHERE id='v' AND ip_block_until IS NOT NULL", 1)
	must(apply("v", next, &next, next.AddDate(0, 1, 0)))
	count("SELECT count(*) FROM terms WHERE seat_id='v'", 2)
	count("SELECT quota_bytes-upload_bytes-download_bytes FROM usage_periods WHERE seat_id='v' ORDER BY starts_at DESC LIMIT 1", 100)
	count("SELECT sum(upload_bytes+download_bytes) FROM usage_periods WHERE seat_id='v'", 42)
	count("SELECT manual_pause FROM seats WHERE id='v' AND ip_block_until IS NULL", 1)
	count("SELECT count(*) FROM usage_periods WHERE seat_id='a' AND quota_bytes=200", 1)
	reject("INSERT INTO terms SELECT seat_id,opened_at+1,expires_at FROM terms WHERE seat_id='v'")
	count("SELECT count(*) FROM pragma_foreign_key_check", 0)
}
