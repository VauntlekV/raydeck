package admin

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"raydeck/internal/protocol"
)

const relocateRetention = 10 * time.Minute

var (
	finishMu             sync.Mutex
	finishedRelocations  = make(map[*sql.DB][]*relocationExpiry)
	relocatePhaseTimeout = 90 * time.Second
	relocatePollInterval = 150 * time.Millisecond
	relocations          sync.Map // relocationKey -> *relocation
)

type routeRelocateRequest struct {
	GroupID    string                `json:"groupId"`
	NodeID     string                `json:"nodeId"`
	InboundTag string                `json:"inboundTag"`
	Endpoint   *protocol.InboundEdit `json:"endpoint,omitempty"`
}

func (r routeRelocateRequest) valid() bool {
	if !valid(r.GroupID, r.NodeID) || !validInboundTag(r.InboundTag) {
		return false
	}
	e := r.Endpoint
	if e == nil {
		return true
	}
	if e.Transport == "" {
		e.Transport = "tcp"
	}
	if e.ClientFlow == "" && (e.Protocol != "" && e.Protocol != "vless" || e.Transport != "tcp") {
		e.ClientFlow = "none"
	}
	if e.Tag != "" || e.PublicKey != "" && e.PrivateKey == "" || !e.Valid() || e.Encrypted() && e.VlessDecryption == "" {
		return false
	}
	if e.Protocol == "vless" {
		e.Protocol = ""
	}
	e.Tag = r.InboundTag
	return true
}

type RouteRelocationStatus struct {
	ID               string `json:"id"`
	OldRouteID       string `json:"oldRouteId"`
	NewRouteID       string `json:"newRouteId"`
	SourceNodeID     string `json:"sourceNodeId"`
	SourceInboundTag string `json:"sourceInboundTag"`
	TargetNodeID     string `json:"targetNodeId"`
	TargetInboundTag string `json:"targetInboundTag"`
	GroupID          string `json:"groupId"`
	RemovalRequired  bool   `json:"removalRequired"`
	RemovalVersion   int    `json:"removalVersion,omitempty"`
	RemovalState     string `json:"removalState"`
	SyncRequired     bool   `json:"syncRequired"`
	SyncVersion      int    `json:"syncVersion,omitempty"`
	SyncState        string `json:"syncState"`
	Status           string `json:"status"`
	Stage            string `json:"stage"`
	ErrorCode        string `json:"errorCode,omitempty"`
	ErrorSlug        string `json:"errorSlug,omitempty"`
	ErrorDetail      string `json:"errorDetail,omitempty"`
	PortError        string `json:"portError,omitempty"`
	CanRetrySync     bool   `json:"canRetrySync,omitempty"`
	CreatedAt        int64  `json:"createdAt"`
	UpdatedAt        int64  `json:"updatedAt"`
}

type relocationKey struct {
	db *sql.DB
	id string
}

type relocation struct {
	mu       sync.Mutex
	status   RouteRelocationStatus
	endpoint *protocol.InboundEdit
	expiry   *relocationExpiry
}

type relocationError int

var relocationSlugs = map[relocationError]string{
	101: "invalid_input", 102: "not_found", 103: "target_node_not_found", 104: "target_tag_conflict",
	105: "route_publishing", 106: "source_node_busy", 107: "target_node_busy", 108: "source_node_offline",
	109: "target_node_offline", 110: "source_remove_unsupported", 111: "inbound_unsupported", 112: "inbound_v2_unsupported", 113: "stale",
	201: "remove_failed", 202: "remove_port_error", 203: "remove_timeout", 204: "remove_node_offline",
	301: "sync_queue_failed", 302: "sync_port_conflict", 303: "sync_failed", 304: "sync_timeout", 305: "sync_node_offline", 306: "sync_v2_downgraded",
	500: "internal",
}

func (e relocationError) Error() string  { return relocationSlugs[e] }
func (e relocationError) code() string   { return fmt.Sprintf("RD-RM-%03d", int(e)) }
func (e relocationError) detail() string { return strings.ReplaceAll(e.Error(), "_", " ") }

func relocationFailure(w http.ResponseWriter, err error, port ...string) {
	var e relocationError
	if !errors.As(err, &e) {
		e = 500
	}
	status := 409
	switch e {
	case 101:
		status = 400
	case 102, 103:
		status = 404
	case 500:
		status = 500
	}
	body := map[string]string{"error": e.Error(), "errorCode": e.code(), "detail": e.detail()}
	if e == 202 && len(port) > 0 && port[0] != "" {
		body["portError"] = port[0]
	}
	respond(w, status, body)
}

