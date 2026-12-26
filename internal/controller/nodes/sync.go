package nodes

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"raydeck/internal/controller/admin"
	"raydeck/internal/controller/usage"
	"raydeck/internal/protocol"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// Signal wakes waiting agents only after an administrative transaction commits.
type Signal struct {
	seq atomic.Uint64
	mu  sync.Mutex
	ch  chan struct{}
}

func (s *Signal) watch() <-chan struct{} {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ch == nil {
		s.ch = make(chan struct{})
	}
	return s.ch
}

const wakeHeader = "X-Raydeck-Wake-Seq"

func (s *Signal) Seq() uint64 {
	if s == nil {
		return 0
	}
	return s.seq.Load()
}
func (s *Signal) Notify() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.seq.Add(1)
	if s.ch != nil {
		close(s.ch)
		s.ch = nil
	}
}

func (s Service) Handler() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("GET "+protocol.CoreJobsPath, s.core)
	m.HandleFunc("POST "+protocol.CoreJobsPath, s.core)
	m.HandleFunc("POST "+protocol.CoreStatusPath, s.core)
	m.HandleFunc("POST "+protocol.FirewallStatusPath, s.configuration)
	m.HandleFunc("POST "+protocol.RoutingStatusPath, s.configuration)
	m.HandleFunc("POST "+protocol.CarrierRoutesPath, s.configuration)
	m.HandleFunc("POST "+protocol.SNIProbePath, s.configuration)
	m.HandleFunc("GET "+protocol.ConfigPath, s.configuration)
	m.HandleFunc("POST "+protocol.ConfigPath, s.configuration)
	m.HandleFunc("POST "+protocol.AgentUpdatePath, s.agentUpdate)
	m.HandleFunc("POST "+protocol.Path, s.Register)
	for _, path := range []string{protocol.PullPath, protocol.AckPath, protocol.UsagePath, protocol.BlockPath} {
		m.HandleFunc("POST "+path, s.exchange)
	}
	return m
}

