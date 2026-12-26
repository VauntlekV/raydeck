package protocol

import (
	"cmp"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	Major          = 1
	Minor          = 4
	LongPoll       = 50 * time.Second
	ManagedTimeout = LongPoll + 20*time.Second
	Interval       = 3 * time.Second
	Timeout        = 4 * Interval
	Path           = "/v1/hello"
)

type Hello struct {
	PublicIPs     []string `json:"publicIps,omitempty"`
	LocalIPs      []string `json:"localIps,omitempty"`
	AgentVersion  string   `json:"agentVersion,omitempty"`
	Region        string   `json:"region,omitempty"`
	Major         int      `json:"major"`
	Minor         int      `json:"minor"`
	Capabilities  []string `json:"capabilities"`
	ConfigVersion int      `json:"configVersion"`
}

func Local() Hello { return Hello{Major: Major, Minor: Minor, Capabilities: []string{"heartbeat"}} }

func NormalizeRegion(raw string) (string, bool) {
	region := strings.TrimSpace(raw)
	return region, strings.IndexFunc(raw, unicode.IsControl) < 0 && utf8.RuneCountInString(region) <= 64
}

func NormalizeAgentVersion(raw string) (string, bool) {
	return NormalizeRegion(raw)
}

var releaseTag = regexp.MustCompile(`^v[0-9]+\.[0-9]+\.[0-9]+$`)

func IsReleaseTag(v string) bool { return releaseTag.MatchString(v) }

func CompareSemver(a, b string) (int, bool) {
	if !IsReleaseTag(a) || !IsReleaseTag(b) {
		return 0, false
	}
	// Compare decimal strings without overflowing fixed-width integers.
	left, right := strings.Split(a[1:], "."), strings.Split(b[1:], ".")
	for i := range left {
		x, y := strings.TrimLeft(left[i], "0"), strings.TrimLeft(right[i], "0")
		if c := cmp.Compare(len(x), len(y)); c != 0 {
			return c, true
		}
		if c := strings.Compare(x, y); c != 0 {
			return c, true
		}
	}
	return 0, true
}

func TLS(dir, role string) (*tls.Config, error) {
	base := filepath.Join(dir, role)
	pair, err := tls.LoadX509KeyPair(base+".crt", base+".key")
	if err != nil {
		return nil, err
	}
	pem, err := os.ReadFile(filepath.Join(dir, "ca.crt"))
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pem) {
		return nil, errors.New("invalid CA")
	}
	cfg := &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{pair}, RootCAs: pool}
	if role == "controller" {
		cfg.ClientAuth = tls.RequireAndVerifyClientCert
		cfg.ClientCAs = pool
	}
	return cfg, nil
}