func (s Service) relocateRoutes(mux *http.ServeMux) http.Handler {
	mux.HandleFunc("POST /routes/{id}/relocate", s.relocate)
	mux.HandleFunc("POST /routes/relocations/{id}/retry-sync", s.relocationStatus)
	// GET /routes/{id}/endpoint and GET /routes/relocations/{id} overlap in ServeMux.
	outer := http.NewServeMux()
	outer.Handle("GET /routes/relocations/endpoint", mux)
	outer.HandleFunc("GET /routes/relocations/{id}", s.relocationStatus)
	outer.Handle("/", mux)
	return outer
}

func (s Service) relocate(w http.ResponseWriter, r *http.Request) {
	req, status := decodeJSON(w, r, routeRelocateRequest{})
	if status != 0 || !req.valid() {
		relocationFailure(w, relocationError(101))
		return
	}
	st := RouteRelocationStatus{
		ID: rand.Text(), OldRouteID: r.PathValue("id"), GroupID: req.GroupID,
		TargetNodeID: req.NodeID, TargetInboundTag: req.InboundTag,
		RemovalState: "skipped", SyncState: "skipped", Status: "succeeded", Stage: "done",
	}
	err := s.write(r.Context(), func(tx *sql.Tx, now time.Time) error {
		st.CreatedAt = now.UnixMilli()
		st.UpdatedAt = st.CreatedAt
		return st.move(r.Context(), tx, now, req.Endpoint)
	})
	if err != nil {
		relocationFailure(w, err)
		return
	}
	op := &relocation{status: st, endpoint: req.Endpoint}
	relocations.Store(relocationKey{s.DB, st.ID}, op)
	if st.Status == "succeeded" {
		op.finish(s.DB, st)
		respond(w, 200, st)
		return
	}
	go s.coordinate(op, st, relocatePhaseTimeout, relocatePollInterval)
	respond(w, 202, st)
}

type relocationNode struct {
	busy, publisher, v2, remover, online bool
	major                                int
}

func loadRelocationNode(ctx context.Context, tx *sql.Tx, id string, now time.Time) (relocationNode, error) {
	var n relocationNode
	var d nodeDetail
	err := tx.QueryRowContext(ctx, `SELECT major,minor,last_seen,coalesce(m.ready,0),
 EXISTS(SELECT 1 FROM releases WHERE node=?1 AND state='pending') OR
 EXISTS(SELECT 1 FROM node_core_jobs WHERE node_id=?1 AND state IN ('pending','running')),
 EXISTS(SELECT 1 FROM inbound_publishers WHERE node=?1),
 EXISTS(SELECT 1 FROM inbound_v2_publishers WHERE node=?1),
 EXISTS(SELECT 1 FROM inbound_removers WHERE node=?1)
 FROM nodes LEFT JOIN managed_nodes m ON m.node_id=nodes.id WHERE id=?1`, id).Scan(&d.Major, &d.Minor, &d.LastSeen, &d.Managed, &n.busy, &n.publisher, &n.v2, &n.remover)
	d.setStatus(now)
	n.online = d.Status == "online"
	n.major = d.Major
	return n, err
}

func (n relocationNode) checkSync(e *protocol.InboundEdit) error {
	switch {
	case n.busy:
		return relocationError(107)
	case !n.publisher:
		return relocationError(111)
	case e.RequiresV2() && !n.v2:
		return relocationError(112)
	case !n.online:
		return relocationError(109)
	}
	return nil
}

