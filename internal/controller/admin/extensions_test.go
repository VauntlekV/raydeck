package admin

import (
	"database/sql"
	"encoding/base32"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"raydeck/internal/controller/seats"
	"raydeck/internal/controller/subscriptions"
	"raydeck/internal/controller/usage"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
)

func extensionService(t *testing.T, now *time.Time) (Service, http.Handler) {
	t.Helper()
	db, err := migrations.Open(filepath.Join(t.TempDir(), "controller.db"), controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	s := Service{DB: db, Now: func() time.Time { return *now }}
	return s, s.Handler()
}
func TestCompanionMetadata(t *testing.T) {
	now := time.Date(2026, 2, 10, 1, 0, 0, 0, time.UTC)
	s, h := extensionService(t, &now)
	ctx := t.Context()
	var count int
	if err := s.DB.QueryRow("SELECT count(*) FROM pragma_table_list WHERE strict=1 AND name IN ('member_meta','node_meta','seat_meta','owner_meta','managed_exits','outbound_meta','subscription_templates')").Scan(&count); err != nil || count != 7 {
		t.Fatal(count, err)
	}
	request(t, h, "POST", "/nodes", `{"id":"n","region":"HK","role":"exit"}`, 201)
	request(t, h, "PATCH", "/nodes/n", `{"role":"both"}`, 204)
	request(t, h, "PATCH", "/nodes/n", `{"role":"bad"}`, 400)
	request(t, h, "PATCH", "/nodes/missing", `{"region":"HK"}`, 404)
	var region, role string
	if err := s.DB.QueryRow("SELECT region,role FROM node_meta WHERE node_id='n' AND region_manual=1").Scan(&region, &role); err != nil || region != "HK" || role != "both" {
		t.Fatal(region, role, err)
	}
	request(t, h, "POST", "/members", `{"nickname":"nick","note":"first"}`, 201)
	list, err := s.Members(ctx)
	if err != nil || len(list) != 1 || list[0].Note != "first" || list[0].CreatedAt != now.UnixMilli() {
		t.Fatal(list, err)
	}
	id := list[0].ID
	request(t, h, "PATCH", "/members/"+id, `{"nickname":"changed","note":"second"}`, 204)
	request(t, h, "PATCH", "/members/"+id, `{"nickname":"new"}`, 204)
	if !strings.Contains(request(t, h, "GET", "/members", "", 200), `"note":"second"`) {
		t.Fatal("lost note")
	}
	if _, err = s.DB.Exec(`INSERT INTO routes VALUES('r','g','n','in'); INSERT INTO endpoints(route,host,port,sni,public_key,short_id,transport,x_path) VALUES('r','example.org',443,'example.org','','','xhttp','/x')`); err != nil {
		t.Fatal(err)
	}
	routes, err := s.Routes(ctx)
	if err != nil || len(routes) != 1 || routes[0].XPath != "/x" || routes[0].Transport != "xhttp" {
		t.Fatal(routes, err)
	}
	seat, err := s.Open(ctx, Opening{MemberID: id, GroupID: "g", Quota: 100, Expires: now.AddDate(0, 4, 0).UnixMilli()})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.DB.Exec("INSERT INTO managed_nodes VALUES('n',1)"); err != nil {
		t.Fatal(err)
	}
	assignment, err := s.Propose(ctx, seat, Proposal{RouteID: "r", Exit: "direct"})
	if err != nil {
		t.Fatal(err)
	}
	start := now.UnixMilli()
	record := func(seq, up int64) {
		t.Helper()
		if err := s.write(ctx, func(tx *sql.Tx, at time.Time) error {
			return usage.Record(ctx, tx, "n", protocol.Usage{Assignment: assignment, Period: start, Sampled: at.UnixMilli(), Sequence: seq, Upload: up}, at)
		}); err != nil {
			t.Fatal(err)
		}
	}
	record(1, 30)
	now = now.AddDate(0, 0, 6)
	path := "/seats/" + seat
	request(t, h, "PUT", path+"/reset-day", `{"dayOfMonth":32}`, 400)
	request(t, h, "PUT", path+"/reset-day", `{"dayOfMonth":31}`, 204)
	request(t, h, "PUT", path+"/reset-day", `{"dayOfMonth":12}`, 204)
	check := func(start, end int64) {
		t.Helper()
		if err := s.write(ctx, func(tx *sql.Tx, at time.Time) error { return seats.EnsurePeriod(ctx, tx, seat, at) }); err != nil {
			t.Fatal(err)
		}
		var v Seat
		if err := json.Unmarshal([]byte(request(t, h, "GET", path, "", 200)), &v); err != nil || v.DefaultQuota != 100 || v.ResetDay == nil || v.Start != start || v.Reset != end {
			t.Fatal(v, err)
		}
	}
	check(start, time.Date(2026, 3, 11, 16, 0, 0, 0, time.UTC).UnixMilli())
	request(t, h, "PUT", path+"/reset-day", `{"dayOfMonth":31}`, 204)
	feb := time.Date(2026, 2, 27, 16, 0, 0, 0, time.UTC)
	check(start, feb.UnixMilli())
	now = feb
	record(2, 35)
	record(2, 35)
	if v, err := s.Seats(ctx, "", seat); err != nil || len(v) != 1 || v[0].Upload != 5 || v[0].LastSampled != now.UnixMilli() {
		t.Fatal(v, err)
	}
	check(now.UnixMilli(), time.Date(2026, 3, 30, 16, 0, 0, 0, time.UTC).UnixMilli())
}
func TestManagedExitLifecycle(t *testing.T) {
	now := time.Now()
	s, h := extensionService(t, &now)
	request(t, h, "POST", "/nodes", `{"id":"n"}`, 201)
	body := `{"nodeId":"n","name":"Test","tag":"exit-a","protocol":"ss2022","listenPort":8443,"address":"example.org","credential":"test"}`
	request(t, h, "POST", "/exits", strings.Replace(body, "exit-a", "direct", 1), 400)
	request(t, h, "POST", "/exits", body, 201)
	var exits []managedExit
	if err := json.Unmarshal([]byte(request(t, h, "GET", "/exits", "", 200)), &exits); err != nil || len(exits) != 1 || !*exits[0].Enabled {
		t.Fatal(exits, err)
	}
	path := "/exits/" + exits[0].ID
	outs, err := listOutbounds(t.Context(), s.DB)
	if err != nil || len(outs) != 1 || outs[0].ManagedExitID != exits[0].ID || outs[0].Source != "managed" || !strings.Contains(outs[0].ConfigJSON, "shadowsocks") {
		t.Fatal(outs, err)
	}
	if _, err = s.DB.Exec("INSERT INTO routing_rules(id,name,priority,outbound_tag,created_at,updated_at) VALUES('rr','test',10,'exit-a',0,0)"); err != nil {
		t.Fatal(err)
	}
	request(t, h, "PUT", path, strings.Replace(body, "exit-a", "exit-b", 1), 204)
	request(t, h, "POST", "/outbounds", `{"tag":"aaa","name":"manual","protocol":"socks","address":"example.org","port":1080,"credential":"user:pass"}`, 201)
	all, err := listOutbounds(t.Context(), s.DB)
	if err != nil || len(all) != 2 || all[1].Tag != "exit-b" || all[1].RuleCount != 1 || !strings.Contains(all[0].ConfigJSON, `"pass":"pass"`) {
		t.Fatal(all, err)
	}
	request(t, h, "PUT", "/outbounds/"+all[0].ID, `{"tag":"aaa","name":"manual","protocol":"socks","address":"example.org","port":1081}`, 204)
	request(t, h, "POST", "/outbounds/reorder", fmt.Sprintf(`{"outboundIds":[%q,%q]}`, all[1].ID, all[0].ID), 204)
	all, err = listOutbounds(t.Context(), s.DB)
	if err != nil || all[0].ID != outs[0].ID || all[1].SortOrder != 1 || all[1].Credential != "user:pass" {
		t.Fatal(all, err)
	}
	if !strings.Contains(request(t, h, "GET", "/routing/nodes", "", 200), `"nodeId":"n"`) {
		t.Fatal("missing routing view")
	}
	request(t, h, "DELETE", path, "", 204)
	var tag string
	if err := s.DB.QueryRow("SELECT outbound_tag FROM routing_rules WHERE id='rr'").Scan(&tag); err != nil || tag != "block" {
		t.Fatal(tag, err)
	}
	all, err = listOutbounds(t.Context(), s.DB)
	if err != nil || len(all) != 1 || all[0].Source != "external" {
		t.Fatal(all, err)
	}
}
func TestManagedOutboundNodes(t *testing.T) {
	now := time.Now()
	s, h := extensionService(t, &now)
	for _, id := range []string{"exit", "a", "b"} {
		request(t, h, "POST", "/nodes", `{"id":"`+id+`"}`, 201)
	}
	if _, err := s.DB.Exec(`INSERT INTO routing_publishers VALUES('a'),('b');
 INSERT INTO node_ips(node_id,public_ips_json) VALUES('a','["1.1.1.1"]'),('b','["8.8.8.8"]')`); err != nil {
		t.Fatal(err)
	}
	request(t, h, "POST", "/exits", `{"nodeId":"exit","name":"Test","tag":"exit-a","protocol":"ss2022","listenPort":8443,"address":"example.org","credential":"test","whitelistEnabled":true,"whitelistMode":"deployed_edges"}`, 201)
	get := func(path string, dst any) {
		t.Helper()
		if err := json.Unmarshal([]byte(request(t, h, "GET", path, "", 200)), dst); err != nil {
			t.Fatal(err)
		}
	}
	var outs []outbound
	get("/outbounds", &outs)
	if len(outs) != 1 || outs[0].Source != "managed" {
		t.Fatal(outs)
	}
	id := outs[0].ID
	path := "/outbounds/" + id + "/nodes"
	notify := 0
	s.Notify = func() { notify++ }
	h = s.Handler()
	check := func(wantNodes, wantIPs []string, wantNotify int) {
		t.Helper()
		get("/outbounds", &outs)
		if len(outs) != 1 || !slices.Equal(outs[0].NodeIDs, wantNodes) || notify != wantNotify {
			t.Fatalf("outbounds=%v notify=%d", outs, notify)
		}
		for _, node := range []string{"a", "b"} {
			var v routingView
			get("/nodes/"+node+"/routing", &v)
			deployed := slices.ContainsFunc(v.DesiredOutbounds, func(o desiredOutbound) bool { return o.ID == id && o.Tag == "exit-a" })
			if v.SyncState != "dirty" || deployed != slices.Contains(wantNodes, node) {
				t.Fatalf("%s: %s %+v", node, v.SyncState, v.DesiredOutbounds)
			}
		}
		var exits []exitView
		get("/exits", &exits)
		if len(exits) != 1 || exits[0].WhitelistMode != "deployed_edges" || !slices.Equal(exits[0].EffectiveWhitelistIPs, wantIPs) {
			t.Fatal(exits)
		}
	}
	request(t, h, "PUT", path, `{"nodeIds":["a","a"]}`, 204)
	check([]string{"a"}, []string{"1.1.1.1"}, 1)
	request(t, h, "PUT", "/outbounds/"+id, `{"tag":"edited","name":"manual","protocol":"socks","configJson":"{}"}`, 409)
	for _, body := range []string{`{}`, `{"nodeIds":null}`, `{"nodeIds":[""]}`, `{"nodeIds":["a"," b"]}`} {
		request(t, h, "PUT", path, body, 400)
	}
	request(t, h, "PUT", "/outbounds/missing/nodes", `{"nodeIds":[]}`, 404)
	if body := request(t, h, "PUT", path, `{"nodeIds":["b","missing"]}`, 409); !strings.Contains(body, `"constraint"`) {
		t.Fatal(body)
	}
	check([]string{"a"}, []string{"1.1.1.1"}, 1)
	request(t, h, "PUT", path, `{"nodeIds":["b"]}`, 204)
	check([]string{"b"}, []string{"8.8.8.8"}, 2)
	request(t, h, "PUT", path, `{"nodeIds":[]}`, 204)
	check(nil, nil, 3)
}

func TestRemoveNodeWithLinks(t *testing.T) {
	now := time.Now()
	s, h := extensionService(t, &now)
	if _, err := s.DB.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,3,1),('other',1,3,1);
 INSERT INTO routes VALUES('r','g','n','in'),('keep','g','other','in');
 INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES('r','example.org',443,'','','')`); err != nil {
		t.Fatal(err)
	}
	request(t, h, "POST", "/exits", `{"nodeId":"n","name":"Test","tag":"exit-a","protocol":"ss2022","listenPort":8443,"address":"example.org","credential":"test"}`, 201)
	var exit string
	if err := s.DB.QueryRow("SELECT id FROM managed_exits").Scan(&exit); err != nil {
		t.Fatal(err)
	}
	body := fmt.Sprintf(`{"routes":["r"],"exits":[%q]}`, exit)
	request(t, h, "DELETE", "/nodes/n", "", 409)
	request(t, h, "DELETE", "/nodes/n", strings.Replace(body, `"r"`, `"keep"`, 1), 409)
	if _, err := s.DB.Exec("INSERT INTO routing_rules(id,name,priority,outbound_tag,created_at,updated_at) VALUES('rr','test',10,'exit-a',0,0)"); err != nil {
		t.Fatal(err)
	}
	var ok bool
	request(t, h, "DELETE", "/nodes/n", body, 204)
	if err := s.DB.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM nodes WHERE id='n')
 AND NOT EXISTS(SELECT 1 FROM outbounds) AND NOT EXISTS(SELECT 1 FROM managed_exits)
 AND EXISTS(SELECT 1 FROM routing_rules WHERE id='rr' AND outbound_tag='block') AND EXISTS(SELECT 1 FROM routes WHERE id='keep')`).Scan(&ok); err != nil || !ok {
		t.Fatal("unexpected removal scope", err)
	}
}

