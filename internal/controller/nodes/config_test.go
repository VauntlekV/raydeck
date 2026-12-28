package nodes

import (
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"io"
	"net/http/httptest"
	"raydeck/internal/controller/admin"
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

func TestDefaultOutboundNegotiation(t *testing.T) {
	db, err := migrations.Open(":memory:", controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := Service{DB: db, Now: time.Now}
	api := admin.Service{DB: db, Now: time.Now}
	handler := api.Handler()
	cert := &x509.Certificate{Subject: pkix.Name{CommonName: "n"}}
	call := func(method, path, body string, want int) string {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{cert}}}
		w := httptest.NewRecorder()
		switch path {
		case protocol.Path:
			s.Register(w, r)
		case protocol.ConfigPath:
			s.configuration(w, r)
		default:
			handler.ServeHTTP(w, r)
		}
		if w.Code != want {
			t.Fatalf("%s %s: %d want %d: %s", method, path, w.Code, want, w.Body.String())
		}
		return w.Body.String()
	}
	hello := func(upgraded bool) {
		h := protocol.Local()
		h.Capabilities = append(h.Capabilities, protocol.Managed, protocol.Publisher, protocol.RoutingPublisher)
		if upgraded {
			h.Capabilities = append(h.Capabilities, protocol.RoutingDefaultOutboundPublisher)
		}
		body, err := json.Marshal(h)
		if err != nil {
			t.Fatal(err)
		}
		reply := call("POST", protocol.Path, string(body), 200)
		if strings.Contains(reply, protocol.RoutingDefaultOutboundPublisher) != upgraded {
			t.Fatal(reply)
		}
	}
	fetch := func(version int, fallback bool) {
		t.Helper()
		var v protocol.Release
		body := call("GET", protocol.ConfigPath, "", 200)
		if json.Unmarshal([]byte(body), &v) != nil || v.Version != version || (v.Routing != nil) != (version != 0) || (v.Routing != nil && v.Routing.RequiresDefaultOutbound() != fallback) {
			t.Fatal(body)
		}
	}
	const path = "/nodes/n/routing"
	hello(false)
	call("POST", path+"/sync", "{}", 200)
	fetch(1, false)
	call("POST", protocol.ConfigPath, `{"version":1,"applied":true}`, 204)
	call("PUT", path+"/default-outbound", `{"outboundTag":"block"}`, 204)
	view := call("GET", path, "", 200)
	if !strings.Contains(view, `"defaultOutboundCapable":false`) || !strings.Contains(view, `"syncState":"unsupported"`) {
		t.Fatal(view)
	}
	if body := call("POST", path+"/sync", "{}", 409); !strings.Contains(body, `"error":"routing_default_outbound_unsupported"`) {
		t.Fatal(body)
	}
	if body := call("POST", "/routing/sync-all", "{}", 200); !strings.Contains(body, `"skipped":["n"]`) {
		t.Fatal(body)
	}
	hello(true)
	call("POST", path+"/sync", "{}", 200)
	fetch(2, true)
	hello(false)
	fetch(0, false)
	const ack = `{"version":2,"applied":true}`
	call("POST", protocol.ConfigPath, ack, 409)
	hello(true)
	fetch(2, true)
	call("POST", protocol.ConfigPath, ack, 204)
	call("POST", protocol.ConfigPath, ack, 204)
	fetch(0, false)
	if body := call("GET", path, "", 200); !strings.Contains(body, `"syncState":"applied"`) {
		t.Fatal(body)
	}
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
