package main

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestUpdateRequest(t *testing.T) {
	socket := t.TempDir() + "/test.sock"
	l, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	handler := newUpdateChecker(socket).Handler()
	for _, target := range []string{"main", "../bin", "x\ninstall", strings.Repeat("f", 41), "v1.0", "v0.2.0-rc.1"} {
		w := httptest.NewRecorder()
		handler(w, httptest.NewRequest("POST", "/", strings.NewReader(`{"target":"`+target+`"}`)))
		if w.Code != 400 {
			t.Fatal(w.Code)
		}
	}
	for _, rev := range []string{"v0.2.0", strings.Repeat("a", 40)} {
		for _, tc := range []struct{ method, path, command string }{{"GET", "/", "status"}, {"GET", "/?check", "check"}, {"POST", "/", "install " + rev}} {
			go func() {
				conn, err := l.Accept()
				if err != nil {
					return
				}
				defer conn.Close()
				line, _ := bufio.NewReader(conn).ReadString('\n')
				if line != tc.command+"\n" {
					t.Error(line)
				}
				if tc.command == "check" {
					conn.Write([]byte(`{"status":"ready","latest":"` + rev + `","releaseUrl":"https://github.com/example/repo/releases/tag/` + rev + `","releaseNotes":"更新说明"}`))
					return
				}
				conn.Write([]byte(`{"status":"running"}`))
			}()
			w := httptest.NewRecorder()
			handler(w, httptest.NewRequest(tc.method, tc.path, strings.NewReader(`{"target":"`+rev+`"}`)))
			if tc.command == "check" {
				cached := httptest.NewRecorder()
				handler(cached, httptest.NewRequest("GET", "/?cached", nil))
				for _, response := range []*httptest.ResponseRecorder{w, cached} {
					var state updateState
					if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &state) != nil || state.Latest != rev || state.ReleaseURL != "https://github.com/example/repo/releases/tag/"+rev || state.ReleaseNotes != "更新说明" {
						t.Fatal(response.Code, response.Body.String())
					}
				}
				continue
			}
			if w.Code != 200 || !strings.Contains(w.Body.String(), "running") {
				t.Fatal(w.Code, w.Body.String())
			}
		}
	}
}

func TestUpdateAutoCheck(t *testing.T) {
	socket := t.TempDir() + "/auto.sock"
	l, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()

	rev1 := strings.Repeat("1", 40)
	rev2 := strings.Repeat("2", 40)
	var calls atomic.Int32
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(conn).ReadString('\n')
			if line != "check\n" {
				t.Errorf("unexpected command %q", line)
			}
			n := calls.Add(1)
			rev := rev1
			if n >= 2 {
				rev = rev2
			}
			conn.Write([]byte(`{"status":"ready","latest":"` + rev + `"}`))
			conn.Close()
		}
	}()

	checker := newUpdateChecker(socket)
	ctx, cancel := context.WithCancel(context.Background())
	checker.Start(ctx, 25*time.Millisecond)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if calls.Load() >= 2 && checker.Cached().Latest == rev2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()

	before := calls.Load()
	if before < 2 {
		t.Fatalf("expected periodic checks, got %d", before)
	}

	w := httptest.NewRecorder()
	checker.Handler()(w, httptest.NewRequest(http.MethodGet, "/?cached", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("cached status=%d", w.Code)
	}
	var got updateState
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Current != revision || got.Latest != rev2 || got.Status != "ready" || got.CheckedAt == 0 {
		t.Fatalf("unexpected cached state: %+v", got)
	}
	// Reading cached state must not dial the socket.
	time.Sleep(60 * time.Millisecond)
	if calls.Load() != before {
		t.Fatalf("unexpected extra checks after cancel/cached: before=%d after=%d", before, calls.Load())
	}
	l.Close()
	<-done
}

func TestUpdateCachedUnavailable(t *testing.T) {
	checker := newUpdateChecker(t.TempDir() + "/missing.sock")
	w := httptest.NewRecorder()
	checker.Handler()(w, httptest.NewRequest(http.MethodGet, "/?cached", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 for cached unavailable, got %d", w.Code)
	}
	var got updateState
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Status != "unavailable" || got.Current != revision {
		t.Fatalf("unexpected state: %+v", got)
	}

	w2 := httptest.NewRecorder()
	checker.Handler()(w2, httptest.NewRequest(http.MethodGet, "/?check", nil))
	if w2.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for direct check without socket, got %d", w2.Code)
	}
	if state := checker.Cached(); state.Status != "unavailable" || state.CheckedAt == 0 || state.Current != revision {
		t.Fatalf("failed check not cached: %+v", state)
	}
}
