package admin

import (
	"bytes"
	"encoding/base32"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"testing"
	"testing/fstest"
	"time"
)

func TestOwnerSession(t *testing.T) {
	now := time.Unix(1700000000, 0)
	db, err := migrations.Open(filepath.Join(t.TempDir(), "test.db"), controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	newHandler := func() http.Handler {
		return Protect(db, "test-only", "setup-test", func() time.Time { return now }, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
	}
	h := newHandler()
	var body any
	var response bytes.Buffer
	call := func(method, path, token, origin string, c *http.Cookie, header bool, want int) *http.Cookie {
		t.Helper()
		payload, _ := json.Marshal(body)
		req := httptest.NewRequest(method, "http://127.0.0.1:18080/api/"+path, bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if c != nil {
			req.AddCookie(c)
		}
		if header {
			req.Header.Set("X-Raydeck", "console")
		}
		req.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s %s: got %d want %d", method, path, w.Code, want)
		}
		response = *w.Body
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("cacheable")
		}
		cookies := w.Result().Cookies()
		if len(cookies) > 0 {
			return cookies[len(cookies)-1]
		}
		return nil
	}
	setup := "session/setup"
	bind := setup + "/bind"
	body = map[string]string{"token": "raydeck"}
	call("POST", setup, "", "", nil, true, 401)
	body = map[string]string{"token": "setup-test"}
	call("POST", setup, "", "", nil, false, 401)
	call("POST", setup, "", "https://invalid.example", nil, true, 403)
	call("GET", "nodes", "raydeck", "", nil, false, 401)
	expired := call("POST", setup, "", "", nil, true, 200)
	now = now.Add(setupLifetime)
	call("POST", bind, "", "", expired, true, 403)
	pending := call("POST", setup, "", "", nil, true, 200)
	if pending == nil || !pending.HttpOnly || pending.Path != setupPath {
		t.Fatal("setup cookie")
	}
	var result struct{ Secret string }
	if json.Unmarshal(response.Bytes(), &result) != nil {
		t.Fatal("setup response")
	}
	secret, err := base32.StdEncoding.DecodeString(result.Secret)
	if err != nil || len(secret) != 20 {
		t.Fatal("setup secret")
	}
	call("GET", "nodes", "", "", pending, true, 401)
	call("GET", "session", "", "", pending, true, 401)
	input := credentials{"owner", "synthetic-passphrase", "invalid"}
	body = input
	call("POST", bind, "", "", pending, true, 401)
	if ready, err := initialized(db); ready || err != nil {
		t.Fatal("premature owner")
	}
	input.Code = dynamicCode(secret, now.Unix()/30)
	body = input
	call("POST", bind, "", "", nil, true, 403)
	a := call("POST", bind, "", "", pending, true, 204)
	call("POST", bind, "", "", pending, true, 401)
	call("GET", "nodes", "", "", a, true, 200)
	h = newHandler()
	call("GET", "session", "", "", a, true, 401)
	call("POST", "session", "", "", nil, true, 401)
	body = map[string]string{"token": "raydeck"}
	call("POST", setup, "", "", nil, true, 401)
	body = nil
	call("POST", "session", "test-only", "", nil, true, 400)
	now = now.Add(time.Minute)
	input.Code = dynamicCode(secret, now.Unix()/30)
	wrong := input
	wrong.Password += "!"
	body = wrong
	call("POST", "session", "", "", nil, true, 401)
	wrong = input
	wrong.Username += "!"
	body = wrong
	call("POST", "session", "", "", nil, true, 401)
	wrong = input
	wrong.Code = "invalid"
	body = wrong
	call("POST", "session", "", "", nil, true, 401)
	call("POST", "session", "", "", nil, true, 401)
	body = input
	call("POST", "session", "", "", nil, true, 429)
	login := func() *http.Cookie {
		now = now.Add(time.Minute)
		input.Code = dynamicCode(secret, now.Unix()/30)
		body = input
		c := call("POST", "session", "", "http://127.0.0.1:18080", nil, true, 204)
		if c == nil || !c.HttpOnly || c.SameSite != http.SameSiteStrictMode || c.Path != "/api/" || c.Name != cookieName {
			t.Fatal("invalid session cookie")
		}
		return c
	}
	a = login()
	call("GET", "session", "", "", a, true, 204)
	call("GET", "nodes", "", "", a, true, 200)
	call("POST", "admin/seats", "", "http://127.0.0.1:9999", a, true, 403)
	call("POST", "admin/seats", "", "", a, false, 401)
	b := login()
	call("GET", "nodes", "", "", a, true, 401)
	call("DELETE", "session", "", "", b, true, 204)
	call("GET", "nodes", "", "", b, true, 401)
	c := login()
	now = now.Add(lifetime)
	call("GET", "nodes", "", "", c, true, 401)
	call("GET", "nodes", "test-only", "", nil, false, 200)
}

func TestTOTPVector(t *testing.T) {
	// RFC 6238 Appendix B, six least significant digits.
	if dynamicCode([]byte("12345678901234567890"), 59/30) != "287082" {
		t.Fatal("TOTP mismatch")
	}
}

func TestPublicExcludesSession(t *testing.T) {
	public := Service{}.Public()
	for _, path := range []string{"/api/session", setupPath, setupPath + "/bind"} {
		for _, method := range []string{"GET", "POST"} {
			w := httptest.NewRecorder()
			public.ServeHTTP(w, httptest.NewRequest(method, path, nil))
			if w.Code != 404 {
				t.Fatalf("%s %s: %d", method, path, w.Code)
			}
		}
	}
}

func TestOwnerUpgrade(t *testing.T) {
	old := fstest.MapFS{}
	for i := 1; i <= 7; i++ {
		name := fmt.Sprintf("%03d.sql", i)
		script, err := controller.Files.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		old[name] = &fstest.MapFile{Data: script}
	}
	path := filepath.Join(t.TempDir(), "upgrade.db")
	db, err := migrations.Open(path, old)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Exec("INSERT INTO nodes(id,major,minor,last_seen) VALUES ('fixture',1,0,42)"); err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = migrations.Open(path, controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var seen int
	if err = db.QueryRow("SELECT last_seen FROM nodes WHERE id='fixture'").Scan(&seen); err != nil || seen != 42 {
		t.Fatal("lost node")
	}
	if ready, err := initialized(db); err != nil || ready {
		t.Fatal("unexpected owner")
	}
}

func TestOwnerBranchUpgrade(t *testing.T) {
	for _, version := range []int{8, 9} {
		t.Run(fmt.Sprint(version), func(t *testing.T) {
			old := fstest.MapFS{}
			for i := 1; i <= version; i++ {
				name := fmt.Sprintf("%03d.sql", i)
				source := name
				if i == 8 {
					source = "010.sql"
				}
				script, err := controller.Files.ReadFile(source)
				if err != nil {
					t.Fatal(err)
				}
				old[name] = &fstest.MapFile{Data: script}
			}
			path := filepath.Join(t.TempDir(), "owner.db")
			db, err := migrations.Open(path, old)
			if err != nil {
				t.Fatal(err)
			}
			now := time.Unix(1700000000, 0)
			secret := bytes.Repeat([]byte{1}, 20)
			c := credentials{"fixture", "synthetic-passphrase", dynamicCode(secret, now.Unix()/30)}
			if bound, err := c.bind(db, secret, now); err != nil || !bound {
				t.Fatal("bind", err)
			}
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}
			db, err = migrations.Open(path, controller.Files)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err := db.Exec("SELECT transport,client_flow,x_path,x_host,x_mode FROM endpoints LIMIT 0"); err != nil {
				t.Fatal(err)
			}
			if ok, err := c.login(db, now); err != nil || ok {
				t.Fatal("replay", err)
			}
			now = now.Add(time.Minute)
			c.Code = dynamicCode(secret, now.Unix()/30)
			if ok, err := c.login(db, now); err != nil || !ok {
				t.Fatal("existing owner login", err)
			}
		})
	}
}
