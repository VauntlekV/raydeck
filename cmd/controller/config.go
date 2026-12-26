package main

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"raydeck/internal/controller/admin"
)

func listenAddress(name, fallback string) string {
	if v := os.Getenv("RAYDECK_" + name + "_LISTEN"); v != "" {
		return v
	}
	return fallback
}

func config() (admin.Runtime, error) {
	c := admin.Runtime{
		AdminListen:  listenAddress("ADMIN", "127.0.0.1:18080"),
		PublicListen: listenAddress("PUBLIC", "127.0.0.1:18081"),
		AgentMode:    os.Getenv("RAYDECK_AGENT_MODE"),
		AgentOrigin:  os.Getenv("RAYDECK_AGENT_ORIGIN"),
	}
	ws := strings.HasSuffix(c.AgentOrigin, "/agent")
	if c.AgentMode == "" {
		c.AgentMode = "disabled"
		if c.AgentOrigin != "" {
			c.AgentMode = "direct"
			if ws {
				c.AgentMode = "websocket"
			}
		} else if _, err := os.Stat("local/pki/controller.crt"); err == nil {
			c.AgentMode = "local"
		} else if !os.IsNotExist(err) {
			return c, err
		}
	}
	switch c.AgentMode {
	case "disabled":
		c.AgentOrigin = ""
	case "local":
		c.AgentOrigin = ""
		c.AgentListen = listenAddress("AGENT", "127.0.0.1:18443")
	case "direct", "websocket":
		if c.AgentOrigin == "" || ws != (c.AgentMode == "websocket") {
			return c, fmt.Errorf("RAYDECK_AGENT_MODE 与 RAYDECK_AGENT_ORIGIN 不匹配")
		}
		addr := ":18444"
		if ws {
			addr = "127.0.0.1:18444"
		}
		c.AgentListen = listenAddress("AGENT", addr)
	default:
		return c, fmt.Errorf("invalid RAYDECK_AGENT_MODE")
	}
	for _, addr := range []string{c.AdminListen, c.PublicListen, c.AgentListen} {
		if addr == "" {
			continue
		}
		host, port, err := net.SplitHostPort(addr)
		p, e := strconv.ParseUint(port, 10, 16)
		if err != nil || e != nil || p == 0 || (addr == c.AdminListen && host != "127.0.0.1") || (addr == c.AgentListen && c.AgentMode != "direct" && !net.ParseIP(host).IsLoopback()) {
			return c, fmt.Errorf("invalid listen address %q", addr)
		}
	}
	return c, nil
}

func serveHealth(path string) error {
	if path == "" {
		return nil
	}
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return fmt.Errorf("health path is not a socket")
		}
		if err = os.Remove(path); err != nil {
			return err
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	server := http.Server{ReadTimeout: 3 * time.Second, WriteTimeout: 3 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/healthz" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"ready": true, "revision": revision})
	})}
	go server.Serve(l)
	return nil
}