func TestOwnerManagement(t *testing.T) {
	now := time.Unix(1700000000, 0)
	s, h := extensionService(t, &now)
	secret := make([]byte, 20)
	c := credentials{"admin", "original-pass", dynamicCode(secret, now.Unix()/30)}
	if ok, err := c.bind(s.DB, secret, now); !ok || err != nil {
		t.Fatal(err)
	}
	request(t, h, "PUT", "/owner/username", `{"username":" bad"}`, 400)
	request(t, h, "PUT", "/owner/username", `{"username":"new"}`, 204)
	request(t, h, "PUT", "/owner/password", `{"currentPassword":"bad","newPassword":"replacement-pass"}`, 401)
	request(t, h, "PUT", "/owner/password", `{"currentPassword":"original-pass","newPassword":"replacement-pass"}`, 204)
	request(t, h, "DELETE", "/owner/totp", "", 204)
	if !strings.Contains(request(t, h, "GET", "/owner", "", 200), `"totpEnabled":false`) {
		t.Fatal("still enabled")
	}
	c = credentials{"new", "replacement-pass", ""}
	if ok, err := c.login(s.DB, now); !ok || err != nil {
		t.Fatal(err)
	}
	begin := func() []byte {
		var v struct{ Secret string }
		if err := json.Unmarshal([]byte(request(t, h, "POST", "/owner/totp/begin", "", 200)), &v); err != nil {
			t.Fatal(err)
		}
		b, err := base32.StdEncoding.DecodeString(v.Secret)
		if err != nil || len(b) != 20 {
			t.Fatal(err)
		}
		return b
	}
	begin()
	now = now.Add(10 * time.Minute)
	confirm := func(code string, status int) {
		request(t, h, "POST", "/owner/totp/confirm", fmt.Sprintf(`{"code":%q}`, code), status)
	}
	confirm("", 403)
	secret = begin()
	confirm("", 401)
	confirm(dynamicCode(secret, now.Unix()/30), 204)
	confirm("", 403)
	if ok, err := c.login(s.DB, now); ok || err != nil {
		t.Fatal(err)
	}
}
func TestMihomoDefaultProfiles(t *testing.T) {
	const uuid = "00000000-0000-4000-8000-000000000001"
	const key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
	reality := subscriptions.Endpoint{Protocol: "vless", Transport: "tcp", SNI: "example.org", PublicKey: strings.TrimSuffix(key, "="), ShortID: "01ab"}
	xhttp := reality
	xhttp.Transport, xhttp.XPath, xhttp.XMode = "xhttp", "/x", "auto"
	list := []subscriptions.Client{
		{Name: "X: #1", Endpoint: xhttp},
		{Name: "Vision", Endpoint: reality, Flow: "xtls-rprx-vision"},
		{Name: "SS", Endpoint: subscriptions.Endpoint{Protocol: "shadowsocks", SSMethod: "2022-blake3-aes-256-gcm", SSServerKey: key}},
		{Name: "HY", Endpoint: subscriptions.Endpoint{Protocol: "hysteria", Transport: "hysteria", SNI: "example.org", HyObfsPassword: "a: #b"}},
	}
	for i := range list {
		list[i].UUID, list[i].Host, list[i].Port = uuid, "node.invalid", 443
	}
	body := string(subscriptions.RenderTemplate(list, defaultTemplate))
	first, rest, _ := strings.Cut(body, "\n")
	raw, ok := strings.CutPrefix(first, "proxies: ")
	var proxies []map[string]any
	if !ok || json.Unmarshal([]byte(raw), &proxies) != nil || len(proxies) != len(list) {
		t.Fatal("invalid YAML flow sequence")
	}
	for i, p := range proxies {
		if p["name"] != list[i].Name || p["server"] != list[i].Host || p["port"] != float64(443) || p["udp"] != true {
			t.Fatalf("invalid proxy %d: %v", i, p)
		}
	}
	for _, p := range proxies[:2] {
		opts, _ := p["reality-opts"].(map[string]any)
		if p["type"] != "vless" || p["uuid"] != uuid || p["tls"] != true || p["servername"] != reality.SNI ||
			p["client-fingerprint"] != "chrome" || opts["public-key"] != reality.PublicKey || opts["short-id"] != reality.ShortID ||
			opts["support-x25519mlkem768"] != true {
			t.Fatal(p)
		}
	}
	x, tcp, ss, hy := proxies[0], proxies[1], proxies[2], proxies[3]
	opts, _ := x["xhttp-opts"].(map[string]any)
	if x["network"] != "xhttp" || opts["path"] != "/x" || opts["mode"] != "auto" || x["flow"] != nil ||
		tcp["network"] != "tcp" || tcp["flow"] != list[1].Flow || tcp["xhttp-opts"] != nil {
		t.Fatal(x, tcp)
	}
	if ss["type"] != "ss" || ss["cipher"] != list[2].SSMethod || ss["password"] != key+":fOTSjlGUhR8ZPdGf+cngx7epXZDHiJ+jgxSMjUYJIDY=" ||
		hy["type"] != "hysteria2" || hy["password"] != uuid || hy["sni"] != "example.org" || hy["obfs"] != "salamander" || hy["obfs-password"] != "a: #b" {
		t.Fatal(ss, hy)
	}
	const group = `proxy-groups:
  - name: 线路选择
    type: select
    proxies:
      - "X: #1"
      - "Vision"
      - "SS"
      - "HY"
      - REJECT

rules:
`
	if strings.Contains(rest, "\t") || strings.Contains(rest, "{{") || strings.Contains(rest, "\nproxies:") ||
		!strings.Contains(rest, "\ndns:\n  enable: true\n") || !strings.Contains(rest, "\n  nameserver:\n    - ") ||
		strings.Count(rest, "\n"+group) != 1 || !strings.HasSuffix(strings.TrimSpace(rest), "\n  - MATCH,线路选择") {
		t.Fatal("invalid DNS, proxy group or rule structure")
	}
}

