package protocol

import (
	"slices"
	"strings"
	"testing"
)

func TestWhitelistIdentity(t *testing.T) {
	ips, ok := NormalizeWhitelistIPs([]string{"10.1.2.3/32", "2600::1/128", "10.1.2.3"})
	if !ok || !slices.Equal(ips, []string{"10.1.2.3", "2600::1"}) {
		t.Fatal(ips)
	}
	for _, bad := range []string{"169.254.1.1", "fe80::1", "0.1.1.1", "240.1.1.1", "255.255.255.255", "::ffff:1.1.1.1"} {
		if _, ok := NormalizeWhitelistEntry(bad); ok {
			t.Fatal(bad)
		}
	}
	p := FirewallWhitelistPort{Port: 443, Protocol: "tcp", ListenIP: "2600::1", Sources: []string{"2600::2/128"}}
	report := FirewallStatusReport{State: "active", ReportedAt: 1, WhitelistedPorts: []FirewallWhitelistPort{p, p}}
	report.WhitelistedPorts[1].ListenIP = "2600:0::1"
	if report.Valid() {
		t.Fatal("duplicate listener")
	}
	report.WhitelistedPorts[1].ListenIP = "1.1.1.1"
	if report.Valid() {
		t.Fatal("wrong address family")
	}
	report.WhitelistedPorts[1].Sources = []string{"10.0.1.1/16"}
	if !report.Valid() {
		t.Fatal("distinct listeners")
	}
}

func TestExitAddresses(t *testing.T) {
	ips, ok := NormalizePublicIPs([]string{"2600:0::1", "8.8.8.10", "8.8.8.2", "2600::1", "2001:db8::1", "192.0.2.1"})
	if !ok || !slices.Equal(ips, []string{"8.8.8.2", "8.8.8.10", "192.0.2.1", "2001:db8::1", "2600::1"}) {
		t.Fatal(ips)
	}
	for _, bad := range []string{"10.0.0.1", "100.127.0.1", "169.254.1.1", "0.1.2.3", "240.0.0.1", "::ffff:8.8.8.8", "fc00::1", "2600::1%eth0", "127.0.0.1", "::", "ff02::1"} {
		if _, ok := NormalizePublicIPs([]string{bad}); ok {
			t.Fatal(bad)
		}
	}
	if _, ok := NormalizePublicIPs(make([]string, 65)); ok {
		t.Fatal("too many")
	}
	v, ok := NormalizeWhitelistIPs([]string{"2600::1/64", "10.1.2.3/16", "10.1.0.0/16", "10.0.0.1"})
	if !ok || !slices.Equal(v, []string{"10.0.0.1", "10.1.0.0/16", "2600::/64"}) {
		t.Fatal(v)
	}
	report := FirewallStatusReport{State: "active", ReportedAt: 1, WhitelistedPorts: []FirewallWhitelistPort{{Port: 1, Protocol: "udp", Sources: v}}}
	if !report.Valid() {
		t.Fatal("invalid report")
	}
	for _, bad := range []string{"0.0.0.0/0", "::/0", "1.2.3.4/0", "::1", "127.0.0.1/8", "224.1.1.1", "fe80::1%eth0", "bad"} {
		report.WhitelistedPorts[0].Sources = []string{bad}
		if report.Valid() {
			t.Fatal(bad)
		}
	}
	if _, ok := NormalizeWhitelistIPs(strings.Fields(strings.Repeat("1.1.1.1 ", 513))); ok {
		t.Fatal("too many sources")
	}
}
