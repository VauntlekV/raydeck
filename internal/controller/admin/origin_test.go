package admin

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestOriginSettings(t *testing.T) {
	for _, bad := range []string{"https://host:0", "https://host:65536", "https://host:", "https://[bad]", "https://1.2.3.999", "https://bad..name", "https://x\n", "https://x#", "https://x?", "https://::1"} {
		if _, err := ParseOrigin(bad); err == nil {
			t.Error(bad)
		}
	}
	now := time.Now()
	s, _ := extensionService(t, &now)
	load := func(env, initial string) *OriginSettings {
		o, err := LoadOrigin(s.DB, env, initial)
		if err != nil {
			t.Fatal(err)
		}
		return o
	}
	s.Origin = load("", "https://first.example/")
	if s.origin().Origin != "https://first.example" {
		t.Fatal(s.origin())
	}
	secret := []byte("12345678901234567890")
	pass := "password-test"
	c := credentials{"test", pass, dynamicCode(secret, now.Unix()/30)}
	if ok, err := c.bind(s.DB, secret, now); !ok || err != nil {
		t.Fatal(err)
	}
	if _, err := s.DB.Exec("INSERT INTO members VALUES('m','test')"); err != nil {
		t.Fatal(err)
	}
	h, pub := s.Handler(), s.Public()
	put := func(origin, password, code string, status int, want string) {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"origin": origin, "currentPassword": password, "code": code})
		got := request(t, h, "PUT", "/settings/public-origin", string(body), status)
		if !strings.Contains(got, want) {
			t.Fatal(got)
		}
	}
	put("http://bad", pass, "", 400, "invalid_input")
	put("", "wrong", "", 401, "invalid_password")
	put("", pass, c.Code, 401, "invalid_code")
	now = now.Add(time.Minute)
	code := dynamicCode(secret, now.Unix()/30)
	put("https://[::1]:8888/", pass, code, 200, "database")
	put("", pass, code, 401, "invalid_code")
	var l links
	if err := json.Unmarshal([]byte(request(t, h, "POST", "/members/m/links", "{}", 200)), &l); err != nil || l.PublicOrigin != "https://[::1]:8888" {
		t.Fatal(err, l)
	}
	for _, path := range []string{"/links", "/system"} {
		if !strings.Contains(request(t, h, "GET", path, "", 200), l.PublicOrigin) {
			t.Fatal(path)
		}
	}
	for _, accept := range []string{"text/html", "text/plain"} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", "/sub/"+l.Subscription, nil)
		r.Header.Set("Accept", accept)
		pub.ServeHTTP(w, r)
		if w.Code != 200 || !strings.Contains(w.Body.String()+w.Header().Get("Profile-Web-Page-Url"), l.PublicOrigin) {
			t.Fatal(w.Code, accept)
		}
	}
	s.Origin = load("https://locked.example", "")
	request(t, s.Handler(), "PUT", "/settings/public-origin", "{}", 409)
	if _, err := s.DB.Exec("INSERT INTO owner_meta VALUES(1,0,1)"); err != nil {
		t.Fatal(err)
	}
	put("", pass, "", 200, "unset")
	s.Origin = load("", "https://first.example")
	if s.origin().Origin != "" {
		t.Fatal(s.origin())
	}
	var count int
	if err := s.DB.QueryRow("SELECT count(*) FROM audit_events WHERE action='settings' AND target='public_origin' AND result='ok'").Scan(&count); err != nil || count != 2 {
		t.Fatal(err, count)
	}
}
func TestPublicPreflight(t *testing.T) {
	h := Service{}.Public()
	for i := 0; i < 120; i++ {
		request(t, h, "GET", "/sub/invalid", "", 404)
	}
	request(t, h, "GET", "/lookup/invalid", "", 429)
}
func TestSetupFile(t *testing.T) {
	t.Chdir(t.TempDir())
	if err := os.Mkdir("local", 0700); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	s, _ := extensionService(t, &now)
	first, err := PrepareSetup(s.DB, false)
	if err != nil || first == "" || SetupToken() != first {
		t.Fatal(err)
	}
	old := now.Add(-25 * time.Hour)
	if err = os.Chtimes(setupFile, old, old); err != nil || SetupToken() != "" {
		t.Fatal(err)
	}
	next, err := PrepareSetup(s.DB, false)
	if err != nil || first == next {
		t.Fatal(err)
	}
	reset, err := PrepareSetup(s.DB, true)
	if err != nil || reset == next {
		t.Fatal(err)
	}
	if _, err = s.DB.Exec("INSERT INTO console_owner VALUES(1,'owner',zeroblob(16),zeroblob(32),zeroblob(20),1)"); err != nil {
		t.Fatal(err)
	}
	if _, err = PrepareSetup(s.DB, true); err == nil || SetupToken() != "" {
		t.Fatal("reopened setup")
	}
}
