package admin

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"net/http"
	"time"

	"raydeck/internal/controller/seats"
	"raydeck/internal/protocol"
)

type Move struct {
	Request string `json:"request"`
	Source  string `json:"source"`
	Route   string `json:"route"`
	Exit    string `json:"exit"`
}
type Transfer struct {
	Move
	Seat     string `json:"seat"`
	Target   string `json:"target"`
	State    string `json:"state"`
	Baseline int64  `json:"baseline"`
	Period   int64  `json:"period"`
	Created  int64  `json:"created"`
	Switched *int64 `json:"switched"`
	Settled  *int64 `json:"settled"`
}

func (s Service) transferRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /transfers", func(w http.ResponseWriter, r *http.Request) {
		list, e := query(r.Context(), s.DB, `SELECT t.request,t.source,p.route_id,p.exit_policy,p.seat_id,t.target,t.state,t.baseline,t.period,t.created,t.switched,t.settled FROM transfers t JOIN policies p ON p.assignment=t.target ORDER BY t.created DESC`, func(r *sql.Rows, v *Transfer) error {
			return r.Scan(&v.Request, &v.Source, &v.Route, &v.Exit, &v.Seat, &v.Target, &v.State, &v.Baseline, &v.Period, &v.Created, &v.Switched, &v.Settled)
		})
		result(w, list, e)
	})
	m.HandleFunc("POST /transfers", func(w http.ResponseWriter, r *http.Request) {
		moves, ok := read[[]Move](w, r)
		if !ok {
			return
		}
		if len(moves) == 0 || len(moves) > protocol.Batch {
			fail(w, ErrInput)
			return
		}
		out, err := s.moveBatch(r.Context(), moves)
		result(w, out, err)
	})
	m.HandleFunc("POST /transfers/{request}/lost", func(w http.ResponseWriter, r *http.Request) {
		v, ok := read[struct {
			Source string `json:"source"`
		}](w, r)
		if !ok {
			return
		}
		done(w, s.write(r.Context(), func(tx *sql.Tx, now time.Time) error {
			return changed(tx.ExecContext(r.Context(), `UPDATE transfers SET state='lost',settled=coalesce(settled,?) WHERE request=? AND source=? AND state IN ('revoking','lost')`, now.UnixMilli(), r.PathValue("request"), v.Source))
		}))
	})
}

