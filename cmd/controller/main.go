package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"raydeck/frontend"
	management "raydeck/internal/controller/admin"
	"raydeck/internal/controller/enroll"
	"raydeck/internal/controller/nodes"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"syscall"
	"time"
)

func main() {
	reset := flag.Bool("reset-setup-token", false, "重新签发初始化令牌")
	flag.Parse()
	syscall.Umask(0077)
	if err := os.MkdirAll("local", 0700); err != nil {
		log.Fatal(err)
	}
	if *reset {
		if _, err := os.Stat("local/controller.db"); err != nil {
			log.Fatal(err)
		}
		db, err := migrations.Open("local/controller.db", controller.Files)
		if err != nil {
			log.Fatal(err)
		}
		defer db.Close()
		token, err := management.PrepareSetup(db, true)
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println(token)
		return
	}
	c, err := config()
	if err != nil {
		log.Fatal(err)
	}
	monitor, err := management.MonitorOrigin(os.Getenv("RAYDECK_MONITOR_ORIGIN"))
	if err != nil {
		log.Fatal("RAYDECK_MONITOR_ORIGIN 仅接受 HTTPS 或本机回环 HTTP 源地址")
	}
	ui, err := frontend.Handler()
	if err != nil {
		log.Fatal("请先运行 make controller: ", err)
	}
	listener, err := net.Listen("tcp", c.AdminListen)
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
	if _, err = management.PrepareSetup(db, false); err != nil {
		log.Fatal(err)
	}
	origin, err := management.LoadOrigin(db, os.Getenv("RAYDECK_PUBLIC_ORIGIN"), os.Getenv("RAYDECK_DEFAULT_PUBLIC_ORIGIN"))
	if err != nil {
		log.Fatal(err)
	}
	backups, err := management.NewBackupManager(db, revision, os.Getenv("RAYDECK_BACKUP_DIR"))
	if err != nil {
		log.Printf("warning: backup manager disabled: %v", err)
	}
	if backups != nil {
		defer backups.Close()
	}
	api := management.Service{Backups: backups, Runtime: c, Revision: revision, Origin: origin, MonitorOrigin: monitor, DB: db, Now: time.Now, Notify: s.Signal.Notify}
	mux := s.Handler()
	var cfg *tls.Config
	if remote := c.AgentOrigin; remote != "" {
		a, e := enroll.Open(db, remote, "local/agent-ca")
		if e != nil {
			log.Fatal(e)
		}
		cfg = a.TLS
		mux = a.Handler(mux)
		api.Invite = a.Invite
		if os.Getenv("RAYDECK_KEEP_LOCAL_AGENTS") == "1" {
			local, e := protocol.TLS("local/pki", "controller")
			if e != nil {
				log.Fatal(e)
			}
			serveAgents("127.0.0.1:18443", s.Handler(), local)
		}
	} else if c.AgentMode == "local" {
		cfg, err = protocol.TLS("local/pki", "controller")
		if err != nil {
			log.Fatal(err)
		}
	}
	if cfg != nil {
		serveAgents(c.AgentListen, mux, cfg)
	}
	token := rand.Text()
	if err = writeToken(token); err != nil {
		log.Fatal(err)
	}
	public := http.Server{Addr: c.PublicListen, Handler: api.Public(), ReadTimeout: 5 * time.Second, WriteTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second}
	if c.AgentMode == "websocket" {
		public.Handler = socketHandler(public.Handler, c.AgentListen)
	}
	pub, err := net.Listen("tcp", public.Addr)
	if err != nil {
		log.Fatal(err)
	}
	go func() { log.Fatal(public.Serve(pub)) }()
	updater := newUpdateChecker("/run/raydeck-update.sock")
	if backups != nil {
		backups.Start(context.Background())
	}
	api.StartResetDaySync(context.Background())
	updater.Start(context.Background(), updateCheckInterval)
	handler := consoleHandler(ui, s, api.Handler(), token, "", updater)
	console := http.Server{Handler: handler, WriteTimeout: 10 * time.Second, ReadTimeout: 5 * time.Second}
	if err = serveHealth(os.Getenv("RAYDECK_HEALTH_SOCKET")); err != nil {
		log.Fatal(err)
	}
	log.Print("本地管理页 http://", c.AdminListen)
	log.Fatal(console.Serve(listener))
}

func consoleHandler(ui http.Handler, s nodes.Service, api http.Handler, token, setupToken string, updater *updateChecker) http.Handler {
	admin := http.NewServeMux()
	protected := http.NewServeMux()
	update := updater.Handler()
	protected.Handle("GET /api/admin/update", update)
	protected.Handle("POST /api/admin/update", update)
	protected.Handle("/api/admin/", http.StripPrefix("/api/admin", api))
	admin.Handle("127.0.0.1/api/", management.Protect(s.DB, token, setupToken, time.Now, protected))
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