func (st *RouteRelocationStatus) move(ctx context.Context, tx *sql.Tx, now time.Time, e *protocol.InboundEdit) error {
	old, err := loadRouteBeforeChange(ctx, tx, st.OldRouteID)
	if errors.Is(err, sql.ErrNoRows) {
		return relocationError(102)
	}
	if err != nil {
		return err
	}
	next := NewRoute{GroupID: st.GroupID, NodeID: st.TargetNodeID, InboundTag: st.TargetInboundTag}
	if old.NewRoute == next {
		return relocationError(101)
	}
	if old.hasEndpoint && e == nil && (old.NodeID != next.NodeID || old.InboundTag != next.InboundTag) {
		return relocationError(101)
	}
	if old.publishing {
		return relocationError(105)
	}
	st.SourceNodeID, st.SourceInboundTag = old.NodeID, old.InboundTag
	if old.NodeID == next.NodeID && old.InboundTag == next.InboundTag {
		st.NewRouteID = st.OldRouteID
		return old.change(ctx, tx, st.OldRouteID, &next, st.CreatedAt)
	}
	target, err := loadRelocationNode(ctx, tx, next.NodeID, now)
	if errors.Is(err, sql.ErrNoRows) || err == nil && target.major <= 0 {
		return relocationError(103)
	}
	if err != nil {
		return err
	}
	var conflict bool
	err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM active_routes WHERE node_id=?1 AND inbound_tag=?2)
 OR EXISTS(SELECT 1 FROM inbound_removals JOIN releases USING(node,version) WHERE node=?1 AND tag=?2 AND state='pending')`, next.NodeID, next.InboundTag).Scan(&conflict)
	if err != nil {
		return err
	}
	if conflict {
		return relocationError(104)
	}
	source := target
	if old.NodeID != next.NodeID {
		source, err = loadRelocationNode(ctx, tx, old.NodeID, now)
		if err != nil {
			return err
		}
	}
	switch {
	case source.busy:
		return relocationError(106)
	case target.busy:
		return relocationError(107)
	case source.publisher && !source.remover:
		return relocationError(110)
	case source.publisher && !source.online:
		return relocationError(108)
	}
	if e != nil {
		if err = target.checkSync(e); err != nil {
			return err
		}
		st.SyncRequired = true
		st.SyncState = "waiting"
	}
	if err = old.change(ctx, tx, st.OldRouteID, &next, st.CreatedAt); err != nil {
		return err
	}
	// Both the active destination and the pending source release are unique in this transaction.
	err = tx.QueryRowContext(ctx, `SELECT id FROM active_routes WHERE node_id=? AND inbound_tag=?`, next.NodeID, next.InboundTag).Scan(&st.NewRouteID)
	if err != nil {
		return err
	}
	if source.publisher {
		st.RemovalRequired = true
		st.RemovalState = "pending"
		st.Status = "running"
		st.Stage = "removing_old"
		return tx.QueryRowContext(ctx, `SELECT version FROM inbound_removals JOIN releases USING(node,version) WHERE node=? AND tag=? AND state='pending'`, old.NodeID, old.InboundTag).Scan(&st.RemovalVersion)
	}
	if e != nil {
		return st.queue(ctx, tx, e)
	}
	return nil
}

func (st *RouteRelocationStatus) queue(ctx context.Context, tx *sql.Tx, e *protocol.InboundEdit) error {
	data, err := json.Marshal(e)
	if err != nil {
		return err
	}
	err = tx.QueryRowContext(ctx, `INSERT INTO releases SELECT ?1,coalesce(max(version),0)+1,'','pending' FROM releases WHERE node=?1 RETURNING version`, st.TargetNodeID).Scan(&st.SyncVersion)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO inbound_edits VALUES(?,?,?,?,?,?)`, st.TargetNodeID, st.SyncVersion, st.NewRouteID, string(data), e.Listen, e.ServerPort)
	if err != nil {
		return err
	}
	st.SyncState = "pending"
	st.reset("running", "syncing_new")
	return nil
}

type relocationExpiry struct {
	key   relocationKey
	op    *relocation
	timer *time.Timer
}

func (op *relocation) finish(db *sql.DB, st RouteRelocationStatus) {
	op.mu.Lock()
	op.status = st
	if !st.CanRetrySync {
		op.endpoint = nil
	}
	entry := &relocationExpiry{key: relocationKey{db, st.ID}, op: op}
	op.expiry = entry
	entry.timer = time.AfterFunc(relocateRetention, entry.expire)
	finishMu.Lock()
	queue := append(finishedRelocations[db], entry)
	var oldest *relocationExpiry
	if len(queue) > 64 {
		oldest = queue[0]
		queue = slices.Delete(queue, 0, 1)
	}
	finishedRelocations[db] = queue
	finishMu.Unlock()
	op.mu.Unlock()
	// Eviction may race a retry. Never take two operation locks at once.
	if oldest != nil {
		oldest.expire()
	}
}

func (entry *relocationExpiry) expire() {
	op := entry.op
	op.mu.Lock()
	defer op.mu.Unlock()
	if op.expiry == entry {
		entry.cancel()
		op.endpoint = nil
		relocations.Delete(entry.key)
	}
}

