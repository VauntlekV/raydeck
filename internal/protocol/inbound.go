package protocol

import (
	"crypto/ecdh"
	"crypto/mlkem"
	"encoding/base64"
	"encoding/hex"
	"net"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const InboundV2Publisher = "inbound-v2"
const InboundPublisher = "inbound-v1"
const InboundRemover = "inbound-remove-v1"

type InboundEdit struct {
	Endpoint
	Tag             string `json:"tag"`
	VlessDecryption string `json:"vlessDecryption,omitempty"`
	PrivateKey      string `json:"privateKey,omitempty"`
	Listen          string `json:"listen,omitempty"`
	ServerPort      int    `json:"serverPort,omitempty"`
}

func (e InboundEdit) Valid() bool {
	if !e.Endpoint.Valid() || (e.Listen != "" && net.ParseIP(e.Listen) == nil) || e.ServerPort < 0 || e.ServerPort > 65535 {
		return false
	}
	if e.VlessDecryption != "" && (!e.Encrypted() || !validEncryption(e.VlessDecryption, true) || !e.validNativePair()) {
		return false
	}
	if e.PrivateKey == "" {
		return true
	}
	raw, err := base64.RawURLEncoding.DecodeString(e.PrivateKey)
	if err != nil {
		return false
	}
	key, err := ecdh.X25519().NewPrivateKey(raw)
	return err == nil && base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()) == e.PublicKey
}

func (e InboundEdit) validNativePair() bool {
	enc, dec := strings.Split(e.VlessEncryption, "."), strings.Split(e.VlessDecryption, ".")
	if len(enc) != len(dec) || enc[1] != dec[1] {
		return false
	}
	for i := 3; i < len(enc); i++ {
		if !matchesKey(enc[i], dec[i]) {
			return false
		}
	}
	return true
}

func matchesKey(enc, dec string) bool {
	secret, err := base64.RawURLEncoding.Strict().DecodeString(dec)
	if err != nil {
		return false
	}
	var pub []byte
	switch len(secret) {
	case 32:
		key, err := ecdh.X25519().NewPrivateKey(secret)
		if err != nil {
			return false
		}
		pub = key.PublicKey().Bytes()
	case 64:
		key, err := mlkem.NewDecapsulationKey768(secret)
		if err != nil {
			return false
		}
		pub = key.EncapsulationKey().Bytes()
	default:
		return false
	}
	return enc == base64.RawURLEncoding.EncodeToString(pub)
}

type Endpoint struct {
	Protocol        string `json:"protocol,omitempty"`
	VlessEncryption string `json:"vlessEncryption,omitempty"`
	TLSCertMode     string `json:"tlsCertMode,omitempty"`
	TLSCertFile     string `json:"tlsCertFile,omitempty"`
	TLSKeyFile      string `json:"tlsKeyFile,omitempty"`
	TLSInsecure     bool   `json:"tlsInsecure,omitempty"`
	GrpcServiceName string `json:"grpcServiceName,omitempty"`
	GrpcAuthority   string `json:"grpcAuthority,omitempty"`
	GrpcMultiMode   bool   `json:"grpcMultiMode,omitempty"`
	SSMethod        string `json:"ssMethod,omitempty"`
	SSServerKey     string `json:"ssServerKey,omitempty"`
	HyObfsPassword  string `json:"hyObfsPassword,omitempty"`
	HyUpMbps        int    `json:"hyUpMbps,omitempty"`
	HyDownMbps      int    `json:"hyDownMbps,omitempty"`
	HyMasqURL       string `json:"hyMasqUrl,omitempty"`
	Transport       string `json:"transport"`
	ClientFlow      string `json:"clientFlow"`
	XPath           string `json:"xPath"`
	XHost           string `json:"xHost"`
	XMode           string `json:"xMode"`
	Host            string `json:"host"`
	Port            int    `json:"port"`
	SNI             string `json:"sni"`
	PublicKey       string `json:"publicKey"`
	ShortID         string `json:"shortId"`
}

func (e InboundEdit) RequiresV2() bool {
	return e.Protocol != "" && e.Protocol != "vless" ||
		e.Transport != "" && e.Transport != "tcp" && e.Transport != "xhttp" ||
		e.VlessDecryption != "" || e.VlessEncryption != "" ||
		e.TLSCertMode != "" || e.TLSCertFile != "" || e.TLSKeyFile != "" || e.TLSInsecure ||
		e.GrpcServiceName != "" || e.GrpcAuthority != "" || e.GrpcMultiMode ||
		e.SSMethod != "" || e.SSServerKey != "" || e.HyObfsPassword != "" ||
		e.HyUpMbps != 0 || e.HyDownMbps != 0 || e.HyMasqURL != ""
}
func (e Endpoint) Encrypted() bool { return e.VlessEncryption != "" && e.VlessEncryption != "none" }
func token(s string, max int) bool {
	return len(s) <= max && strings.IndexFunc(s, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) < 0
}
func validEncryption(s string, server bool) bool {
	if !token(s, 4096) {
		return false
	}
	parts := strings.Split(s, ".")
	if len(parts) < 4 || parts[0] != "mlkem768x25519plus" || !slices.Contains([]string{"native", "xorpub", "random"}, parts[1]) {
		return false
	}
	if server {
		seconds, ok := strings.CutSuffix(parts[2], "s")
		if !ok {
			return false
		}
		first, last, ranged := strings.Cut(seconds, "-")
		a, err := strconv.ParseUint(first, 10, 64)
		if err != nil {
			return false
		}
		if ranged {
			b, err := strconv.ParseUint(last, 10, 64)
			if err != nil || a > b {
				return false
			}
		}
	} else if parts[2] != "0rtt" && parts[2] != "1rtt" {
		return false
	}
	for _, part := range parts[3:] {
		key, err := base64.RawURLEncoding.Strict().DecodeString(part)
		if err != nil || len(key) != 32 && !(server && len(key) == 64 || !server && len(key) == 1184) {
			return false
		}
	}
	return true
}
func certPath(s string) bool {
	return strings.HasPrefix(s, "/") && !slices.Contains(strings.Split(s, "/"), "..") && !strings.ContainsAny(s, "\x00\r\n")
}
func domain(s string) bool {
	if !hostname.MatchString(s) {
		return false
	}
	for _, l := range strings.Split(s, ".") {
		if len(l) == 0 || len(l) > 63 || l[0] == '-' || l[len(l)-1] == '-' {
			return false
		}
	}
	return true
}

