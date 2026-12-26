package tests

import (
	"database/sql"
	"errors"
	"fmt"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"raydeck/internal/controller/admin"
	"raydeck/internal/controller/nodes"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
)

func TestNodeExchange(t *testing.T) {
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	dir := t.TempDir()
	pki := filepath.Join(dir, "pki")
	must(exec.Command("sh", "certs.sh", pki).Run())
	now := time.Date(2026, 1, 31, 5, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	var db *sql.DB
	var srv *httptest.Server
	var api admin.Service
	var c nodeClient
	start := func() {
		var err error
		db, err = migrations.Open(filepath.Join(dir, "controller.db"), controller.Files)
		must(err)
		api = admin.Service{DB: db, Now: clock}
		srv = httptest.NewUnstartedServer(nodes.Service{DB: db, Now: clock}.Handler())
		srv.TLS, err = protocol.TLS(pki, "controller")
		must(err)
		srv.StartTLS()
		cfg, err := protocol.TLS(pki, "agent")
		must(err)
		c = testNode(t, srv.URL, cfg)
	}
	stop := func() { srv.Close(); must(db.Close()) }
	start()
	defer stop()
	count := func(q string, want int64) {
		t.Helper()
		var got int64
		must(db.QueryRow(q).Scan(&got))
		if got != want {
			t.Fatalf("%s: got %d want %d", q, got, want)
		}
	}
	pull := func() protocol.Policy {
		t.Helper()
		var list []protocol.Policy
		c.exchange(protocol.PullPath, struct{}{}, &list, 200)
		if len(list) != 1 {
			t.Fatal(list)
		}
		return list[0]
	}
	ack := func(p protocol.Policy, ok bool, want int) {
		t.Helper()
		c.exchange(protocol.AckPath, []protocol.Result{{Assignment: p.Assignment, Version: p.Version, Applied: ok}}, nil, want)
	}
	h := protocol.Local()
	h.Minor = 3 // Exercise a legacy agent against the current controller.
	c.hello(h)
	c.exchange(protocol.PullPath, struct{}{}, nil, 403)
	h.Capabilities = append(h.Capabilities, protocol.Managed, protocol.Publisher, protocol.InboundPublisher)
	c.hello(h)
	member, e := api.AddMember(ctx, "test")
	must(e)
	route, e := api.AddRoute(ctx, admin.NewRoute{GroupID: "g", NodeID: "demo-01", InboundTag: "test"})
	must(e)
	publish(t, api, 0, "[]", 204)
	fetch := func() protocol.Release {
		t.Helper()
		var v protocol.Release
		c.exchange(protocol.ConfigPath, nil, &v, 200)
		return v
	}
	result := func(version int, ok bool, reason protocol.PortError) {
		t.Helper()
		c.exchange(protocol.ConfigPath, protocol.ConfigResult{Version: version, Applied: ok, PortError: reason}, nil, 204)
	}
	if v := fetch(); v.Version != 1 {
		t.Fatal(v.Version)
	}
	result(1, true, "")
	publish(t, api, 1, "[{}]", 400)
	publish(t, api, 1, "[]", 204)
	if v := fetch(); v.Version != 2 {
		t.Fatal(v.Version)
	}
	result(2, false, "")
	count("SELECT max(version) FROM releases WHERE state='applied'", 1)
	count("SELECT count(*) FROM releases WHERE state='failed'", 1)
	expires := now.AddDate(0, 3, 0).UnixMilli()
	seat, e := api.Open(ctx, admin.Opening{GroupID: "g", MemberID: member, Quota: 100, Expires: expires})
	must(e)
	propose := func() string {
		id, e := api.Propose(ctx, seat, admin.Proposal{RouteID: route, Exit: "direct"})
		must(e)
		return id
	}
	id := propose()
	if !errors.Is(api.ConfirmLocal(ctx, id), admin.ErrConflict) {
		t.Fatal("simulation allowed")
	}
	p := pull()
	if p.Assignment != id || p.Version != 1 || p.Tag != "test" || p.Quota != 100 {
		t.Fatal(p)
	}
	ack(p, false, 204)
	count("SELECT count(*) FROM assignments", 0)
	must(api.Cancel(ctx, id))
	ack(p, true, 204)
	count("SELECT count(*) FROM assignments", 0)
	revoked := pull()
	if !revoked.Revoked {
		t.Fatal("cancel not revoked")
	}
	ack(revoked, true, 204)
	id = propose()
	p = pull()
	must(api.Adjust(ctx, seat, admin.QuotaChange{Start: now.UnixMilli(), Expected: 100, Quota: 150}))
	ack(p, true, 204)
	count("SELECT count(*) FROM assignments", 0)
	p = pull()
	if p.OverrideBytes != 150 || p.OverrideStart != p.Opened {
		t.Fatal(p)
	}
	srv.Close()
	ack(p, true, 0)
	stop()
	start()
	c.hello(h)
	if pull() != p {
		t.Fatal("command changed after restart")
	}
	c.exchange(protocol.AckPath, []protocol.Result{{Assignment: id, Version: p.Version, Applied: true, UUID: "8f46a588-af92-47ef-b90a-ba43bc3ae421"}}, nil, 204)
	checkSubscription(t, api, member, route, func(want bool) {
		t.Helper()
		v := fetch()
		if v.Inbound == nil || !v.Inbound.Valid() || v.Inbound.Tag != "test" || v.Body != "" {
			t.Fatal("invalid inbound edit")
		}
		if v.Version == 4 {
			if v.Inbound.PrivateKey == "" {
				t.Fatal("missing key")
			}
			count("SELECT count(*) FROM inbound_edits WHERE payload!=''", 1)
			count("SELECT count(*) FROM identities WHERE flow!=''", 0)
			retry := fetch()
			if retry.Version != v.Version || retry.Inbound == nil || *retry.Inbound != *v.Inbound {
				t.Fatal("retry changed edit")
			}
		}
		var reason protocol.PortError
		if v.Version == 5 {
			reason = "tcp/443/xui"
		}
		if (reason == "") != want {
			t.Fatal("unexpected inbound version", v.Version)
		}
		result(v.Version, want, reason)
		count("SELECT count(*) FROM inbound_edits WHERE payload!=''", 0)
		count("SELECT count(*) FROM releases WHERE body LIKE '%privateKey%'", 0)
	})
	ack(p, true, 204)
	count("SELECT count(*) FROM current_assignments", 1)
	must(api.Pause(ctx, seat, true))
	must(api.Renew(ctx, seat, admin.Renewal{Expected: expires, Expires: expires + 1000}))
	p = pull()
	if !p.Paused || p.Expires != expires+1000 || p.OverrideBytes != 150 {
		t.Fatal(p)
	}
	ack(p, true, 204)
	// Replay both period snapshots after a lost reply and controller restart.
	now = time.Date(2026, 2, 28, 1, 0, 0, 0, time.UTC)
	saved := []protocol.Usage{
		{Assignment: id, Period: p.Opened, Sampled: p.Opened, Sequence: 1, Upload: 10, Download: 21},
		{Assignment: id, Period: time.Date(2026, 2, 27, 16, 0, 0, 0, time.UTC).UnixMilli(), Sampled: now.UnixMilli(), Sequence: 1, Upload: 2, Download: 3},
	}
	c.exchange(protocol.UsagePath, saved, nil, 403)
	c.hello(h)
	c.exchange(protocol.UsagePath, saved, nil, 204)
	stop()
	start()
	c.hello(h)
	c.exchange(protocol.UsagePath, saved, nil, 204)
	count("SELECT count(*) FROM usage_watermarks", 2)
	count("SELECT upload_bytes+download_bytes FROM usage_periods ORDER BY starts_at LIMIT 1", 31)
	count("SELECT sum(upload_bytes+download_bytes) FROM usage_periods", 36)
	newer := saved[0]
	newer.Sequence++
	newer.Upload += 7
	newer.Sampled++
	bad := newer
	bad.Assignment = "foreign"
	c.exchange(protocol.UsagePath, []protocol.Usage{newer, bad}, nil, 403)
	count("SELECT sum(upload_bytes+download_bytes) FROM usage_periods", 36)
	c.exchange(protocol.UsagePath, []protocol.Usage{newer}, nil, 204)
	c.exchange(protocol.UsagePath, saved, nil, 204)
	newer.Sequence++
	newer.Upload = 1
	c.exchange(protocol.UsagePath, []protocol.Usage{newer}, nil, 204)
	count("SELECT review FROM usage_watermarks ORDER BY period LIMIT 1", 1)
	count("SELECT count(*) FROM usage_anomalies", 1)
	count("SELECT sum(upload_bytes+download_bytes) FROM usage_periods", 43)
	h.Capabilities = append(h.Capabilities, protocol.RoutingPublisher)
	c.hello(h)
	adminAPI := api.Handler()
	const routingPath = "/nodes/demo-01/routing"
	callJSON(t, adminAPI, "POST", routingPath+"/sync", struct{}{}, 200)
	v := fetch()
	if v.Routing == nil || v.Inbound != nil || v.Body != "" || len(v.Routing.Hash) != 64 {
		t.Fatal("invalid routing release")
	}
	result(v.Version, true, "")
	report := protocol.RoutingStatusReport{AppliedHash: v.Routing.Hash, ReportedAt: now.UnixMilli() + 1, Rules: []protocol.ActiveRuleReport{{Index: 1, OutboundTag: "api"}}}
	c.exchange(protocol.RoutingStatusPath, report, nil, 204)
	count("SELECT count(*) FROM routing_edits WHERE payload='' AND length(hash)=64", 1)
	callJSON(t, adminAPI, "POST", routingPath+"/probe", struct{}{}, 204)
	if probe := fetch(); probe.Version != 0 || !probe.ProbeRequested {
		t.Fatal("missing routing probe")
	}
	report.ReportedAt++
	c.exchange(protocol.RoutingStatusPath, report, nil, 204)
	view := callJSON(t, adminAPI, "GET", routingPath, nil, 200)
	if !strings.Contains(view, `"syncState":"applied"`) || !strings.Contains(view, `"probePending":false`) || !strings.Contains(view, `"outboundTag":"api"`) {
		t.Fatal("routing status", view)
	}
	h.Capabilities = h.Capabilities[:len(h.Capabilities)-1]
	c.hello(h)
	count("SELECT count(*) FROM routing_publishers", 0)
	// Route ownership comes from the certificate, not the client's local ID.
	_, err := db.Exec("INSERT INTO nodes(id,major,minor,last_seen) VALUES('other',1,1,0); UPDATE routes SET node_id='other'")
	must(err)
	c.exchange(protocol.UsagePath, saved, nil, 403)
	ack(p, true, 403)
	_, err = db.Exec("UPDATE routes SET node_id='demo-01'")
	must(err)
	must(api.Revoke(ctx, id))
	p = pull()
	if !p.Revoked {
		t.Fatal(p)
	}
	h.Major++
	c.exchange(protocol.Path, h, nil, 409)
	ack(p, true, 403)
	h.Major--
	c.hello(h)
	ack(p, true, 204)
	count("SELECT count(*) FROM current_assignments", 0)

	path := "/routes/" + route + "/endpoint"
	edit := map[string]any{"version": v.Version, "protocol": "trojan", "transport": "grpc", "grpcServiceName": "demo", "grpcMultiMode": true, "host": "test.invalid", "port": 443, "sni": "test.invalid", "tlsCertMode": "self_signed", "tlsInsecure": true}
	if !strings.Contains(callJSON(t, adminAPI, "PUT", path, edit, 409), "inbound_v2_unsupported") {
		t.Fatal("missing capability error")
	}
	v2 := h
	v2.Capabilities = []string{"heartbeat", protocol.Managed, protocol.UnlimitedPolicy, protocol.Publisher, protocol.InboundPublisher, protocol.InboundV2Publisher}
	var old protocol.Hello
	c.exchange(protocol.Path, v2, &old, 200)
	if !reflect.DeepEqual(old.Capabilities, h.Capabilities) {
		t.Fatal(old.Capabilities)
	}
	count("SELECT count(*) FROM inbound_v2_publishers", 0)
	count("SELECT count(*) FROM unlimited_publishers", 0)
	v2.Minor = 4
	c.hello(v2)
	callJSON(t, adminAPI, "PUT", path, edit, 204)
	pending := fetch()
	if pending.Inbound == nil || pending.Inbound.Protocol != "trojan" || !pending.Inbound.GrpcMultiMode {
		t.Fatal("missing v2 edit")
	}
	c.hello(h)
	if fetch().Version != 0 {
		t.Fatal("legacy agent received v2 edit")
	}
	for _, applied := range []bool{true, false} {
		c.exchange(protocol.ConfigPath, protocol.ConfigResult{Version: pending.Version, Applied: applied}, nil, 409)
	}
	c.hello(v2)
	if !reflect.DeepEqual(fetch(), pending) {
		t.Fatal("changed v2 edit on reconnect")
	}
	result(pending.Version, true, "")
	result(pending.Version, true, "")
	body := callJSON(t, adminAPI, "GET", path, nil, 200)
	for _, field := range []string{`"inboundV2Capable":true`, `"protocol":"trojan"`, `"grpcServiceName":"demo"`, `"grpcMultiMode":true`, `"tlsInsecure":true`} {
		if !strings.Contains(body, field) {
			t.Fatal("missing", field, body)
		}
	}
	c.hello(h)
	result(pending.Version, true, "")
	now = now.Add(time.Hour)
	callJSON(t, adminAPI, "DELETE", "/routes/"+route, nil, 204)
	count("SELECT count(*) FROM inbound_removals JOIN releases USING(node,version) WHERE state='pending'", 1)
	c.exchange(protocol.ConfigPath, nil, nil, 403)
	stop()
	start()
	h.Capabilities = append(h.Capabilities, protocol.InboundRemover)
	h.Minor = 3
	var legacy protocol.Hello
	c.exchange(protocol.Path, h, &legacy, 200)
	if fetch().Version != 0 {
		t.Fatal("legacy agent received removal")
	}
	h.Minor = 4
	c.hello(h)
	remove := fetch()
	if remove.Version == 0 || remove.RemoveInbound != "test" || remove.Inbound != nil || remove.Body != "" || remove.Routing != nil {
		t.Fatal("invalid removal", remove)
	}
	h.Capabilities = h.Capabilities[:len(h.Capabilities)-1]
	c.hello(h)
	if fetch().Version != 0 {
		t.Fatal("missing removal capability")
	}
	c.exchange(protocol.ConfigPath, protocol.ConfigResult{Version: remove.Version, Applied: true}, nil, 409)
	h.Capabilities = append(h.Capabilities, protocol.InboundRemover)
	c.hello(h)
	if !reflect.DeepEqual(fetch(), remove) {
		t.Fatal("removal changed on reconnect")
	}
	result(remove.Version, true, "")
	result(remove.Version, true, "")
	c.exchange(protocol.ConfigPath, protocol.ConfigResult{Version: remove.Version}, nil, 409)
	count("SELECT count(*) FROM endpoints", 0)
	count("SELECT count(*) FROM inbound_removals JOIN releases USING(node,version) WHERE state='applied'", 1)
}

func TestManagedLoop(t *testing.T) {
	dir := t.TempDir()
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	pki := filepath.Join(dir, "pki")
	must(exec.Command("sh", "certs.sh", pki).Run())
	db, err := migrations.Open(":memory:", controller.Files)
	must(err)
	defer db.Close()
	sign := new(nodes.Signal)
	api := admin.Service{DB: db, Now: time.Now, Notify: sign.Notify}
	polling := make(chan struct{}, 1)
	clock := func() time.Time {
		select {
		case polling <- struct{}{}:
		default:
		}
		return time.Now()
	}
	srv := httptest.NewUnstartedServer(nodes.Service{DB: db, Now: clock, Signal: sign}.Handler())
	srv.TLS, err = protocol.TLS(pki, "controller")
	must(err)
	srv.StartTLS()
	defer srv.Close()
	cfg, err := protocol.TLS(pki, "agent")
	must(err)
	c := testNode(t, srv.URL, cfg)
	h := protocol.Local()
	h.Capabilities = append(h.Capabilities, protocol.Managed)
	c.hello(h)
	apply := func(version int64) protocol.Policy {
		t.Helper()
		var policies []protocol.Policy
		c.exchange(protocol.PullPath, struct{}{}, &policies, 200)
		if len(policies) != 1 || policies[0].Version != version {
			t.Fatal(policies)
		}
		p := policies[0]
		c.exchange(protocol.AckPath, []protocol.Result{{Assignment: p.Assignment, Version: p.Version, Applied: true}}, nil, 204)
		return p
	}
	member, e := api.AddMember(ctx, "test")
	must(e)
	route, e := api.AddRoute(ctx, admin.NewRoute{GroupID: "g", NodeID: "demo-01", InboundTag: "in"})
	must(e)
	limit := 1
	seat, e := api.Open(ctx, admin.Opening{GroupID: "g", MemberID: member, Quota: 100, IPLimit: &limit, Expires: time.Now().Add(time.Hour).UnixMilli()})
	must(e)
	// The controller watches the signal before opening the poll transaction.
	<-polling // discard the registration notification
	proposed := make(chan error, 1)
	go func() {
		select {
		case <-polling:
		case <-ctx.Done():
			return
		}
		_, err := api.Propose(ctx, seat, admin.Proposal{RouteID: route, Exit: "direct"})
		proposed <- err
	}()
	p := apply(1)
	must(<-proposed)
	if p.IPLimit != limit {
		t.Fatal(p)
	}
	until := time.Now().Add(5 * time.Minute).UnixMilli()
	c.exchange(protocol.BlockPath, []protocol.IPBlock{{Assignment: p.Assignment, Opened: p.Opened, BlockedUntil: until}}, nil, 204)
	body := callJSON(t, api.Handler(), "GET", "/seats", nil, 200)
	if !strings.Contains(body, fmt.Sprintf(`"ipBlockUntil":%d`, until)) || !strings.Contains(body, `"ip_blocked"`) {
		t.Fatal(body)
	}
	api.Now = func() time.Time { return time.UnixMilli(until) }
	if strings.Contains(callJSON(t, api.Handler(), "GET", "/seats", nil, 200), "ip_blocked") {
		t.Fatal("expired block")
	}
	api.Now = time.Now
	must(api.Pause(ctx, seat, true))
	if !apply(2).Paused {
		t.Fatal("pause not delivered")
	}
	must(api.Revoke(ctx, p.Assignment))
	var blocked sql.NullInt64
	must(db.QueryRow("SELECT ip_block_until FROM seats").Scan(&blocked))
	if blocked.Valid {
		t.Fatal("block not cleared")
	}
}
