package admin

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"raydeck/internal/protocol"
)

func TestNodeDetail(t *testing.T) {
	now := time.UnixMilli(100000)
	s, h := extensionService(t, &now)
	if got := request(t, h, "GET", "/nodes/missing/detail", "", 404); !strings.Contains(got, `"error":"not_found"`) {
		t.Fatal(got)
	}
	_, err := s.DB.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',1,4,80000),('z',1,4,1),('a',1,4,1),('empty',0,0,0);
 INSERT INTO node_meta(node_id,region,region_manual,role) VALUES('n','SG',1,'both');
 INSERT INTO managed_nodes VALUES('n',1);
 INSERT INTO publishers VALUES('n');
 INSERT INTO routing_publishers VALUES('n');
 INSERT INTO routes VALUES('r','g','n','a'),('b','g','n','b'),('p','g','n','c'),('remote','g','z','x');
 INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES('r','host.invalid',443,'sni.invalid','','');
 INSERT INTO releases VALUES('n',1,'','applied'),('n',2,'','failed');
 INSERT INTO inbound_edits VALUES('n',1,'r','','::',8443),('n',2,'r','','127.0.0.1',8444);
 INSERT INTO release_errors VALUES('n',2,'busy');
 INSERT INTO members VALUES('m','Z'),('other','A');
 INSERT INTO member_meta(member_id,note) VALUES('m','note');
 INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('s','m','g',100),('t','other','g',200);
 INSERT INTO terms SELECT id,1,200000 FROM seats;
 INSERT INTO assignments VALUES('old','s','g','r','b','direct',1,2),('current','s','g','r','b','direct',3,NULL);
 INSERT INTO pending_assignments VALUES('next','s','g','p','b','block',4),('remote-next','t','g','remote','b','direct',4);
 INSERT INTO managed_exits(id,node_id,name,tag,protocol,listen_port,credential) VALUES('exit','z','Z','away','socks',8888,'secret'),('here','n','N','local','vless',8889,'secret'),('idle','n','idle','unused','socks',8890,'secret');
 INSERT INTO outbounds VALUES('o','away','Z','socks','test.invalid',8888,'{"key":"secret"}','',1,1),('l','local','N','vless','test.invalid',8889,'{}','',1,1),('ext','outside','E','http','proxy.invalid',3128,'{"key":"secret"}','',1,1);
 INSERT INTO outbound_meta(outbound_id,source,managed_exit_id,credential) VALUES('o','managed','exit','secret'),('l','managed','here','secret'),('ext','external',NULL,'secret');
 INSERT INTO outbound_nodes VALUES('o','n'),('l','z'),('l','a'),('ext','n');
 INSERT INTO node_routing_status(node_id,reported_at,probe_requested_at,payload_json) VALUES('n',100,101,'{"outbounds":[{"tag":"outside","reachable":true,"latencyMs":42,"loss":0,"samples":20,"txBps":123,"rxBps":0,"checkedAt":99},{"tag":"away","error":"timeout"}]}');
 INSERT INTO routing_rules(id,name,priority,outbound_tag,created_at,updated_at) VALUES('rule','R',33,'away',1,1);
 INSERT INTO routing_rule_nodes VALUES('rule','n');`)
	if err != nil {
		t.Fatal(err)
	}
	got := request(t, h, "GET", "/nodes/n/detail", "", 200)
	for _, bad := range []string{"credential", "configJson", "secret", ":null"} {
		if strings.Contains(got, bad) {
			t.Fatalf("unexpected %q", bad)
		}
	}
	var d nodeDetail
	if err = json.Unmarshal([]byte(got), &d); err != nil {
		t.Fatal(err)
	}
	if d.ID != "n" || d.Status != "online" || !d.Managed || !d.Publisher || !d.RoutingCapable || d.Region != "SG" || !d.RegionManual || d.Role != "both" {
		t.Fatal(d)
	}
	if len(d.Inbounds) != 3 || d.Inbounds[1].BackupSeats != 2 {
		t.Fatal(d.Inbounds)
	}
	i := d.Inbounds[0]
	if i.RouteID != "r" || i.Host != "host.invalid" || i.Port != 443 || i.Listen != "::" || i.ServerPort != 8443 || i.PublishState != "failed" || i.PublishVersion != 2 || i.PortError != "busy" || i.ActiveSeats != 1 {
		t.Fatal(i)
	}
	outs := map[string]nodeDetailOutbound{}
	for _, o := range d.Outbounds {
		outs[o.Tag] = o
	}
	if len(outs) != 4 || !outs["direct"].Builtin || outs["block"].Source != "builtin" || outs["direct"].Probed {
		t.Fatal(outs)
	}
	if o := outs["away"]; o.Source != "managed" || o.ManagedExitID != "exit" || o.ExitNodeID != "z" || !o.Probed || o.Reachable || o.Error != "timeout" {
		t.Fatal(o)
	}
	if o := outs["outside"]; o.Source != "external" || !o.Probed || !o.Reachable || o.LatencyMs != 42 || o.CheckedAt != 99 || o.Loss == nil || *o.Loss != 0 || o.Samples != 20 || o.TxBps == nil || *o.TxBps != 123 || o.RxBps == nil || *o.RxBps != 0 {
		t.Fatal(o)
	}
	if len(d.HostedExits) != 2 || d.HostedExits[0].ID != "here" || !slices.Equal(d.HostedExits[0].DeployedEdgeIDs, []string{"a", "z"}) || d.HostedExits[1].DeployedEdgeIDs == nil {
		t.Fatal(d.HostedExits)
	}
	if r := d.Routing; !r.RoutingCapable || r.SyncState != "dirty" || r.ReportedAt != 100 || !r.ProbePending || !slices.ContainsFunc(r.Rules, func(rule desiredRule) bool { return rule.ID == "rule" && rule.ActiveOnNode }) {
		t.Fatal(r)
	}
	m := d.Members
	if len(m) != 4 || m[0].Binding != "main" || m[0].Note != "note" || m[0].RemainingBytes != 100 || m[1].Binding != "pending" || m[1].ExitPolicy != "block" || m[2].Binding != "backup" || m[2].Nickname != "A" || m[3].Binding != "backup" || m[3].RouteID != "b" {
		t.Fatal(m)
	}
	empty := request(t, h, "GET", "/nodes/empty/detail", "", 200)
	for _, key := range []string{`"status":"waiting"`, `"inbounds":[]`, `"hostedExits":[]`, `"members":[]`} {
		if !strings.Contains(empty, key) {
			t.Fatal(empty)
		}
	}
}

func TestNodeDetailStatus(t *testing.T) {
	now := time.UnixMilli(100000)
	s, h := extensionService(t, &now)
	if _, err := s.DB.Exec(`INSERT INTO nodes(id,major,minor,last_seen) VALUES('n',99,1,100000); INSERT INTO managed_nodes VALUES('n',1)`); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		age    time.Duration
		status string
	}{{0, "incompatible"}, {protocol.Timeout, "offline"}} {
		now = time.UnixMilli(100000).Add(tc.age)
		if got := request(t, h, "GET", "/nodes/n/detail", "", 200); !strings.Contains(got, `"status":"`+tc.status+`"`) {
			t.Fatal(got)
		}
	}
}
