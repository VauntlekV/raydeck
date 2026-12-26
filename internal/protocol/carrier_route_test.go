package protocol

import "testing"

func TestCarrierTraceTargetWhitespace(t *testing.T) {
	got, ok := NormalizeCarrierTraceTargets(CarrierTraceTargets{
		CT4: " gd-ct-v4.ip.zstaticcdn.com:80 ",
		CU4: " 8.8.8.8:80 ",
	})
	if !ok || got.CT4 != "gd-ct-v4.ip.zstaticcdn.com:80" || got.CU4 != "8.8.8.8:80" {
		t.Fatal(got)
	}
}

func TestCarrierTraceTargets(t *testing.T) {
	for _, addr := range []string{"10.0.0.1", "172.16.0.1", "192.168.0.1", "127.1.2.3", "169.254.0.1", "224.0.0.1", "0.0.0.0", "255.255.255.255", "100.64.0.0", "100.127.255.255", "::ffff:8.8.8.8", "2606:4700::1", "localhost", "a.local", "a.lan", "a.internal", "a.arpa", "a.invalid", "a.localhost", "a.123", "-a.org", "x-.org", "a..org", "a.org..", "x y.org", "a_b.org", "[example.org]:80", "[8.8.8.8]:80", "example.org:0", "a.org:01", "a.org:+1", "a.org:65536", "10.0.0.1:80", "a.org: 80"} {
		if _, ok := NormalizeCarrierTraceTargets(CarrierTraceTargets{CU4: addr}); ok {
			t.Error(addr)
		}
	}
	for _, addr := range []string{"8.8.8.8", "::ffff:8.8.8.8", "::", "::1", "fe80::1", "fd00::1", "ff02::1", "1fff::", "4000::1", "2001::1%eth0", "[2001::1%eth0]:80", "[::ffff:8.8.8.8]:80", "[2001::1]"} {
		if _, ok := NormalizeCarrierTraceTargets(CarrierTraceTargets{CM6: addr}); ok {
			t.Error(addr)
		}
	}
	got, ok := NormalizeCarrierTraceTargets(CarrierTraceTargets{CT4: "A.Example.org.", CU4: "8.8.8.8:1", CT6: "[2606:4700:0000::A]:65535", CU6: "B.Example.org.:80"})
	if !ok || got.CT4 != "a.example.org" || got.CU4 != "8.8.8.8:1" || got.CT6 != "[2606:4700::a]:65535" || got.CU6 != "b.example.org:80" {
		t.Fatal(got)
	}
	v, ok := NormalizeCarrierTraceTargets(CarrierTraceTargets{CT4: " 100.63.255.255 ", CU4: "100.128.0.0", CM4: " ", CT6: " 2606:4700:0000::A ", CU6: "2000::1", CM6: "3fff::1"})
	if !ok || v.CT4 != "100.63.255.255" || v.CT6 != "2606:4700::a" || v.CM4 != "" {
		t.Fatal(v)
	}
	if got := ResolveCarrierTraceTargets(v); got.IsDefault() || got.CM4 != "gd-cm-v4.ip.zstaticcdn.com:80" || got.CU6 != "2000::1" {
		t.Fatal(got)
	}
	if !ResolveCarrierTraceTargets(CarrierTraceTargets{}).IsDefault() {
		t.Fatal("missing defaults")
	}
}
