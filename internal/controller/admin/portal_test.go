package admin

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"raydeck/internal/controller/subscriptions"
	"raydeck/internal/protocol"
)

const portalSub = "/sub/ABCDEFGHIJKLMNOPQRSTUVWXYZ"
const portalLookup = "/lookup/BCDEFGHIJKLMNOPQRSTUVWXYZA"

func portalFixture(t *testing.T) Service {
	t.Helper()
	now := time.Unix(1800000000, 0)
	s, _ := extensionService(t, &now)
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := s.DB.Exec(q, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO members VALUES('m','private-member'),('other','private-other');
 INSERT INTO member_meta(member_id,note) VALUES('m','private-note');
 INSERT INTO access_links VALUES('m','ABCDEFGHIJKLMNOPQRSTUVWXYZ','BCDEFGHIJKLMNOPQRSTUVWXYZA',123);
 INSERT INTO nodes(id,major,minor,last_seen) VALUES('private-edge',1,4,1800000000000),('private-exit',1,4,1800000000000),('private-backup',0,0,0);
 INSERT INTO node_certificates VALUES('private-edge','private-cn');
 INSERT INTO node_meta(node_id,region) VALUES('private-edge','HK'),('private-exit','JP'),('private-backup','private-region');
 INSERT INTO routes VALUES('private-route','basic','private-edge','private-inbound'),('private-spare','basic','private-backup','private-tag');
 INSERT INTO node_carrier_routes(node_id,probed_at,payload_json) VALUES('private-edge',111,'{"routes":[{"slot":"ct4","line":"CN2 GIA","tier":"premium","asn":"AS99999","detail":"192.0.2.5"},{"slot":"cm6","line":"未知"}]}');
 INSERT INTO managed_exits(id,node_id,name,tag,protocol,listen_port,address,credential) VALUES('me','private-exit','Tokyo','private-managed','socks',59876,'192.0.2.1','private-password');
 INSERT INTO outbounds(id,tag,name,protocol,address,port,config_json,created_at,updated_at) VALUES
 ('a','private-managed','Tokyo','socks','192.0.2.1',59876,'{"secret":"private-value"}',1,1),
 ('b','private-external','External','socks','192.0.2.2',59877,'{}',1,1),
 ('c','private-hidden','private-forbidden','socks','192.0.2.3',59878,'{}',1,1);
 INSERT INTO outbound_meta(outbound_id,source,managed_exit_id,sort_order) VALUES('a','managed','me',1),('b','external',NULL,2);
 INSERT INTO outbound_nodes VALUES('a','private-edge'),('b','private-edge'),('c','private-edge');
 INSERT INTO routing_rules(id,name,priority,outbound_tag,created_at,updated_at) VALUES
 ('x','Video',5,'private-managed',1,1),('y','Apps',2,'private-managed',1,1),('z','Video',6,'private-managed',1,1),('hidden','private-rule',3,'private-hidden',1,1),('hidden2','private-rule2',4,'private-managed',1,1);
 INSERT INTO routing_rule_nodes SELECT id,'private-edge' FROM routing_rules WHERE id IN ('x','y','z','hidden','hidden2');
 INSERT INTO routing_rule_members VALUES('x','m'),('hidden','other'),('hidden2','other');
 INSERT INTO node_routing_status(node_id,payload_json) VALUES('private-edge','{"rules":[{"ruleTag":"raydeck:x","outboundTag":"private-managed"},{"ruleTag":"y"},{"ruleTag":"z"},{"ruleTag":"hidden"},{"ruleTag":"hidden2"}],"outbounds":[{"tag":"private-managed","address":"192.0.2.1","reachable":true,"latencyMs":65,"loss":0.1,"txBps":22,"rxBps":33,"checkedAt":1234}]}')`)
	seat, err := s.Open(t.Context(), Opening{MemberID: "m", GroupID: "basic", Quota: 100, Expires: now.AddDate(0, 1, 0).UnixMilli()})
	if err != nil {
		t.Fatal(err)
	}
	exec(`INSERT INTO assignments(id,seat_id,group_id,route_id,backup_route_id,exit_policy,started_at) VALUES('private-assignment',?,'basic','private-route','private-spare','private-external',1)`, seat)
	exec(`INSERT INTO pending_assignments(id,seat_id,group_id,route_id,exit_policy,created_at) VALUES('private-pending',?,'basic','private-spare','direct',2)`, seat)
	exec(`INSERT INTO policies(assignment,seat_id,route_id,exit_policy,state,payload) VALUES('private-assignment',?,'private-route','private-external','applied','{}')`, seat)
	return s
}

func portalGet(h http.Handler, path string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", path, nil)
	r.Header.Set("Accept", "text/html")
	h.ServeHTTP(w, r)
	return w
}

func nodeFixture(t *testing.T) Service {
	t.Helper()
	s := portalFixture(t)
	portalExec(t, s, `INSERT INTO policies(assignment,seat_id,route_id,exit_policy,state,payload,staged)
 SELECT id,seat_id,route_id,exit_policy,'pending','{}',1 FROM pending_assignments;
 INSERT INTO identities VALUES('private-assignment','854f7425-070b-4abc-adc7-62c72995d777','xtls-rprx-vision'),('private-pending','spare-password','');
 INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES
 ('private-route','node.invalid',57891,'sni.invalid','node-public-key','abcd'),
 ('private-spare','192.0.2.85',57892,'','','')`)
	return s
}

func checkNodePrivacy(t *testing.T, body string) {
	t.Helper()
	body = html.UnescapeString(body)
	for _, secret := range []string{`"nodeUri"`, "vless://", "trojan://", "vmess://", "ss://", "hysteria2://",
		"854f7425-070b-4abc-adc7-62c72995d777", "node.invalid", "57891", "node-public-key", "sni.invalid",
		"spare-password", "private-inbound", "192.0.2.85", "57892", "obfs-password-test", "MDEyMzQ1Njc4OWFiY2RlZg"} {
		if strings.Contains(body, secret) {
			t.Fatal("response leaked node details")
		}
	}
}

func checkPortalNode(t *testing.T, h http.Handler, path, protocol string) {
	t.Helper()
	w := portalGet(h, path)
	body := w.Body.String()
	checkNodePrivacy(t, body)
	if strings.HasPrefix(w.Header().Get("Content-Type"), "text/html") {
		_, rest, _ := strings.Cut(body, `data-telemetry="`)
		attr, _, _ := strings.Cut(rest, `"`)
		body = html.UnescapeString(attr)
	}
	var data subscriptions.PortalTelemetry
	if w.Code != 200 || json.Unmarshal([]byte(body), &data) != nil || len(data.Statements) != 1 {
		t.Fatalf("missing portal snapshot (HTTP %d)", w.Code)
	}
	v := data.Statements[0]
	if (v.NodeTransport != "") != (protocol != "") || strings.Contains(body, `"nodeTransport"`) != (protocol != "") {
		t.Fatal("unexpected transport metadata")
	}
	if v.NodeExportable != (protocol != "") || v.NodeProtocol != protocol ||
		strings.Contains(body, `"nodeExportable"`) != (protocol != "") || strings.Contains(body, `"nodeProtocol"`) != (protocol != "") {
		t.Fatal("unexpected export metadata")
	}
}

