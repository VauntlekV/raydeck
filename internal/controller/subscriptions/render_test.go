package subscriptions

import (
	"encoding/base64"
	"encoding/json"
	"net/url"
	"reflect"
	"strings"
	"testing"
)

const testUUID = "00000000-0000-4000-8000-000000000001"

func profile(t *testing.T, e Endpoint) (string, map[string]any) {
	t.Helper()
	e.Host, e.Port = "2001:db8::1", 443
	if !e.Valid() {
		t.Fatalf("invalid fixture %+v", e)
	}
	list := []Client{{Name: "线路 #1", UUID: testUUID, Endpoint: e, Flow: e.ClientFlow}}
	var out struct{ Proxies []map[string]any }
	if err := json.Unmarshal(Render(list, true), &out); err != nil || len(out.Proxies) != 1 {
		t.Fatal(err)
	}
	var custom []map[string]any
	yaml := string(RenderTemplate(list, "proxies: []\nmode: rule"))
	if err := json.Unmarshal([]byte(strings.TrimPrefix(strings.Split(yaml, "\n")[0], "proxies: ")), &custom); err != nil || !reflect.DeepEqual(out.Proxies, custom) {
		t.Fatal(yaml, err)
	}
	p := custom[0]
	if p["server"] != e.Host || p["port"] != float64(443) || p["udp"] != true || p["name"] != list[0].Name {
		t.Fatal(p)
	}
	return string(Render(list, false)), p
}

func TestBase64MixedProtocols(t *testing.T) {
	list := []Client{
		{Endpoint: Endpoint{Protocol: "vless", Host: "example.org", Port: 443}, UUID: testUUID},
		{Endpoint: Endpoint{Protocol: "hysteria", Host: "example.org", Port: 8443}, UUID: testUUID},
	}
	got, err := base64.StdEncoding.Strict().DecodeString(string(RenderBase64(list)))
	if err != nil || string(got) != list[0].Link()+"\n"+list[1].Link() {
		t.Fatal("Base64 must preserve the complete URI list", err)
	}
}

