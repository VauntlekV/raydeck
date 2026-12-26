package admin

import (
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"raydeck/internal/protocol"
	"slices"
	"strings"
	"time"
)

var unsupportedFirewall = errors.New("firewall unsupported")

// FirewallSQL keeps the list and detail views on the same transaction snapshot.
const FirewallSQL = `EXISTS(SELECT 1 FROM firewall_publishers WHERE node=nodes.id),coalesce(f.state,''),
 CAST((SELECT json_group_array(json_set(c.value,'$.takeoverPending',json(CASE WHEN EXISTS(
 SELECT 1 FROM node_firewall_takeovers t WHERE t.node_id=nodes.id AND t.port=c.value->>'port' AND t.protocol=c.value->>'protocol'
 AND t.rule=c.value->>'rule' AND t.comment=c.value->>'comment')
 THEN 'true' ELSE 'false' END))) FROM json_each(coalesce(f.payload_json,'{}'),'$.conflicts') c WHERE c.type='object') AS BLOB)`

type firewallView struct {
	WhitelistedPorts json.RawMessage `json:"whitelistedPorts"`
	Capable          bool            `json:"capable"`
	State            string          `json:"state"`
	ReportedAt       int64           `json:"reportedAt"`
	Error            string          `json:"error"`
	ManagedPorts     json.RawMessage `json:"managedPorts"`
	Conflicts        json.RawMessage `json:"conflicts"`
}

func (s Service) takeoverFirewall(w http.ResponseWriter, r *http.Request) {
	input, ok := read[struct {
		Ports []protocol.FirewallConflictItem `json:"ports"`
	}](w, r)
	if !ok {
		return
	}
	if len(input.Ports) == 0 || len(input.Ports) > 64 || !protocol.ValidFirewallConflicts(input.Ports) {
		fail(w, ErrInput)
		return
	}
	id := r.PathValue("id")
	done(w, s.write(r.Context(), func(tx *sql.Tx, now time.Time) error {
		var capable bool
		var data string
		if err := tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM firewall_publishers WHERE node=id),coalesce(f.payload_json,'{}') FROM nodes LEFT JOIN node_firewall_status f ON f.node_id=id WHERE id=?`, id).Scan(&capable, &data); err != nil {
			return err
		}
		if !capable {
			return unsupportedFirewall
		}
		var report protocol.FirewallStatusReport
		if err := json.Unmarshal([]byte(data), &report); err != nil {
			return err
		}
		var labels []string
		for _, p := range input.Ports {
			labels = append(labels, fmt.Sprintf("%d/%s", p.Port, p.Protocol))
			if !slices.ContainsFunc(report.Conflicts, func(c protocol.FirewallConflictItem) bool { return c.Port == p.Port && c.Protocol == p.Protocol }) {
				if slices.Contains(report.ManagedPorts, protocol.FirewallPort{Port: p.Port, Protocol: p.Protocol}) {
					continue
				}
				return ErrConflict
			}
			if !slices.Contains(report.Conflicts, p) {
				return ErrConflict
			}
			if _, err := tx.Exec(`INSERT INTO node_firewall_takeovers(node_id,port,protocol,requested_at,rule,comment,request_id) VALUES(?,?,?,?,?,?,?)
 ON CONFLICT(node_id,port,protocol) DO UPDATE SET requested_at=excluded.requested_at,rule=excluded.rule,comment=excluded.comment,request_id=excluded.request_id`, id, p.Port, p.Protocol, now.UnixMilli(), p.Rule, p.Comment, rand.Text()); err != nil {
				return err
			}
		}
		_, err := tx.Exec("INSERT INTO audit_events(at,action,target,version,result) VALUES(?,'firewall-takeover',?,0,?)", now.UnixMilli(), id, strings.Join(labels, ","))
		return err
	}))
}