func exportNode(t *testing.T, h http.Handler, sub, group, protocol string) string {
	t.Helper()
	w := portalGet(h, sub+"?format=node&group="+group)
	if protocol == "" {
		checkNodePrivacy(t, w.Body.String())
		if w.Code != 404 || strings.Contains(w.Body.String(), "nodeExportable") {
			t.Fatal("expected node export to be unavailable")
		}
		return ""
	}
	var node struct{ ID, Group, Protocol, URI string }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &node) != nil || node.ID == "" || node.Group != group || node.Protocol != protocol || node.URI == "" {
		t.Fatalf("invalid node export (HTTP %d)", w.Code)
	}
	for key, want := range map[string]string{"Content-Type": "application/json", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff"} {
		if w.Header().Get(key) != want {
			t.Errorf("incorrect %s", key)
		}
	}
	return node.URI
}

func TestBase64Subscription(t *testing.T) {
	s := nodeFixture(t)
	portalExec(t, s, "UPDATE endpoints SET transport='xhttp', x_mode='auto', x_path='/' WHERE route='private-route'")
	h := s.Public()
	raw := portalGet(h, portalSub+"?raw=1")
	if raw.Code != 200 || !strings.HasPrefix(raw.Body.String(), "vless://") || !strings.Contains(raw.Body.String(), "type=xhttp") {
		t.Fatal("missing raw XHTTP node")
	}
	portalExec(t, s, "UPDATE access_links SET fetched=0 WHERE member='m'")
	r := httptest.NewRequest("GET", portalSub+"?format=base64", nil)
	r.Header.Set("User-Agent", "Mihomo")
	r.Header.Set("Accept", "text/html")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 200 || w.Body.String() != base64.StdEncoding.EncodeToString(raw.Body.Bytes()) ||
		w.Header().Get("Content-Type") != "text/plain; charset=utf-8" {
		t.Fatal("explicit Base64 format must override HTML and client detection")
	}
	for _, k := range []string{"Subscription-Userinfo", "Profile-Title", "Profile-Web-Page-Url"} {
		if w.Header().Get(k) == "" || w.Header().Get(k) != raw.Header().Get(k) {
			t.Errorf("unexpected %s", k)
		}
	}
	var fetched int64
	if err := s.DB.QueryRow("SELECT fetched FROM access_links WHERE member='m'").Scan(&fetched); err != nil || fetched != s.Now().UnixMilli() {
		t.Fatal("Base64 fetch was not tracked", err)
	}
	if !strings.Contains(portalGet(h, portalSub+"?format=telemetry").Body.String(), `"nodeTransport":"xhttp"`) {
		t.Fatal("missing XHTTP transport")
	}
	portalExec(t, s, "UPDATE policies SET revoked=1")
	if empty := portalGet(h, portalSub+"?format=base64"); empty.Code != 200 || empty.Body.Len() != 0 {
		t.Fatal("expected empty subscription")
	}
}

