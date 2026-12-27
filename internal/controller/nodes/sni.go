package nodes

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"raydeck/internal/protocol"
)

func (s Service) sniStatus(w http.ResponseWriter, r *http.Request, tx *sql.Tx, node string, report protocol.SNIProbeResult, valid bool) {
	var capable bool
	if err := tx.QueryRowContext(r.Context(), "SELECT EXISTS(SELECT 1 FROM sni_probe_publishers WHERE node=?)", node).Scan(&capable); err != nil {
		w.WriteHeader(500)
		return
	}
	if !capable {
		w.WriteHeader(403)
		return
	}
	if !valid {
		w.WriteHeader(400)
		return
	}
	data, _ := json.Marshal(report.SNIProbeReport)
	_, err := tx.ExecContext(r.Context(), `UPDATE node_sni_probes SET probed_at=?1,payload_json=?2
 WHERE node_id=?3 AND probe_requested_at>probed_at AND probe_requested_at=?4`, report.ProbedAt, string(data), node, report.RequestedAt)
	if err != nil || tx.Commit() != nil {
		w.WriteHeader(500)
		return
	}
	w.WriteHeader(204)
}
