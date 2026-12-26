package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"raydeck/frontend"
	management "raydeck/internal/controller/admin"
	"raydeck/internal/controller/enroll"
	"raydeck/internal/controller/nodes"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"strings"
	"syscall"
	"time"
)

func publicOrigin(raw string) (string, error) {
	if raw == "" {
		return "http://127.0.0.1:18081", nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || (raw != "https://"+u.Host && raw != "https://"+u.Host+"/") {
		return "", url.InvalidHostError("invalid RAYDECK_PUBLIC_ORIGIN")
	}
	return "https://" + u.Host, nil
}

func main() {
	origin, err := publicOrigin(os.Getenv("RAYDECK_PUBLIC_ORIGIN"))
	if err != nil {
		log.Fatal("RAYDECK_PUBLIC_ORIGIN 仅接受 HTTPS 源地址")
	}
	monitor, err := management.MonitorOrigin(os.Getenv("RAYDECK_MONITOR_ORIGIN"))
	if err != nil {
		log.Fatal("RAYDECK_MONITOR_ORIGIN 仅接受 HTTPS 或本机回环 HTTP 源地址")
	}
	ui, err := frontend.Handler()
	if err != nil {
		log.Fatal("请先运行 make controller: ", err)
	}
	syscall.Umask(0077)
	if err := os.MkdirAll("local", 0700); err != nil {
		log.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:18080")
	if err != nil {
		log.Fatal(err)
	}
	db, err := migrations.Open("local/controller.db", controller.Files)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	if err = os.Chmod("local/controller.db", 0600); err != nil {
		log.Fatal(err)
	}
	s := nodes.Service{Revision: revision, DB: db, Now: time.Now, Signal: new(nodes.Signal)}
	api := management.Service{Revision: revision, PublicOrigin: origin, MonitorOrigin: monitor, DB: db, Now: time.Now, Notify: s.Signal.Notify}
	mux := s.Handler()
	addr := "127.0.0.1:18443"
	var cfg *tls.Config
	socket := false
	if remote := os.Getenv("RAYDECK_AGENT_ORIGIN"); remote != "" {
		a, e := enroll.Open(db, remote, "local/agent-ca")
		if e != nil {
			log.Fatal(e)
		}
		cfg = a.TLS
		mux = a.Handler(mux)
		api.Invite = a.Invite
		socket = strings.HasSuffix(remote, "/agent")
		if os.Getenv("RAYDECK_KEEP_LOCAL_AGENTS") == "1" {
			local, e := protocol.TLS("local/pki", "controller")
			if e != nil {
				log.Fatal(e)
			}
			serveAgents("127.0.0.1:18443", s.Handler(), local)
		}
		addr = os.Getenv("RAYDECK_AGENT_LISTEN")
		if socket {
			addr = "127.0.0.1:18444"
		}
		if addr == "" {
			addr = ":18444"
		}
	} else {
		cfg, err = protocol.TLS("local/pki", "controller")
		if err != nil {
			log.Fatal(err)
		}
	}
	serveAgents(addr, mux, cfg)
	token := rand.Text()
	if err = writeToken(token); err != nil {
		log.Fatal(err)
	}
	public := http.Server{Addr: "127.0.0.1:18081", Handler: api.Public(), ReadTimeout: 5 * time.Second, WriteTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second}
	if socket {
		public.Handler = agentSocket(public.Handler)
	}
	go func() { log.Fatal(public.ListenAndServe()) }()
	updater := newUpdateChecker("/run/raydeck-update.sock")
	updater.Start(context.Background(), updateCheckInterval)
	handler := consoleHandler(ui, s, api.Handler(), token, updater)
	console := http.Server{Handler: handler, WriteTimeout: 10 * time.Second, ReadTimeout: 5 * time.Second}
	log.Print("本地管理页 http://127.0.0.1:18080")
	log.Fatal(console.Serve(listener))
}

func consoleHandler(ui http.Handler, s nodes.Service, api http.Handler, token string, updater *updateChecker) http.Handler {
	admin := http.NewServeMux()
	protected := http.NewServeMux()
	update := updater.Handler()
	protected.Handle("GET /api/admin/update", update)
	protected.Handle("POST /api/admin/update", update)
	protected.Handle("/api/admin/", http.StripPrefix("/api/admin", api))
	admin.Handle("127.0.0.1/api/", management.Protect(s.DB, token, time.Now, protected))
	protected.HandleFunc("GET /api/nodes", s.List)
	pages := http.NewServeMux()
	pages.Handle("GET /", ui)
	admin.Handle("127.0.0.1/", pages)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Raydeck-Revision", revision)
		admin.ServeHTTP(w, r)
	})
}

// Replace atomically so readers never see a partial token or inherit old permissions.
func writeToken(token string) error {
	f, err := os.CreateTemp("local", ".admin-token-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.WriteString(token + "\n"); err != nil {
		f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), "local/admin.token")
}

func serveAgents(addr string, handler http.Handler, cfg *tls.Config) {
	agents, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatal(err)
	}
	server := http.Server{Handler: handler, TLSConfig: cfg, ReadTimeout: 5 * time.Second, WriteTimeout: protocol.LongPoll + 10*time.Second, IdleTimeout: 30 * time.Second}
	go func() { log.Fatal(server.ServeTLS(agents, "", "")) }()
}