func TestPortalSameGroupSeats(t *testing.T) {
	h := sameGroupFixture(t).Public()
	w := portalGet(h, portalSub+"?format=telemetry")
	checkNodePrivacy(t, w.Body.String())
	var data subscriptions.PortalTelemetry
	if json.Unmarshal(w.Body.Bytes(), &data) != nil || len(data.Statements) != 3 {
		t.Fatal("missing seats")
	}
	v := data.Statements
	if v[0].ID != "!idle" || v[0].NodeExportable || v[1].ID == "" || !v[1].NodeExportable || v[2].ID != "~second" || !v[2].NodeExportable {
		t.Fatal("wrong export metadata")
	}
	for _, i := range []int{1, 2} {
		query := "seat=" + v[i].ID
		w = portalGet(h, portalSub+"?format=node&"+query)
		var node struct{ ID, Group, Protocol, URI string }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &node) != nil || node.ID != v[i].ID || node.Group != "basic" || node.Protocol != "vless" || node.URI != portalGet(h, portalSub+"?raw=1&"+query).Body.String() {
			t.Fatal(query)
		}
		if i == 1 && node.URI != exportNode(t, h, portalSub, "basic", "vless") {
			t.Fatal("unstable group export")
		}
	}
	for _, q := range []string{"seat=", "seat=foreign", "seat=!idle", "seat=~second&seat=~second", "seat=~second&group=basic", "seat=&group=basic", "seat=~second&group="} {
		if w := portalGet(h, portalSub+"?format=node&"+q); w.Code != 404 {
			t.Fatal(q, w.Code)
		}
	}
}

func TestPortalNodeExport(t *testing.T) {
	for _, tc := range []struct{ protocol, want, prefix string }{
		{"", "vless", "vless://"}, {"vless", "vless", "vless://"}, {"trojan", "trojan", "trojan://"},
		{"vmess", "vmess", "vmess://"}, {"shadowsocks", "shadowsocks", "ss://2022-blake3-aes-128-gcm:"}, {"hysteria", "hysteria", "hysteria2://"},
	} {
		t.Run(tc.protocol, func(t *testing.T) {
			s := nodeFixture(t)
			portalExec(t, s, `UPDATE endpoints SET protocol=?,ss_method='2022-blake3-aes-128-gcm',ss_server_key='MDEyMzQ1Njc4OWFiY2RlZg==',hy_obfs_password='obfs-password-test' WHERE route='private-route'`, tc.protocol)
			h := s.Public()
			for _, suffix := range []string{"", "?format=telemetry"} {
				checkPortalNode(t, h, portalSub+suffix, tc.want)
				checkPortalNode(t, h, portalLookup+suffix, "")
			}
			bill := httptest.NewRecorder()
			h.ServeHTTP(bill, httptest.NewRequest("GET", portalLookup, nil))
			if bill.Code != 200 || !json.Valid(bill.Body.Bytes()) || strings.Contains(bill.Body.String(), "nodeExportable") || strings.Contains(bill.Body.String(), "nodeProtocol") || strings.Contains(bill.Body.String(), "nodeTransport") {
				t.Fatal("unexpected lookup billing JSON")
			}
			checkNodePrivacy(t, bill.Body.String())
			exportNode(t, h, portalLookup, "basic", "")
			for _, group := range []string{"", "unknown", "private-spare", "private-pending"} {
				exportNode(t, h, portalSub, group, "")
			}
			uri := exportNode(t, h, portalSub, "basic", tc.want)
			var fetched int64
			if err := s.DB.QueryRow("SELECT fetched FROM access_links WHERE member='m'").Scan(&fetched); err != nil || fetched != 123 {
				t.Fatal("node export changed fetched")
			}
			raw := portalGet(h, portalSub+"?raw=1")
			if raw.Code != 200 || raw.Body.String() != uri || !strings.HasPrefix(uri, tc.prefix) || strings.Contains(uri, "spare-password") || strings.Contains(uri, "192.0.2.85") {
				t.Fatal("export does not match the current subscription")
			}
			checkSubscriptionNames(t, s, h, []string{"🇭🇰 private-inbound"})
		})
	}
}

func TestPortalNodeUnavailable(t *testing.T) {
	for name, query := range map[string]string{
		"paused":      "UPDATE seats SET manual_pause=1",
		"expired":     "",
		"exhausted":   "UPDATE usage_periods SET upload_bytes=100",
		"blocked":     "UPDATE seats SET ip_block_until=1800000000001",
		"revoked":     "UPDATE policies SET revoked=1 WHERE assignment='private-assignment'",
		"pending":     "UPDATE policies SET state='pending'",
		"failed":      "UPDATE policies SET state='failed' WHERE assignment='private-assignment'",
		"unassigned":  "UPDATE assignments SET ended_at=2",
		"pendingOnly": "DELETE FROM endpoints WHERE route='private-route'",
	} {
		t.Run(name, func(t *testing.T) {
			s := nodeFixture(t)
			if name == "expired" {
				later := s.Now().AddDate(0, 2, 0)
				s.Now = func() time.Time { return later }
			} else {
				portalExec(t, s, query)
			}
			h := s.Public()
			checkPortalNode(t, h, portalSub, "")
			checkPortalNode(t, h, portalSub+"?format=telemetry", "")
			exportNode(t, h, portalSub, "basic", "")
		})
	}
}

