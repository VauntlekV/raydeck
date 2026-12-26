package admin

import (
	"database/sql"
	"net/http"
	"raydeck/internal/controller/configuration"
	"raydeck/internal/protocol"
	"time"
)

func (s Service) configRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /nodes/{id}/config", func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			protocol.Release
			PortError string `json:"portError,omitempty"`
			State     string `json:"state"`
			Applied   int    `json:"applied"`
		}
		err := s.DB.QueryRowContext(r.Context(), `SELECT version,body,state,coalesce(reason,''),coalesce((SELECT max(version) FROM releases WHERE node=?1 AND state='applied'),0)
 FROM releases LEFT JOIN release_errors USING(node,version) WHERE node=?1 ORDER BY version DESC LIMIT 1`, r.PathValue("id")).Scan(&v.Version, &v.Body, &v.State, &v.PortError, &v.Applied)
		if err == sql.ErrNoRows {
			err = nil
		}
		result(w, v, err)
	})
	m.HandleFunc("POST /nodes/{id}/config", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[protocol.Release](w, r)
		if !ok {
			return
		}
		if v.Inbound != nil || v.Routing != nil || v.ProbeRequested {
			fail(w, ErrInput)
			return
		}
		ctx := r.Context()
		node := r.PathValue("id")
		err := s.write(ctx, func(tx *sql.Tx, _ time.Time) error {
			if e := configuration.Validate(ctx, tx, node, v.Body); e != nil {
				if e == configuration.Invalid {
					return ErrInput
				}
				return e
			}
			return changed(tx.ExecContext(ctx, `INSERT INTO releases SELECT id,?,?,'pending' FROM nodes JOIN managed_nodes ON id=node_id
 WHERE id=? AND major=? AND minor>=3 AND ready=1 AND id IN (SELECT node FROM publishers) AND (SELECT coalesce(max(version),0) FROM releases WHERE node=id)=?`, v.Version+1, v.Body, node, protocol.Major, v.Version))
		})
		done(w, err)
	})
}
