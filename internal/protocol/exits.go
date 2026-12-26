package protocol

import (
	"cmp"
	"net/netip"
	"slices"
	"strings"
)

const ExitPublisher = "exit-v1"

type ManagedExitSpec struct {
	ID           string `json:"id"`
	Tag          string `json:"tag"`
	Protocol     string `json:"protocol"`
	ListenIP     string `json:"listenIp,omitempty"`
	ListenPort   int    `json:"listenPort"`
	Credential   string `json:"credential"`
	IPStrategy   string `json:"ipStrategy"`
	OutboundIPv4 string `json:"outboundIpv4,omitempty"`
	OutboundIPv6 string `json:"outboundIpv6,omitempty"`
}
type ExitSync struct {
	Hash  string            `json:"hash"`
	Exits []ManagedExitSpec `json:"exits"`
}

func UnicastIP(raw string) (netip.Addr, bool) {
	ip, err := netip.ParseAddr(raw)
	return ip, err == nil && ip.Zone() == "" && !ip.Is4In6() && ip.IsGlobalUnicast() && (!ip.Is4() || ip.As4()[0] != 0 && ip.As4()[0] < 240)
}

func NormalizeWhitelistEntry(raw string) (string, bool) {
	if ip, ok := UnicastIP(raw); ok {
		return ip.String(), true
	}
	p, err := netip.ParsePrefix(raw)
	if err != nil || p.Bits() <= 0 {
		return "", false
	}
	if _, ok := UnicastIP(p.Addr().String()); !ok {
		return "", false
	}
	if _, ok := UnicastIP(p.Masked().Addr().String()); !ok {
		return "", false
	}
	if p.IsSingleIP() {
		return p.Addr().String(), true
	}
	return p.Masked().String(), true
}

const MaxWhitelistSources = 512

func NormalizeWhitelistIPs(raw []string) ([]string, bool) {
	if len(raw) > MaxWhitelistSources {
		return nil, false
	}
	return AggregateWhitelistIPs(raw)
}

// AggregateWhitelistIPs keeps the first distinct entries (manual sources first), then sorts.
func AggregateWhitelistIPs(raw []string) ([]string, bool) {
	out := make([]string, 0, min(len(raw), MaxWhitelistSources))
	seen := make(map[string]bool)
	for _, s := range raw {
		v, ok := NormalizeWhitelistEntry(s)
		if !ok {
			return nil, false
		}
		if len(out) < MaxWhitelistSources && !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	slices.SortFunc(out, func(a, b string) int {
		x, _, _ := strings.Cut(a, "/")
		y, _, _ := strings.Cut(b, "/")
		return cmp.Or(netip.MustParseAddr(x).Compare(netip.MustParseAddr(y)), cmp.Compare(a, b))
	})
	return out, true
}

func NormalizePublicIPs(raw []string) ([]string, bool) {
	if len(raw) > 64 {
		return nil, false
	}
	for _, s := range raw {
		ip, ok := UnicastIP(s)
		if !ok || ip.IsPrivate() || carrierCGNAT.Contains(ip) || ip.Is6() && !carrierIPv6.Contains(ip) {
			return nil, false
		}
	}
	return NormalizeWhitelistIPs(raw)
}