func TestPortalNodeIsolation(t *testing.T) {
	s := nodeFixture(t)
	other, err := s.links(t.Context(), "other", "")
	if err != nil {
		t.Fatal(err)
	}
	otherSub := "/sub/" + other.Subscription
	for _, group := range []string{"constructor", "other-only"} {
		portalExec(t, s, `INSERT INTO routes VALUES(?,?,'private-edge',?)`, group, group, group)
		portalExec(t, s, `INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES(?,'example.invalid',443,'','','')`, group)
	}
	for _, tc := range []struct{ member, group, route string }{{"m", "constructor", "constructor"}, {"other", "basic", "private-route"}, {"other", "other-only", "other-only"}} {
		seat, err := s.Open(t.Context(), Opening{MemberID: tc.member, GroupID: tc.group, Quota: 100})
		if err != nil {
			t.Fatal(err)
		}
		portalExec(t, s, `INSERT INTO assignments(id,seat_id,group_id,route_id,exit_policy,started_at) VALUES(?,?,?,?,'direct',1)`, seat, seat, tc.group, tc.route)
		portalExec(t, s, `INSERT INTO policies(assignment,seat_id,route_id,exit_policy,state,payload) VALUES(?,?,?,'direct','applied','{}')`, seat, seat, tc.route)
		portalExec(t, s, `INSERT INTO identities VALUES(?,?,'')`, seat, tc.member+"-"+tc.group)
	}
	h := s.Public()
	for _, tc := range []struct{ sub, group, credential string }{
		{portalSub, "basic", "854f7425-070b-4abc-adc7-62c72995d777"}, {portalSub, "constructor", "m-constructor"},
		{otherSub, "basic", "other-basic"}, {otherSub, "other-only", "other-other-only"},
	} {
		uri := exportNode(t, h, tc.sub, tc.group, "vless")
		if !strings.HasPrefix(uri, "vless://"+tc.credential+"@") || !slices.Contains(strings.Split(portalGet(h, tc.sub+"?raw=1").Body.String(), "\n"), uri) {
			t.Fatal("wrong member or seat")
		}
	}
	exportNode(t, h, portalSub, "other-only", "")
	exportNode(t, h, otherSub, "constructor", "")
}

func TestPortalPrivacy(t *testing.T) {
	s := portalFixture(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/nodes":
			fmt.Fprint(w, `{"nodes":[{"id":1,"name":"PRIVATE-CN secret-probe","online":true,"month_rx":987654321,"total_tx":987654322,"metrics":{"cpu":10.16,"mem_used":1,"mem_total":3,"disk_used":987654323,"net_rx":11}},{"id":2,"name":"private-exit","online":true,"metrics":{"cpu":33}}]}`)
		case "/api/nodes/1/metrics":
			fmt.Fprint(w, `{"probes":{"1":"电信 secret-probe","2":"unicom6"},"ping":[{"ts":10,"task_id":1,"latency":30},{"ts":11,"task_id":2,"latency":41}]}`)
		default:
			fmt.Fprint(w, `{"probes":{"3":"private-edge"},"ping":[{"ts":10,"task_id":3,"latency":89.6}],"loss":{"3":0.2}}`)
		}
	}))
	defer upstream.Close()
	s.MonitorOrigin = upstream.URL
	h := s.Public()
	check := func(w *httptest.ResponseRecorder) {
		t.Helper()
		if w.Code != 200 {
			t.Fatal(w.Code)
		}
		body := strings.ToLower(html.UnescapeString(w.Body.String()))
		for _, secret := range []string{"private-", "secret-probe", "192.0.2.", "59876", "59877", "98765432", "as99999", "month_rx", "total_tx", "disk_used", upstream.URL} {
			if strings.Contains(body, secret) {
				t.Fatalf("leaked %s", secret)
			}
		}
	}
	poll := func(path string) subscriptions.Statement {
		t.Helper()
		w := portalGet(h, path+"?format=telemetry&raw=1")
		check(w)
		var data subscriptions.PortalTelemetry
		if w.Header().Get("Content-Type") != "application/json" || json.Unmarshal(w.Body.Bytes(), &data) != nil || !data.MonitorAvailable || len(data.Statements) != 1 {
			t.Fatal(w.Body.String())
		}
		return data.Statements[0]
	}
	for _, path := range []string{portalSub, portalLookup} {
		st := poll(path)
		n := st.Node
		if n == nil || n.Region != "HK" || n.Status != "online" || n.Metrics == nil || n.Metrics.CPU != 10.2 || n.Metrics.MemoryPct != 33.3 || n.Metrics.NetRxBps != 11 || n.CarrierProbedAt != 111 || len(n.Carriers) != 3 {
			t.Fatalf("node %+v", n)
		}
		c := n.Carriers
		if c[0].Line != "CN2 GIA" || len(c[0].History) != 1 || c[0].History[0].TS != 10000 || c[1].Slot != "cu6" || !c[1].IPv6 || c[2].Slot != "cm6" || c[2].Line != "" {
			t.Fatal(c)
		}
		if len(st.Exits) != 2 || st.Exits[1].Name != "External" || st.Exits[1].Managed || st.Exits[1].Probed {
			t.Fatal(st.Exits)
		}
		e := st.Exits[0]
		if !e.Managed || !e.Online || e.Region != "JP" || e.ExitMetrics == nil || e.ExitMetrics.CPU != 33 || !e.Probed || !e.Reachable || e.LatencyMs != 65 || e.TxBps == nil || *e.TxBps != 22 || len(e.Rules) != 0 {
			t.Fatal(e)
		}
		w := portalGet(h, path)
		check(w)
		csp := w.Header().Get("Content-Security-Policy")
		if !strings.Contains(csp, "connect-src 'self'") || !strings.Contains(csp, "img-src data:;") {
			t.Fatal(w.Header())
		}
		_, rest, found := strings.Cut(w.Body.String(), `data-telemetry="`)
		raw, _, closed := strings.Cut(rest, `"`)
		var embedded subscriptions.PortalTelemetry
		if !found || !closed || json.Unmarshal([]byte(html.UnescapeString(raw)), &embedded) != nil || !embedded.MonitorAvailable || len(embedded.Statements) != 1 || len(embedded.Statements[0].Exits) != 2 || !strings.Contains(html.UnescapeString(w.Body.String()), `data-telemetry-url="?format=telemetry"`) {
			t.Fatal("missing embedded snapshot or polling URL")
		}
	}
	for _, path := range []string{"/lookup/ABCDEFGHIJKLMNOPQRSTUVWXYZ", "/sub/BCDEFGHIJKLMNOPQRSTUVWXYZA"} {
		if portalGet(h, path+"?format=telemetry").Code != 404 {
			t.Fatal("wrong token scope")
		}
	}
	var fetched int64
	if err := s.DB.QueryRow(`SELECT fetched FROM access_links`).Scan(&fetched); err != nil || fetched != 123 {
		t.Fatal(fetched, err)
	}
	if _, err := s.DB.Exec(`UPDATE node_routing_status SET payload_json=json_remove(payload_json,'$.outbounds')`); err != nil {
		t.Fatal(err)
	}
	if e := poll(portalSub).Exits[0]; e.LatencyMs != 90 || e.Loss == nil || *e.Loss != 0.2 {
		t.Fatal(e)
	}
	for _, q := range []string{`UPDATE managed_exits SET enabled=0`, `UPDATE managed_exits SET enabled=1,node_id='private-edge'`, `DELETE FROM outbound_nodes WHERE outbound_id='a'`} {
		if _, err := s.DB.Exec(q); err != nil {
			t.Fatal(err)
		}
		if exits := poll(portalLookup).Exits; len(exits) != 1 || exits[0].Name != "External" {
			t.Fatal(exits)
		}
	}
	if _, err := s.DB.Exec(`UPDATE assignments SET exit_policy='direct'`); err != nil {
		t.Fatal(err)
	}
	if st := poll(portalSub); st.Exits != nil {
		t.Fatal(st.Exits)
	}
}

