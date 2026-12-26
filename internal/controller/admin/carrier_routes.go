package admin

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"raydeck/internal/protocol"
	"time"
)

var unsupportedTelemetry = errors.New("telemetry unsupported")

func LoadCarrierTraceTargets(ctx context.Context, db interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}) (protocol.CarrierTraceTargets, error) {
	var raw string
	err := db.QueryRowContext(ctx, `SELECT value FROM controller_settings WHERE key='carrier_trace_targets'`).Scan(&raw)
	if err == sql.ErrNoRows {
		return protocol.DefaultCarrierTraceTargets(), nil
	}
	if err != nil {
		return protocol.CarrierTraceTargets{}, err
	}
	var override protocol.CarrierTraceTargets
	if json.Unmarshal([]byte(raw), &override) != nil {
		return protocol.DefaultCarrierTraceTargets(), nil
	}
	normalized, ok := protocol.NormalizeCarrierTraceTargets(override)
	if !ok {
		return protocol.DefaultCarrierTraceTargets(), nil
	}
	return protocol.ResolveCarrierTraceTargets(normalized), nil
}

func carrierTargetsView(targets protocol.CarrierTraceTargets) map[string]any {
	return map[string]any{"targets": targets, "defaults": protocol.DefaultCarrierTraceTargets(), "custom": !targets.IsDefault()}
}

func (s Service) getCarrierTargets(w http.ResponseWriter, r *http.Request) {
	targets, err := LoadCarrierTraceTargets(r.Context(), s.DB)
	result(w, carrierTargetsView(targets), err)
}

func (s Service) putCarrierTargets(w http.ResponseWriter, r *http.Request) {
	input, ok := read[struct {
		Targets *protocol.CarrierTraceTargets `json:"targets"`
		Reprobe bool                          `json:"reprobe"`
	}](w, r)
	if !ok {
		return
	}
	if input.Targets == nil {
		fail(w, ErrInput)
		return
	}
	override, ok := protocol.NormalizeCarrierTraceTargets(*input.Targets)
	if !ok {
		fail(w, ErrInput)
		return
	}
	targets := protocol.ResolveCarrierTraceTargets(override)
	err := s.write(r.Context(), func(tx *sql.Tx, t time.Time) error {
		var err error
		if targets.IsDefault() {
			_, err = tx.Exec(`DELETE FROM controller_settings WHERE key='carrier_trace_targets'`)
		} else {
			data, _ := json.Marshal(override)
			_, err = tx.Exec(`INSERT INTO controller_settings VALUES('carrier_trace_targets',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, string(data))
		}
		if err != nil {
			return err
		}
		if input.Reprobe {
			if _, err = tx.Exec(`INSERT INTO node_carrier_routes(node_id,probe_requested_at)
 SELECT node,? FROM telemetry_publishers WHERE true
 ON CONFLICT(node_id) DO UPDATE SET probe_requested_at=max(excluded.probe_requested_at,probed_at+1)`, t.UnixMilli()); err != nil {
				return err
			}
		}
		_, err = tx.Exec(`INSERT INTO audit_events(at,action,target,version,result) VALUES(?,'settings','carrier_trace_targets',0,'saved')`, t.UnixMilli())
		return err
	})
	result(w, carrierTargetsView(targets), err)
}

type NodeCarrierRoutesView struct {
	NodeID       string                       `json:"nodeId"`
	ProbedAt     int64                        `json:"probedAt"`
	ProbePending bool                         `json:"probePending"`
	Routes       []protocol.CarrierRouteEntry `json:"routes"`
}

func (s Service) carrierRoutes(w http.ResponseWriter, r *http.Request) {
	rows, err := s.DB.QueryContext(r.Context(), `SELECT n.id,coalesce(c.probed_at,0),coalesce(c.probe_requested_at>c.probed_at,0) AND EXISTS(SELECT 1 FROM telemetry_publishers t WHERE t.node=n.id),coalesce(c.payload_json,'{}')
 FROM nodes n LEFT JOIN node_carrier_routes c ON n.id=c.node_id ORDER BY n.id`)
	if err != nil {
		fail(w, err)
		return
	}
	defer rows.Close()
	views := []NodeCarrierRoutesView{}
	for rows.Next() {
		var v NodeCarrierRoutesView
		var data string
		if err := rows.Scan(&v.NodeID, &v.ProbedAt, &v.ProbePending, &data); err != nil {
			fail(w, err)
			return
		}
		var report protocol.CarrierRouteReport
		if err := json.Unmarshal([]byte(data), &report); err != nil {
			fail(w, err)
			return
		}
		v.Routes = report.Routes
		if v.Routes == nil {
			v.Routes = []protocol.CarrierRouteEntry{}
		}
		views = append(views, v)
	}
	result(w, views, rows.Err())
}

func (s Service) probeCarrierRoutes(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	done(w, s.write(ctx, func(tx *sql.Tx, t time.Time) error {
		var capable bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM telemetry_publishers WHERE node=nodes.id) FROM nodes WHERE id=?", r.PathValue("id")).Scan(&capable); err != nil {
			return err
		}
		if !capable {
			return unsupportedTelemetry
		}
		return changed(tx.ExecContext(ctx, `INSERT INTO node_carrier_routes(node_id,probe_requested_at)
 SELECT id,? FROM nodes WHERE id=?
 ON CONFLICT(node_id) DO UPDATE SET probe_requested_at=max(excluded.probe_requested_at,probed_at+1)`, t.UnixMilli(), r.PathValue("id")))
	}))
}
