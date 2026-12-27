package nodes

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"net/http"
	"net/http/httptest"
	"raydeck/internal/controller/enroll"
	"strings"
	"testing"
	"time"

	"raydeck/internal/controller/admin"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
)

func TestRenameAndDetach(t *testing.T) {
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	db, err := migrations.Open(":memory:", controller.Files)
	must(err)
	defer db.Close()
	authority, err := enroll.Open(db, "https://fixture.invalid", t.TempDir()+"/ca")
	must(err)
	now := time.Now().Truncate(time.Millisecond)
	clock := func() time.Time { return now }
	api := admin.Service{DB: db, Now: clock}
	h := api.Handler()
	s := Service{DB: db, Now: clock}
	call := func(method, path, body string, status int) {
		t.Helper()
		w := httptest.NewRecorder()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatal(path, w.Code, w.Body.String())
		}
	}
	check := func(q string) {
		t.Helper()
		var ok bool
		must(db.QueryRow("SELECT " + q).Scan(&ok))
		if !ok {
			t.Fatal(q)
		}
	}
	_, err = db.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('a',1,3,0),('b',1,3,0);
 INSERT INTO managed_nodes VALUES('a',1),('b',1); INSERT INTO publishers VALUES('a'); INSERT INTO inbound_publishers VALUES('a');
 INSERT INTO firewall_publishers VALUES('a'); INSERT INTO node_firewall_status(node_id) VALUES('a'); INSERT INTO node_firewall_takeovers(node_id,port,protocol,requested_at) VALUES('a',443,'tcp',1);
 INSERT INTO agent_enrollment VALUES('a',NULL,0,zeroblob(32)); INSERT INTO releases VALUES('a',1,'','applied');
 INSERT INTO exit_publishers VALUES('a'); INSERT INTO firewall_whitelist_publishers VALUES('a');
 INSERT INTO node_ips(node_id) VALUES('a'); INSERT INTO node_exit_status(node_id) VALUES('a');
 INSERT INTO exit_edits VALUES('a',1,'','hash');
 INSERT INTO routes VALUES('r','g','a','in'),('other','g','b','taken'); INSERT INTO members VALUES('m','first'),('second','second');`)
	must(err)
	_, err = db.Exec("UPDATE nodes SET last_seen=?", now.UnixMilli())
	must(err)
	seat, err := api.Open(ctx, admin.Opening{MemberID: "m", GroupID: "g", Quota: 100, Expires: now.AddDate(0, 1, 0).UnixMilli()})
	must(err)
	grant, err := api.Propose(ctx, seat, admin.Proposal{RouteID: "r", Exit: "direct"})
	must(err)
	fingerprint := sha256.Sum256([]byte("fixture"))
	_, err = db.Exec("UPDATE agent_enrollment SET fingerprint=?", fingerprint[:])
	must(err)
	verify := func(cn, key string, status int) {
		t.Helper()
		cert := &x509.Certificate{Subject: pkix.Name{CommonName: cn}, RawSubjectPublicKeyInfo: []byte(key)}
		req := httptest.NewRequest("GET", "/v1/example", nil)
		req.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{cert}}}
		w := httptest.NewRecorder()
		authority.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })).ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("unexpected certificate check: %d", w.Code)
		}
	}
	call("PATCH", "/nodes/a", `{"id":"renamed"}`, 204)
	call("PATCH", "/nodes/renamed", `{"id":"b"}`, 409)
	call("POST", "/nodes", `{"id":"a"}`, 409)
	verify("a", "fixture", 204)
	verify("renamed", "fixture", 403)
	verify("a", "different", 403)
	check(`EXISTS(SELECT 1 FROM firewall_publishers WHERE node='renamed') AND EXISTS(SELECT 1 FROM node_firewall_status WHERE node_id='renamed') AND EXISTS(SELECT 1 FROM node_firewall_takeovers WHERE node_id='renamed')`)
	check(`EXISTS(SELECT 1 FROM agent_enrollment WHERE node='renamed') AND EXISTS(SELECT 1 FROM releases WHERE node='renamed')`)
	pull := func() protocol.Policy {
		t.Helper()
		v, _, e := s.transact(ctx, "a", nil, nil, nil)
		must(e)
		if len(v) != 1 {
			t.Fatal(v)
		}
		return v[0]
	}
	ack := func(p protocol.Policy) {
		t.Helper()
		_, _, e := s.transact(ctx, "a", []protocol.Result{{Assignment: grant, Version: p.Version, Applied: true}}, nil, nil)
		must(e)
	}
	ack(pull())
	call("PATCH", "/routes/r", `{"nodeId":"b","groupId":"new","inboundTag":"taken"}`, 409)
	check(`EXISTS(SELECT 1 FROM exit_publishers JOIN firewall_whitelist_publishers USING(node) JOIN exit_edits USING(node)
 JOIN node_ips ON node_id=node JOIN node_exit_status USING(node_id) WHERE node='renamed')`)
	check("EXISTS(SELECT 1 FROM current_assignments)")
	call("PATCH", "/routes/r", `{"nodeId":"b","groupId":"new","inboundTag":"changed"}`, 204)
	check(`NOT EXISTS(SELECT 1 FROM current_assignments) AND EXISTS(SELECT 1 FROM active_routes WHERE node_id='b' AND inbound_tag='changed' AND group_id='new')`)
	call("PATCH", "/seats/"+seat, `{"memberId":"second","groupId":"new"}`, 204)
	check(`EXISTS(SELECT 1 FROM active_seats WHERE member_id='second' AND group_id='new') AND EXISTS(SELECT 1 FROM assignments WHERE group_id='g')`)
	var route string
	must(db.QueryRow("SELECT id FROM active_routes WHERE group_id='new'").Scan(&route))
	if _, err = api.Propose(ctx, seat, admin.Proposal{RouteID: route, Exit: "direct"}); err == nil {
		t.Fatal("grant before revocation")
	}
	p := pull()
	if !p.Revoked || p.Assignment != grant {
		t.Fatal(p)
	}
	ack(p)
	_, err = api.Propose(ctx, seat, admin.Proposal{RouteID: route, Exit: "direct"})
	must(err)
	call("DELETE", "/routes/"+route, "", 204)
	check(`NOT EXISTS(SELECT 1 FROM pending_assignments) AND NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)`)
	check(`EXISTS(SELECT 1 FROM inbound_removals JOIN releases USING(node,version) WHERE node='renamed' AND tag='in' AND state='pending')`)
	call("DELETE", "/nodes/renamed", "", 409)
	_, err = db.Exec("UPDATE releases SET state='applied' WHERE node='renamed' AND version=2")
	must(err)
	call("DELETE", "/nodes/renamed", "", 204)
	check(`NOT EXISTS(SELECT 1 FROM firewall_publishers) AND NOT EXISTS(SELECT 1 FROM node_firewall_status) AND NOT EXISTS(SELECT 1 FROM node_firewall_takeovers)`)
	check(`NOT EXISTS(SELECT 1 FROM inbound_removals) AND NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)`)
	verify("a", "fixture", 403)
	check(`EXISTS(SELECT 1 FROM deleted_nodes WHERE id='a') AND NOT EXISTS(SELECT 1 FROM node_certificates)`)
}
