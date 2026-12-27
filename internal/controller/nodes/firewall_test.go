package nodes

import (
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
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

func TestFirewallLifecycle(t *testing.T) {
	db, err := migrations.Open(":memory:", controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	now := time.Now()
	s := Service{DB: db, Now: func() time.Time { return now }}
	notified := 0
	a := admin.Service{DB: db, Now: s.Now, Notify: func() { notified++ }}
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
	const path = protocol.FirewallStatusPath
	const takeover = "/nodes/n/firewall/takeover"
	const port = `{"port":443,"protocol":"tcp"}`
	const item = `{"port":443,"protocol":"tcp","rule":"allow 443/tcp","comment":"xray"}`
	const request = `{"ports":[` + item + `]}`
	post := func(body string, status int) string { t.Helper(); return call(api, "POST", takeover, body, status) }
	report := func(body string, status int) { t.Helper(); call(agent, "POST", path, body, status) }
	config := func() string { return call(agent, "GET", protocol.ConfigPath, "", 200) }
	detail := func() string { return call(api, "GET", "/nodes/n/detail", "", 200) }
	list := func() string { return call(http.HandlerFunc(s.List), "GET", "/api/nodes", "", 200) }
	hello := func(major int, capable bool, status int) string {
		h := protocol.Local()
		h.Major = major
		h.Capabilities = append(h.Capabilities, protocol.Managed, protocol.Publisher)
		if capable {
			h.Capabilities = append(h.Capabilities, protocol.FirewallManager)
		}
		b, _ := json.Marshal(h)
		return call(agent, "POST", protocol.Path, string(b), status)
	}
	check(post(request, 404), "not_found")
	hello(1, false, 200)
	check(post(request, 409), "firewall_unsupported")
	report("{}", 403)
	check(detail(), `"managedPorts":[],"conflicts":[]`)
	check(list(), `"firewallConflicts":[]`)
	check(hello(1, true, 200), "firewall-v1")
	for _, bad := range []string{`{}`, `{"reportedAt":1,"state":"active","conflicts":[{"port":443,"protocol":"tcp","rule":"allow","takeoverPending":false}]}`, `{"reportedAt":1,"state":"active"}{}`, strings.Repeat(" ", 65536) + `{"reportedAt":1,"state":"active"}`} {
		report(bad, 400)
	}
	for _, bad := range []string{`{"ports":[]}`, `{"ports":[` + port + `]}`, `{"ports":[` + item + "," + item + `]}`, strings.Replace(request, "xray", `x\ny`, 1), strings.Replace(request, "allow 443/tcp", "", 1), strings.Replace(request, "xray", strings.Repeat("好", 129), 1), strings.Replace(request, "443", "0", 1), strings.Replace(request, "tcp", "any", 1), strings.Replace(request, "443", "65536", 1), `{"ports":[` + strings.Repeat(item+",", 64) + item + `]}`, `{"ports":[{"port":443,"protocol":"tcp","extra":1}]}`} {
		check(post(bad, 400), "invalid_input")
	}
	const whitelist = `{"reportedAt":1,"state":"active","whitelistedPorts":[{"port":443,"protocol":"tcp","sources":["1.1.1.1/32"]}]}`
	report(whitelist, 400)
	if _, err := db.Exec("INSERT INTO firewall_whitelist_publishers VALUES('n')"); err != nil {
		t.Fatal(err)
	}
	report(whitelist+strings.Repeat(" ", 64<<10), 204)
	report(whitelist+strings.Repeat(" ", 4<<20), 400)
	if _, err := db.Exec("DELETE FROM firewall_whitelist_publishers WHERE node='n'"); err != nil {
		t.Fatal(err)
	}
	const conflict = `{"reportedAt":10,"state":"active","conflicts":[{"port":443,"protocol":"tcp","comment":"xray","rule":"allow 443/tcp"}]}`
	report(conflict, 204)
	check(list(), `"firewallCapable":true,"firewallState":"active"`)
	check(detail(), `"takeoverPending":false`)
	check(post(`{"ports":[`+item+`,{"port":80,"protocol":"tcp","rule":"allow 80"}]}`, 409), "stale")
	check(post(strings.Replace(request, "xray", "other", 1), 409), "stale")
	check(post(strings.Replace(request, "allow", "deny", 1), 409), "stale")
	if strings.Contains(config(), "firewallTakeovers") {
		t.Fatal("partial write")
	}
	pending := func() string {
		t.Helper()
		var v protocol.Release
		if err := json.Unmarshal([]byte(config()), &v); err != nil || len(v.FirewallTakeovers) != 1 {
			t.Fatal(err, v)
		}
		p := v.FirewallTakeovers[0]
		if p.RequestID == "" || p.Rule != "allow 443/tcp" || p.Comment != "xray" || p.Port != 443 || p.Protocol != "tcp" {
			t.Fatal(p)
		}
		return p.RequestID
	}
	post(request, 204)
	first := pending()
	post(request, 204)
	second := pending()
	if first == second {
		t.Fatal("request ID reused")
	}
	if notified != 2 {
		t.Fatal(notified)
	}
	var count int
	if err := db.QueryRow("SELECT count(*) FROM audit_events WHERE action='firewall-takeover' AND target='n' AND result='443/tcp'").Scan(&count); err != nil || count != 2 {
		t.Fatal(count, err)
	}
	check(list(), `"takeoverPending":true`)
	check(detail(), `"takeoverPending":true`)
	report(conflict, 204)
	const managed = `{"reportedAt":12,"state":"active","managedPorts":[` + port + `]}`
	report(strings.Replace(managed, "12", "9", 1), 204)
	check(detail(), `"reportedAt":10`)
	ack := func(at, id string) string {
		return `{"reportedAt":` + at + `,"state":"error","handledTakeoverIds":["` + id + `"]}`
	}
	report(ack("10", first), 204)
	check(detail(), `"state":"active"`)
	report(strings.Replace(strings.Replace(conflict, "10", "11", 1), "xray", "changed", 1), 204)
	check(detail(), `"takeoverPending":false`)
	report(ack("11", first), 204)
	if pending() != second {
		t.Fatal("stale acknowledgement")
	}
	now = now.Add(2 * time.Minute)
	report(managed, 403)
	hello(1, false, 200)
	report(managed, 403)
	if strings.Contains(config(), "firewallTakeovers") {
		t.Fatal("capability lost")
	}
	hello(2, true, 409)
	report(managed, 403)
	hello(1, true, 200)
	check(config(), `"version":0`)
	if pending() != second {
		t.Fatal("reconnect")
	}
	report(managed, 204)
	report(managed, 204)
	if pending() != second {
		t.Fatal("implicit acknowledgement")
	}
	report(ack("12", first), 204)
	if pending() != second {
		t.Fatal("old request id removed a newer approval")
	}
	report(ack("12", second), 204)
	check(detail(), `"state":"active"`)
	if strings.Contains(config(), "firewallTakeovers") {
		t.Fatal("matching receipt ignored")
	}
	report(ack("13", second), 204)
	report(strings.Replace(managed, "12", "14", 1), 204)
	post(request, 204)
	check(detail(), `"managedPorts":[`+port+`],"conflicts":[]`)
	if strings.Contains(config(), "firewallTakeovers") {
		t.Fatal("completed takeover")
	}
}
