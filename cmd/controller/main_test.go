package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"raydeck/internal/controller/admin"
	"raydeck/internal/controller/nodes"
)

func TestConsoleRoutes(t *testing.T) {
	pages := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) })
	handler := consoleHandler(pages, nodes.Service{}, admin.Service{}.Handler(), "synthetic", "test", newUpdateChecker(t.TempDir()+"/missing.sock"))
	for _, tc := range []struct {
		method, url string
		status      int
	}{
		{"GET", "http://127.0.0.1:18080/", 200},
		{"GET", "http://127.0.0.1:18080/api/nodes", 401},
		{"GET", "http://127.0.0.1:18080/api/admin/members", 401},
		{"POST", "http://127.0.0.1:18080/api/admin/seats", 401},
		{"POST", "http://127.0.0.1:18080/", 405},
		{"GET", "http://invalid.example/api/admin/seats", 404},
	} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(tc.method, tc.url, nil))
		if w.Code != tc.status {
			t.Fatalf("%s %s: %d", tc.method, tc.url, w.Code)
		}
	}
}

func TestTokenRotation(t *testing.T) {
	t.Chdir(t.TempDir())
	if err := os.Mkdir("local", 0700); err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{"first", "second"} {
		if err := writeToken(token); err != nil {
			t.Fatal(err)
		}
		stat, err := os.Stat("local/admin.token")
		if err != nil || stat.Mode().Perm() != 0600 {
			t.Fatal("token mode", err)
		}
		data, err := os.ReadFile("local/admin.token")
		if err != nil || string(data) != token+"\n" {
			t.Fatal("token replacement failed")
		}
	}
}

func TestPublicOrigin(t *testing.T) {
	for raw, want := range map[string]string{"": "", "https://demo.invalid/": "https://demo.invalid", "https://demo.invalid:8443": "https://demo.invalid:8443", "http://demo.invalid": "", "https://demo.invalid/x": "", "https://test@demo.invalid": "", "https://demo.invalid?x": "", "https://demo.invalid#x": ""} {
		got, err := admin.ParseOrigin(raw)
		if got != want || (err != nil) != (raw != "" && want == "") {
			t.Errorf("origin %q", raw)
		}
	}
}
