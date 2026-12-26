package admin

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
)

func TestRetireWhileTransferring(t *testing.T) {
	for _, state := range []string{"pending", "revoking"} {
		t.Run(state, func(t *testing.T) {
			now := time.Now()
			s, h := extensionService(t, &now)
			exec := func(q string, args ...any) {
				t.Helper()
				if _, err := s.DB.Exec(q, args...); err != nil {
					t.Fatal(err)
				}
			}
			exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('old',1,3,1),('new',1,3,1);
 INSERT INTO routes VALUES('a','g','old','in'),('b','g','new','in');
 INSERT INTO members VALUES('m','test');
 INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('s','m','g',100);
 INSERT INTO policies(assignment,seat_id,route_id,exit_policy,payload,staged) VALUES('src','s','a','direct','{}',0),('dst','s','b','direct','{"assignment":"dst","version":1}',1);
 INSERT INTO assignments VALUES('src','s','g','a','b','direct',1,NULL)`)
			exec("INSERT INTO transfers(request,source,target,period,baseline,created,state) VALUES('t','src','dst',1,5,2,?)", state)
			if state == "pending" {
				exec("INSERT INTO pending_assignments VALUES('dst','s','g','b','a','direct',2)")
				request(t, h, "DELETE", "/nodes/old", `{"routes":["a"],"bindings":["main:src","backup:dst"]}`, 204)
			} else {
				exec(`UPDATE assignments SET ended_at=2;
 UPDATE policies SET revoked=1 WHERE assignment='src';
 UPDATE policies SET staged=0 WHERE assignment='dst';
 INSERT INTO assignments VALUES('dst','s','g','b','a','direct',2,NULL)`)
				request(t, h, "DELETE", "/nodes/old", `{"routes":["a"],"bindings":["backup:dst"]}`, 409)
				request(t, h, "DELETE", "/nodes/old", `{"routes":["a"],"bindings":["backup:dst"],"settle":true}`, 204)
			}
			var result string
			var revoked, active bool
			if err := s.DB.QueryRow(`SELECT state,(SELECT revoked FROM policies WHERE assignment='dst'),
 EXISTS(SELECT 1 FROM assignments WHERE id='dst' AND ended_at IS NULL AND backup_route_id IS NULL) FROM transfers`).Scan(&result, &revoked, &active); err != nil {
				t.Fatal(err)
			}
			if state == "pending" && (result != "canceled" || !revoked || active) || state == "revoking" && (result != "lost" || revoked || !active) {
				t.Fatal(result, revoked, active)
			}
		})
	}
}

func TestRetireAssignedServerAfterUpgrade(t *testing.T) {
	old := fstest.MapFS{}
	for i := 1; i <= 17; i++ {
		name := fmt.Sprintf("%03d.sql", i)
		data, err := controller.Files.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		old[name] = &fstest.MapFile{Data: data}
	}
	path := filepath.Join(t.TempDir(), "controller.db")
	db, err := migrations.Open(path, old)
	if err != nil {
		t.Fatal(err)
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	at := now.UnixMilli()
	exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('lab-b',1,3,1),('lab-a',1,3,1);
 INSERT INTO managed_nodes VALUES('lab-a',1),('lab-b',1);
 INSERT INTO routes VALUES('b','g','lab-b','entry'),('a','g','lab-a','entry');
 INSERT INTO members VALUES('m','fixture'),('n','second'),('p','pending');
 INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('s','m','g',100),('other','n','g',100),('waiting','p','g',100);
 INSERT INTO assignments VALUES('past','s','g','b',NULL,'direct',1,2),('live','s','g','b','a','direct',3,NULL),('keep','other','g','a','b','direct',4,NULL);
 INSERT INTO pending_assignments VALUES('proposal','waiting','g','b',NULL,'direct',5);
 INSERT INTO policies(assignment,seat_id,route_id,exit_policy,payload,state) VALUES('live','s','b','direct','{}','applied'),('proposal','waiting','b','direct','{}','pending');
 INSERT INTO identities VALUES('live','fixture',''); INSERT INTO refresh_requests VALUES('live');
 INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES('b','fixture.invalid',443,'','','');`)
	exec(`INSERT INTO terms SELECT id,?,? FROM seats`, at, now.AddDate(0, 1, 0).UnixMilli())
	exec(`INSERT INTO usage_periods(seat_id,opened_at,starts_at,resets_at,quota_bytes,upload_bytes,download_bytes) VALUES('s',?,?,?,100,12,18)`, at, at, now.AddDate(0, 1, 0).UnixMilli())
	exec(`INSERT INTO usage_watermarks VALUES('live',?,1,12,18,?,0)`, at, at)
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = migrations.Open(path, controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := Service{DB: db, Now: func() time.Time { return now }}
	h := s.Handler()
	request(t, h, "DELETE", "/nodes/lab-b", `{"routes":["b"]}`, 409)
	body := `{"routes":["b"],"bindings":["main:live","pending:proposal","backup:keep"],"settle":true}`
	request(t, h, "DELETE", "/nodes/lab-b", body, 204)
	var ok bool
	if err = db.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)
 AND NOT EXISTS(SELECT 1 FROM nodes WHERE id='lab-b') AND NOT EXISTS(SELECT 1 FROM pending_assignments)
 AND NOT EXISTS(SELECT 1 FROM identities) AND NOT EXISTS(SELECT 1 FROM refresh_requests)
 AND EXISTS(SELECT 1 FROM assignments WHERE id='keep' AND ended_at IS NULL AND backup_route_id IS NULL)
 AND (SELECT count(*) FROM assignments WHERE route_id='b' AND ended_at IS NOT NULL)=2
 AND EXISTS(SELECT 1 FROM retired_routes WHERE node='lab-b' AND route='b')`).Scan(&ok); err != nil || !ok {
		t.Fatal("retirement integrity", err)
	}
	list, err := s.Seats(t.Context(), "", "s")
	if err != nil || len(list) != 1 || list[0].Remaining != 70 || list[0].Current != nil || list[0].SyncState != "" || list[0].LastSampled != at {
		t.Fatal(list, err)
	}
	routes, err := s.Routes(t.Context())
	if err != nil || len(routes) != 1 || routes[0].ID != "a" {
		t.Fatal(routes, err)
	}
	request(t, h, "PUT", "/assignments/keep/backup", `{"backupRouteId":"b"}`, 409)
	if _, err = s.Propose(t.Context(), "s", Proposal{RouteID: "b", Exit: "direct"}); err == nil {
		t.Fatal("retired route accepted")
	}
	id, err := s.Propose(t.Context(), "s", Proposal{RouteID: "a", Exit: "direct"})
	if err != nil {
		t.Fatal(err)
	}
	var payload string
	var p protocol.Policy
	if err = db.QueryRow("SELECT payload FROM policies WHERE assignment=?", id).Scan(&payload); err != nil || json.Unmarshal([]byte(payload), &p) != nil || p.OverrideBytes != 70 {
		t.Fatal("remaining quota", p.OverrideBytes, err)
	}
}
