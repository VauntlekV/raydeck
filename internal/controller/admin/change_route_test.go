package admin

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestRouteInboundTag(t *testing.T) {
	for _, method := range []string{"POST", "PATCH"} {
		t.Run(method, func(t *testing.T) {
			now := time.Now()
			s, h := extensionService(t, &now)
			if _, err := s.DB.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('a',1,4,0);
 INSERT INTO routes VALUES('r','g','a','in');`); err != nil {
				t.Fatal(err)
			}
			path, success := "/routes", 201
			if method == "PATCH" {
				path, success = "/routes/r", 204
			}
			for _, tag := range []string{"api", "raydeck-exit-in:a", "bad tag", "bad>tag", "bad\u0080tag", "bad\u3000tag", strings.Repeat("界", 43), "ChunChuan"} {
				body, err := json.Marshal(NewRoute{GroupID: "g", NodeID: "a", InboundTag: tag})
				if err != nil {
					t.Fatal(err)
				}
				want := 400
				if tag == "ChunChuan" {
					want = success
				}
				request(t, h, method, path, string(body), want)
			}
		})
	}
}

func TestRemoveRouteInbound(t *testing.T) {
	for _, tc := range []struct {
		name, body, setup string
		status            int
		remove            bool
	}{
		{"delete", "", "", 204, true},
		{"move", `{"groupId":"g","nodeId":"b","inboundTag":"in"}`, "", 204, true},
		{"rename", `{"groupId":"g","nodeId":"a","inboundTag":"new"}`, "", 204, true},
		{"group", `{"groupId":"other","nodeId":"a","inboundTag":"in"}`, "", 204, false},
		{"unsupported", "", "DELETE FROM inbound_publishers", 204, false},
		{"busy", "", "INSERT INTO releases VALUES('a',2,'','pending')", 409, false},
		{"core", "", "INSERT INTO node_core_jobs(id,node_id,action,params_json,created_at,updated_at) VALUES('j','a','restart_xray','{}',1,1)", 409, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Now()
			s, h := extensionService(t, &now)
			_, err := s.DB.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('a',1,4,0),('b',1,4,0);
 INSERT INTO managed_nodes VALUES('a',1); INSERT INTO publishers VALUES('a'); INSERT INTO inbound_publishers VALUES('a');
 INSERT INTO routes VALUES('r','g','a','in');
 INSERT INTO releases VALUES('a',1,'','applied'); INSERT INTO inbound_edits VALUES('a',1,'r','','',443);` + tc.setup)
			if err != nil {
				t.Fatal(err)
			}
			method := "DELETE"
			if tc.body != "" {
				method = "PATCH"
			}
			out := request(t, h, method, "/routes/r", tc.body, tc.status)
			if tc.status == 409 && !strings.Contains(out, "node_busy") {
				t.Fatal(out)
			}
			var queued, original bool
			err = s.DB.QueryRow(`SELECT EXISTS(SELECT 1 FROM inbound_removals JOIN releases USING(node,version)
 WHERE node='a' AND tag='in' AND version=2 AND state='pending'), EXISTS(SELECT 1 FROM active_routes WHERE id='r')`).Scan(&queued, &original)
			if err != nil || queued != tc.remove || original != (tc.status == 409 || tc.name == "group") {
				t.Fatal(queued, original, err)
			}
			if queued {
				if _, err = s.AddRoute(t.Context(), NewRoute{GroupID: "g", NodeID: "a", InboundTag: "in"}); err == nil {
					t.Fatal("pending tag reused")
				}
				if tc.name == "rename" {
					var newRoute string
					if err = s.DB.QueryRow(`SELECT id FROM active_routes WHERE node_id='a' AND inbound_tag='new'`).Scan(&newRoute); err != nil {
						t.Fatal(err)
					}
					ep := request(t, h, "GET", "/routes/"+newRoute+"/endpoint", "", 200)
					if !strings.Contains(ep, `"nodeBusy":true`) {
						t.Fatalf("expected nodeBusy while removal pending, got %s", ep)
					}
					putOut := request(t, h, "PUT", "/routes/"+newRoute+"/endpoint", `{"version":2,"host":"demo.invalid","port":443}`, 409)
					if !strings.Contains(putOut, "node_busy") {
						t.Fatalf("expected node_busy, got %s", putOut)
					}
				}
			}
		})
	}
}
