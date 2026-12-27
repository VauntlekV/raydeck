package admin

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func TestGeneratedOutboundSettings(t *testing.T) {
	for _, proto := range []string{"socks", "http", "ss2022", "trojan", "vless"} {
		raw, err := generateOutbound(outbound{Tag: "proxy", Protocol: proto, Address: "test.invalid", Port: 1234, Credential: "user:pass"})
		if err != nil {
			t.Fatal(err)
		}
		var v struct{ Settings map[string]any }
		if json.Unmarshal([]byte(raw), &v) != nil || v.Settings["address"] != "test.invalid" || v.Settings["port"] != float64(1234) {
			t.Fatal(proto)
		}
		s := v.Settings
		switch proto {
		case "socks", "http":
			if s["user"] != "user" || s["pass"] != "pass" {
				t.Fatal(proto)
			}
		case "vless":
			if s["id"] != "user:pass" || s["encryption"] != "none" {
				t.Fatal(proto)
			}
		default:
			if s["password"] != "user:pass" {
				t.Fatal(proto)
			}
		}
	}
}

func TestRoutingDefaultsUpgrade(t *testing.T) {
	old := fstest.MapFS{}
	for i := 1; i <= 14; i++ {
		name := fmt.Sprintf("%03d.sql", i)
		data, err := controller.Files.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		old[name] = &fstest.MapFile{Data: data}
	}
	path := filepath.Join(t.TempDir(), "upgrade.db")
	db, err := migrations.Open(path, old)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('old',1,3,1);
 INSERT INTO routing_rules(id,name,priority,outbound_tag,created_at,updated_at) VALUES('custom','custom',1,'direct',1,1)`); err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = migrations.Open(path, controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	var priority int
	if err = tx.QueryRow("SELECT priority FROM routing_rules WHERE id='custom'").Scan(&priority); err != nil || priority != 4 {
		t.Fatal(priority, err)
	}
	check := func(node string, ids ...string) []protocol.RoutingRuleSpec {
		t.Helper()
		view, spec, err := compileRouting(t.Context(), tx, node, time.Now().UnixMilli())
		if err != nil || len(view.DesiredRules) != len(ids) || len(spec.Rules) != len(ids) {
			t.Fatal(node, view.DesiredRules, spec.Rules, err)
		}
		for i, id := range ids {
			r := spec.Rules[i]
			if r.RuleID != id || r.OutboundTag != "block" || view.DesiredRules[i].Priority != i+1 {
				t.Fatal(node, view.DesiredRules[i], r)
			}
		}
		return spec.Rules
	}
	rules := check("old", "default-block-bt", "default-block-mail", "default-block-private")
	if strings.Join(rules[0].Protocol, ",") != "bittorrent" || rules[1].Port != "25,465,587,2525" ||
		strings.Join(rules[2].Domain, ",") != "localhost,domain:local,domain:lan" ||
		strings.Join(rules[2].IP, ",") != "0.0.0.0/8,10.0.0.0/8,100.64.0.0/10,127.0.0.0/8,169.254.0.0/16,172.16.0.0/12,192.0.0.0/24,192.168.0.0/16,224.0.0.0/4,240.0.0.0/4,::1/128,fc00::/7,fe80::/10" {
		t.Fatal(rules)
	}
	if _, err = tx.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('new',1,3,1)`); err != nil {
		t.Fatal(err)
	}
	check("new", "default-block-bt", "default-block-mail", "default-block-private")
	if _, err = tx.Exec(`DELETE FROM routing_rules WHERE id='default-block-private';
 INSERT INTO nodes(id,major,minor,last_seen) VALUES('later',1,3,1)`); err != nil {
		t.Fatal(err)
	}
	check("later", "default-block-bt", "default-block-mail")
}