var hostname = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$`)

func (e Endpoint) Valid() bool {
	if !domain(e.Host) && net.ParseIP(e.Host) == nil || e.Port < 1 || e.Port > 65535 || e.SNI != "" && !domain(e.SNI) {
		return false
	}
	proto := e.Protocol
	if proto == "" {
		proto = "vless"
	}
	tcp := e.Transport == "" || e.Transport == "tcp"
	if e.PublicKey != "" && !tcp && e.Transport != "xhttp" && e.Transport != "grpc" || e.Transport == "xhttp" && proto != "vless" {
		return false
	}
	if e.ClientFlow != "" && e.ClientFlow != "none" && !(proto == "vless" && tcp && e.SNI != "" && e.ClientFlow == "xtls-rprx-vision") {
		return false
	}
	if e.Encrypted() && (proto != "vless" || !validEncryption(e.VlessEncryption, false)) {
		return false
	}
	if (e.SNI == "" || e.PublicKey != "") && (e.TLSCertMode != "" || e.TLSInsecure) {
		return false
	}
	switch e.TLSCertMode {
	case "", "self_signed":
		if e.TLSCertFile != "" || e.TLSKeyFile != "" {
			return false
		}
	case "files":
		if !certPath(e.TLSCertFile) || !certPath(e.TLSKeyFile) {
			return false
		}
	default:
		return false
	}
	if proto != "shadowsocks" && (e.SSMethod != "" || e.SSServerKey != "") {
		return false
	}
	if proto != "hysteria" && (e.HyObfsPassword != "" || e.HyUpMbps != 0 || e.HyDownMbps != 0 || e.HyMasqURL != "") {
		return false
	}
	switch proto {
	case "shadowsocks":
		if !tcp || e.SNI != "" {
			return false
		}
		switch e.SSMethod {
		case "2022-blake3-aes-128-gcm", "2022-blake3-aes-256-gcm":
			size := 32
			if e.SSMethod == "2022-blake3-aes-128-gcm" {
				size = 16
			}
			k, err := base64.StdEncoding.Strict().DecodeString(e.SSServerKey)
			if err != nil || len(k) != size || strings.ContainsAny(e.SSServerKey, "\r\n") {
				return false
			}
		case "aes-128-gcm", "aes-256-gcm", "chacha20-ietf-poly1305", "xchacha20-ietf-poly1305":
			if e.SSServerKey != "" {
				return false
			}
		default:
			return false
		}
	case "hysteria":
		if e.SNI == "" || e.PublicKey != "" || e.Transport != "hysteria" || e.HyUpMbps < 0 || e.HyDownMbps < 0 || e.HyUpMbps > 10000 || e.HyDownMbps > 10000 || utf8.RuneCountInString(e.HyObfsPassword) > 256 || strings.IndexFunc(e.HyObfsPassword, unicode.IsControl) >= 0 {
			return false
		}
		if e.HyMasqURL != "" {
			u, err := url.Parse(e.HyMasqURL)
			if err != nil || u.Hostname() == "" || strings.HasSuffix(u.Host, ":") || !(strings.HasPrefix(e.HyMasqURL, "http://") || strings.HasPrefix(e.HyMasqURL, "https://")) || !token(e.HyMasqURL, 512) {
				return false
			}
			if port := u.Port(); port != "" {
				if _, err := strconv.ParseUint(port, 10, 16); err != nil {
					return false
				}
			}
		}
	case "vmess":
		if e.PublicKey != "" {
			return false
		}
	case "vless", "trojan":
	default:
		return false
	}
	if e.Transport != "grpc" && (e.GrpcAuthority != "" || e.GrpcServiceName != "" || e.GrpcMultiMode) {
		return false
	}
	if e.Transport != "xhttp" && e.XMode != "" {
		return false
	}
	switch e.Transport {
	case "xhttp", "ws", "httpupgrade":
		if !strings.HasPrefix(e.XPath, "/") || !token(e.XPath, 2048) || strings.Contains(e.XPath, "#") || e.XHost != "" && !domain(e.XHost) {
			return false
		}
		if e.Transport == "xhttp" && !slices.Contains([]string{"auto", "packet-up", "stream-up", "stream-one"}, e.XMode) {
			return false
		}
	case "", "tcp", "grpc", "hysteria":
		if e.XPath != "" || e.XHost != "" || (e.Transport == "hysteria" && proto != "hysteria") || !token(e.GrpcServiceName, 256) || e.GrpcAuthority != "" && !domain(e.GrpcAuthority) {
			return false
		}
	default:
		return false
	}
	if e.PublicKey == "" {
		return e.ShortID == ""
	}
	k, err := base64.RawURLEncoding.DecodeString(e.PublicKey)
	_, bad := hex.DecodeString(e.ShortID)
	return e.SNI != "" && err == nil && len(k) == 32 && bad == nil && len(e.ShortID) <= 16
}
