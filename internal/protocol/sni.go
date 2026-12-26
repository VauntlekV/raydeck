package protocol

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

const SNIProbeCap = "sni-probe-v1"
const SNIProbePath = "/v1/sni-candidates"

type SNICandidate struct {
	Domain    string `json:"domain"`
	Group     string `json:"group"`
	LatencyMs int    `json:"latencyMs"`
}
type SNIProbeResult struct {
	RequestedAt int64 `json:"requestedAt"`
	SNIProbeReport
}

type SNIProbeReport struct {
	ProbedAt   int64          `json:"probedAt"`
	Region     string         `json:"region"`
	Tested     int            `json:"tested"`
	Candidates []SNICandidate `json:"candidates"`
	Error      string         `json:"error"`
}

func validDomain(host string) bool {
	if len(host) > 253 || !strings.Contains(host, ".") {
		return false
	}
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}
		for _, c := range label {
			if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-') {
				return false
			}
		}
	}

	tld := host[strings.LastIndexByte(host, '.')+1:]
	return strings.TrimLeft(tld, "0123456789") != ""
}

func (r SNIProbeReport) Valid() bool {
	if r.ProbedAt <= 0 || r.Tested < 0 || r.Tested > 128 || r.Candidates == nil || len(r.Candidates) > r.Tested || len(r.Candidates) > 64 || utf8.RuneCountInString(r.Error) > 256 || strings.IndexFunc(r.Error, unicode.IsControl) >= 0 {
		return false
	}
	switch r.Region {
	case "", "us-west", "jp", "hk", "sg":
	default:
		return false
	}
	seen := map[string]bool{}
	for _, c := range r.Candidates {
		if !validDomain(c.Domain) || c.Group != "speed" && c.Group != "near" || c.LatencyMs < 0 || c.LatencyMs > 60000 {
			return false
		}
		key := strings.ToLower(c.Domain)
		if seen[key] {
			return false
		}
		seen[key] = true
	}
	return true
}