func TestTransportProfiles(t *testing.T) {
	for _, proto := range []string{"vless", "trojan", "vmess"} {
		for _, transport := range []string{"tcp", "xhttp", "ws", "grpc", "httpupgrade"} {
			for _, security := range []string{"tls", "none", "reality"} {
				if transport == "xhttp" && proto != "vless" || security == "reality" && (proto == "vmess" || transport == "ws" || transport == "httpupgrade") {
					continue
				}
				t.Run(proto+"/"+transport+"/"+security, func(t *testing.T) {
					e := Endpoint{Protocol: proto, Transport: transport, TLSInsecure: security == "tls"}
					if security != "none" {
						e.SNI = "example.org"
					}
					if security == "reality" {
						e.PublicKey = base64.RawURLEncoding.EncodeToString(make([]byte, 32))
						e.ShortID = "abcd"
					}
					if proto == "vless" {
						e.VlessEncryption = "mlkem768x25519plus.native.0rtt." + base64.RawURLEncoding.EncodeToString(make([]byte, 32))
						if transport == "tcp" && security != "none" {
							e.ClientFlow = "xtls-rprx-vision"
						}
					}
					switch transport {
					case "ws", "httpupgrade", "xhttp":
						e.XPath, e.XHost = "/x?y=z", "cdn.example.org"
						if transport == "xhttp" {
							e.XMode = "auto"
						}
					case "grpc":
						e.GrpcServiceName, e.GrpcAuthority, e.GrpcMultiMode = "demo", "grpc.example.org", true
					}
					link, p := profile(t, e)
					if transport == "grpc" && !reflect.DeepEqual(p["grpc-opts"], map[string]any{"grpc-service-name": "demo"}) {
						t.Fatal(p)
					}
					if p["type"] != proto || p["tls"] != (security != "none") || (p["skip-cert-verify"] == true) != e.TLSInsecure || (p["reality-opts"] != nil) != (security == "reality") {
						t.Fatal(p)
					}
					if security == "reality" {
						opts, _ := p["reality-opts"].(map[string]any)
						if opts["public-key"] != e.PublicKey || opts["short-id"] != e.ShortID || opts["support-x25519mlkem768"] != true {
							t.Fatal(p)
						}
					}
					net := transport
					if net == "httpupgrade" {
						net = "ws"
						if p["ws-opts"].(map[string]any)["v2ray-http-upgrade"] != true {
							t.Fatal(p)
						}
					}
					if p["network"] != net || net != "tcp" && p[net+"-opts"] == nil {
						t.Fatal(p)
					}
					if proto == "vmess" {
						raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(link, "vmess://"))
						var v map[string]string
						if err != nil || json.Unmarshal(raw, &v) != nil || v["net"] != transport || v["aid"] != "0" || v["id"] != testUUID || v["sni"] != e.SNI || (v["tls"] == "tls") != e.TLSInsecure || p["cipher"] != "auto" || p["alterId"] != float64(0) {
							t.Fatal(link, p)
						}
						if transport == "grpc" && (v["path"] != "demo" || v["type"] != "multi" || v["host"] != e.GrpcAuthority) {
							t.Fatal(v)
						}
						return
					}
					u, err := url.Parse(link)
					if err != nil || u.Scheme != proto || u.User.Username() != testUUID || u.Host != "[2001:db8::1]:443" || u.Fragment != "线路 #1" {
						t.Fatal(link)
					}
					q := u.Query()
					if q.Get("security") != security || q.Get("type") != transport || q.Get("sni") != e.SNI || q.Get("path") != e.XPath || q.Get("host") != e.XHost || q.Get("pbk") != e.PublicKey || q.Get("flow") != e.ClientFlow || (q.Get("allowInsecure") == "1") != e.TLSInsecure {
						t.Fatal(link)
					}
					if transport == "grpc" && (q.Get("mode") != "multi" || q.Get("serviceName") != "demo" || q.Get("authority") != e.GrpcAuthority) {
						t.Fatal(link)
					}
					if proto == "trojan" && (p["password"] != testUUID || p["sni"] != e.SNI || q.Has("encryption")) {
						t.Fatal(link, p)
					}
					if proto == "vless" && (p["encryption"] != e.VlessEncryption || q.Get("encryption") != e.VlessEncryption || p["uuid"] != testUUID) {
						t.Fatal(link, p)
					}
				})
			}
		}
	}
}
func TestShadowsocksProfiles(t *testing.T) {
	for _, tc := range []struct{ method, key, want string }{
		{"aes-128-gcm", "", testUUID}, {"aes-256-gcm", "", testUUID}, {"chacha20-ietf-poly1305", "", testUUID}, {"xchacha20-ietf-poly1305", "", testUUID},
		{"2022-blake3-aes-128-gcm", base64.StdEncoding.EncodeToString([]byte(strings.Repeat("\xff", 16))), "fOTSjlGUhR8ZPdGf+cngxw=="},
		{"2022-blake3-aes-256-gcm", base64.StdEncoding.EncodeToString(make([]byte, 32)), "fOTSjlGUhR8ZPdGf+cngx7epXZDHiJ+jgxSMjUYJIDY="},
	} {
		link, p := profile(t, Endpoint{Protocol: "shadowsocks", SSMethod: tc.method, SSServerKey: tc.key})
		u, err := url.Parse(link)
		if err != nil || u.Scheme != "ss" {
			t.Fatal(link)
		}
		want := tc.want
		if tc.key != "" {
			want = tc.key + ":" + want
			password, ok := u.User.Password()
			if !ok || password != want || u.User.Username() != tc.method {
				t.Fatal(link)
			}
			encoded := strings.Split(strings.TrimPrefix(link, "ss://"), "@")[0]
			if encoded != tc.method+":"+url.QueryEscape(want) {
				t.Fatal(encoded)
			}
		} else {
			raw, err := base64.RawURLEncoding.DecodeString(u.User.Username())
			if err != nil || string(raw) != tc.method+":"+want {
				t.Fatal(link)
			}
		}
		if p["type"] != "ss" || p["cipher"] != tc.method || p["password"] != want {
			t.Fatal(link, p)
		}
	}
}
func TestHysteriaProfile(t *testing.T) {
	for _, obfs := range []string{"", "a #?&密码"} {
		e := Endpoint{Protocol: "hysteria", Transport: "hysteria", SNI: "demo.invalid", HyMasqURL: "https://hidden.invalid", HyObfsPassword: obfs}
		if obfs != "" {
			e.HyUpMbps, e.HyDownMbps, e.TLSInsecure = 12, 99, true
		}
		link, p := profile(t, e)
		u, err := url.Parse(link)
		if err != nil || u.Scheme != "hysteria2" || u.User.Username() != testUUID || u.Query().Get("sni") != e.SNI || p["type"] != "hysteria2" || p["password"] != testUUID || p["skip-cert-verify"] != e.TLSInsecure || strings.Contains(link, "hidden") {
			t.Fatal(link, p)
		}
		q := u.Query()
		if obfs == "" {
			if q.Has("obfs") || q.Has("up") || p["down"] != nil {
				t.Fatal(link, p)
			}
		} else if q.Get("insecure") != "1" || q.Get("obfs") != "salamander" || q.Get("obfs-password") != obfs || q.Get("up") != "12" || q.Get("down") != "99" || p["up"] != "12 Mbps" || p["down"] != "99 Mbps" || p["obfs-password"] != obfs {
			t.Fatal(link, p)
		}
	}
}
