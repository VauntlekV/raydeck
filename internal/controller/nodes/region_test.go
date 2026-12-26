package nodes

import (
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"net/http/httptest"
	"raydeck/internal/controller/admin"
	"raydeck/internal/protocol"
	"raydeck/migrations"
	"raydeck/migrations/controller"
	"strings"
	"testing"
	"time"
)

func TestRegionHeartbeat(t *testing.T) {
	db, err := migrations.Open(":memory:", controller.Files)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	svc := Service{DB: db, Now: time.Now}
	api := admin.Service{DB: db, Now: time.Now}.Handler()
	edit := func(method, path, body string, status int) {
		t.Helper()
		w := httptest.NewRecorder()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		api.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatal(path, w.Code, w.Body.String())
		}
	}
	hello := func(region string) {
		t.Helper()
		h := protocol.Local()
		h.Region = region
		body, err := json.Marshal(h)
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", protocol.Path, strings.NewReader(string(body)))
		cert := &x509.Certificate{Subject: pkix.Name{CommonName: "n"}}
		r.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{cert}}}
		w := httptest.NewRecorder()
		svc.Register(w, r)
		if w.Code != 200 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	check := func(id, region, role string, manual bool) {
		t.Helper()
		w := httptest.NewRecorder()
		svc.List(w, httptest.NewRequest("GET", "/api/nodes", nil))
		var list []Node
		if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil || len(list) != 1 {
			t.Fatal(err, w.Body.String())
		}
		n := list[0]
		if n.ID != id || n.Region != region || n.Role != role || n.RegionManual != manual {
			t.Fatalf("%+v", n)
		}
	}
	hello(" 日本东京 ")
	check("n", "日本东京", "edge", false)
	edit("PATCH", "/nodes/n", `{"role":"exit"}`, 204)
	hello("新加坡")
	hello("新加坡")
	hello("")
	hello("  ")
	for _, bad := range []string{"a\nb", strings.Repeat("界", 65)} {
		hello(bad)
		body, _ := json.Marshal(map[string]string{"region": bad})
		edit("PATCH", "/nodes/n", string(body), 400)
	}
	check("n", "新加坡", "exit", false)
	edit("PATCH", "/nodes/n", `{"region":" 香港 "}`, 204)
	edit("PATCH", "/nodes/n", `{"role":"both"}`, 204)
	edit("PATCH", "/nodes/n", `{"id":"new"}`, 204)
	hello("美国")
	check("new", "香港", "both", true)
	edit("PATCH", "/nodes/new", `{"region":"  "}`, 204)
	check("new", "", "both", false)
	hello(strings.Repeat("界", 64))
	check("new", strings.Repeat("界", 64), "both", false)
}
