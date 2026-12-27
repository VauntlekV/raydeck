package tests

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"raydeck/internal/controller/admin"
	"raydeck/internal/protocol"
	"strings"
	"testing"
)

func callJSON(t *testing.T, h http.Handler, method, path string, body any, status int) string {
	t.Helper()
	data, e := json.Marshal(body)
	if e != nil {
		t.Fatal(e)
	}
	r := httptest.NewRequest(method, path, bytes.NewReader(data))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("unexpected HTTP %d, want %d", w.Code, status)
	}
	return w.Body.String()
}
func checkSubscription(t *testing.T, api admin.Service, member, route string, sync func(bool)) {
	t.Helper()
	adminAPI := api.Handler()
	callJSON(t, adminAPI, "PUT", "/routes/"+route+"/endpoint", map[string]any{"host": "test.invalid", "port": 443, "sni": "test.invalid", "version": 2}, 204)
	sync(true)
	type access struct {
		Subscription, Lookup string
		Fetched              int64
	}
	links := func(reset string) access {
		var l access
		if err := json.Unmarshal([]byte(callJSON(t, adminAPI, "POST", "/members/"+member+"/links", map[string]string{"reset": reset}, 200)), &l); err != nil {
			t.Fatal(err)
		}
		return l
	}
	l := links("")
	req := httptest.NewRequest("GET", "/lookup/"+l.Lookup, nil)
	req.Header.Set("Accept", "text/html")
	page := httptest.NewRecorder()
	api.Public().ServeHTTP(page, req)
	if page.Code != 200 || !strings.Contains(page.Body.String(), `class="valSampled">`) || strings.Contains(page.Body.String(), `class="valSampled"></span>`) || strings.Contains(page.Body.String(), "vless://") {
		t.Fatal("invalid lookup page")
	}
	bill := callJSON(t, api.Public(), "GET", "/lookup/"+l.Lookup, nil, 200)
	var rows []struct{ LastSampled, QuotaBytes int64 }
	if json.Unmarshal([]byte(bill), &rows) != nil || len(rows) != 1 || rows[0].QuotaBytes != 150 || strings.Contains(bill, `"node"`) || strings.Contains(bill, `"exits"`) {
		t.Fatal("invalid billing response")
	}
	if rows[0].LastSampled != 0 || !strings.Contains(page.Body.String(), `data-sampled="0"`) || !strings.Contains(page.Body.String(), `class="valSampled">尚无快照</span>`) || !strings.Contains(page.Body.String(), `data-quota="150"`) {
		t.Fatal("incorrect initial snapshot")
	}
	if !strings.Contains(callJSON(t, adminAPI, "GET", "/members/"+member+"/preview", nil, 200), "test.invalid") || links("").Fetched != 0 {
		t.Fatal("preview tracked")
	}
	if strings.Contains(page.Body.String(), l.Subscription) {
		t.Fatal("lookup leaked subscription")
	}
	fetchProfile := func(ua, query string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", "/sub/"+l.Subscription+query, nil)
		req.Header.Set("Accept", "text/html")
		req.Header.Set("User-Agent", ua)
		w := httptest.NewRecorder()
		api.Public().ServeHTTP(w, req)
		if w.Code != 200 {
			t.Fatalf("sub status %d", w.Code)
		}
		return w
	}
	unified := fetchProfile("Mozilla", "")
	if !strings.Contains(unified.Body.String(), "/sub/"+l.Subscription) || !strings.Contains(unified.Body.String(), "/mihomo/"+l.Subscription) || links("").Fetched != 0 || unified.Header().Get("Subscription-Userinfo") != "" {
		t.Fatal("unified page")
	}
	for _, tt := range []struct{ ua, q, prefix string }{{"ClAsH", "", "proxies:"}, {"Mozilla", "?format=mihomo", "proxies:"}, {"curl", "", "vless://"}, {"Mihomo", "?format=vless", "vless://"}, {"Mozilla", "?raw=1", "vless://"}} {
		w := fetchProfile(tt.ua, tt.q)
		if !strings.HasPrefix(w.Body.String(), tt.prefix) || !strings.Contains(w.Header().Get("Subscription-Userinfo"), "; expire=") || w.Header().Get("Profile-Title") != "Raydeck" || !strings.HasSuffix(w.Header().Get("Profile-Web-Page-Url"), "/sub/"+l.Subscription) {
			t.Fatalf("unexpected profile for %s", tt.ua)
		}
	}
	get := func(path string, status int) string { return callJSON(t, api.Public(), "GET", path, nil, status) }
	if !strings.HasPrefix(get("/sub/"+l.Subscription, 200), "vless://") || !strings.Contains(get("/mihomo/"+l.Subscription, 200), "test.invalid") || links("").Fetched == 0 {
		t.Fatal("subscription")
	}
	if _, err := api.DB.Exec("UPDATE endpoints SET protocol='trojan' WHERE route=?", route); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(fetchProfile("curl", "?raw=1").Body.String(), "trojan://") || strings.Contains(fetchProfile("curl", "?format=vless").Body.String(), "trojan://") {
		t.Fatal("protocol filter")
	}
	if _, err := api.DB.Exec("UPDATE endpoints SET protocol='vless' WHERE route=?", route); err != nil {
		t.Fatal(err)
	}
	endpoint := map[string]any{"version": 3, "host": "test.invalid", "port": 443, "sni": "test.invalid", "transport": "tcp", "clientFlow": "xtls-rprx-vision"}
	path := "/routes/" + route + "/endpoint"
	pair, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	endpoint["privateKey"] = base64.RawURLEncoding.EncodeToString(pair.Bytes())
	callJSON(t, adminAPI, "PUT", path, endpoint, 400)
	endpoint["publicKey"] = base64.RawURLEncoding.EncodeToString(pair.PublicKey().Bytes())
	endpoint["shortId"] = "1234"
	callJSON(t, adminAPI, "PUT", path, endpoint, 204)
	status := func(state string) {
		t.Helper()
		body := callJSON(t, adminAPI, "GET", path, nil, 200)
		if !strings.Contains(body, `"state":"`+state+`"`) || strings.Contains(body, "privateKey") {
			t.Fatal("unexpected status")
		}
	}
	status("pending")
	callJSON(t, adminAPI, "PUT", path, endpoint, 409)
	sync(true)
	status("applied")
	delete(endpoint, "privateKey")
	if !strings.Contains(get("/sub/"+l.Subscription, 200), "flow=xtls-rprx-vision") || !strings.Contains(get("/mihomo/"+l.Subscription, 200), "xtls-rprx-vision") {
		t.Fatal("Vision missing")
	}
	endpoint["transport"], endpoint["xPath"], endpoint["xMode"], endpoint["xHost"] = "xhttp", "/stream", "packet-up", "cdn.invalid"
	callJSON(t, adminAPI, "PUT", path, endpoint, 400)
	endpoint["clientFlow"] = "none"
	endpoint["version"] = 4
	callJSON(t, adminAPI, "PUT", path, endpoint, 204)
	sync(false)
	status("failed")
	for _, url := range []string{path, "/nodes/demo-01/config"} {
		if !strings.Contains(callJSON(t, adminAPI, "GET", url, nil, 200), `"portError":"tcp/443/xui"`) {
			t.Fatal("missing conflict", url)
		}
	}
	if !strings.Contains(get("/sub/"+l.Subscription, 200), "flow=xtls-rprx-vision") {
		t.Fatal("failed edit published")
	}
	endpoint["version"] = 5
	callJSON(t, adminAPI, "PUT", path, endpoint, 204)
	sync(true)
	status("applied")
	sub, mihomo := get("/sub/"+l.Subscription, 200), get("/mihomo/"+l.Subscription, 200)
	if !strings.Contains(sub, "type=xhttp") || !strings.Contains(sub, "path=%2Fstream") || !strings.Contains(mihomo, "xhttp-opts") || !strings.Contains(mihomo, "cdn.invalid") || strings.Contains(sub+mihomo, "flow") {
		t.Fatal("XHTTP subscription")
	}
	get("/sub/"+l.Lookup, 404)
	get("/lookup/"+l.Subscription, 404)
	get("/api/admin/seats", 404)
	if q := get("/lookup/"+l.Lookup, 200); !strings.Contains(q, "lastSampled") || strings.Contains(q, "uuid") || strings.Contains(q, member) {
		t.Fatal("lookup fields")
	}
	if links("subscription").Lookup != l.Lookup {
		t.Fatal("coupled links")
	}
	get("/sub/"+l.Subscription, 404)
	get("/lookup/"+l.Lookup, 200)
	links("lookup")
	get("/lookup/"+l.Lookup, 404)
}
func publish(t *testing.T, api admin.Service, v int, clients string, want int) {
	t.Helper()
	callJSON(t, api.Handler(), "POST", "/nodes/demo-01/config", protocol.Release{Version: v, Body: `{"inbounds":[{"tag":"test","protocol":"vless","settings":{"clients":` + clients + `}}],"outbounds":[{"protocol":"freedom"}]}`}, want)
}