func (s Service) exchange(w http.ResponseWriter, r *http.Request) {
	node, ok := clientNode(w, r)
	if !ok {
		return
	}
	ctx := r.Context()
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	dec.DisallowUnknownFields()
	var input any
	var results []protocol.Result
	var batch []protocol.Usage
	var blocks []protocol.IPBlock
	switch r.URL.Path {
	case protocol.PullPath:
		input = &struct{}{}
	case protocol.AckPath:
		input = &results
	case protocol.UsagePath:
		input = &batch
	case protocol.BlockPath:
		input = &blocks
	}
	if dec.Decode(input) != nil || dec.Decode(new(any)) != io.EOF {
		http.Error(w, "bad message", 400)
		return
	}
	size := len(results) + len(batch) + len(blocks)
	if size > protocol.Batch || (r.URL.Path != protocol.PullPath && size == 0) {
		http.Error(w, "bad message", 400)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	for attempt := 0; attempt < 2; attempt++ {
		wake := s.Signal.watch()
		policies, err := s.transact(ctx, node, results, batch, blocks)
		if err != nil {
			code := 500
			if errors.Is(err, sql.ErrNoRows) {
				code = 403
			} else if errors.Is(err, admin.ErrConflict) || errors.Is(err, usage.ErrInvalid) {
				code = 409
			}
			http.Error(w, "exchange rejected", code)
			return
		}
		if r.URL.Path != protocol.PullPath {
			if s.Signal != nil && len(blocks) == 0 {
				s.Signal.Notify()
			}
			w.WriteHeader(204)
			return
		}
		seq := r.Header.Get(wakeHeader)
		if len(policies) > 0 || attempt > 0 || wake == nil || seq != "" && seq != strconv.FormatUint(s.Signal.Seq(), 10) {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(policies)
			return
		}
		wait := 2 * time.Second
		if r.Header.Get("X-Raydeck-Wait") == "1" {
			wait = protocol.LongPoll
		}
		select {
		case <-ctx.Done():
			return
		case <-wake:
		case <-time.After(wait):
		}
	}
}

func (s Service) transact(ctx context.Context, node string, results []protocol.Result, batch []protocol.Usage, blocks []protocol.IPBlock) ([]protocol.Policy, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err := resolveNode(tx, &node); err != nil {
		return nil, err
	}
	now := s.Now()
	var minor int
	var unlimited bool
	var seen int64
	err = tx.QueryRowContext(ctx, `SELECT n.minor,n.last_seen,EXISTS(SELECT 1 FROM unlimited_publishers WHERE node=n.id) FROM managed_nodes m JOIN nodes n ON n.id=m.node_id
 WHERE m.node_id=? AND ready=1 AND n.major=? `, node, protocol.Major).Scan(&minor, &seen, &unlimited)
	if err != nil {
		return nil, err
	}
	if now.Sub(time.UnixMilli(seen)) >= nodeTimeout(minor, true) {
		return nil, sql.ErrNoRows
	}
	if len(blocks) > 0 {
		if minor < protocol.BlockMinor {
			return nil, sql.ErrNoRows
		}
		for _, b := range blocks {
			if b.BlockedUntil <= now.UnixMilli() || b.BlockedUntil > now.Add(10*time.Minute).UnixMilli() {
				continue
			}
			_, err := tx.ExecContext(ctx, `UPDATE seats SET ip_block_until=max(coalesce(ip_block_until,0),?)
 WHERE id IN (SELECT a.seat_id FROM current_assignments a
 JOIN policies p ON p.assignment=a.id AND p.route_id=a.route_id AND p.revoked=0
 JOIN active_routes r ON r.id=a.route_id
 JOIN terms t ON t.seat_id=a.seat_id
 WHERE a.id=? AND r.node_id=? AND t.opened_at=? AND (t.expires_at=0 OR t.expires_at>?))`, b.BlockedUntil, b.Assignment, node, b.Opened, now.UnixMilli())
			if err != nil {
				return nil, err
			}
		}
		return nil, tx.Commit()
	}
	for _, result := range results {
		if err = admin.AcceptResult(ctx, tx, node, result, now.UnixMilli()); err != nil {
			return nil, err
		}
	}
	if len(batch) > 0 {
		for _, u := range batch {
			if err = usage.Record(ctx, tx, node, u, now); err != nil {
				return nil, err
			}
			if err = admin.ReconcileUsage(ctx, tx, u.Assignment, now); err != nil {
				return nil, err
			}
		}
		return nil, tx.Commit()
	}
	list := []protocol.Policy{}
	if len(results) == 0 {
		rows, err := tx.QueryContext(ctx, `SELECT payload FROM policies p JOIN delivery_routes r ON r.id=p.route_id
 WHERE r.node_id=? AND (state!='applied' OR ? >= 3 AND assignment IN (SELECT assignment FROM refresh_requests)) ORDER BY last_sent,assignment`, node, minor)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var raw string
			var p protocol.Policy
			if err = rows.Scan(&raw); err != nil {
				return nil, err
			}
			if err = json.Unmarshal([]byte(raw), &p); err != nil {
				return nil, err
			}
			if !unlimited && p.RequiresUnlimited() {
				if !p.Revoked {
					continue
				}
				if p.Expires == 0 {
					p.Expires = p.Opened + 1
					// The shortened term cannot contain a later override period.
					p.OverrideStart, p.OverrideBytes = 0, 0
				}
				if p.Quota == 0 {
					p.Quota = 1
				}
				if p.OverrideBytes < 0 {
					p.OverrideStart, p.OverrideBytes = 0, 0
				}
			}
			list = append(list, p)
			if len(list) == protocol.Batch {
				break
			}
		}
		if err = rows.Close(); err != nil {
			return nil, err
		}
		if err = rows.Err(); err != nil {
			return nil, err
		}
		for _, p := range list {
			if _, err = tx.ExecContext(ctx, "UPDATE policies SET last_sent=? WHERE assignment=?", now.UnixMilli(), p.Assignment); err != nil {
				return nil, err
			}
		}
	}
	return list, tx.Commit()
}
