package admin

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestMonitorPings(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Error("forwarded credentials")
		}
		switch r.RequestURI {
		case "/api/nodes":
			fmt.Fprint(w, `{"nodes":[{"id":1,"online":true},{"id":2,"pings":[{"name":"hidden"}]}]}`)
		case "/api/nodes/1/metrics?hours=1&points=60&series=ping":
			switch calls.Add(1) {
			case 1:
				fmt.Fprint(w, `{"probes":{"7":"v6","1":"A","2":"B","0":"hidden","bad":"hidden"},"ping":[{"task_id":1,"ts":12,"latency":32.5,"loss":99},{"task_id":1,"ts":10,"latency":1},{"task_id":2,"ts":9,"latency":5},{"task_id":2,"ts":13,"latency":-1}],"loss":{"2":2.5},"private":"hidden"}`)
			case 2:
				fmt.Fprint(w, `{"probes":{"1":"new"},"ping":[]}`)
			case 3:
				w.WriteHeader(503)
			case 4:
				fmt.Fprint(w, `{`)
			case 5:
				fmt.Fprint(w, `{"probes":{},"padding":"`+strings.Repeat("x", 512<<10)+`"}`)
			}
		default:
			t.Error(r.RequestURI)
		}
	}))
	defer srv.Close()
	now := time.Now()
	h := Service{MonitorOrigin: srv.URL, Now: func() time.Time { return now }}.Handler()
	check := func(want int32, pings string) {
		t.Helper()
		r := httptest.NewRequest("GET", "/monitor", nil)
		r.Header.Set("Authorization", "private")
		r.Header.Set("Cookie", "private=1")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		got := w.Body.String()
		if w.Code != 200 || calls.Load() != want || strings.Contains(got, "hidden") || !strings.Contains(got, `"pings":[]`) || !strings.Contains(got, `"pings":`+pings) {
			t.Fatal(w.Code, calls.Load(), got)
		}
	}
	const initial = `[{"task_id":1,"name":"A","latency_ms":32.5,"loss":0,"checked_at":12000,"history":[{"ts":10000,"latency_ms":1},{"ts":12000,"latency_ms":32.5}]},{"task_id":2,"name":"B","latency_ms":null,"loss":2.5,"checked_at":13000,"history":[{"ts":9000,"latency_ms":5},{"ts":13000,"latency_ms":null}]},{"task_id":7,"name":"v6","latency_ms":null,"loss":0,"checked_at":0,"history":[]}]`
	check(1, initial)
	now = now.Add(29 * time.Second)
	check(1, initial)
	now = now.Add(time.Second)
	for i := int32(2); i <= 5; i++ {
		check(i, `[{"task_id":1,"name":"new","latency_ms":null,"loss":0,"checked_at":0,"history":[]}]`)
		now = now.Add(30 * time.Second)
	}
}

func TestPingHistoryTail(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"probes":{"1":"A"},"ping":[`)
		for i := 12; i >= -1; i-- {
			fmt.Fprintf(w, `{"task_id":1,"ts":%d,"latency":1},`, i)
		}
		fmt.Fprint(w, `{"task_id":1,"ts":12,"latency":null}]}`)
	}))
	defer srv.Close()
	p := (Service{MonitorOrigin: srv.URL, Now: time.Now}).nodePings(t.Context(), 1)[0]
	if len(p.History) != 10 || p.CheckedAt != 12000 || p.LatencyMs != nil || p.History[9].LatencyMs != nil {
		t.Fatal(p)
	}
	for i, s := range p.History {
		if s.TS != int64(i+3)*1000 {
			t.Fatal(p)
		}
	}
}

func TestMonitorConcurrentRefresh(t *testing.T) {
	var calls, active atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/nodes" {
			fmt.Fprint(w, `{"nodes":[{"id":1,"online":true},{"id":2,"online":true},{"id":3,"online":true}]}`)
			return
		}
		calls.Add(1)
		if active.Add(1) > 2 {
			t.Error("too many concurrent metrics requests")
		}
		defer active.Add(-1)
		time.Sleep(5 * time.Millisecond)
		fmt.Fprint(w, `{"probes":{"1":"A"}}`)
	}))
	defer srv.Close()
	h := Service{MonitorOrigin: srv.URL, Now: time.Now}.Handler()
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest("GET", "/monitor", nil))
			if w.Code != 200 || strings.Count(w.Body.String(), `"task_id":1`) != 3 {
				t.Error(w.Body.String())
			}
		}()
	}
	wg.Wait()
	if calls.Load() != 3 {
		t.Fatal(calls.Load())
	}
}

func TestMonitorRetiresRemovedNodes(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"nodes":[]}`)
	}))
	defer srv.Close()
	key := pingKey{srv.URL, 1}
	pingCache.Store(key, &pingEntry{})
	request(t, Service{MonitorOrigin: srv.URL, Now: time.Now}.Handler(), "GET", "/monitor", "", 200)
	if _, ok := pingCache.Load(key); ok {
		t.Fatal("removed node still cached")
	}
}

