package protocol

import (
	"crypto/ecdh"
	"encoding/base64"
	"encoding/hex"
	"net"
	"regexp"
	"strings"
)

const InboundPublisher = "inbound-v1"
const InboundRemover = "inbound-remove-v1"

type InboundEdit struct {
	Endpoint
	Tag        string `json:"tag"`
	PrivateKey string `json:"privateKey,omitempty"`
	Listen     string `json:"listen,omitempty"`
	ServerPort int    `json:"serverPort,omitempty"`
}

func (e InboundEdit) Valid() bool {
	if !e.Endpoint.Valid() || (e.Listen != "" && net.ParseIP(e.Listen) == nil) || e.ServerPort < 0 || e.ServerPort > 65535 {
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

type Endpoint struct {
	Transport  string `json:"transport"`
	ClientFlow string `json:"clientFlow"`
	XPath      string `json:"xPath"`
	XHost      string `json:"xHost"`
	XMode      string `json:"xMode"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	SNI        string `json:"sni"`
	PublicKey  string `json:"publicKey"`
	ShortID    string `json:"shortId"`
}

var hostname = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$`)

func (e Endpoint) Valid() bool {
	if !hostname.MatchString(e.Host) && net.ParseIP(e.Host) == nil || e.Port < 1 || e.Port > 65535 || e.SNI != "" && !hostname.MatchString(e.SNI) {
		return false
	}
	switch e.Transport {
	case "", "tcp":
		if e.XPath != "" || e.XHost != "" || e.XMode != "" || (e.ClientFlow != "" && e.ClientFlow != "none" && (e.ClientFlow != "xtls-rprx-vision" || e.SNI == "")) {
			return false
		}
	case "xhttp":
		if e.ClientFlow != "none" || !strings.HasPrefix(e.XPath, "/") || len(e.XPath) > 2048 || strings.ContainsAny(e.XPath, "\r\n\x00 #") || e.XHost != "" && !hostname.MatchString(e.XHost) {
			return false
		}
		switch e.XMode {
		case "auto", "packet-up", "stream-up", "stream-one":
		default:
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
