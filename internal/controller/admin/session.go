package admin

import (
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/base32"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
)

const lifetime = 8 * time.Hour
const cookieName = "raydeck_owner"
const setupPath = "/api/session/setup"
const setupCookie = "raydeck_setup"
const setupLifetime = 10 * time.Minute

type ticket struct {
	value   string
	expires time.Time
}

func (t ticket) valid(r *http.Request, name string, now time.Time) bool {
	c, err := r.Cookie(name)
	return err == nil && t.value != "" && now.Before(t.expires) && subtle.ConstantTimeCompare([]byte(c.Value), []byte(t.value)) == 1
}

func (t *ticket) issue(w http.ResponseWriter, name, path string, now time.Time, d time.Duration) {
	*t = ticket{rand.Text(), now.Add(d)}
	maxAge := int(d.Seconds())
	if d == 0 {
		*t = ticket{}
		maxAge = -1
	}
	http.SetCookie(w, &http.Cookie{Name: name, Path: path, Value: t.value, MaxAge: maxAge, HttpOnly: true, SameSite: http.SameSiteStrictMode})
}

type sessions struct {
	sync.Mutex
	owner, setup      ticket
	secret            []byte
	injected, pending string
	failures          int
	retry             time.Time
}

func deny(w http.ResponseWriter) {
	respond(w, 401, map[string]string{"error": "unauthorized"})
}

// Protect guards both console APIs. Bearer access never mints a browser session.
func Protect(db *sql.DB, token, setupToken string, now func() time.Time, next http.Handler) http.Handler {
	s := sessions{injected: setupToken}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if origin := r.Header.Get("Origin"); origin != "" && origin != "http://"+r.Host {
			respond(w, 403, map[string]string{"error": "origin"})
			return
		}
		browser := r.Header.Get("X-Raydeck") == "console"
		if r.URL.Path == "/api/session" || strings.HasPrefix(r.URL.Path, "/api/session/") {
			if !browser {
				deny(w)
				return
			}
			s.Lock()
			defer s.Unlock()
			s.handle(db, w, r, now())
			return
		}
		bearer := token != "" && subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) == 1
		if !bearer {
			s.Lock()
			valid := browser && s.owner.valid(r, cookieName, now())
			s.Unlock()
			if !valid {
				w.Header().Set("WWW-Authenticate", "Bearer")
				deny(w)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *sessions) handle(db *sql.DB, w http.ResponseWriter, r *http.Request, now time.Time) {
	bind := r.URL.Path == setupPath+"/bind"
	setup := bind || r.URL.Path == setupPath
	if !setup && r.URL.Path != "/api/session" {
		http.NotFound(w, r)
		return
	}
	if !setup && (r.Method == "GET" || r.Method == "DELETE") {
		if !s.owner.valid(r, cookieName, now) {
			deny(w)
			return
		}
		if r.Method == "DELETE" {
			s.owner.issue(w, cookieName, "/api/", now, 0)
		}
		w.WriteHeader(204)
		return
	}
	if setup {
		ready, err := initialized(db)
		if err != nil {
			fail(w, err)
			return
		}
		if !bind && r.Method == "GET" {
			var enabled bool
			if err := db.QueryRow("SELECT coalesce((SELECT totp_enabled FROM owner_meta WHERE id=1),1)").Scan(&enabled); err != nil {
				fail(w, err)
				return
			}
			respond(w, 200, map[string]bool{"initialized": ready, "totpEnabled": enabled})
			return
		}
		if ready {
			deny(w)
			return
		}
	}
	if r.Method != "POST" {
		w.WriteHeader(405)
		return
	}
	if now.Before(s.retry) {
		respond(w, 429, map[string]string{"error": "rate_limit"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	if bind && !s.setup.valid(r, setupCookie, now) {
		respond(w, 403, map[string]string{"error": "setup_expired"})
		return
	}
	if setup && !bind {
		input, ok := read[struct {
			Token string `json:"token"`
		}](w, r)
		if !ok {
			return
		}
		expected := s.injected
		if expected == "" {
			expected = SetupToken()
		}
		if expected == "" || subtle.ConstantTimeCompare([]byte(input.Token), []byte(expected)) != 1 {
			s.reject(w, now)
			return
		}
		s.pending = expected
		s.secret = make([]byte, 20)
		rand.Read(s.secret)
		s.setup.issue(w, setupCookie, setupPath, now, setupLifetime)
		respond(w, 200, map[string]string{"secret": base32.StdEncoding.EncodeToString(s.secret)})
		return
	}
	input, ok := read[credentials](w, r)
	if !ok {
		return
	}
	if !input.valid() {
		fail(w, ErrInput)
		return
	}
	var authenticated bool
	var err error
	if bind {
		if s.injected == "" {
			// Read the request body before taking the cross-process lock.
			lock, err := lockSetup()
			if err != nil {
				fail(w, err)
				return
			}
			defer lock.Close()
			ready, err := initialized(db)
			if err != nil {
				fail(w, err)
				return
			}
			if ready {
				deny(w)
				return
			}
			if current := SetupToken(); current == "" || current != s.pending {
				respond(w, 403, map[string]string{"error": "setup_expired"})
				return
			}
		}
		authenticated, err = input.bind(db, s.secret, now)
	} else {
		authenticated, err = input.login(db, now)
	}
	if err != nil {
		fail(w, err)
		return
	}
	if !authenticated {
		s.reject(w, now)
		return
	}
	if bind && s.injected == "" {
		if err := clearSetup(); err != nil {
			log.Print(err)
		}
	}
	s.pending = ""
	s.failures = 0
	s.secret = nil
	s.setup.issue(w, setupCookie, setupPath, now, 0)
	s.owner.issue(w, cookieName, "/api/", now, lifetime)
	w.WriteHeader(204)
}

func (s *sessions) reject(w http.ResponseWriter, now time.Time) {
	s.failures++
	if s.failures >= 5 {
		s.retry = now.Add(time.Minute)
		s.failures = 0
	}
	deny(w)
}