// Called under the operation lock, including when a retry becomes active.
func (entry *relocationExpiry) cancel() {
	entry.timer.Stop()
	entry.op.expiry = nil
	db := entry.key.db
	finishMu.Lock()
	defer finishMu.Unlock()
	queue := finishedRelocations[db]
	if i := slices.Index(queue, entry); i >= 0 {
		queue = slices.Delete(queue, i, i+1)
		if len(queue) == 0 {
			delete(finishedRelocations, db)
		} else {
			finishedRelocations[db] = queue
		}
	}
}

func (st *RouteRelocationStatus) reset(status, stage string) {
	st.Status, st.Stage = status, stage
	st.ErrorCode, st.ErrorSlug, st.ErrorDetail, st.PortError = "", "", "", ""
	st.CanRetrySync = false
}

func (st *RouteRelocationStatus) fail(code relocationError, port string) {
	st.Status, st.Stage = "failed", "failed"
	st.ErrorCode, st.ErrorSlug, st.ErrorDetail, st.PortError = code.code(), code.Error(), code.detail(), port
	if st.RemovalState == "pending" {
		st.CanRetrySync = code == 203 || code == 204 || code == 500
		if !st.CanRetrySync {
			st.RemovalState = "failed"
		}
	} else {
		st.SyncState = "failed"
		st.CanRetrySync = code != 113
	}
}

func (s Service) queueRelocationSync(ctx context.Context, st *RouteRelocationStatus, e *protocol.InboundEdit) error {
	return s.write(ctx, func(tx *sql.Tx, now time.Time) error {
		var active bool
		err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM active_routes WHERE id=? AND node_id=? AND inbound_tag=?)`, st.NewRouteID, st.TargetNodeID, st.TargetInboundTag).Scan(&active)
		if err != nil {
			return err
		}
		if !active {
			return relocationError(113)
		}
		st.UpdatedAt = now.UnixMilli()
		if st.SyncVersion > 0 {
			var state string
			err = tx.QueryRowContext(ctx, `SELECT state FROM releases WHERE node=? AND version=?`, st.TargetNodeID, st.SyncVersion).Scan(&state)
			if err != nil {
				return err
			}
			if state == "applied" {
				st.SyncState = "applied"
				st.reset("succeeded", "done")
				return nil
			}
		}
		var stale bool
		err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM inbound_edits JOIN releases USING(node,version)
 WHERE route=? AND (version>? OR state='applied'))`, st.NewRouteID, st.SyncVersion).Scan(&stale)
		if err != nil {
			return err
		}
		if stale {
			return relocationError(113)
		}
		target, err := loadRelocationNode(ctx, tx, st.TargetNodeID, now)
		if err != nil {
			return err
		}
		if err = target.checkSync(e); err != nil {
			return err
		}
		return st.queue(ctx, tx, e)
	})
}

func (s Service) relocationStatus(w http.ResponseWriter, r *http.Request) {
	key := relocationKey{s.DB, r.PathValue("id")}
	value, ok := relocations.Load(key)
	if !ok {
		relocationFailure(w, relocationError(102))
		return
	}
	op := value.(*relocation)
	retry := r.Method == "POST"
	op.mu.Lock()
	if _, ok = relocations.Load(key); !ok {
		op.mu.Unlock()
		relocationFailure(w, relocationError(102))
		return
	}
	err := s.refreshRelocation(r.Context(), op, retry)
	st := op.status
	op.mu.Unlock()
	if err != nil {
		relocationFailure(w, err, st.PortError)
		return
	}
	if retry && st.Status == "running" {
		go s.coordinate(op, st, relocatePhaseTimeout, relocatePollInterval)
		respond(w, 202, st)
		return
	}
	respond(w, 200, st)
}

