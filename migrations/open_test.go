package migrations_test

import (
	"fmt"
	"path/filepath"
	"testing"
	"testing/fstest"

	"raydeck/migrations"
	"raydeck/migrations/agent"
	"raydeck/migrations/controller"
)

func TestAgentRoutingStrategy(t *testing.T) {
	db, err := migrations.Open(":memory:", agent.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec("INSERT INTO managed_routing(id,prev_domain_strategy) VALUES(1,'AsIs')"); err != nil {
		t.Fatal(err)
	}
}

func TestForeignKeyFailureRollsBackBatch(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rollback.db")
	files := fstest.MapFS{"001.sql": {Data: []byte("CREATE TABLE parent(id INTEGER PRIMARY KEY); INSERT INTO parent VALUES(1)")}}
	db, err := migrations.Open(path, files)
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	files["002.sql"] = &fstest.MapFile{Data: []byte("DELETE FROM parent; CREATE TABLE child(id INTEGER REFERENCES parent)")}
	files["003.sql"] = &fstest.MapFile{Data: []byte("INSERT INTO child VALUES(1)")}
	if db, err = migrations.Open(path, files); err == nil {
		db.Close()
		t.Fatal("orphan accepted")
	} else if err.Error() != "foreign key violation after migration" {
		t.Fatal(err)
	}
	delete(files, "002.sql")
	delete(files, "003.sql")
	db, err = migrations.Open(path, files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var ok bool
	if err = db.QueryRow("SELECT user_version=1 AND EXISTS(SELECT 1 FROM parent WHERE id=1) AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='child') FROM pragma_user_version").Scan(&ok); err != nil || !ok {
		t.Fatal(ok, err)
	}
}

func TestUpgradeSeatLedgerV28(t *testing.T) {
	path := filepath.Join(t.TempDir(), "controller.db")
	old := fstest.MapFS{}
	for i := 1; i <= 28; i++ {
		name := fmt.Sprintf("%03d.sql", i)
		data, err := controller.Files.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		old[name] = &fstest.MapFile{Data: data}
	}
	db, err := migrations.Open(path, old)
	if err != nil {
		t.Fatal(err)
	}
	exec := func(q string) {
		t.Helper()
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,4,1);
 INSERT INTO members VALUES('m','member'); INSERT INTO routes VALUES('r','g','n','in');
 INSERT INTO seats VALUES('s','m','g',100,2,0,123),('ret',NULL,'g',50,NULL,1,NULL);
 INSERT INTO retired_seats VALUES('ret','m',2);
 INSERT INTO seat_meta VALUES('s',11);
 INSERT INTO terms VALUES('s',10,50);
 INSERT INTO usage_periods VALUES('s',10,10,40,90,5,6,7);
 INSERT INTO quota_changes VALUES(1,'s',10,12,100,90);
 INSERT INTO assignments VALUES('a','s','g','r',NULL,'direct',11,NULL);
 INSERT INTO pending_assignments VALUES('p','s','g','r',NULL,'direct',12);
 INSERT INTO policies(assignment,seat_id,route_id,exit_policy,payload) VALUES('a','s','r','direct','{}');
 INSERT INTO usage_watermarks VALUES('a',10,1,5,6,11,1),('a',40,1,2,3,41,1);
 INSERT INTO usage_anomalies VALUES('a',40,2,1,3,42);
 INSERT INTO legacy_clients VALUES('l','n','account','in','','',1,100,50,5,6,2,0,'','s','r',11,5,6);`)
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = migrations.Open(path, controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	check := func(q string) {
		t.Helper()
		var ok bool
		if err := db.QueryRow(q).Scan(&ok); err != nil || !ok {
			t.Fatal(q, err)
		}
	}
	check(`SELECT user_version=33 AND foreign_keys=1 AND NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check) FROM pragma_user_version,pragma_foreign_keys`)
	check(`SELECT review=0 FROM usage_watermarks WHERE assignment='a' AND period=10`)
	check(`SELECT review=1 FROM usage_watermarks WHERE assignment='a' AND period=40`)
	check(`SELECT s.ip_block_until=123 AND s.quota_bytes=100 AND s.ip_limit=2 AND t.expires_at=50 AND m.reset_day=11
 AND u.carried=7 AND u.upload_bytes=5 AND u.download_bytes=6 AND u.quota_bytes=90 AND q.previous_bytes=100
 FROM active_seats s JOIN terms t ON t.seat_id=s.id JOIN seat_meta m USING(seat_id)
 JOIN usage_periods u USING(seat_id,opened_at) JOIN quota_changes q USING(seat_id,starts_at)
 JOIN assignments a USING(seat_id) JOIN pending_assignments p USING(seat_id) JOIN policies USING(seat_id)
 JOIN legacy_clients l ON l.seat=s.id WHERE s.id='s'`)
	check(`SELECT member_id IS NULL FROM seats JOIN retired_seats ON seat=id WHERE id='ret'`)
	check(`SELECT count(*)=7 FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('seats','terms')`)
	exec(`UPDATE seats SET quota_bytes=0,manual_pause=1 WHERE id='s'; UPDATE usage_periods SET quota_bytes=0; UPDATE terms SET expires_at=0`)
	reject := func(q string) {
		t.Helper()
		if _, err := db.Exec(q); err == nil {
			t.Fatal("accepted", q)
		}
	}
	reject(`INSERT INTO terms VALUES('s',60,0)`)
	reject(`UPDATE seats SET group_id='other' WHERE id='s'`)
	exec(`INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('second','m','other',0);
 UPDATE seats SET group_id='g' WHERE id='second'`)
	check(`SELECT count(*)=2 FROM active_seats WHERE member_id='m' AND group_id='g'`)
	check(`SELECT EXISTS(SELECT 1 FROM audit_events WHERE action='pause' AND target='s' AND result='paused')
 AND EXISTS(SELECT 1 FROM audit_events WHERE action='seat' AND target='second' AND result='moved')
 AND NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)`)
	reject(`UPDATE seats SET member_id='missing' WHERE id='second'`)
	reject(`UPDATE seats SET quota_bytes=-1`)
	reject(`UPDATE usage_periods SET quota_bytes=-1`)
	exec(`UPDATE terms SET expires_at=60; INSERT INTO terms VALUES('s',60,0)`)
	reject(`UPDATE terms SET expires_at=0 WHERE opened_at=10`)
	reject(`UPDATE terms SET expires_at=59 WHERE opened_at=10`)
	check(`SELECT count(*)=4 FROM audit_events WHERE action='term' AND target='s'`)
}