func portalExec(t *testing.T, s Service, q string, args ...any) {
	t.Helper()
	if _, err := s.DB.Exec(q, args...); err != nil {
		t.Fatal(err)
	}
}

func portalPoll(t *testing.T, s Service) subscriptions.PortalTelemetry {
	t.Helper()
	w := portalGet(s.Public(), portalSub+"?format=telemetry")
	var data subscriptions.PortalTelemetry
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &data) != nil {
		t.Fatal(w.Code, w.Body.String())
	}
	return data
}

func syncPortalRouting(t *testing.T, s Service) {
	t.Helper()
	tx, err := s.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	view, _, err := compileRouting(t.Context(), tx, "private-edge", s.Now().UnixMilli())
	tx.Rollback()
	if err != nil {
		t.Fatal(err)
	}
	portalExec(t, s, `UPDATE node_routing_status SET applied_hash=?`, view.DesiredHash)

}

func TestPortalSensitiveLabels(t *testing.T) {
	s := portalFixture(t)
	portalExec(t, s, `UPDATE outbounds SET name=upper(tag) WHERE id='a';
 UPDATE outbounds SET address='host.example',name='HOST.example:59877' WHERE id='b';
 UPDATE node_meta SET region='HK 192.0.2.4' WHERE node_id='private-edge';
 UPDATE routing_rules SET name=CASE id WHEN 'x' THEN 'PRIVATE-CN Stream' WHEN 'y' THEN 'Route [2001:db8::2]' ELSE 'private-exit traffic' END;
 UPDATE node_carrier_routes SET payload_json='{"routes":[{"slot":"ct4","line":"CN2 192.0.2.9"},{"slot":"cu4","line":"AS9929 private-backup"},{"slot":"cm4","line":"123456789012345678901234567890123"}]}'`)
	syncPortalRouting(t, s)
	st := portalPoll(t, s).Statements[0]
	if st.Node.Region != "" || len(st.Node.Carriers) != 3 || len(st.Exits) != 2 || st.Exits[0].Name != "JP" || len(st.Exits[0].Rules) != 0 || st.Exits[1].Name != "自定义出口" {
		t.Fatal(st.Node, st.Exits)
	}
	for _, c := range st.Node.Carriers {
		if c.Line != "" {
			t.Fatal(c)
		}
	}
	portalExec(t, s, `UPDATE node_meta SET region='via PRIVATE-CN' WHERE node_id='private-exit'`)
	for _, name := range []string{"", "host.example", "gateway 192.0.2.2:59877", "[2001:db8::1]:123", "0:0:0:0:0:0:0:1", "via PRIVATE-EDGE", "private-cn proxy", "PRIVATE-EXIT US", "Tokyo gateway.example:443", "AI via private.example", "HK / port 59876", "via PRIVATE-external", "via private-managed", "via https://localhost", "via localhost:80"} {
		portalExec(t, s, "UPDATE outbounds SET name=? WHERE id='b'", name)
		exits := portalPoll(t, s).Statements[0].Exits
		if exits[0].Name != "托管落地" || exits[0].Region != "" || exits[1].Name != "自定义出口" {
			t.Fatal(name, exits)
		}
	}
}