// GET reconciles late removal acknowledgements but never starts a new release.
func (s Service) refreshRelocation(ctx context.Context, op *relocation, retry bool) error {
	st := &op.status
	if st.Status != "failed" || !st.CanRetrySync {
		if retry {
			if st.ErrorCode == "RD-RM-201" {
				return relocationError(201)
			}
			if st.ErrorCode == "RD-RM-202" {
				return relocationError(202)
			}
			return relocationError(113)
		}
		return nil
	}
	if st.RemovalState == "pending" {
		applied, code, port := s.relocationRelease(ctx, st.SourceNodeID, st.RemovalVersion, true)
		switch {
		case applied:
			st.RemovalState = "applied"
			st.UpdatedAt = s.Now().UnixMilli()
			if !st.SyncRequired {
				st.reset("succeeded", "done")
				op.endpoint = nil
				return nil
			}
		case code == 201 || code == 202:
			st.fail(code, port)
			st.UpdatedAt = s.Now().UnixMilli()
			op.endpoint = nil
			if retry {
				return code
			}
			return nil
		case code == 500:
			return code
		case !retry:
			return nil
		case code == 204:
			return relocationError(108)
		default:
			st.reset("running", "removing_old")
		}
	}
	if !retry {
		return nil
	}
	if st.RemovalState != "pending" {
		if !st.SyncRequired || op.endpoint == nil {
			return relocationError(113)
		}
		next := *st
		if err := s.queueRelocationSync(ctx, &next, op.endpoint); err != nil {
			if err == relocationError(113) {
				st.fail(113, "")
				st.UpdatedAt = s.Now().UnixMilli()
				op.endpoint = nil
			}
			return err
		}
		*st = next
		if st.Status == "succeeded" {
			op.endpoint = nil
			return nil
		}
	}
	st.UpdatedAt = s.Now().UnixMilli()
	op.expiry.cancel()
	return nil
}

func (s Service) coordinate(op *relocation, st RouteRelocationStatus, timeout, interval time.Duration) {
	var code relocationError
	var port string
	if st.RemovalState == "pending" {
		code, port = s.waitRelocation(st.SourceNodeID, st.RemovalVersion, true, timeout, interval)
		if code == 0 {
			st.RemovalState = "applied"
		}
	}
	if code == 0 && st.SyncRequired && st.SyncVersion == 0 {
		op.mu.Lock()
		op.status.RemovalState = "applied"
		op.status.Stage = "syncing_new"
		op.status.UpdatedAt = s.Now().UnixMilli()
		e := op.endpoint
		op.mu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		next := st
		err := s.queueRelocationSync(ctx, &next, e)
		cancel()
		switch err {
		case nil:
			st = next
			op.mu.Lock()
			op.status = st
			op.mu.Unlock()
		case relocationError(111), relocationError(112):
			code = 306
		case relocationError(109):
			code = 305
		case relocationError(107):
			code = 301
		case relocationError(113):
			code = 113
		default:
			code = 500
		}
	}
	if code == 0 && st.SyncRequired {
		code, port = s.waitRelocation(st.TargetNodeID, st.SyncVersion, false, timeout, interval)
		if code == 0 {
			st.SyncState = "applied"
		}
	}
	if code != 0 {
		st.fail(code, port)
	} else {
		st.reset("succeeded", "done")
	}
	st.UpdatedAt = s.Now().UnixMilli()
	op.finish(s.DB, st)
}

func (s Service) relocationRelease(ctx context.Context, node string, version int, remove bool) (bool, relocationError, string) {
	var state, reason string
	var d nodeDetail
	err := s.DB.QueryRowContext(ctx, `SELECT state,coalesce(reason,''),major,minor,last_seen,coalesce(m.ready,0)
 FROM releases LEFT JOIN release_errors USING(node,version) JOIN nodes ON nodes.id=node
 LEFT JOIN managed_nodes m ON m.node_id=nodes.id WHERE node=? AND version=?`, node, version).Scan(&state, &reason, &d.Major, &d.Minor, &d.LastSeen, &d.Managed)
	if err != nil {
		return false, 500, ""
	}
	if state == "applied" {
		return true, 0, ""
	}
	var failed, conflict, offline relocationError = 303, 302, 305
	if remove {
		failed, conflict, offline = 201, 202, 204
	}
	if state == "failed" {
		if protocol.PortError(reason).Valid() {
			return false, conflict, reason
		}
		return false, failed, ""
	}
	d.setStatus(s.Now())
	if d.Status != "online" {
		return false, offline, ""
	}
	return false, 0, ""
}

func (s Service) waitRelocation(node string, version int, remove bool, timeout, interval time.Duration) (relocationError, string) {
	expired := relocationError(304)
	if remove {
		expired = 203
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		applied, code, port := s.relocationRelease(ctx, node, version, remove)
		if ctx.Err() != nil {
			return expired, ""
		}
		if applied || code != 0 {
			return code, port
		}
		select {
		case <-ctx.Done():
			return expired, ""
		case <-ticker.C:
		}
	}
}
