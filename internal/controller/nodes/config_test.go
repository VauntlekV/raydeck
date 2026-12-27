package nodes

import (
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"io"
	"net/http/httptest"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"strings"
	"testing"
	"time"
)

type checkedBody struct {
	io.Reader
	check func()
}

func (b checkedBody) Read(p []byte) (int, error) {
	b.check()
	return b.Reader.Read(p)
}

func TestRoutingTelemetry(t *testing.T) {
	db, err := migrations.Open(":memory:", controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := Service{DB: db, Now: time.Now}
	cert := &x509.Certificate{Subject: pkix.Name{CommonName: "n"}}
	send := func(path, body string, want int) {
		t.Helper()
		r := httptest.NewRequest("POST", path, checkedBody{strings.NewReader(body), func() {
			if db.Stats().InUse != 0 {
				t.Fatal("database connection held during body read", path)
			}
		}})
		r.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{cert}}}
		w := httptest.NewRecorder()
		if path == protocol.Path {
			s.Register(w, r)
		} else {
			s.configuration(w, r)
		}
		if w.Code != want {
			t.Fatalf("%s %s: %d, want %d", path, body, w.Code, want)
		}
	}
	h := protocol.Local()
	h.Capabilities = append(h.Capabilities, protocol.Managed, protocol.Publisher, protocol.RoutingPublisher)
	hello, err := json.Marshal(h)
	if err != nil {
		t.Fatal(err)
	}
	send(protocol.Path, string(hello), 200)
	send(protocol.ConfigPath, "{}", 400)
	send(protocol.CarrierRoutesPath, "{}", 400)
	send(protocol.SNIProbePath, "{}", 403)
	send(protocol.FirewallStatusPath, "{}", 403)
	const path = protocol.RoutingStatusPath
	const legacy = `{"reportedAt":1,"outbounds":[{"tag":"old"}]}`
	send(path, legacy, 204)
	for _, field := range []string{`"loss":-0.1`, `"loss":100.1`, `"loss":NaN`, `"loss":1e999`, `"samples":-1`, `"samples":21`, `"txBps":-1`, `"rxBps":-1`, `"unknown":0`} {
		send(path, `{"reportedAt":3,"outbounds":[{`+field+`}]}`, 400)
	}
	send(path, `{"reportedAt":2,"outbounds":[{"loss":0,"samples":20,"txBps":0,"rxBps":42},{"loss":100}]}`, 204)
	send(protocol.Path, string(hello), 200)
	send(path, `{"reportedAt":2}`, 204)
	send(path, legacy, 204)
	var payload string
	if err := db.QueryRow(`SELECT payload_json FROM node_routing_status WHERE node_id='n'`).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{`"reportedAt":2`, `"loss":0`, `"samples":20`, `"txBps":0`, `"rxBps":42`, `"loss":100`} {
		if !strings.Contains(payload, field) {
			t.Fatal(payload)
		}
	}
}