func TestPortalLabelBoundaries(t *testing.T) {
	s := portalFixture(t)
	portalExec(t, s, `INSERT INTO nodes(id,major,minor,last_seen) VALUES('a',1,4,1),('1',1,4,1),('hk',1,4,1);
 UPDATE outbounds SET name='Japan' WHERE id='a';
 UPDATE outbounds SET address='relay',name='via RELAY' WHERE id='b';
 UPDATE node_carrier_routes SET payload_json='{"routes":[{"slot":"ct4","line":"CN2 GIA"},{"slot":"cu4","line":"CN2 via host.example"},{"slot":"cm4","line":"via PRIVATE-managed"}]}'`)
	st := portalPoll(t, s).Statements[0]
	if st.Node.Region != "HK" || len(st.Exits) != 2 || st.Exits[0].Name != "Japan" || st.Exits[1].Name != "自定义出口" {
		t.Fatal(st.Node, st.Exits)
	}
	if c := st.Node.Carriers; len(c) != 3 || c[0].Line != "CN2 GIA" || c[1].Line != "" || c[2].Line != "" {
		t.Fatal(c)
	}
	portalExec(t, s, `UPDATE node_meta SET region='HK / port 59876' WHERE node_id='private-edge';
 UPDATE outbounds SET name='Tokyo via PRIVATE-managed' WHERE id='a'`)
	st = portalPoll(t, s).Statements[0]
	if st.Node.Region != "" || st.Exits[0].Name != "JP" {
		t.Fatal(st)
	}
	secrets := portalSecrets{ids: []string{"1", "hk"}, labels: []string{"jp"}}
	if secrets.region("JP") != "" || secrets.clean("4837 2.5 倍") != "4837 2.5 倍" || secrets.clean("hk1 / HK") != "" {
		t.Fatal("label boundaries")
	}
}

func TestPortalBillingOnly(t *testing.T) {
	s := portalFixture(t)
	portalExec(t, s, `UPDATE node_routing_status SET payload_json='{"outbounds":42}'`)
	s.MonitorOrigin = "http://127.0.0.1:1"
	w := httptest.NewRecorder()
	s.Public().ServeHTTP(w, httptest.NewRequest("GET", portalLookup, nil))
	var bill []subscriptions.Statement
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &bill) != nil || len(bill) != 1 || bill[0].Quota != 100 || strings.Contains(w.Body.String(), `"node"`) || strings.Contains(w.Body.String(), `"exits"`) {
		t.Fatal(w.Code, w.Body.String())
	}
	if _, ok := monitorCache.Load(s.MonitorOrigin); ok {
		t.Fatal("billing triggered monitor")
	}
	s.MonitorOrigin = ""
	if w := portalGet(s.Public(), portalLookup); w.Code != 500 || w.Body.Len() != 0 {
		t.Fatal(w.Code, w.Body.String())
	}
}

func TestPortalCarrierSelection(t *testing.T) {
	latency := 12.0
	n := portalNode{probe: &probeNode{Online: true, Pings: []probePing{
		{Name: "ct"}, {Name: "ct", CheckedAt: 2}, {Name: "ct", CheckedAt: 2, LatencyMs: &latency}, {Name: "ct", CheckedAt: 1}, {Name: "ct", CheckedAt: 2},
	}}}
	if c := n.carriers(nil, portalSecrets{}); len(c) != 1 || c[0].CheckedAt != 2 || c[0].LatencyMs == nil {
		t.Fatal(c)
	}
}

func TestPortalPingExpiry(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			fmt.Fprint(w, `{"probes":{"1":"ct"},"ping":[{"task_id":1,"ts":1,"latency":12}]}`)
			return
		}
		w.WriteHeader(503)
	}))
	defer srv.Close()
	now := time.Unix(1800000000, 0)
	s := Service{MonitorOrigin: srv.URL, Now: func() time.Time { return now }}
	if len(s.nodePings(t.Context(), 1)) != 1 {
		t.Fatal("missing initial ping")
	}
	now = now.Add(5 * time.Minute)
	if len(s.nodePings(t.Context(), 1)) != 1 {
		t.Fatal("early expiration")
	}
	now = now.Add(time.Millisecond)
	if got := s.nodePings(t.Context(), 1); got == nil || len(got) != 0 {
		t.Fatal(got)
	}
	if got, _ := cachedPings(srv.URL, 1, now); len(got) != 0 {
		t.Fatal(got)
	}
}

func TestPortalMonitorRefreshOrder(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := calls.Add(1)
		if id == 1 {
			close(started)
			<-release
		}
		fmt.Fprintf(w, `{"nodes":[{"id":%d}]}`, id)
	}))
	defer srv.Close()
	s := Service{MonitorOrigin: srv.URL, Now: time.Now}
	done := make(chan struct{})
	go func() { defer close(done); s.fetchMonitorNodes(t.Context()) }()
	<-started
	s.fetchMonitorNodes(t.Context())
	close(release)
	<-done
	if nodes, _ := s.cachedMonitorNodes(t.Context(), false); len(nodes) != 1 || nodes[0].ID != 2 {
		t.Fatal(nodes)
	}
}

