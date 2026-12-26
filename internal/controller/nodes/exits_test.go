package nodes

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"raydeck/internal/controller/admin"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"strings"
	"testing"
	"time"
)

func TestExitSyncAndWhitelist(t *testing.T) {
	db, err := migrations.Open(":memory:", controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	now := time.Now()
	signal := new(Signal)
	s := Service{DB: db, Signal: signal, Now: func() time.Time { return now }}

	a := admin.Service{DB: db, Now: s.Now, Notify: signal.Notify}
	api, agent := a.Handler(), s.Handler()
	cert := &x509.Certificate{Subject: pkix.Name{CommonName: "n"}}
	call := func(h http.Handler, method, path, body string, want int) string {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{cert}}}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s got %d want %d: %s", path, w.Code, want, w.Body.String())
		}
		return w.Body.String()
	}
	check := func(body, part string) {
		t.Helper()
		if !strings.Contains(body, part) {
			t.Fatalf("missing %s in %s", part, body)
		}
	}
	hello := func(id, fields string, status int) string {
		cert.Subject.CommonName = id
		return call(agent, "POST", protocol.Path, `{"major":1,"minor":4,"capabilities":["managed-v1","config-v1","exit-v1","firewall-v1","firewall-whitelist-v1"]`+fields+"}", status)
	}
	exec := func(q string) {
		t.Helper()
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	legacy := call(agent, "POST", protocol.Path, `{"major":1,"minor":3,"capabilities":["managed-v1","config-v1","exit-v1","firewall-v1","firewall-whitelist-v1"]}`, 200)
	if strings.Contains(legacy, "exit-v1") || strings.Contains(legacy, "firewall-whitelist-v1") {
		t.Fatal(legacy)
	}
	check(legacy, "firewall-v1")
	wake := signal.watch()
	hello("edge", `,"publicIps":["2600::1","8.8.8.8","8.8.8.8"],"localIps":["2600::1"]`, 200)
	select {
	case <-wake:
	default:
		t.Fatal("missing wakeup")
	}
	wake = signal.watch()
	hello("edge", `,"publicIps":["8.8.8.8","2600::1"]`, 200)
	hello("edge", `,"localIps":["2600::2"]`, 200)
	hello("edge", `,"publicIps":["10.0.0.1"]`, 400)
	select {
	case <-wake:
		t.Fatal("redundant notification")
	default:
	}
	hello("old", "", 200)
	exec(`INSERT INTO routes VALUES('r','g','old','in'); INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES('r','1.1.1.1',443,'','','')`)
	check(hello("n", "", 200), "firewall-whitelist-v1")
	exec(`INSERT INTO node_meta(node_id,role) VALUES('n','exit')`)
	list := call(http.HandlerFunc(s.List), "GET", "/api/nodes", "", 200)
	for _, key := range []string{`"localIps":["2600::2"]`, `"publicIps":["8.8.8.8","2600::1"]`, `"exitCapable":true`, `"firewallWhitelistCapable":true`} {
		check(list, key)
	}
	config := func() string { return call(agent, "GET", protocol.ConfigPath, "", 200) }
	ack := func(data string, status int) { t.Helper(); call(agent, "POST", protocol.ConfigPath, data, status) }
	exits := func() string { return call(api, "GET", "/exits", "", 200) }
	post := func(body string, status int) string { t.Helper(); return call(api, "POST", "/exits", body, status) }
	const sync = "/nodes/n/exits/sync"
	const prefix = `{"name":"local","tag":"local","protocol":"socks","credential":"u:p","nodeId":"n","listenPort":40001`
	const base = prefix + `,"listenIp":"2600:0::3","outboundIpv4":"1.2.3.4","outboundIpv6":"2600:0::4"`
	for _, bad := range []string{`"ipStrategy":"ipv4_only"`, `"ipStrategy":"ipv6_only"`, `"whitelistExtraIps":["::/0"]`, `"whitelistMode":"bad"`} {
		post(base+","+bad+"}", 400)
	}
	for _, bad := range []string{`"listenIp":"::1"`, `"outboundIpv4":"::1"`, `"outboundIpv6":"1.2.3.4"`, `"outboundIpv6":"2600::1%eth0"`} {
		post(prefix+","+bad+"}", 400)
	}
	for _, cred := range []string{"", "user", ":pass", "user:", "u:p w", "u:p\n", "u:\u2003"} {
		post(strings.Replace(prefix, `"u:p"`, fmt.Sprintf("%q", cred), 1)+"}", 400)
	}
	for _, proto := range []string{"ss2022", "vless"} {
		post(strings.Replace(strings.Replace(prefix, "socks", proto, 1), "u:p", "bad value", 1)+"}", 400)
	}
	post(base+`,"whitelistExtraIps":["10.0.1.2/16"]}`, 201)
	var views []struct{ ID string }
	if err := json.Unmarshal([]byte(exits()), &views); err != nil || len(views) != 1 {
		t.Fatal(err)
	}
	path := "/exits/" + views[0].ID
	check(exits(), `"address":"2600::3"`)
	check(exits(), `"syncState":"pending"`)
	check(call(api, "POST", sync, "", 409), "node_busy")
	seq := signal.Seq()
	req := httptest.NewRequest("GET", protocol.ConfigPath, nil)
	req.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{cert}}}
	rec := httptest.NewRecorder()
	agent.ServeHTTP(rec, req)
	if rec.Header().Get(wakeHeader) != fmt.Sprint(seq) {
		t.Fatal(rec.Header())
	}
	signal.Notify()
	pull := httptest.NewRequest("POST", protocol.PullPath, strings.NewReader("{}"))
	pull.TLS = req.TLS
	pull.Header.Set(wakeHeader, rec.Header().Get(wakeHeader))
	pull.Header.Set("X-Raydeck-Wait", "1")
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	pol := httptest.NewRecorder()
	agent.ServeHTTP(pol, pull.WithContext(ctx))
	if pol.Code != 200 || strings.TrimSpace(pol.Body.String()) != "[]" {
		t.Fatal(pol.Code, pol.Body.String())
	}
	first := config()
	check(first, `"outboundIpv6":"2600::4"`)
	check(first, `"sources":["1.1.1.1","8.8.8.8","10.0.0.0/16","2600::1"]`)
	check(first, `"protocol":"udp"`)
	hello("n", "", 200)
	if first != config() {
		t.Fatal("reconnect changed pending version")
	}
	call(agent, "POST", protocol.Path, `{"major":2,"minor":4}`, 409)
	call(agent, "POST", protocol.Path, `{"major":1,"minor":4,"capabilities":["managed-v1","config-v1"]}`, 200)
	check(config(), `"version":0`)
	check(call(api, "POST", sync, "", 409), "exit_unsupported")
	check(exits(), `"syncState":"unsupported"`)
	const applied = `{"version":1,"applied":true}`
	ack(applied, 409)
	hello("n", "", 200)
	ack(`{"version":2,"applied":true}`, 409)
	ack(applied, 204)
	ack(applied, 204)
	ack(`{"version":1,"applied":false}`, 409)
	check(exits(), `"syncState":"applied"`)
	call(agent, "POST", protocol.FirewallStatusPath, `{"state":"active","reportedAt":10,"whitelistedPorts":[{"port":40001,"protocol":"tcp","listenIp":"2600::3","sources":["2600::1"]}]}`, 204)
	detail := call(api, "GET", "/nodes/n/detail", "", 200)
	for _, key := range []string{`"whitelistedPorts":[{"port":40001`, `"listenIp":"2600::3"`, `"outboundIpv4":"1.2.3.4"`, `"effectiveWhitelistIps":[`, `"publicIps":[]`, `"localIps":[]`, `"exitCapable":true`, `"firewallWhitelistCapable":true`} {
		check(detail, key)
	}
	if strings.Contains(detail, "u:p") {
		t.Fatal("credential in detail")
	}
	exec(`INSERT INTO node_core_jobs(id,node_id,action,created_at,updated_at) VALUES('j','n','restart_xray',1,1)`)
	check(call(api, "POST", sync, "", 409), "node_busy")
	update := func(fields string) { t.Helper(); call(api, "PUT", path, prefix+fields+"}", 204) }
	update(`,"whitelistMode":"deployed_edges"`)
	check(exits(), `"syncState":"dirty"`)
	check(exits(), `"effectiveWhitelistIps":[]`)
	check(config(), `"restricted":true`)
	exec("UPDATE managed_exits SET whitelist_enabled=0")
	check(config(), `"firewallPolicies":[]`)
	exec("UPDATE managed_exits SET whitelist_enabled=1")
	exec(`INSERT INTO outbound_nodes SELECT outbound_id,'edge' FROM outbound_meta;DELETE FROM node_core_jobs`)
	check(config(), `"sources":["8.8.8.8","2600::1"]`)
	wake = signal.watch()
	hello("edge", `,"publicIps":["9.9.9.9"]`, 200)
	select {
	case <-wake:
	default:
		t.Fatal("IP change did not notify")
	}
	hello("n", "", 200)
	check(config(), `"sources":["9.9.9.9"]`)
	check(config(), `"version":2`)
	check(call(api, "POST", sync, "", 409), "node_busy")
	ack(`{"version":2,"applied":false}`, 204)
	check(exits(), `"syncState":"failed"`)
	exec("UPDATE managed_exits SET whitelist_enabled=0")
	check(config(), `"firewallPolicies":[]`)
	check(config(), `"version":0`)
	update(`,"allowOnlyDeployedEdges":false`)
	check(config(), `"restricted":false`)
	ack(`{"version":3,"applied":true}`, 204)
	ack(applied, 204)
	check(exits(), `"syncState":"applied"`)
	update(`,"allowOnlyDeployedEdges":true`)
	check(exits(), `"whitelistMode":"deployed_edges"`)
	check(config(), `"version":0`)
	update("")
	check(exits(), `"whitelistMode":"all_edges"`)
	check(config(), `"version":0`)
	check(call(api, "POST", sync, "", 200), `"version":4`)
	ack(`{"version":4,"applied":true}`, 204)
	exec(`INSERT INTO node_core_jobs(id,node_id,action,state,created_at,updated_at) VALUES('k','n','restart_xray','running',1,1)`)
	moved := strings.Replace(prefix, "\"n\"", "\"old\"", 1)
	call(api, "PUT", path, moved+`,"whitelistEnabled":true,"whitelistMode":"deployed_edges"}`, 204)
	check(config(), `"version":0`)
	exec("DELETE FROM node_core_jobs")
	check(config(), `"exits":[]`)
	ack(`{"version":5,"applied":true}`, 204)
	hello("old", "", 200)
	check(config(), `"tag":"local"`)
	check(config(), `"sources":["9.9.9.9"]`)
	ack(applied, 204)
	now = now.Add(protocol.ManagedTimeout)
	call(api, "DELETE", path, "", 204)
	hello("old", "", 200)
	check(config(), `"exits":[]`)
	ack(`{"version":2,"applied":true}`, 204)
	hello("n", "", 200)
	now = now.Add(protocol.ManagedTimeout)
	post(prefix+`,"listenIp":"1.1.1.1"}`, 201)
	check(exits(), `"syncState":"dirty"`)
	other := strings.Replace(strings.Replace(prefix, `"tag":"local"`, `"tag":"other"`, 1), "socks", "vless", 1)
	post(other+"}", 409)
	post(other+`,"listenIp":"1.1.1.1"}`, 409)
	post(other+`,"listenIp":"2600::1"}`, 201)
	post(strings.Replace(other, "other", "off", 1)+`,"enabled":false}`, 201)
	hello("n", "", 200)
	check(config(), `"version":6`)
	exec(`WITH RECURSIVE ips(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ips WHERE i<520)
 UPDATE node_ips SET public_ips_json=(SELECT json_group_array(printf('11.1.%d.%d',i/256,i%256)) FROM ips) WHERE node_id='edge'`)
	exec(`UPDATE managed_exits SET whitelist_extra_ips_json='["2600::ffff"]'`)
	var release protocol.Release
	if err := json.Unmarshal([]byte(config()), &release); err != nil {
		t.Fatal(err)
	}
	if len(release.FirewallPolicies) != 3 {
		t.Fatal(len(release.FirewallPolicies))
	}
	for _, policy := range release.FirewallPolicies {
		if len(policy.Sources) != 512 || policy.Sources[0] != "1.1.1.1" || policy.Sources[511] != "2600::ffff" {
			t.Fatal(len(policy.Sources))
		}
	}
	check(exits(), `"effectiveWhitelistIps":["1.1.1.1"`)
	check(call(api, "GET", "/nodes/n/detail", "", 200), `"effectiveWhitelistIps":["1.1.1.1"`)
	check(call(api, "POST", "/nodes/missing/exits/sync", "", 404), "not_found")
}
