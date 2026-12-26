package admin

import (
	"database/sql"
	"strings"
	"testing"
	"time"
)

func TestSNIProbeLifecycle(t *testing.T) {
	now := time.UnixMilli(50)
	s, _ := extensionService(t, &now)
	notified := 0
	s.Notify = func() { notified++ }
	h := s.Handler()
	const path = "/nodes/n/sni-candidates"
	request(t, h, "GET", path, "", 404)
	request(t, h, "POST", path+"/probe", "", 404)
	exec := func(q string) {
		t.Helper()
		if _, err := s.DB.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,4,1)")
	if got := request(t, h, "POST", path+"/probe", "", 409); !strings.Contains(got, "sni_probe_unsupported") {
		t.Fatal(got)
	}
	if got := request(t, h, "GET", path, "", 200); !strings.Contains(got, `"candidates":[]`) || !strings.Contains(got, `"capable":false`) {
		t.Fatal(got)
	}
	exec("INSERT INTO sni_probe_publishers VALUES('n')")
	request(t, h, "POST", path+"/probe", "", 204)
	if got := request(t, h, "GET", path, "", 200); notified != 1 || !strings.Contains(got, `"probePending":true`) {
		t.Fatal(got, notified)
	}
	now = time.UnixMilli(60)
	request(t, h, "POST", path+"/probe", "", 204)
	var requested int
	if err := s.DB.QueryRow("SELECT probe_requested_at FROM node_sni_probes").Scan(&requested); err != nil || requested != 50 {
		t.Fatal("duplicate request moved pending timestamp", requested, err)
	}
	exec(`UPDATE node_sni_probes SET probed_at=100,payload_json='{"probedAt":100,"region":"jp","candidates":[]}'`)
	request(t, h, "POST", path+"/probe", "", 204)
	if err := s.write(t.Context(), func(tx *sql.Tx, _ time.Time) error { return renameNode(t.Context(), tx, "n", "new") }); err != nil {
		t.Fatal(err)
	}
	var at int
	if err := s.DB.QueryRow("SELECT probe_requested_at FROM node_sni_probes WHERE node_id='new'").Scan(&at); err != nil || at != 101 {
		t.Fatal(at, err)
	}
	if got := request(t, h, "GET", "/nodes/new/sni-candidates", "", 200); !strings.Contains(got, `"region":"jp"`) || !strings.Contains(got, `"probePending":true`) {
		t.Fatal(got)
	}
	exec("DELETE FROM nodes WHERE id='new'")
	var remaining int
	if err := s.DB.QueryRow("SELECT (SELECT count(*) FROM node_sni_probes)+(SELECT count(*) FROM sni_probe_publishers)").Scan(&remaining); err != nil || remaining != 0 {
		t.Fatal(remaining, err)
	}
}
