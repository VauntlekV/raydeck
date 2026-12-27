package usage

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
)

func TestReviewOnlyForRejectedSnapshots(t *testing.T) {
	db, err := migrations.Open(filepath.Join(t.TempDir(), "controller.db"), controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	_, err = tx.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,4,1);
 INSERT INTO members VALUES('m','member');
 INSERT INTO routes VALUES('r','g','n','in');
 INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('s','m','g',100);
 INSERT INTO terms VALUES('s',1000,0);
 INSERT INTO policies(assignment,seat_id,route_id,exit_policy,payload) VALUES('a','s','r','direct','{}')`)
	if err != nil {
		t.Fatal(err)
	}
	record := func(seq, up, sampled int64, review bool) {
		t.Helper()
		u := protocol.Usage{Assignment: "a", Period: 1000, Sampled: sampled, Sequence: seq, Upload: up, Review: review}
		if err := Record(context.Background(), tx, "n", u, time.UnixMilli(2000)); err != nil {
			t.Fatal(err)
		}
	}
	check := func(seq, up, sampled, anomalies int64, review bool) {
		t.Helper()
		var ok bool
		err := tx.QueryRow(`SELECT seq=? AND upload=? AND sampled=? AND review=?
 AND (SELECT count(*) FROM usage_anomalies)=? FROM usage_watermarks`, seq, up, sampled, review, anomalies).Scan(&ok)
		if err != nil || !ok {
			t.Fatalf("want seq=%d upload=%d sampled=%d anomalies=%d review=%t: %v", seq, up, sampled, anomalies, review, err)
		}
	}
	record(1, 10, 1100, true)
	check(1, 10, 1100, 0, false)
	record(2, 20, 1200, true)
	check(2, 20, 1200, 0, false)
	record(2, 21, 1200, false)
	check(2, 20, 1200, 1, true)
	record(3, 19, 1300, false)
	record(4, 22, 1100, false)
	check(2, 20, 1200, 3, true)
	record(5, 25, 1500, false)
	check(5, 25, 1500, 3, true)
}