func TestMonitorSlowPingsStillReturnList(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/nodes" {
			fmt.Fprint(w, `{"nodes":[{"id":1,"online":true},{"id":2,"online":true},{"id":3,"online":true},{"id":4,"online":true}]}`)
			return
		}
		<-r.Context().Done()
	}))
	defer srv.Close()
	now := time.Now()
	fresh := &pingEntry{}
	fresh.snap.Store(&pingSnapshot{expires: now.Add(time.Minute), pings: []probePing{{TaskID: 3, Name: "fresh", History: []probePingSample{}}}})
	stale := &pingEntry{}
	stale.snap.Store(&pingSnapshot{expires: now.Add(-time.Second), pings: []probePing{{TaskID: 4, Name: "stale", History: []probePingSample{}}}})
	pingCache.Store(pingKey{srv.URL, 3}, fresh)
	pingCache.Store(pingKey{srv.URL, 4}, stale)
	ctx, cancel := context.WithTimeout(t.Context(), 250*time.Millisecond)
	defer cancel()
	w := httptest.NewRecorder()
	Service{MonitorOrigin: srv.URL, Now: func() time.Time { return now }}.monitor(w, httptest.NewRequestWithContext(ctx, "GET", "/monitor", nil))
	got := w.Body.String()
	if w.Code != 200 || strings.Count(got, `"pings":[]`) != 2 || !strings.Contains(got, `"name":"fresh"`) || !strings.Contains(got, `"name":"stale"`) {
		t.Fatal(w.Code, got)
	}
}

func TestMonitorKeepAlive(t *testing.T) {
	peers := make(chan string, 2)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peers <- r.RemoteAddr
		fmt.Fprint(w, `{"nodes":[]}`)
	}))
	defer srv.Close()
	s := Service{MonitorOrigin: srv.URL, Now: time.Now}
	for range 2 {
		w := httptest.NewRecorder()
		s.monitor(w, httptest.NewRequest("GET", "/monitor", nil))
		if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal(w.Code, w.Header())
		}
	}
	if <-peers != <-peers {
		t.Fatal("monitor connection was not reused")
	}
}

func TestMonitor(t *testing.T) {
	for _, origin := range []string{"http://example.org", "https://example.org/path", "https://user@example.org", "https://example.org?url=test", "://"} {
		if _, e := MonitorOrigin(origin); e == nil {
			t.Fatal(origin)
		}
	}
	request(t, Service{}.Handler(), "GET", "/monitor", "", 503)
	for _, code := range []int{200, 302, 500} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/api/nodes/1/metrics" && code == 200 {
				http.NotFound(w, r)
				return
			}
			if r.Method != "GET" || r.RequestURI != "/api/nodes" || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
				t.Error("unexpected request")
			}
			if code == 302 {
				w.Header().Set("Location", "/other")
			}
			w.WriteHeader(code)
			fmt.Fprint(w, `{"admin":false,"nodes":[{"id":1,"name":"demo","online":true,"last_seen":1700000000,"month_rx":12,"metrics":{"cpu":3.5,"net_rx":432,"net_tx":123,"mem_used":10,"private":"hidden"},"ipv4":"hidden"},{"id":2,"metrics":{}}]}`)
		}))
		defer srv.Close()
		origin, e := MonitorOrigin(srv.URL + "/")
		if e != nil {
			t.Fatal(e)
		}
		s := Service{MonitorOrigin: origin, Now: time.Now}
		want := 502
		if code == 200 {
			want = 200
		}
		got := request(t, s.Handler(), "GET", "/monitor?url=ignored", "", want)
		if strings.Contains(got, "hidden") || code == 200 && (!strings.Contains(got, `"last_seen":1700000000000`) || !strings.Contains(got, `"cpu":3.5`) || !strings.Contains(got, `"net_rx":432,"net_tx":123`) || !strings.Contains(got, `"net_rx":0,"net_tx":0`) || !strings.Contains(got, `"pings":[]`)) {
			t.Fatal(got)
		}
	}
}