func TestPortalDefaultOutbound(t *testing.T) {
	r := portalRouting{targets: map[string]string{"id": ""}}
	v := &r.view
	v.DefaultOutbound, v.DefaultOutboundActive = "proxy", true
	v.DesiredOutbounds = []desiredOutbound{{ID: "id", Tag: "proxy"}}
	v.DesiredHash, v.AppliedHash = "new", "new"
	check := func(count int, names string) {
		t.Helper()
		got := portalExits(portalNode{}, Seat{}, "", nil, r)
		if len(got) != count || count > 0 && strings.Join(got[0].Rules, ",") != names {
			t.Fatal(got)
		}
	}
	check(1, "默认出口")
	v.AppliedHash = "old"
	check(0, "")
	for _, tag := range []string{"default-outbound", "raydeck:default-outbound"} {
		v.LiveRules = []protocol.ActiveRuleReport{{RuleTag: tag, OutboundTag: "other"}}
		check(0, "")
		v.LiveRules[0].OutboundTag = "proxy"
		check(1, "")
	}
	v.DefaultOutboundActive = false
	check(0, "")
}

func TestPortalAppliedTopology(t *testing.T) {
	s := portalFixture(t)
	read := func() subscriptions.Statement { return portalPoll(t, s).Statements[0] }
	portalExec(t, s, `UPDATE policies SET state='pending';
 UPDATE routing_rules SET inbound_tags_json='["elsewhere"]' WHERE id IN ('y','z');
 UPDATE routing_rules SET inbound_tags_json='["private-inbound"]' WHERE id='x';
 UPDATE node_routing_status SET applied_hash='old',payload_json='{"rules":[{"ruleTag":"raydeck:y"},{"ruleTag":"raydeck:z"}]}'`)
	if exits := read().Exits; exits != nil {
		t.Fatal("draft, wrong inbound or pending policy", exits)
	}
	for _, rule := range []string{`{"ruleTag":"x"}`, `{"ruleTag":"raydeck:x","outboundTag":"private-managed","inboundTag":["other"]}`, `{"ruleTag":"x","outboundTag":"private-managed","user":["other"]}`, `{"ruleTag":"x","outboundTag":"block"}`} {
		portalExec(t, s, "UPDATE node_routing_status SET payload_json=?", `{"rules":[`+rule+`]}`)
		if exits := read().Exits; exits != nil {
			t.Fatal(rule, exits)
		}
	}
	portalExec(t, s, `UPDATE node_routing_status SET payload_json='{"rules":[{"ruleTag":"raydeck:x","outboundTag":"private-managed"}],"outbounds":[{"tag":"private-managed","latencyMs":42}]}'`)
	if exits := read().Exits; len(exits) != 1 || len(exits[0].Rules) != 0 || exits[0].LatencyMs != 42 {
		t.Fatal(exits)
	}
	syncPortalRouting(t, s)
	if exits := read().Exits; len(exits) != 1 || !slices.Equal(exits[0].Rules, []string{"Video"}) {
		t.Fatal(exits)
	}
	portalExec(t, s, `UPDATE routing_rules SET inbound_tags_json='[]' WHERE id IN ('y','z')`)
	syncPortalRouting(t, s)
	if exits := read().Exits; len(exits) != 1 || !slices.Equal(exits[0].Rules, []string{"Apps", "Video"}) {
		t.Fatal("applied rule order or duplicates", exits)
	}
	portalExec(t, s, "UPDATE seats SET manual_pause=1")
	if st := read(); st.Node == nil || st.Exits != nil || !slices.Contains(st.Reasons, "paused") {
		t.Fatal(st)
	}
	portalExec(t, s, "UPDATE seats SET manual_pause=0")
	later := s.Now().AddDate(0, 2, 0)
	s.Now = func() time.Time { return later }
	if st := read(); st.Node == nil || st.Exits != nil || !slices.Contains(st.Reasons, "expired") {
		t.Fatal(st)
	}
}

