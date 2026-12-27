package nodes

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"github.com/google/uuid"
	"net/http/httptest"
	"raydeck/internal/controller/admin"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestManualTransfer(t *testing.T) {
	for _, scenario := range []string{"return", "cross-month", "lost", "exhausted", "cancel", "unlimited"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := t.Context()
			must := func(e error) {
				t.Helper()
				if e != nil {
					t.Fatal(e)
				}
			}
			db, e := migrations.Open(":memory:", controller.Files)
			must(e)
			defer db.Close()
			now := time.Date(2026, 1, 10, 0, 0, 0, 0, time.UTC)
			clock := func() time.Time { return now }
			s := Service{DB: db, Now: clock, Signal: &Signal{}}
			post := func(node, path string, value any) {
				t.Helper()
				body, err := json.Marshal(value)
				must(err)
				req := httptest.NewRequest("POST", path, bytes.NewReader(body))
				req.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{{Subject: pkix.Name{CommonName: node}}}}}
				w := httptest.NewRecorder()
				s.exchange(w, req)
				if w.Code != 204 {
					t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
				}
			}
			wantSeq := func(want uint64) {
				t.Helper()
				if got := s.Signal.Seq(); got != want {
					t.Fatalf("wake sequence = %d, want %d", got, want)
				}
			}
			api := admin.Service{DB: db, Now: clock}
			const gib = 1 << 30
			_, e = db.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('a',1,4,0),('b',1,4,0);
 INSERT INTO managed_nodes VALUES('a',1),('b',1);
 INSERT INTO unlimited_publishers VALUES('a'),('b');
 INSERT INTO routes VALUES('r1','group','a','in'),('r2','group','b','in');
 INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES('r1','a.invalid',443,'','',''),('r2','b.invalid',443,'','','');
 INSERT INTO members VALUES('m','fixture');
 INSERT INTO access_links VALUES('m','ABCDEFGHIJKLMNOPQRSTUVWXYZ','BCDEFGHIJKLMNOPQRSTUVWXYZA',0)`)
			must(e)
			online := func() { _, err := db.Exec("UPDATE nodes SET last_seen=?", now.UnixMilli()); must(err) }
			online()
			ip := 2
			opening := admin.Opening{MemberID: "m", GroupID: "group", Quota: 100 * gib, IPLimit: &ip, Expires: now.AddDate(0, 4, 0).UnixMilli()}
			if scenario == "unlimited" {
				opening.Quota, opening.Expires = 0, 0
			}
			seat, e := api.Open(ctx, opening)
			must(e)
			source, e := api.Propose(ctx, seat, admin.Proposal{RouteID: "r1", Exit: "direct"})
			must(e)
			pull := func(node string) protocol.Policy {
				t.Helper()
				list, _, err := s.transact(ctx, node, nil, nil, nil)
				must(err)
				if len(list) != 1 {
					t.Fatalf("expected one policy for %s, got %d", node, len(list))
				}
				return list[0]
			}
			keys := map[string]string{}
			ack := func(node string, p protocol.Policy, ok bool) {
				if keys[p.Assignment] == "" {
					keys[p.Assignment] = uuid.NewString()
				}
				post(node, protocol.AckPath, []protocol.Result{{Assignment: p.Assignment, Version: p.Version, Applied: ok, UUID: keys[p.Assignment]}})
			}
			if scenario == "unlimited" {
				_, e = db.Exec("DELETE FROM unlimited_publishers WHERE node='a'")
				must(e)
				list, _, err := s.transact(ctx, "a", nil, nil, nil)
				must(err)
				var sent int64
				must(db.QueryRow("SELECT last_sent FROM policies WHERE assignment=?", source).Scan(&sent))
				if len(list) != 0 || sent != 0 {
					t.Fatal("legacy agent received unlimited grant")
				}
				_, e = db.Exec("INSERT INTO unlimited_publishers VALUES('a')")
				must(e)
			}
			orig := pull("a")
			ack("a", orig, true)
			report := func(node, id string, seq, used int64) {
				u := protocol.Usage{Assignment: id, Period: orig.Opened, Sampled: orig.Opened + seq, Upload: used * gib, Sequence: seq}
				post(node, protocol.UsagePath, []protocol.Usage{u})
			}
			check := func(host string) {
				t.Helper()
				for _, format := range []string{"sub", "mihomo"} {
					w := httptest.NewRecorder()
					api.Public().ServeHTTP(w, httptest.NewRequest("GET", "/"+format+"/ABCDEFGHIJKLMNOPQRSTUVWXYZ", nil))
					if w.Code != 200 || strings.Count(w.Body.String(), ".invalid") != map[bool]int{true: 1}[host != ""] || !strings.Contains(w.Body.String(), host) {
						t.Fatal("unexpected published routes", format, host)
					}
				}
			}
			must(api.Pause(ctx, seat, true))
			ack("a", pull("a"), true)
			check("")
			must(api.Pause(ctx, seat, false))
			ack("a", pull("a"), true)
			check("a.invalid")
			block := func(node string, opened, until int64) {
				_, _, err := s.transact(ctx, node, nil, nil, []protocol.IPBlock{{Assignment: source, Opened: opened, BlockedUntil: until}})
				must(err)
			}
			until := now.Add(5 * time.Minute).UnixMilli()
			block("b", orig.Opened, until)
			block("a", orig.Opened-1, until)
			block("a", orig.Opened, now.Add(time.Hour).UnixMilli())
			block("a", orig.Opened, now.UnixMilli())
			check("a.invalid")
			block("a", orig.Opened, until)
			block("a", orig.Opened, until-1)
			block("a", orig.Opened, until)
			check("")
			for _, html := range []bool{false, true} {
				req := httptest.NewRequest("GET", "/lookup/BCDEFGHIJKLMNOPQRSTUVWXYZA", nil)
				want := "ip_blocked"
				if html {
					req.Header.Set("Accept", "text/html")
					want = "IP 受限"
				}
				w := httptest.NewRecorder()
				api.Public().ServeHTTP(w, req)
				if w.Code != 200 || !strings.Contains(w.Body.String(), want) {
					t.Fatal("lookup missing", want)
				}
			}
			now = time.UnixMilli(until - 1)
			check("")
			now = now.Add(time.Millisecond)
			online()
			check("a.invalid")
			// The first wake simulates a connected source answering the refresh
			// before the controller stages any client on the destination.
			api.Notify = sync.OnceFunc(func() {
				api.Notify = nil
				latest := pull("a")
				report("a", source, 1, 36)
				ack("a", latest, true)
			})
			move := admin.Move{Request: "fail", Source: source, Route: "r2", Exit: "direct"}
			submit := func(m admin.Move, want string) {
				t.Helper()
				if got := api.MoveBatch(ctx, []admin.Move{m, {Request: "bad", Source: "missing"}}); got[0].State != want || got[1].State != "rejected" {
					t.Fatal(got)
				}
			}
			submit(move, "pending")
			wantSeq(0)
			bad := pull("b")
			ack("b", bad, false)
			wantSeq(1)
			check("a.invalid")
			cleanup := pull("b")
			if !cleanup.Revoked {
				t.Fatal("target leaked")
			}
			ack("b", cleanup, true)
			submit(move, "failed")
			if scenario == "unlimited" {
				_, e = db.Exec("DELETE FROM unlimited_publishers WHERE node='b'")
				must(e)
				req := httptest.NewRequest("POST", "/transfers", strings.NewReader(`[{"request":"unsupported","source":"`+source+`","route":"r2","exit":"direct"}]`))
				req.Header.Set("Content-Type", "application/json")
				w := httptest.NewRecorder()
				api.Handler().ServeHTTP(w, req)
				if w.Code != 409 || !strings.Contains(w.Body.String(), "unlimited_unsupported") {
					t.Fatal(w.Code, w.Body.String())
				}
				_, e = db.Exec("INSERT INTO unlimited_publishers VALUES('b')")
				must(e)
			}
			move.Request = "switch"
			_, e = db.Exec("UPDATE nodes SET last_seen=0 WHERE id='a'")
			must(e)
			submit(move, "pending")
			submit(move, "pending")
			dest := pull("b")
			if scenario == "unlimited" {
				if dest.Quota != 0 || dest.Expires != 0 || dest.OverrideStart != 0 || dest.OverrideBytes != 0 {
					t.Fatal("unlimited grant changed")
				}
			} else if dest.OverrideBytes != 64*gib || dest.IPLimit != 2 || dest.Opened != orig.Opened || dest.Expires != orig.Expires {
				t.Fatal("wrong inheritance")
			}
			check("a.invalid")
			if scenario == "cancel" {
				must(api.Cancel(ctx, dest.Assignment))
				ack("b", dest, true)
				check("a.invalid")
				if !pull("b").Revoked {
					t.Fatal("missing cleanup")
				}
				return
			}
			online()
			until = now.Add(5 * time.Minute).UnixMilli()
			block("a", orig.Opened, until)
			check("")
			ack("b", dest, true)
			wantSeq(2)
			ack("b", dest, true)
			wantSeq(2)
			block("a", orig.Opened, until)
			check("b.invalid")
			report("b", dest.Assignment, 1, 5)
			wantSeq(2)
			get := func() admin.Seat {
				v, err := api.Seats(ctx, "", "")
				must(err)
				if len(v) != 1 {
					t.Fatal("duplicate seat")
				}
				return v[0]
			}
			if scenario == "unlimited" {
				if v := get(); v.Upload != 41*gib || v.Remaining != 0 || len(v.Reasons) != 0 {
					t.Fatal(v)
				}
				now = now.AddDate(0, 1, 0)
				online()
				_, e = db.Exec("DELETE FROM unlimited_publishers WHERE node='a'")
				must(e)
				for _, limit := range []int64{-1, 100} {
					_, e = db.Exec("UPDATE policies SET payload=json_set(payload,'$.overrideStart',?,'$.overrideBytes',?) WHERE assignment=?", now.UnixMilli(), limit, source)
					must(e)
					revoke := pull("a")
					if !revoke.Revoked || revoke.Expires != orig.Opened+1 || revoke.Quota != 1 || revoke.OverrideStart != 0 || revoke.OverrideBytes != 0 {
						t.Fatal("incompatible revoke")
					}
				}
				var unchanged bool
				must(db.QueryRow("SELECT json_extract(payload,'$.quota')=0 AND json_extract(payload,'$.expires')=0 FROM policies WHERE assignment=?", source).Scan(&unchanged))
				if !unchanged {
					t.Fatal("stored revoke changed")
				}
				report("a", source, 2, 120)
				if v := get(); v.Carried != 0 || v.Upload != 0 || len(v.Reasons) != 0 {
					t.Fatal(v)
				}
				return
			}
			if get().Remaining != 59*gib {
				t.Fatal("snapshot not inherited")
			}
			if scenario == "lost" {
				r := httptest.NewRequest("POST", "/transfers/switch/lost", strings.NewReader(`{"source":"`+source+`"}`))
				r.Header.Set("Content-Type", "application/json")
				w := httptest.NewRecorder()
				api.Handler().ServeHTTP(w, r)
				if w.Code != 204 {
					t.Fatal(w.Code)
				}
			}
			if scenario == "cross-month" {
				now = now.AddDate(0, 1, 0)
			}
			online()
			revoke := pull("a")
			if !revoke.Revoked || revoke.Assignment != source {
				t.Fatal("old grant active")
			}
			used := int64(38)
			if scenario == "cross-month" {
				used = 99
			}
			if scenario == "exhausted" {
				used = 100
			}
			report("a", source, 2, used)
			report("a", source, 2, used)
			ack("a", revoke, true)
			if scenario == "lost" {
				wantSeq(2)
			} else {
				wantSeq(3)
			}
			switch scenario {
			case "lost":
				if get().Remaining != 59*gib {
					t.Fatal("lost source charged")
				}
				return
			case "cross-month":
				if get().Carried != 4*gib || get().Remaining != 96*gib || pull("b").OverrideBytes != 96*gib {
					t.Fatal("wrong debt")
				}
				report("a", source, 3, 100)
				if get().Carried != 5*gib {
					t.Fatal("debt repeated")
				}
				return
			case "exhausted":
				p := pull("b")
				if p.OverrideStart != orig.Opened || p.OverrideBytes != 5*gib || get().Remaining != 0 {
					t.Fatal("not exhausted")
				}
				ack("b", p, true)
				check("")
				return
			}
			if get().Remaining != 57*gib || get().Upload != 43*gib {
				t.Fatal("incorrect reconciliation")
			}
			p := pull("b")
			if p.OverrideBytes != 62*gib {
				t.Fatal("double debit")
			}
			ack("b", p, true)
			check("b.invalid")
			back := admin.Move{Request: "return", Source: dest.Assignment, Route: "r1", Exit: "direct"}
			submit(back, "pending")
			submit(back, "pending")
			p = pull("a")
			if p.OverrideBytes != 57*gib || p.Assignment == source {
				t.Fatal("incorrect return")
			}
			ack("a", p, true)
			submit(back, "revoking")
			check("a.invalid")
			back.Exit = "different"
			submit(back, "rejected")
		})
	}
}
