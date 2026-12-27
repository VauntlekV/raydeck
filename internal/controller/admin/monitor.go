package admin

import (
	"cmp"
	"context"
	"encoding/json"
	"io"
	"maps"
	"math"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var monitorClient = &http.Client{
	Timeout:       3 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	Transport: &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		ForceAttemptHTTP2:   true,
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     90 * time.Second,
	},
}

// MonitorOrigin accepts a deployment setting only. Never accept a URL from an API caller.
func MonitorOrigin(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.TrimSuffix(raw, "/") != u.Scheme+"://"+u.Host ||
		(u.Scheme != "https" && (u.Scheme != "http" || !net.ParseIP(u.Hostname()).IsLoopback())) {
		return "", ErrInput
	}
	return u.Scheme + "://" + u.Host, nil
}

type probePingSample struct {
	TS        int64    `json:"ts"`
	LatencyMs *float64 `json:"latency_ms"`
}

type probePing struct {
	TaskID    int64             `json:"task_id"`
	Name      string            `json:"name"`
	LatencyMs *float64          `json:"latency_ms"`
	Loss      float64           `json:"loss"`
	CheckedAt int64             `json:"checked_at"`
	History   []probePingSample `json:"history"`
}

type probeNode struct {
	Pings    []probePing `json:"pings"`
	ID       int64       `json:"id"`
	Name     string      `json:"name"`
	Online   bool        `json:"online"`
	LastSeen int64       `json:"last_seen"`
	MonthRX  int64       `json:"month_rx"`
	MonthTX  int64       `json:"month_tx"`
	TotalRX  int64       `json:"total_rx"`
	TotalTX  int64       `json:"total_tx"`
	Metrics  *struct {
		NetRX       int64   `json:"net_rx"`
		NetTX       int64   `json:"net_tx"`
		CPU         float64 `json:"cpu"`
		Memory      int64   `json:"mem_used"`
		MemoryTotal int64   `json:"mem_total"`
		Disk        int64   `json:"disk_used"`
		DiskTotal   int64   `json:"disk_total"`
	} `json:"metrics"`
}

func (s Service) monitor(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if s.MonitorOrigin == "" {
		respond(w, 503, map[string]string{"error": "monitor_disabled"})
		return
	}
	nodes, at := s.fetchMonitorNodes(r.Context())
	if nodes == nil {
		respond(w, 502, map[string]string{"error": "monitor_unavailable"})
		return
	}
	respond(w, 200, map[string]any{"fetchedAt": at, "nodes": nodes})
}

var monitorCache sync.Map // origin -> *monitorEntry

type monitorEntry struct {
	sync.Mutex
	seq, writtenSeq uint64
	nodes           []probeNode
	at              int64
	attemptAt       int64
	refresh         chan struct{}
}

func (s Service) monitorEntry() *monitorEntry {
	v, _ := monitorCache.LoadOrStore(s.MonitorOrigin, &monitorEntry{})
	return v.(*monitorEntry)
}

// Caller holds e.Mutex. Failed refreshes must never extend the snapshot lifetime.
func (e *monitorEntry) snapshot(now time.Time) ([]probeNode, int64) {
	if e.nodes == nil || now.After(time.UnixMilli(e.at).Add(2*time.Minute)) {
		return nil, 0
	}
	return e.nodes, e.at
}

func (s Service) cachedMonitorNodes(ctx context.Context, allowFetch bool) ([]probeNode, int64) {
	if s.MonitorOrigin == "" {
		return nil, 0
	}
	e := s.monitorEntry()
	e.Lock()
	now := s.Now()
	nodes, at := e.snapshot(now)
	if (nodes != nil || e.attemptAt != 0) && now.Before(time.UnixMilli(max(e.at, e.attemptAt)).Add(15*time.Second)) {
		e.Unlock()
		return nodes, at
	}
	const budget = 3500 * time.Millisecond
	if e.refresh == nil {
		e.refresh = make(chan struct{})
		go func() {
			refresh, cancel := context.WithTimeout(context.Background(), budget)
			defer cancel()
			s.fetchMonitorNodes(refresh)
			e.Lock()
			e.attemptAt = s.Now().UnixMilli()
			close(e.refresh)
			e.refresh = nil
			e.Unlock()
		}()
	}
	done := e.refresh
	e.Unlock()
	if !allowFetch {
		return nodes, at
	}
	wait, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	select {
	case <-done:
	case <-wait.Done():
	}
	e.Lock()
	defer e.Unlock()
	return e.snapshot(s.Now())
}

