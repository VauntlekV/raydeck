package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"regexp"
	"sync"
	"time"
)

var revision = "dev"
var releaseID = regexp.MustCompile(`^(?:v[0-9]+\.[0-9]+\.[0-9]+|[0-9a-f]{40})$`)

const updateCheckInterval = 15 * time.Minute

type updateState struct {
	ReleaseURL   string `json:"releaseUrl,omitempty"`
	ReleaseNotes string `json:"releaseNotes,omitempty"`
	Current      string `json:"current"`
	Latest       string `json:"latest"`
	Status       string `json:"status"`
	CheckedAt    int64  `json:"checkedAt,omitempty"`
}

type updateChecker struct {
	socket  string
	now     func() time.Time
	checkMu sync.Mutex
	mu      sync.RWMutex
	cached  updateState
}

func newUpdateChecker(socket string) *updateChecker {
	return &updateChecker{
		socket: socket,
		now:    time.Now,
		cached: updateState{Current: revision, Status: "unavailable"},
	}
}

func (u *updateChecker) Start(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		return
	}
	go func() {
		u.Check()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				u.Check()
			}
		}
	}()
}

func (u *updateChecker) Cached() updateState {
	u.mu.RLock()
	state := u.cached
	u.mu.RUnlock()
	state.Current = revision
	if state.Status == "" {
		state.Status = "unavailable"
	}
	return state
}

func (u *updateChecker) Check() (updateState, int, error) {
	u.checkMu.Lock()
	defer u.checkMu.Unlock()
	state, code, err := u.query("check")
	if err != nil {
		state = updateState{Current: revision, Status: "unavailable"}
	}
	state.CheckedAt = u.now().UnixMilli()
	u.mu.Lock()
	u.cached = state
	u.mu.Unlock()
	return state, code, err
}

func (u *updateChecker) query(cmd string) (updateState, int, error) {
	conn, err := net.DialTimeout("unix", u.socket, time.Second)
	if err != nil {
		return updateState{}, http.StatusServiceUnavailable, err
	}
	defer conn.Close()
	deadline := 6 * time.Second
	if cmd == "check" {
		deadline = 15 * time.Second
	}
	conn.SetDeadline(time.Now().Add(deadline))
	var state updateState
	fmt.Fprintln(conn, cmd)
	if err := json.NewDecoder(conn).Decode(&state); err != nil {
		return updateState{}, http.StatusBadGateway, err
	}
	state.Current = revision
	return state, http.StatusOK, nil
}

func (u *updateChecker) Handler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Query().Has("cached") {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(u.Cached())
			return
		}
		if r.Method == http.MethodGet && r.URL.Query().Has("check") {
			state, code, err := u.Check()
			if err != nil {
				http.Error(w, "update unavailable", code)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(state)
			return
		}
		cmd := "status"
		if r.Method == http.MethodPost {
			var input struct {
				Target string `json:"target"`
			}
			if json.NewDecoder(http.MaxBytesReader(w, r.Body, 256)).Decode(&input) != nil || !releaseID.MatchString(input.Target) || input.Target == revision {
				http.Error(w, "invalid revision", http.StatusBadRequest)
				return
			}
			cmd = "install " + input.Target
		} else if r.Method != http.MethodGet {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		state, code, err := u.query(cmd)
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				code = http.StatusBadGateway
			}
			http.Error(w, "update unavailable", code)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(state)
	}
}