func TestSubscriptionTemplate(t *testing.T) {
	now := time.Now()
	s, h := extensionService(t, &now)
	path := "/subscriptions/template"
	if _, err := s.DB.Exec("INSERT INTO members VALUES('m','test'); INSERT INTO access_links VALUES('m','ABCDEFGHIJKLMNOPQRSTUVWXYZ','BCDEFGHIJKLMNOPQRSTUVWXYZA',0)"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(request(t, h, "GET", path, "", 200), "{{ALL_PROXIES}}") {
		t.Fatal("missing default")
	}
	request(t, h, "PUT", path, `{"yaml":" "}`, 400)
	get := func() string { return request(t, s.Public(), "GET", "/mihomo/ABCDEFGHIJKLMNOPQRSTUVWXYZ", "", 200) }
	initial := get()
	for _, part := range []string{"proxies: []", "allow-lan: false", "enhanced-mode: fake-ip", "DOMAIN-SUFFIX,lan,DIRECT", "IP-CIDR,192.168.0.0/16,DIRECT", "IP-CIDR6,fc00::/7,DIRECT", "GEOSITE,cn,DIRECT", "MATCH,线路选择"} {
		if !strings.Contains(initial, part) || strings.Contains(initial, "{{") {
			t.Fatalf("invalid default around %s", part)
		}
	}
	request(t, h, "PUT", path, `{"yaml":"mode: direct"}`, 204)
	if v := get(); v != "proxies: []\nmode: direct" {
		t.Fatal(v)
	}
	rendered := string(subscriptions.RenderTemplate([]subscriptions.Client{{Name: "a: b"}, {Name: "two"}}, defaultTemplate))
	if !strings.Contains(rendered, `- "a: b"`) || !strings.Contains(rendered, `- "two"`) {
		t.Fatal(rendered)
	}
	request(t, h, "DELETE", path, "", 204)
	if v := get(); v != initial {
		t.Fatal(v)
	}
}
