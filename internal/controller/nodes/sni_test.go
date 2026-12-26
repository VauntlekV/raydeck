package nodes

import (
	"encoding/json"
	"net/http/httptest"
	"raydeck/internal/protocol"
	"strings"
	"testing"
	"time"
)

func TestSNIProbeReport(t *testing.T) {
	db, send := probeClient(t)
	h := protocol.Local()
	h.Capabilities = append(h.Capabilities, protocol.Managed)
	hello := func(status int) string { b, _ := json.Marshal(h); return send(protocol.Path, string(b), status) }
	const path = protocol.SNIProbePath
	const payload = `{"probedAt":3,"region":"jp","tested":1,"candidates":[{"domain":"www.tmu.ac.jp","group":"near","latencyMs":0}],"error":""}`
	report := `{"requestedAt":3,` + payload[1:]
	hello(200)
	send(path, report, 403)
	if _, err := db.Exec("INSERT INTO node_sni_probes(node_id,probe_requested_at) VALUES('n',3)"); err != nil {
		t.Fatal(err)
	}
	h.Capabilities = append(h.Capabilities, protocol.SNIProbeCap)
	h.Minor = 3
	if strings.Contains(hello(200), protocol.SNIProbeCap) {
		t.Fatal("older minor")
	}
	h.Minor = 4
	h.Major++
	hello(409)
	send(path, report, 403)
	h.Major--
	const pending = `"sniProbeRequested":true,"sniProbeRequestedAt":3`
	if reply := hello(200); !strings.Contains(reply, pending) || !strings.Contains(reply, protocol.SNIProbeCap) {
		t.Fatal(reply)
	}
	send(path, `{"requestedAt":2,"probedAt":2,"candidates":[]}`, 204)
	h.Capabilities = append(h.Capabilities, protocol.Publisher)
	if strings.Contains(hello(200), pending) || !strings.Contains(send(protocol.ConfigPath, "", 200), pending) {
		t.Fatal("publisher wakeup")
	}
	for _, bad := range []string{payload, `{"requestedAt":3,"probedAt":2,"candidates":[]}`, `{"requestedAt":3,"probedAt":9223372036854775807,"candidates":[]}`, report + "{}", report + strings.Repeat(" ", 32<<10), strings.Replace(report, "jp", "kr", 1), strings.Replace(report, "latencyMs", "extra", 1)} {
		send(path, bad, 400)
	}
	send(path, report, 204)
	hello(200)
	send(path, `{"requestedAt":3,"probedAt":3,"candidates":[]}`, 204)
	send(path, `{"requestedAt":1,"probedAt":1,"candidates":[]}`, 204)
	send(path, `{"requestedAt":3,"probedAt":4,"candidates":[]}`, 204)
	var data string
	if err := db.QueryRow("SELECT payload_json FROM node_sni_probes").Scan(&data); err != nil || data != payload || strings.Contains(send(protocol.ConfigPath, "", 200), pending) {
		t.Fatal(err, data)
	}
	if _, err := db.Exec("UPDATE node_sni_probes SET probe_requested_at=5"); err != nil {
		t.Fatal(err)
	}
	send(path, `{"requestedAt":3,"probedAt":6,"candidates":[]}`, 204)
	if !strings.Contains(send(protocol.ConfigPath, "", 200), `"sniProbeRequestedAt":5`) {
		t.Fatal("late completion cleared a newer request")
	}
	send(path, `{"requestedAt":5,"probedAt":7,"candidates":[]}`, 204)
	if strings.Contains(send(protocol.ConfigPath, "", 200), "sniProbeRequested") {
		t.Fatal("matching report did not clear the request")
	}
	w := httptest.NewRecorder()
	Service{DB: db, Now: time.Now}.List(w, httptest.NewRequest("GET", "/api/nodes", nil))
	if !strings.Contains(w.Body.String(), `"sniProbeCapable":true`) {
		t.Fatal(w.Body)
	}
	h.Capabilities = []string{protocol.Managed, protocol.Publisher}
	hello(200)
	send(path, report, 403)
}
