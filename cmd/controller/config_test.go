package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

func TestConfigModes(t *testing.T) {
	t.Chdir(t.TempDir())
	for _, key := range []string{"ADMIN_LISTEN", "PUBLIC_LISTEN", "AGENT_LISTEN", "AGENT_MODE", "AGENT_ORIGIN"} {
		t.Setenv("RAYDECK_"+key, "")
	}
	check := func(mode, addr string) {
		t.Helper()
		c, err := config()
		if err != nil || c.AgentMode != mode || c.AgentListen != addr || c.AdminListen != "127.0.0.1:18080" || c.PublicListen != "127.0.0.1:18081" {
			t.Fatal(c, err)
		}
	}
	check("disabled", "")
	if err := os.MkdirAll("local/pki", 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("local/pki/controller.crt", nil, 0600); err != nil {
		t.Fatal(err)
	}
	check("local", "127.0.0.1:18443")
	t.Setenv("RAYDECK_AGENT_ORIGIN", "https://agent.example")
	check("direct", ":18444")
	t.Setenv("RAYDECK_AGENT_ORIGIN", "https://agent.example/agent")
	check("websocket", "127.0.0.1:18444")
	t.Setenv("RAYDECK_AGENT_LISTEN", "127.0.0.1:25444")
	check("websocket", "127.0.0.1:25444")
	t.Setenv("RAYDECK_AGENT_MODE", "disabled")
	check("disabled", "")
}

func TestHealthSocket(t *testing.T) {
	path := filepath.Join(t.TempDir(), "health.sock")
	if err := serveHealth(path); err != nil {
		t.Fatal(err)
	}
	tr := &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) { return net.Dial("unix", path) }}
	defer tr.CloseIdleConnections()
	client := http.Client{Transport: tr}
	for _, tc := range []struct {
		method, path string
		want         int
	}{{"GET", "/healthz", 200}, {"POST", "/healthz", 404}, {"GET", "/api/admin/system", 404}} {
		req, err := http.NewRequest(tc.method, "http://localhost"+tc.path, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != tc.want {
			t.Fatal(res.Status)
		}
		if tc.want == 200 {
			var v struct {
				Ready    bool
				Revision string
			}
			if json.NewDecoder(res.Body).Decode(&v) != nil || !v.Ready || v.Revision != revision {
				t.Fatal(v)
			}
		}
	}
}