// Request one immediate reconciliation from each reachable source. A single
// deadline covers the batch. No transaction is held while waiting for agents.
func (s Service) refresh(ctx context.Context, moves []Move) error {
	if s.Notify == nil {
		return nil
	}
	var pending []string
	err := s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		for _, m := range moves {
			res, e := tx.ExecContext(ctx, `INSERT OR IGNORE INTO refresh_requests
 SELECT a.id FROM current_assignments a JOIN routes r ON r.id=a.route_id JOIN nodes n ON n.id=r.node_id
 JOIN managed_nodes g ON g.node_id=n.id WHERE a.id=? AND n.major=? AND n.minor>=3 AND g.ready=1 AND n.last_seen>?
 AND NOT EXISTS(SELECT 1 FROM transfers WHERE request=?)`, m.Source, protocol.Major, now.Add(-protocol.ManagedTimeout).UnixMilli(), m.Request)
			if e != nil {
				return e
			}
			if n, _ := res.RowsAffected(); n > 0 {
				pending = append(pending, m.Source)
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	deadline := time.NewTimer(2 * time.Second)
	defer deadline.Stop()
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for len(pending) > 0 {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			return nil
		case <-tick.C:
			ids, _ := json.Marshal(pending)
			pending, err = query(ctx, s.DB, "SELECT assignment FROM refresh_requests WHERE assignment IN (SELECT value FROM json_each(?))", scanString, string(ids))
			if err != nil {
				return err
			}
		}
	}
	return nil
}

type Outcome struct {
	Request string `json:"request"`
	State   string `json:"state"`
}

func (s Service) MoveBatch(ctx context.Context, moves []Move) []Outcome {
	out, _ := s.moveBatch(ctx, moves)
	return out
}

func (s Service) moveBatch(ctx context.Context, moves []Move) ([]Outcome, error) {
	out := make([]Outcome, len(moves))
	for i, m := range moves {
		out[i] = Outcome{m.Request, "rejected"}
	}
	if err := s.refresh(ctx, moves); err != nil {
		return out, nil
	}
	// Keep ordinary per-move rejections, but never commit a partial batch on HTTP 409.
	err := s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		for i, m := range moves {
			if _, err := tx.ExecContext(ctx, "SAVEPOINT move"); err != nil {
				return err
			}
			state := "rejected"
			err := func() error {
				var prior Move
				prior.Request = m.Request
				e := tx.QueryRowContext(ctx, `SELECT source,route_id,exit_policy,t.state FROM transfers t JOIN policies p ON p.assignment=t.target WHERE request=?`, m.Request).Scan(&prior.Source, &prior.Route, &prior.Exit, &state)
				if e == nil {
					if prior != m {
						return ErrConflict
					}
					return nil
				}
				if e != sql.ErrNoRows {
					return e
				}
				state = "pending"
				return stage(ctx, tx, m, now)
			}()
			if err == unsupportedUnlimited {
				return err
			}
			if err != nil {
				if _, err = tx.ExecContext(ctx, "ROLLBACK TO move"); err != nil {
					return err
				}
			} else {
				out[i].State = state
			}
			if _, err = tx.ExecContext(ctx, "RELEASE move"); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		for i := range out {
			out[i].State = "rejected"
		}
	}
	return out, err
}

func stage(ctx context.Context, tx *sql.Tx, m Move, now time.Time) error {
	if !valid(m.Request, m.Source, m.Route, m.Exit) {
		return ErrInput
	}
	target := rand.Text()
	// Both ends must support identity delivery and final reporting. A stale
	// source is allowed, but never stage on the same host or a dirty destination.
	var seat string
	err := tx.QueryRowContext(ctx, `INSERT INTO pending_assignments
 SELECT ?,a.seat_id,a.group_id,d.id,a.route_id,?,? FROM assignments a
 JOIN routes src ON src.id=a.route_id JOIN nodes old ON old.id=src.node_id
 JOIN policies p ON p.assignment=a.id JOIN routes d ON d.group_id=a.group_id
 JOIN endpoints e ON e.route=d.id JOIN nodes n ON n.id=d.node_id JOIN managed_nodes g ON g.node_id=n.id
 WHERE a.id=? AND a.ended_at IS NULL AND d.id=? AND src.node_id!=d.node_id AND old.major=n.major AND old.minor>=3
 AND n.major=? AND n.minor>=3 AND g.ready=1 AND n.last_seen>?
 AND p.revoked=0 AND p.state='applied'
 AND NOT EXISTS(SELECT 1 FROM policies x JOIN delivery_routes r ON r.id=x.route_id WHERE x.seat_id=a.seat_id AND r.node_id=d.node_id AND x.revoked=1 AND x.state!='applied')
 RETURNING seat_id`, target, m.Exit, now.UnixMilli(), m.Source, m.Route, protocol.Major, now.Add(-protocol.ManagedTimeout).UnixMilli()).Scan(&seat)
	if err != nil {
		return err
	}
	if err = checkMemberRoute(ctx, tx, "", m.Route, seat); err != nil {
		return err
	}
	if err = seats.EnsurePeriod(ctx, tx, seat, now); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO policies(assignment,seat_id,route_id,exit_policy,payload,staged) VALUES(?,?,?,?,'',1)", target, seat, m.Route, m.Exit)
	if err != nil {
		return err
	}
	if err = changed(tx.ExecContext(ctx, `INSERT INTO transfers(request,source,target,period,baseline,created,state)
 SELECT ?,?,?,starts_at,upload_bytes+download_bytes+carried,?,'pending' FROM usage_periods WHERE seat_id=? AND starts_at<=? AND resets_at>? ORDER BY opened_at DESC LIMIT 1`, m.Request, m.Source, target, now.UnixMilli(), seat, now.UnixMilli(), now.UnixMilli())); err != nil {
		return err
	}
	_, err = queueOne(ctx, tx, seat, now, true)
	return err
}

func activateTransfer(ctx context.Context, tx *sql.Tx, target string, at int64) error {
	var source string
	if err := tx.QueryRowContext(ctx, "UPDATE transfers SET switched=?,state='revoking' WHERE target=? AND state='pending' RETURNING source", at, target).Scan(&source); err != nil {
		return err
	}
	if err := endAssignments(ctx, tx, "UPDATE assignments SET ended_at=? WHERE id=? AND ended_at IS NULL", at, source, true); err != nil {
		return err
	}
	if err := stopPolicy(ctx, tx, source); err != nil {
		return err
	}
	return changed(tx.ExecContext(ctx, "UPDATE policies SET staged=0 WHERE assignment=?", target))
}

func abortTransfer(ctx context.Context, tx *sql.Tx, target, state string) error {
	if err := changed(tx.ExecContext(ctx, "UPDATE transfers SET state=? WHERE target=? AND state='pending'", state, target)); err != nil {
		return err
	}
	if err := changed(tx.ExecContext(ctx, "DELETE FROM pending_assignments WHERE id=?", target)); err != nil {
		return err
	}
	return stopPolicy(ctx, tx, target)
}

func ReconcileUsage(ctx context.Context, tx *sql.Tx, assignment string, now time.Time) (bool, error) {
	var seat string
	err := tx.QueryRowContext(ctx, "SELECT seat_id FROM policies WHERE assignment=?", assignment).Scan(&seat)
	if err != nil {
		return false, err
	}
	return queuePolicies(ctx, tx, seat, now)
}
