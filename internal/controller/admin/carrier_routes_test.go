package admin

import (
	"database/sql"
	"encoding/json"
	"raydeck/internal/protocol"
	"strings"
	"testing"
	"time"
)

func TestCarrierTargetsSettings(t *testing.T) {
	now := time.UnixMilli(50)
	s, _ := extensionService(t, &now)
	notified := 0
	s.Notify = func() { notified++ }
	h := s.Handler()
	const path = "/settings/carrier-trace-targets"
	exec := func(q string) {
		t.Helper()
		if _, err := s.DB.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	check := func(method, body string, want protocol.CarrierTraceTargets) {
		t.Helper()
		var got struct {
			Targets, Defaults protocol.CarrierTraceTargets
			Custom            bool
		}
		raw := request(t, h, method, path, body, 200)
		if err := json.Unmarshal([]byte(raw), &got); err != nil || got.Targets != want || !got.Defaults.IsDefault() || got.Custom == want.IsDefault() {
			t.Fatal(raw, err)
		}
	}
	defaults := protocol.DefaultCarrierTraceTargets()
	check("GET", "", defaults)
	exec(`INSERT INTO controller_settings VALUES('carrier_trace_targets','broken');
 INSERT INTO nodes(id,major,minor,last_seen) VALUES('a',1,4,1),('b',1,4,1),('legacy',1,4,1);
 INSERT INTO telemetry_publishers VALUES('a'),('b');
 INSERT INTO node_carrier_routes(node_id,probed_at) VALUES('a',100)`)
	check("GET", "", defaults)
	for _, body := range []string{`{}`, `{"targets":null}`, `{"targets":{"ct4":"10.0.0.1"}}`, `{"targets":{"cu6":"8.8.8.8"}}`, `{"targets":{"ct4":"edge.local:80"}}`, `{"targets":{"unknown":""}}`, `{"targets":{},"other":true}`} {
		if got := request(t, h, "PUT", path, body, 400); !strings.Contains(got, "invalid_input") {
			t.Fatal(got)
		}
	}
	want := defaults
	want.CT4 = "edge.example.org:80"
	want.CU6 = "2606:4700::a"
	check("PUT", `{"targets":{"ct4":"EDGE.example.org.:80","cu6":"2606:4700:0000::A"},"reprobe":true}`, want)
	check("GET", "", want)
	var ok bool
	if err := s.DB.QueryRow(`SELECT count(*)=2 AND sum(node_id='a' AND probe_requested_at=101)=1 AND sum(node_id='b' AND probe_requested_at=50)=1
 AND EXISTS(SELECT 1 FROM audit_events WHERE action='settings' AND target='carrier_trace_targets') FROM node_carrier_routes`).Scan(&ok); err != nil || !ok || notified != 1 {
		t.Fatal(err, ok, notified)
	}
	exec("DELETE FROM node_carrier_routes")
	check("PUT", `{"targets":{"ct4":" "},"reprobe":false}`, defaults)
	check("GET", "", defaults)
	if err := s.DB.QueryRow(`SELECT NOT EXISTS(SELECT 1 FROM node_carrier_routes) AND NOT EXISTS(SELECT 1 FROM controller_settings WHERE key='carrier_trace_targets')`).Scan(&ok); err != nil || !ok {
		t.Fatal(err)
	}
}

func TestCarrierRoutes(t *testing.T) {
	now := time.UnixMilli(50)
	s, _ := extensionService(t, &now)
	notified := 0
	s.Notify = func() { notified++ }
	h := s.Handler()
	const path = "/nodes/n/carrier-routes/probe"
	request(t, h, "POST", path, "", 404)
	if _, err := s.DB.Exec("INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,4,1)"); err != nil {
		t.Fatal(err)
	}
	if got := request(t, h, "POST", path, "", 409); !strings.Contains(got, "telemetry_unsupported") {
		t.Fatal(got)
	}
	if _, err := s.DB.Exec("INSERT INTO node_carrier_routes(node_id,probe_requested_at) VALUES('n',1)"); err != nil {
		t.Fatal(err)
	}
	get := func() string { return request(t, h, "GET", "/carrier-routes", "", 200) }
	if got := get(); !strings.Contains(got, `"probePending":false,"routes":[]`) {
		t.Fatal(got)
	}
	if _, err := s.DB.Exec("INSERT INTO telemetry_publishers VALUES('n')"); err != nil {
		t.Fatal(err)
	}
	request(t, h, "POST", path, "", 204)
	if got := get(); notified != 1 || !strings.Contains(got, `"probePending":true`) {
		t.Fatal(notified, got)
	}
	if _, err := s.DB.Exec(`UPDATE node_carrier_routes SET probed_at=100,payload_json='{"routes":[{"slot":"ct4","line":"163","tier":"standard","probedAt":100}]}'`); err != nil {
		t.Fatal(err)
	}
	request(t, h, "POST", path, "", 204)
	if err := s.write(t.Context(), func(tx *sql.Tx, _ time.Time) error { return renameNode(t.Context(), tx, "n", "new") }); err != nil {
		t.Fatal(err)
	}
	var at int
	if err := s.DB.QueryRow("SELECT probe_requested_at FROM node_carrier_routes WHERE node_id='new'").Scan(&at); err != nil || at != 101 {
		t.Fatal(at, err)
	}
	if got := get(); !strings.Contains(got, `"nodeId":"new","probedAt":100,"probePending":true,"routes":[{"slot":"ct4"`) {
		t.Fatal(got)
	}
	if _, err := s.DB.Exec("DELETE FROM nodes WHERE id='new'"); err != nil {
		t.Fatal(err)
	}
	var remaining int
	if err := s.DB.QueryRow("SELECT count(*) FROM node_carrier_routes").Scan(&remaining); err != nil || remaining != 0 {
		t.Fatal(remaining, err)
	}
}
