package nodes

import (
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"net/http/httptest"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"strings"
	"testing"
	"time"
)

func TestAgentUpdateLifecycle(t *testing.T) {
	db, err := migrations.Open(":memory:", controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	now := time.Unix(10000, 0)
	s := Service{DB: db, Now: func() time.Time { return now }, Revision: "dev"}
	post := func(path, body string, status int) string {
		t.Helper()
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		r.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{{Subject: pkix.Name{CommonName: "n"}}}}}
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != status {
			t.Fatal(path, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	hello := protocol.Local()
	hello.Capabilities = []string{protocol.Managed, protocol.Telemetry, protocol.AgentUpdater}
	register := func(version string, want bool) {
		t.Helper()
		hello.AgentVersion = version
		data, _ := json.Marshal(hello)
		reply := post(protocol.Path, string(data), 200)
		if strings.Contains(reply, `"agentUpdateTarget":"`+s.Revision+`"`) != want || !strings.Contains(reply, protocol.AgentUpdater) {
			t.Fatal(reply)
		}
	}
	node := func() Node {
		t.Helper()
		w := httptest.NewRecorder()
		s.List(w, httptest.NewRequest("GET", "/api/nodes", nil))
		var list []Node
		if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil || len(list) != 1 {
			t.Fatal(w.Body.String())
		}
		return list[0]
	}
	const path = protocol.AgentUpdatePath
	const failed = `{"target":"v1.10.0","state":"failed","error":"bad"}`
	post(path, failed, 403)
	register(" v1.9.0 ", false)
	register("invalid\n", false)
	if n := node(); n.AgentVersion != "v1.9.0" || !n.TelemetryCapable || !n.AgentUpdateCapable {
		t.Fatal(n)
	}
	s.Revision = "v1.10.0"
	register("v2.0.0", false)
	register("dev", false)
	register("", true)
	if n := node(); n.AgentVersion != "" || n.AgentUpdateState != "updating" {
		t.Fatal(n)
	}
	register("v1.9.0", false)
	for _, msg := range []string{failed + "{}", failed + strings.Repeat(" ", 4096), `{"state":"failed","target":"v1.10.0","extra":0}`, `{"state":"succeeded","target":"v1.10.0"}`} {
		post(path, msg, 400)
	}
	post(path, `{"target":"v1.9.0","state":"failed"}`, 409)
	for i := 1; i <= 3; i++ {
		post(path, failed, 204)
		post(path, failed, 204)
		now = now.Add(10*time.Minute - time.Millisecond)
		register("v1.9.0", false)
		now = now.Add(time.Millisecond)
		register("v1.9.0", i < 3)
	}
	if n := node(); n.AgentUpdateState != "failed" || n.AgentUpdateError != "bad" {
		t.Fatal(n)
	}
	s.Revision = "v1.11.0"
	register("v1.9.0", true)
	now = now.Add(301 * time.Second)
	register("v1.9.0", false)
	if n := node(); n.AgentUpdateState != "failed" || !strings.Contains(n.AgentUpdateError, "超时") {
		t.Fatal(n)
	}
	if _, err := db.Exec(`INSERT INTO controller_settings VALUES('agent_auto_update','0')`); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Hour)
	register("v1.9.0", false)
	if _, err := db.Exec(`UPDATE node_agent_updates SET state='pending',attempts=0,error=''`); err != nil {
		t.Fatal(err)
	}
	register("v1.9.0", true)
	const restart = `{"target":"v1.11.0","state":"restarting"}`
	post(path, restart, 204)
	now = now.Add(time.Hour)
	post(path, restart, 403)
	register("v1.11.0", false)
	post(path, restart, 409)
	if n := node(); n.AgentUpdateState != "succeeded" || n.AgentUpdateAt != now.UnixMilli() {
		t.Fatal(n)
	}
	post(protocol.Path, `{"major":2,"agentVersion":"v2.0.0"}`, 409)
	if n := node(); n.AgentVersion != "v1.11.0" || n.AgentUpdateCapable || n.TelemetryCapable {
		t.Fatal(n)
	}
	post(path, restart, 403)
}
