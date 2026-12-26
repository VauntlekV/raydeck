package admin

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"raydeck/internal/protocol"
	"time"
)

var unsupportedSNIProbe = errors.New("SNI probe unsupported")

func (s Service) sniCandidates(w http.ResponseWriter, r *http.Request) {
	var v struct {
		NodeID       string `json:"nodeId"`
		Capable      bool   `json:"capable"`
		ProbePending bool   `json:"probePending"`
		protocol.SNIProbeReport
	}
	var data string
	err := s.DB.QueryRowContext(r.Context(), `SELECT id,p.node IS NOT NULL,p.node IS NOT NULL AND coalesce(probe_requested_at>probed_at,0),coalesce(payload_json,'{}'),coalesce(probed_at,0)
 FROM nodes LEFT JOIN sni_probe_publishers p ON p.node=id LEFT JOIN node_sni_probes ON node_id=id WHERE id=?`, r.PathValue("id")).Scan(&v.NodeID, &v.Capable, &v.ProbePending, &data, &v.ProbedAt)
	if err == nil {
		err = json.Unmarshal([]byte(data), &v.SNIProbeReport)
	}
	if v.Candidates == nil {
		v.Candidates = []protocol.SNICandidate{}
	}
	result(w, v, err)
}

func (s Service) probeSNI(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	done(w, s.write(ctx, func(tx *sql.Tx, t time.Time) error {
		var capable bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM sni_probe_publishers WHERE node=id) FROM nodes WHERE id=?", id).Scan(&capable); err != nil {
			return err
		}
		if !capable {
			return unsupportedSNIProbe
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO node_sni_probes(node_id,probe_requested_at) VALUES(?,max(?,1))
 ON CONFLICT(node_id) DO UPDATE SET probe_requested_at=max(excluded.probe_requested_at,probed_at+1) WHERE probe_requested_at<=probed_at`, id, t.UnixMilli())
		return err
	}))
}
