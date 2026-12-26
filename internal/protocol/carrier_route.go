package protocol

import (
	"cmp"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const Telemetry = "telemetry-v1"
const CarrierRoutesPath = "/v1/carrier-routes"

type CarrierTraceTargets struct {
	CT4 string `json:"ct4,omitempty"`
	CU4 string `json:"cu4,omitempty"`
	CM4 string `json:"cm4,omitempty"`
	CT6 string `json:"ct6,omitempty"`
	CU6 string `json:"cu6,omitempty"`
	CM6 string `json:"cm6,omitempty"`
}

func DefaultCarrierTraceTargets() CarrierTraceTargets {
	return CarrierTraceTargets{
		CT4: "gd-ct-v4.ip.zstaticcdn.com:80",
		CU4: "gd-cu-v4.ip.zstaticcdn.com:80",
		CM4: "gd-cm-v4.ip.zstaticcdn.com:80",
		CT6: "gd-ct-v6.ip.zstaticcdn.com:80",
		CU6: "gd-cu-v6.ip.zstaticcdn.com:80",
		CM6: "gd-cm-v6.ip.zstaticcdn.com:80",
	}
}

var carrierCGNAT = netip.MustParsePrefix("100.64.0.0/10")
var carrierIPv6 = netip.MustParsePrefix("2000::/3")

func NormalizeCarrierTraceTargets(in CarrierTraceTargets) (CarrierTraceTargets, bool) {
	for i, field := range []*string{&in.CT4, &in.CU4, &in.CM4, &in.CT6, &in.CU6, &in.CM6} {
		if strings.TrimSpace(*field) == "" {
			*field = ""
			continue
		}
		var ok bool
		*field, ok = normalizeTraceTarget(*field, i < 3)
		if !ok {
			return CarrierTraceTargets{}, false
		}
	}
	return in, true
}

func normalizeTraceTarget(raw string, v4 bool) (string, bool) {
	raw = strings.TrimSpace(raw)
	host, port := raw, ""
	addr, err := netip.ParseAddr(raw)
	if err != nil && strings.Contains(raw, ":") {
		host, port, err = net.SplitHostPort(raw)
		if err != nil {
			return "", false
		}
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 || port[0] == '0' {
			return "", false
		}
		addr, _ = netip.ParseAddr(host)
		if strings.HasPrefix(raw, "[") && !addr.Is6() {
			return "", false
		}
	}
	if addr.IsValid() {
		if addr.Zone() != "" || addr.Is4() != v4 || !addr.IsGlobalUnicast() || addr.IsPrivate() ||
			carrierCGNAT.Contains(addr) || !v4 && !carrierIPv6.Contains(addr) {
			return "", false
		}
		host = addr.String()
	} else {
		host = strings.TrimSuffix(host, ".")
		if !validDomain(host) {
			return "", false
		}
		host = strings.ToLower(host)
		tld := host[strings.LastIndexByte(host, '.')+1:]
		switch tld {
		case "localhost", "local", "lan", "internal", "arpa", "invalid":
			return "", false
		}
	}
	if port != "" {
		return net.JoinHostPort(host, port), true
	}
	return host, true
}

func ResolveCarrierTraceTargets(override CarrierTraceTargets) CarrierTraceTargets {
	d := DefaultCarrierTraceTargets()
	return CarrierTraceTargets{
		CT4: cmp.Or(override.CT4, d.CT4), CU4: cmp.Or(override.CU4, d.CU4), CM4: cmp.Or(override.CM4, d.CM4),
		CT6: cmp.Or(override.CT6, d.CT6), CU6: cmp.Or(override.CU6, d.CU6), CM6: cmp.Or(override.CM6, d.CM6),
	}
}

func (t CarrierTraceTargets) IsDefault() bool { return t == DefaultCarrierTraceTargets() }

type CarrierRouteEntry struct {
	Slot     string `json:"slot"`
	Line     string `json:"line"`
	Tier     string `json:"tier"`
	ASN      string `json:"asn,omitempty"`
	Detail   string `json:"detail,omitempty"`
	ProbedAt int64  `json:"probedAt"`
}

type CarrierRouteReport struct {
	ProbedAt int64               `json:"probedAt"`
	Routes   []CarrierRouteEntry `json:"routes"`
}

func (r CarrierRouteReport) Valid() bool {
	if r.ProbedAt <= 0 || r.Routes == nil || len(r.Routes) > 6 {
		return false
	}
	clean := func(s string, limit int) bool {
		return utf8.RuneCountInString(s) <= limit && strings.IndexFunc(s, unicode.IsControl) < 0
	}
	seen := map[string]bool{}
	for _, p := range r.Routes {
		switch p.Slot {
		case "ct4", "cu4", "cm4", "ct6", "cu6", "cm6":
		default:
			return false
		}
		switch p.Tier {
		case "premium", "optimized", "standard", "detour", "unknown":
		default:
			return false
		}
		if seen[p.Slot] || p.ProbedAt <= 0 || strings.TrimSpace(p.Line) == "" || !clean(p.Line, 32) || !clean(p.ASN, 16) || !clean(p.Detail, 128) {
			return false
		}
		seen[p.Slot] = true
	}
	return true
}
