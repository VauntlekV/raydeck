package nodes

import (
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"database/sql"
	"encoding/json"
	"net/http/httptest"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"strings"
	"testing"
	"time"
)

func probeClient(t *testing.T) (*sql.DB, func(string, string, int) string) {
	db, err := migrations.Open(":memory:", controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	h := (Service{DB: db, Now: time.Now}).Handler()
	send := func(path, body string, want int) string {
		t.Helper()
		method := "POST"
		if path == protocol.ConfigPath {
			method = "GET"
		}
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{{Subject: pkix.Name{CommonName: "n"}}}}}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: %d", path, body, w.Code)
		}
		return w.Body.String()
	}

	return db, send
}
func TestCarrierReport(t *testing.T) {
	db, send := probeClient(t)
	hello := protocol.Local()
	register := func() string { data, _ := json.Marshal(hello); return send(protocol.Path, string(data), 200) }
	const path = protocol.CarrierRoutesPath
	const empty = `{"probedAt":1,"routes":[]}`
	register()
	send(path, empty, 403)
	hello.Capabilities = append(hello.Capabilities, protocol.Managed)
	if reply := register(); strings.Contains(reply, protocol.Telemetry) || strings.Contains(reply, "carrierTraceTargets") {
		t.Fatal("unexpected extension for legacy agent")
	}
	if _, err := db.Exec("INSERT INTO node_carrier_routes(node_id,probe_requested_at) VALUES('n',3)"); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(register(), "carrierTraceRequested") {
		t.Fatal("unexpected carrier trace request for legacy agent")
	}
	hello.Capabilities = append(hello.Capabilities, protocol.Telemetry)
	var reply struct {
		Targets protocol.CarrierTraceTargets `json:"carrierTraceTargets"`
	}
	if err := json.Unmarshal([]byte(register()), &reply); err != nil || !reply.Targets.IsDefault() {
		t.Fatal(reply, err)
	}
	if _, err := db.Exec(`INSERT INTO controller_settings VALUES('carrier_trace_targets','{"ct4":"Edge.Example.org.:443"}')`); err != nil {
		t.Fatal(err)
	}
	want := protocol.DefaultCarrierTraceTargets()
	want.CT4 = "edge.example.org:443"
	reply.Targets = protocol.CarrierTraceTargets{}
	if err := json.Unmarshal([]byte(register()), &reply); err != nil || reply.Targets != want {
		t.Fatal(reply, err)
	}
	if reply := register(); !strings.Contains(reply, protocol.Telemetry) || !strings.Contains(reply, `"carrierTraceRequested":true`) {
		t.Fatal("missing telemetry negotiation or trace request:", reply)
	}
	send(path, empty, 204)
	if _, err := db.Exec("UPDATE node_carrier_routes SET probe_requested_at=3"); err != nil {
		t.Fatal(err)
	}
	hello.Major++
	incompatible, _ := json.Marshal(hello)
	send(protocol.Path, string(incompatible), 409)
	send(path, empty, 403)
	hello.Major--
	if !strings.Contains(register(), `"carrierTraceRequested":true`) {
		t.Fatal("missing request for managed node")
	}
	send(protocol.ConfigPath, "", 403)
	hello.Capabilities = append(hello.Capabilities, protocol.Publisher)
	if !strings.Contains(register(), `"ct4":"edge.example.org:443"`) {
		t.Fatal("publisher missing trace targets")
	}
	const entry = `{"slot":"ct4","line":"163","tier":"standard","probedAt":3}`
	const report = `{"probedAt":3,"routes":[` + entry + `]}`
	for _, bad := range []string{report + "{}", strings.Replace(report, "ct4", "ct7", 1), strings.Replace(report, "standard", "x", 1), strings.Replace(report, "163", `a\n`, 1), strings.Replace(report, entry, entry+","+entry, 1), strings.Replace(report, entry, strings.Repeat(entry+",", 6)+entry, 1), strings.Replace(report, ":3", ":0", 1), strings.Replace(report, `"slot"`, `"extra":1,"slot"`, 1), strings.Replace(report, `"slot"`, `"detail":"`+strings.Repeat("中", 129)+`","slot"`, 1)} {
		send(path, bad, 400)
	}
	if !strings.Contains(send(protocol.ConfigPath, "", 200), `"carrierTraceRequested":true`) {
		t.Fatal("missing request")
	}
	send(path, report, 204)
	register()
	send(path, strings.Replace(report, "163", "CMI", 1), 204)
	send(path, empty, 204)
	if strings.Contains(send(protocol.ConfigPath, "", 200), "carrierTraceRequested") {
		t.Fatal("still pending")
	}
	var data string
	if err := db.QueryRow("SELECT payload_json FROM node_carrier_routes").Scan(&data); err != nil || !strings.Contains(data, "CMI") {
		t.Fatal(data, err)
	}
}
