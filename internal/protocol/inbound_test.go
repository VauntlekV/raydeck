package protocol

import (
	"crypto/ecdh"
	"crypto/mlkem"
	"crypto/rand"
	"encoding/base64"
	"strings"
	"testing"
)

func TestNativePairs(t *testing.T) {
	edit := InboundEdit{Endpoint: Endpoint{Host: "example.org", Port: 443}}
	for _, n := range []int{32, 64} {
		var prev string
		for range 2 {
			var priv, pub []byte
			if n == 32 {
				k, err := ecdh.X25519().GenerateKey(rand.Reader)
				if err != nil {
					t.Fatal(err)
				}
				priv, pub = k.Bytes(), k.PublicKey().Bytes()
			} else {
				k, err := mlkem.GenerateKey768()
				if err != nil {
					t.Fatal(err)
				}
				priv, pub = k.Bytes(), k.EncapsulationKey().Bytes()
			}
			edit.VlessEncryption = "mlkem768x25519plus.native.0rtt." + base64.RawURLEncoding.EncodeToString(pub)
			edit.VlessDecryption = "mlkem768x25519plus.native.600s." + base64.RawURLEncoding.EncodeToString(priv)
			if !edit.Valid() {
				t.Fatal("matching pair rejected", n)
			}
			for _, mode := range []string{"native", "xorpub", "random"} {
				pair := edit
				pair.VlessEncryption = strings.Replace(edit.VlessEncryption, "native", mode, 1) + "." + base64.RawURLEncoding.EncodeToString(pub)
				pair.VlessDecryption = strings.Replace(edit.VlessDecryption, "native.600s", mode+".0-600s", 1) + "." + base64.RawURLEncoding.EncodeToString(priv)
				if !pair.Valid() {
					t.Fatal("multi-key pair", mode, n)
				}
				if prev != "" {
					pair.VlessDecryption = strings.Replace(pair.VlessDecryption, base64.RawURLEncoding.EncodeToString(priv), strings.Split(prev, ".")[3], 1)
					if pair.Valid() {
						t.Fatal("first key mismatch")
					}
				}
			}
			for _, param := range []string{"other.600s", "random.600s", "native.2-1s", "native.+1s", "native.1--2s", "native.s", "native.1-2-3s", "native.0rtt"} {
				bad := edit
				bad.VlessDecryption = strings.Replace(edit.VlessDecryption, "native.600s", param, 1)
				if bad.Valid() {
					t.Fatal(param)
				}
			}
			bad := edit
			bad.VlessEncryption += "." + base64.RawURLEncoding.EncodeToString(pub)
			if bad.Valid() {
				t.Fatal("mismatched key count")
			}
			if prev != "" {
				edit.VlessDecryption = prev
				if edit.Valid() {
					t.Fatal("mixed pair accepted", n)
				}
			}
			prev = edit.VlessDecryption
			edit.VlessDecryption = "mlkem768x25519plus.native.600s." + base64.RawURLEncoding.EncodeToString(priv[1:])
			if edit.Valid() {
				t.Fatal("short key accepted", n)
			}
		}
	}
}
func TestInboundV2Validation(t *testing.T) {
	legacy := InboundEdit{Endpoint: Endpoint{Host: "demo.invalid", Port: 443, Protocol: "vless"}}
	if !legacy.Valid() || legacy.RequiresV2() {
		t.Fatal("v1 TCP")
	}
	legacy.Transport, legacy.XPath, legacy.XMode, legacy.ClientFlow = "xhttp", "/demo", "auto", "none"
	if !legacy.Valid() || legacy.RequiresV2() {
		t.Fatal("v1 xhttp")
	}
	key := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	for _, e := range []Endpoint{
		{SNI: "a..b"}, {SNI: "a.-b"}, {SNI: "a.b-"}, {SNI: strings.Repeat("x", 64) + ".org"},
		{Transport: "ws", XPath: "/", PublicKey: key, SNI: "a"},
		{Protocol: "trojan", Transport: "httpupgrade", XPath: "/", PublicKey: key, SNI: "a"},
		{Protocol: "trojan", Transport: "xhttp", XPath: "/", XMode: "auto"},
		{Protocol: "vmess", Transport: "xhttp", XPath: "/", XMode: "auto"},
		{Protocol: "socks"}, {Transport: "hysteria", SNI: "demo.invalid"},
		{Transport: "grpc", GrpcServiceName: "bad name"}, {Transport: "grpc", GrpcAuthority: "a..b"},
		{Transport: "grpc", GrpcServiceName: strings.Repeat("x", 257)}, {GrpcMultiMode: true},
		{Transport: "ws", XPath: "/x#y"}, {Transport: "ws", XPath: "/x", XMode: "auto"},
		{Transport: "httpupgrade", XPath: "x"}, {Transport: "httpupgrade", XPath: "/x\t"},
		{Protocol: "vmess", SNI: "demo.invalid", PublicKey: key},
		{Protocol: "trojan", SNI: "demo.invalid", ClientFlow: "xtls-rprx-vision"},
		{Protocol: "vless", Transport: "ws", XPath: "/x", SNI: "demo.invalid", ClientFlow: "xtls-rprx-vision"},
		{TLSInsecure: true}, {SNI: "a", PublicKey: key, TLSInsecure: true},
		{SNI: "a", TLSCertMode: "files", TLSKeyFile: "/a", TLSCertFile: "/b/../c"},
		{SNI: "a", TLSCertMode: "files", TLSKeyFile: "key", TLSCertFile: "/cert"},
		{TLSKeyFile: "/key"}, {SNI: "a", TLSCertMode: "unknown"},
		{Protocol: "shadowsocks", SSMethod: "2022-blake3-chacha20-poly1305"},
		{Protocol: "shadowsocks", SSMethod: "2022-blake3-aes-128-gcm", SSServerKey: base64.StdEncoding.EncodeToString(make([]byte, 32))},
		{Protocol: "shadowsocks", SSMethod: "aes-128-gcm", SSServerKey: "x"},
		{Protocol: "shadowsocks", SSMethod: "aes-256-gcm", SNI: "a"},
		{Protocol: "hysteria", Transport: "hysteria"}, {Protocol: "hysteria", SNI: "a", Transport: "hysteria", HyDownMbps: 10001},
		{Protocol: "hysteria", SNI: "a", Transport: "hysteria", HyUpMbps: -1},
		{Protocol: "hysteria", SNI: "a", Transport: "hysteria", HyMasqURL: "ftp://a"},
		{Protocol: "hysteria", SNI: "a", Transport: "hysteria", HyMasqURL: "https://a:65536"},
		{Protocol: "hysteria", SNI: "a", Transport: "hysteria", HyObfsPassword: "x\n"},
		{HyObfsPassword: "x"}, {SSMethod: "aes-128-gcm"},
		{VlessEncryption: "mlkem768x25519plus.native.600s.secret"},
		{VlessEncryption: "mlkem768x25519plus.native.0rtt.bad key"},
		{Protocol: "trojan", VlessEncryption: "mlkem768x25519plus.native.0rtt." + key},
	} {
		e.Host, e.Port = "demo.invalid", 443
		if e.Valid() {
			t.Errorf("accepted %+v", e)
		}
	}
}