func TestRouting(t *testing.T) {
	db, err := migrations.Open(filepath.Join(t.TempDir(), "routing.db"), controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx := t.Context()
	now := time.Now().Truncate(time.Millisecond)
	notify := 0
	s := Service{DB: db, Now: func() time.Time { return now }, Notify: func() { notify++ }}
	h := s.Handler()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err = db.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,3,1),('b',1,3,1);
 INSERT INTO routing_publishers VALUES('n'),('b');
 INSERT INTO members VALUES('m','A');
 INSERT INTO routes VALUES('r','g','n','in')`)
	must(err)
	seat, err := s.Open(ctx, Opening{MemberID: "m", GroupID: "g", Quota: 100, Expires: now.AddDate(0, 2, 0).UnixMilli()})
	must(err)
	_, err = db.Exec("INSERT INTO assignments VALUES('a',?,'g','r',NULL,'direct',1,NULL)", seat)
	must(err)
	call := func(method, path, body string, status int) string {
		t.Helper()
		return request(t, h, method, path, body, status)
	}
	create := func(path, body string) string {
		t.Helper()
		var data struct{ ID string }
		must(json.Unmarshal([]byte(call("POST", path, body, 201)), &data))
		return data.ID
	}
	for _, tag := range []string{"direct", "block"} {
		call("POST", "/outbounds", `{"tag":"`+tag+`","name":"bad","configJson":"{}"}`, 400)
		call("DELETE", "/outbounds/__builtin_"+tag, "", 404)
	}
	out := create("/outbounds", `{"tag":"x","name":"X","protocol":"socks","configJson":"{\"tag\":\"old\"}"}`)
	call("PUT", "/outbounds/"+out+"/nodes", `{"nodeIds":["n"]}`, 204)
	var outs []outbound
	must(json.Unmarshal([]byte(call("GET", "/outbounds", "", 200)), &outs))
	if len(outs) != 1 || outs[0].Source != "external" || len(outs[0].NodeIDs) != 1 || outs[0].NodeIDs[0] != "n" {
		t.Fatal(outs)
	}
	a := create("/routing-rules", `{"name":"A","outboundTag":"x","autoAttachOutbound":true,"nodeIds":["n","b"],"memberIds":["m"]}`)
	b := create("/routing-rules", `{"name":"B","outboundTag":"direct","nodeIds":["n"],"ports":"80"}`)
	call("PUT", "/routing-rules/"+b, `{"name":"B2","outboundTag":"block","nodeIds":["n"],"ports":"443"}`, 204)
	call("POST", "/routing-rules/reorder", fmt.Sprintf(`{"ruleIds":[%q,%q,"default-block-bt","default-block-mail","default-block-private"]}`, b, a), 204)
	var rules []routingRule
	must(json.Unmarshal([]byte(call("GET", "/routing-rules", "", 200)), &rules))
	if len(rules) != 5 || rules[0].ID != b || rules[1].Priority != 2 {
		t.Fatal(rules)
	}
	must(json.Unmarshal([]byte(call("GET", "/outbounds", "", 200)), &outs))
	if len(outs) != 1 || outs[0].RuleCount != 1 || len(outs[0].NodeIDs) != 2 || !strings.Contains(outs[0].ConfigJSON, `"tag":"x"`) {
		t.Fatal(outs)
	}
	call("PUT", "/outbounds/"+out, `{"tag":"y","name":"Y","protocol":"socks","configJson":"{}","nodeIds":["n","b"]}`, 204)

	view := func(id string) routingView {
		t.Helper()
		var v routingView
		must(json.Unmarshal([]byte(call("GET", "/nodes/"+id+"/routing", "", 200)), &v))
		return v
	}
	v := view("n")
	if len(v.DesiredRules) != 5 || v.DesiredRules[1].OutboundTag != "y" || strings.Join(v.DesiredRules[1].ResolvedUsers, ",") != "raydeck-a@local.invalid" || v.SyncState != "dirty" {
		t.Fatalf("%+v", v)
	}
	if view("b").DesiredRules[0].ActiveOnNode {
		t.Fatal("member scope broadened")
	}
	call("POST", "/nodes/n/routing/sync", "{}", 200)
	if view("n").SyncState != "pending" {
		t.Fatal("pending")
	}
	var payload string
	must(db.QueryRow("SELECT payload FROM routing_edits WHERE node='n'").Scan(&payload))
	var spec protocol.RoutingSync
	must(json.Unmarshal([]byte(payload), &spec))
	if spec.Hash != v.DesiredHash || len(spec.Rules) != 5 || spec.Rules[0].RuleID != b {
		t.Fatal(spec)
	}
	if !strings.Contains(call("POST", "/routing/sync-all", "{}", 200), `"synced":["b"]`) {
		t.Fatal("batch")
	}
	must(s.write(ctx, func(tx *sql.Tx, _ time.Time) error {
		if _, e := tx.Exec("UPDATE releases SET state='applied' WHERE node='n'"); e != nil {
			return e
		}
		return FinishRouting(ctx, tx, "n", 1, true)
	}))
	notify = 0
	call("POST", "/nodes/n/routing/probe", "{}", 204)
	if v = view("n"); notify != 1 || !v.ProbePending || v.SyncState != "applied" {
		t.Fatal(v)
	}
	call("DELETE", "/outbounds/"+out, "", 204)
	var tag string
	if err := s.DB.QueryRow("SELECT outbound_tag FROM routing_rules WHERE id=?", a).Scan(&tag); err != nil || tag != "block" {
		t.Fatal(tag, err)
	}
	call("DELETE", "/routing-rules/"+a, "", 204)
}
func TestProfileTotals(t *testing.T) {
	seats := []Seat{{Expires: 1000, Upload: 1, Download: 2, Carried: 3, Quota: 10}, {Expires: 3000, Upload: 4, Download: 5, Carried: 6, Quota: 20}}
	if userInfo(seats, 2000) != "upload=4; download=11; total=20; expire=3" || userInfo(seats, 4000) != "upload=5; download=16; total=30; expire=1" {
		t.Fatal("totals")
	}
}
