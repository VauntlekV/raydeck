package nodes

import (
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"raydeck/internal/protocol"
)

func pendingFirewall(tx *sql.Tx, node string) ([]protocol.FirewallTakeover, error) {
	rows, err := tx.Query(`SELECT port,protocol,rule,comment,request_id FROM node_firewall_takeovers WHERE node_id=? AND node_id IN (SELECT node FROM firewall_publishers) ORDER BY requested_at,port,protocol LIMIT 128`, node)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ports []protocol.FirewallTakeover
	for rows.Next() {
		var p protocol.FirewallTakeover
		if err := rows.Scan(&p.Port, &p.Protocol, &p.Rule, &p.Comment, &p.RequestID); err != nil {
			return nil, err
		}
		ports = append(ports, p)
	}
	return ports, rows.Err()
}

func firewallStatus(w http.ResponseWriter, r *http.Request, tx *sql.Tx, node string) {
	var capable, whitelist bool
	if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM firewall_publishers WHERE node=?1),EXISTS(SELECT 1 FROM firewall_whitelist_publishers WHERE node=?1)", node).Scan(&capable, &whitelist); err != nil {
		w.WriteHeader(500)
		return
	}
	if !capable {
		w.WriteHeader(403)
		return
	}
	var report protocol.FirewallStatusReport
	limit := int64(64 << 10)
	if whitelist {
		limit = 4 << 20
	}
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	d.DisallowUnknownFields()
	if d.Decode(&report) != nil || d.Decode(new(any)) != io.EOF || !report.Valid() || !whitelist && len(report.WhitelistedPorts) > 0 {
		w.WriteHeader(400)
		return
	}
	data, _ := json.Marshal(report)
	_, err := tx.Exec(`INSERT INTO node_firewall_status(node_id,reported_at,state,error,payload_json) VALUES(?,?,?,?,?)
 ON CONFLICT(node_id) DO UPDATE SET reported_at=excluded.reported_at,state=excluded.state,error=excluded.error,payload_json=excluded.payload_json WHERE excluded.reported_at>reported_at`, node, report.ReportedAt, report.State, report.Error, string(data))
	if err == nil && len(report.HandledTakeoverIDs) > 0 {
		_, err = tx.Exec(`DELETE FROM node_firewall_takeovers WHERE node_id=? AND request_id IN (SELECT value FROM json_each(?,'$.handledTakeoverIds'))`, node, string(data))
	}
	if err != nil || tx.Commit() != nil {
		w.WriteHeader(500)
		return
	}
	w.WriteHeader(204)
}
