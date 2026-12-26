package admin

import (
	"strings"
	"testing"
	"time"
)

func TestAgentUpdates(t *testing.T) {
	now := time.UnixMilli(800000)
	s, h := extensionService(t, &now)
	const batch = "/nodes/agent-update"
	const settings = "/settings/agent-auto-update"
	if got := request(t, h, "POST", batch, "", 409); !strings.Contains(got, "agent_update_unavailable") {
		t.Fatal(got)
	}
	s.Revision = "v1.2.3"
	notified := 0
	s.Notify = func() { notified++ }
	h = s.Handler()
	request(t, h, "PUT", settings, "{}", 400)
	request(t, h, "PUT", settings, `{"enabled":false}`, 204)
	if got := request(t, h, "GET", "/system", "", 200); !strings.Contains(got, `"agentAutoUpdate":false`) || notified != 0 {
		t.Fatal(got, notified)
	}
	request(t, h, "PUT", settings, `{"enabled":true}`, 204)
	if notified != 1 {
		t.Fatal(notified)
	}
	if got := request(t, h, "POST", batch, "", 200); strings.TrimSpace(got) != `{"queued":[],"skipped":[]}` {
		t.Fatal(got)
	}
	request(t, h, "POST", "/nodes/a/agent-update", "", 404)
	_, err := s.DB.Exec(`INSERT INTO nodes(id,major,minor,last_seen,agent_version) VALUES
 ('a',1,4,0,'v1.0.0'),('b',1,4,0,''),('c',1,4,0,'v1.2.3'),('old',1,4,0,'');
 INSERT INTO telemetry_publishers VALUES('a');
 INSERT INTO agent_update_publishers VALUES('a'),('b'),('c');
 INSERT INTO node_agent_updates(node_id,state,attempts,error,updated_at) VALUES('b','restarting',2,'',799999),('a','failed',3,'bad',1)`)
	if err != nil {
		t.Fatal(err)
	}
	if got := request(t, h, "POST", "/nodes/old/agent-update", "", 409); !strings.Contains(got, "agent_update_unsupported") {
		t.Fatal(got)
	}
	request(t, h, "POST", "/nodes/c/agent-update", "", 204)
	request(t, h, "POST", "/nodes/a/agent-update", "", 204)
	var ok bool
	if err := s.DB.QueryRow(`SELECT count(*)=2 AND sum(state='pending' AND attempts=0 AND error='' AND target_version='v1.2.3')=1 FROM node_agent_updates`).Scan(&ok); err != nil || !ok {
		t.Fatal(err)
	}
	request(t, h, "PATCH", "/nodes/a", `{"id":"new"}`, 204)
	detail := request(t, h, "GET", "/nodes/new/detail", "", 200)
	for _, field := range []string{`"agentVersion":"v1.0.0"`, `"telemetryCapable":true`, `"agentUpdateCapable":true`, `"agentUpdateState":"pending"`, `"agentUpdateTarget":"v1.2.3"`, `"agentUpdateError":""`, `"agentUpdateAt":800000`} {
		if !strings.Contains(detail, field) {
			t.Fatal(detail)
		}
	}
	if got := request(t, h, "POST", batch, "", 200); strings.TrimSpace(got) != `{"queued":["new"],"skipped":["b"]}` {
		t.Fatal(got)
	}
	now = now.Add(6 * time.Minute)
	if got := request(t, h, "POST", batch, "", 200); strings.TrimSpace(got) != `{"queued":["b","new"],"skipped":[]}` {
		t.Fatal(got)
	}
}