func (s Service) fetchMonitorNodes(parent context.Context) ([]probeNode, int64) {
	e := s.monitorEntry()
	e.Lock()
	e.seq++
	seq := e.seq
	e.Unlock()
	var frame struct {
		Nodes []struct {
			probeNode
			// Ignore any pings supplied by the node list.
			Pings json.RawMessage `json:"pings"`
		} `json:"nodes"`
	}
	if !monitorJSON(parent, s.MonitorOrigin+"/api/nodes", 1<<20, &frame) || frame.Nodes == nil {
		return nil, 0
	}
	nodes := make([]probeNode, len(frame.Nodes))
	listed := make(map[int64]bool, len(nodes))
	for i, n := range frame.Nodes {
		if n.ID <= 0 || n.LastSeen < 0 || n.LastSeen > s.Now().Add(time.Minute).Unix() {
			return nil, 0
		}
		listed[n.ID] = true
		nodes[i] = n.probeNode
		nodes[i].LastSeen *= 1000
		nodes[i].Pings = []probePing{}
	}
	// Leave time for the list request and response within the console's 10s deadline.
	now := s.Now()
	var pending []int
	for i := range nodes {
		if !nodes[i].Online {
			continue
		}
		if pings, fresh := cachedPings(s.MonitorOrigin, nodes[i].ID, now); fresh {
			nodes[i].Pings = pings
		} else {
			if pings != nil {
				nodes[i].Pings = pings
			}
			pending = append(pending, i)
		}
	}
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()
	var wg sync.WaitGroup
schedule:
	for _, i := range pending {
		select {
		case pingSlots <- struct{}{}:
		case <-ctx.Done():
			break schedule
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-pingSlots }()
			nodes[i].Pings = s.nodePings(ctx, nodes[i].ID)
		}()
	}
	wg.Wait()
	at := s.Now().UnixMilli()
	e.Lock()
	defer e.Unlock()
	if seq < e.writtenSeq {
		return e.snapshot(s.Now())
	}
	e.writtenSeq = seq
	e.nodes, e.at = nodes, at
	pingCache.Range(func(key, _ any) bool {
		k := key.(pingKey)
		if k.origin == s.MonitorOrigin && !listed[k.id] {
			pingCache.Delete(key)
		}
		return true
	})
	return nodes, at
}

func monitorJSON(ctx context.Context, url string, limit int64, dest any) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return false
	}
	res, err := monitorClient.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return false
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	return err == nil && int64(len(body)) <= limit && json.Unmarshal(body, dest) == nil
}

// Share the upstream history budget across concurrent dashboard requests.
var pingSlots = make(chan struct{}, 2)
var pingCache sync.Map // pingKey -> *pingEntry

type pingKey struct {
	origin string
	id     int64
}

type pingSnapshot struct {
	fetchedAt time.Time
	expires   time.Time
	pings     []probePing
}

type pingEntry struct {
	sync.Mutex
	snap atomic.Pointer[pingSnapshot]
}

func (snap *pingSnapshot) usable(now time.Time) []probePing {
	if snap == nil {
		return []probePing{}
	}
	fetchedAt := snap.fetchedAt
	if fetchedAt.IsZero() {
		fetchedAt = snap.expires.Add(-30 * time.Second)
	}
	if now.Sub(fetchedAt) > 5*time.Minute {
		return []probePing{}
	}
	return snap.pings
}

func cachedPings(origin string, id int64, now time.Time) ([]probePing, bool) {
	value, ok := pingCache.Load(pingKey{origin, id})
	if !ok {
		return nil, false
	}
	snap := value.(*pingEntry).snap.Load()
	if snap == nil {
		return nil, false
	}
	return snap.usable(now), now.Before(snap.expires)
}

func (s Service) nodePings(ctx context.Context, id int64) []probePing {
	url := s.MonitorOrigin + "/api/nodes/" + strconv.FormatInt(id, 10) + "/metrics?hours=1&points=60&series=ping"
	value, _ := pingCache.LoadOrStore(pingKey{s.MonitorOrigin, id}, &pingEntry{})
	entry := value.(*pingEntry)
	entry.Lock()
	defer entry.Unlock()
	snap := entry.snap.Load()
	if ctx.Err() != nil || snap != nil && s.Now().Before(snap.expires) {
		return snap.usable(s.Now())
	}
	ctx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	var data struct {
		Probes map[string]string `json:"probes"`
		Ping   []struct {
			TaskID  int64    `json:"task_id"`
			TS      int64    `json:"ts"`
			Latency *float64 `json:"latency"`
		} `json:"ping"`
		Loss map[string]float64 `json:"loss"`
	}
	if !monitorJSON(ctx, url, 512<<10, &data) || data.Probes == nil {
		return snap.usable(s.Now())
	}
	samples := make(map[int64]map[int64]*float64)
	for _, sample := range data.Ping {
		if sample.TS < 0 || sample.TS > math.MaxInt64/1000 {
			continue
		}
		if samples[sample.TaskID] == nil {
			samples[sample.TaskID] = make(map[int64]*float64)
		}
		if sample.Latency != nil && *sample.Latency < 0 {
			sample.Latency = nil
		}
		samples[sample.TaskID][sample.TS*1000] = sample.Latency
	}
	pings := make([]probePing, 0, len(data.Probes))
	for key, name := range data.Probes {
		task, err := strconv.ParseInt(key, 10, 64)
		if err != nil || task <= 0 || strconv.FormatInt(task, 10) != key {
			continue
		}
		p := probePing{History: []probePingSample{}}
		times := slices.Sorted(maps.Keys(samples[task]))
		for _, ts := range times[max(0, len(times)-10):] {
			p.CheckedAt, p.LatencyMs = ts, samples[task][ts]
			p.History = append(p.History, probePingSample{ts, p.LatencyMs})
		}
		p.TaskID, p.Name, p.Loss = task, name, data.Loss[key]
		pings = append(pings, p)
	}
	slices.SortFunc(pings, func(a, b probePing) int { return cmp.Compare(a.TaskID, b.TaskID) })
	now := s.Now()
	entry.snap.Store(&pingSnapshot{fetchedAt: now, expires: now.Add(30 * time.Second), pings: pings})
	return pings
}
