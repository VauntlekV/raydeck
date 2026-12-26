package admin

import (
	"bytes"
	"encoding/base32"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"testing"
	"time"

	"raydeck/migrations"
	"raydeck/migrations/controller"
)

func TestResetDuringBind(t *testing.T) {
	const helper = "RAYDECK_TEST_SETUP_RESET"
	child := os.Getenv(helper) == "1"
	if !child {
		t.Chdir(t.TempDir())
		if err := os.Mkdir("local", 0700); err != nil {
			t.Fatal(err)
		}
	}
	db, err := migrations.Open("local/controller.db", controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if child {
		if _, err := PrepareSetup(db, true); err != nil {
			t.Fatal(err)
		}
		return
	}
	first, err := PrepareSetup(db, false)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	h := Protect(db, "", "", func() time.Time { return now }, http.NotFoundHandler())
	post := func(path string, body io.Reader, cookie *http.Cookie) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", path, body)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Raydeck", "console")
		if cookie != nil {
			req.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w
	}
	begin := func(token string) (*http.Cookie, []byte) {
		body, _ := json.Marshal(map[string]string{"token": token})
		w := post(setupPath, bytes.NewReader(body), nil)
		var v struct{ Secret string }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &v) != nil {
			t.Fatal(w.Code)
		}
		secret, err := base32.StdEncoding.DecodeString(v.Secret)
		if err != nil {
			t.Fatal(err)
		}
		body, _ = json.Marshal(credentials{"owner", "synthetic-passphrase", dynamicCode(secret, now.Unix()/30)})
		return w.Result().Cookies()[0], body
	}
	cookie, body := begin(first)
	// Pause bind while decoding the body, after the old early token check.
	reader, writer := io.Pipe()
	defer reader.Close()
	defer writer.Close()
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- post(setupPath+"/bind", reader, cookie) }()
	if _, err = writer.Write(body[:1]); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestResetDuringBind$")
	cmd.Env = append(os.Environ(), helper+"=1")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("reset: %v %s", err, out)
	}
	next := SetupToken()
	if next == "" || next == first {
		t.Fatal("reset did not rotate token")
	}
	if _, err = writer.Write(body[1:]); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	w := <-done
	if w.Code != 403 || !bytes.Contains(w.Body.Bytes(), []byte("setup_expired")) {
		t.Fatal(w.Code)
	}
	if ready, err := initialized(db); err != nil || ready || SetupToken() != next {
		t.Fatal("stale bind changed setup state", err)
	}
	cookie, body = begin(next)
	if w = post(setupPath+"/bind", bytes.NewReader(body), cookie); w.Code != 204 {
		t.Fatal(w.Code)
	}
	if _, err = os.Stat(setupFile); !os.IsNotExist(err) {
		t.Fatal("token not removed")
	}
	if _, err = PrepareSetup(db, true); err == nil {
		t.Fatal("reset after binding succeeded")
	}
}