func TestPortalIdentityMatch(t *testing.T) {
	s := portalFixture(t)
	portalExec(t, s, `INSERT INTO nodes(id,major,minor,last_seen) VALUES('hk1',1,4,1),('hk',1,4,1),('hk-1',1,4,1); INSERT INTO node_certificates VALUES('hk1','alias')`)
	tx, err := s.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	for _, name := range []string{"hk-1", "hk-1 probe"} {
		nodes, _, err := loadPortalNodes(t.Context(), tx, s.Now().UnixMilli(), []probeNode{{Name: name}})
		source := portalNode{probe: &probeNode{Online: true, Pings: []probePing{{Name: name, CheckedAt: 1}}}}
		if err != nil || nodes["hk"].probe != nil || source.pingTo(nodes["hk"]) != nil || nodes["hk-1"].probe == nil {
			t.Fatal(name, err)
		}
	}
	for _, tc := range []struct {
		names []string
		want  string
	}{
		{[]string{"hk1", "HK1"}, ""},
		{[]string{"hk1", "alias"}, ""},
		{[]string{"hk10", "other hk1", "hk1.example"}, ""},
		{[]string{"hk1-one", "hk1_two"}, ""},
		{[]string{"hk1 one", "alias-two"}, ""},
		{[]string{"hk1 one", "ALIAS"}, "ALIAS"},
		{[]string{"hk1-one", "alias_two", "HK1"}, "HK1"},
		{[]string{"hk10", "HK1_US"}, "HK1_US"},
	} {
		var probes []probeNode
		source := portalNode{probe: &probeNode{Online: true}}
		for _, name := range tc.names {
			probes = append(probes, probeNode{Name: name})
			source.probe.Pings = append(source.probe.Pings, probePing{Name: name, CheckedAt: 1})
		}
		nodes, _, err := loadPortalNodes(t.Context(), tx, s.Now().UnixMilli(), probes)
		n := nodes["hk1"]
		if err != nil {
			t.Fatal(err)
		}
		var probe, ping string
		if n.probe != nil {
			probe = n.probe.Name
		}
		if p := source.pingTo(n); p != nil {
			ping = p.Name
		}
		if probe != tc.want || ping != tc.want {
			t.Fatal(tc, probe, ping)
		}
	}
}

func TestPortalMonitorCooldownAndExpiry(t *testing.T) {
	s := portalFixture(t)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 2 {
			fmt.Fprint(w, `{"nodes":[{"id":1,"name":"private-edge","online":false}]}`)
			return
		}
		w.WriteHeader(503)
	}))
	defer upstream.Close()
	s.MonitorOrigin = upstream.URL
	now := s.Now()
	s.Now = func() time.Time { return now }
	for range 3 {
		if portalPoll(t, s).MonitorAvailable {
			t.Fatal("failed monitor available")
		}
	}
	if calls.Load() != 1 {
		t.Fatal(calls.Load())
	}
	now = now.Add(15 * time.Second)
	if !portalPoll(t, s).MonitorAvailable || calls.Load() != 2 {
		t.Fatal("no retry")
	}
	now = now.Add(2 * time.Minute)
	if !portalPoll(t, s).MonitorAvailable || calls.Load() != 3 {
		t.Fatal("missing last usable snapshot")
	}
	now = now.Add(time.Millisecond)
	if d := portalPoll(t, s); d.MonitorAvailable || d.Statements[0].Node.Metrics != nil || calls.Load() != 3 {
		t.Fatal("expired data during cooldown", d)
	}
	if nodes, at := s.cachedMonitorNodes(t.Context(), false); nodes != nil || at != 0 {
		t.Fatal(nodes, at)
	}
	w := httptest.NewRecorder()
	s.monitor(w, httptest.NewRequest("GET", "/monitor", nil))
	if w.Code != 502 || calls.Load() != 4 {
		t.Fatal("admin request suppressed")
	}
}

func TestPortalNoAssignedSeat(t *testing.T) {
	s := portalFixture(t)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); w.WriteHeader(503) }))
	defer upstream.Close()
	s.MonitorOrigin = upstream.URL
	portalExec(t, s, "UPDATE assignments SET ended_at=2")
	if st := portalPoll(t, s).Statements[0]; st.Node != nil || st.Exits != nil {
		t.Fatal(st)
	}
	portalExec(t, s, "UPDATE access_links SET member='other'")
	if d := portalPoll(t, s); len(d.Statements) != 0 || calls.Load() != 0 {
		t.Fatal(d, calls.Load())
	}
	if w := portalGet(s.Public(), portalLookup); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if _, ok := monitorCache.Load(upstream.URL); ok {
		t.Fatal("unexpected background refresh")
	}
}

func TestPortalNonblocking(t *testing.T) {
	s := portalFixture(t)
	if body := portalGet(s.Public(), portalLookup+"?format=telemetry").Body.String(); !strings.Contains(body, `"monitorAvailable":false`) {
		t.Fatal(body)
	}
	var calls atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(started)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
			fmt.Fprint(w, `{"nodes":[{"id":1,"name":"private-edge","online":false}]}`)
			return
		}
		<-r.Context().Done()
	}))
	defer upstream.Close()
	s.MonitorOrigin = upstream.URL
	h := s.Public()
	start := time.Now()
	w := portalGet(h, portalSub)
	if w.Code != 200 || time.Since(start) > time.Second {
		t.Fatal(w.Code, time.Since(start))
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("no warmup")
	}
	for range 5 {
		s.cachedMonitorNodes(t.Context(), false)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if nodes, _ := s.cachedMonitorNodes(ctx, true); nodes != nil {
		t.Fatal(nodes)
	}
	close(release)
	if body := portalGet(h, portalLookup+"?format=telemetry").Body.String(); !strings.Contains(body, `"metrics":{"online":false`) || calls.Load() != 1 {
		t.Fatal(body, calls.Load())
	}
	s.Now = func() time.Time { return time.Unix(1800000015, 0) }
	start = time.Now()
	nodes, at := s.cachedMonitorNodes(t.Context(), true)
	if len(nodes) != 1 || at != 1800000000000 || calls.Load() != 2 || time.Since(start) > 3500*time.Millisecond {
		t.Fatal(nodes, at, calls.Load(), time.Since(start))
	}
}
