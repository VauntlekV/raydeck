package subscriptions

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/url"
	"raydeck/internal/protocol"
	"strconv"
	"strings"
)

type Endpoint = protocol.Endpoint

type Client struct {
	Endpoint
	Name, UUID, Flow string
}

func (c Client) Link() string {
	link, _ := c.render()
	return link
}

func Render(list []Client, mihomo bool) []byte {
	return render(list, mihomo, "")
}

func RenderBase64(list []Client) []byte {
	return base64.StdEncoding.AppendEncode(nil, Render(list, false))
}

func RenderTemplate(list []Client, template string) []byte {
	return render(list, true, template)
}

func render(list []Client, mihomo bool, template string) []byte {
	links := []string{}
	proxies := []map[string]any{}
	for _, c := range list {
		link, p := c.render()
		links = append(links, link)
		proxies = append(proxies, p)
	}
	if template != "" {
		return applyTemplate(template, list, proxies)
	}
	if mihomo {
		data, _ := json.Marshal(map[string]any{"proxies": proxies})
		return data
	}
	return []byte(strings.Join(links, "\n"))
}

func (c Client) ssPassword() string {
	if !strings.HasPrefix(c.SSMethod, "2022-") {
		return c.UUID
	}
	digest := sha256.Sum256([]byte("raydeck-ss2022:" + c.UUID))
	n := 32
	if c.SSMethod == "2022-blake3-aes-128-gcm" {
		n = 16
	}
	return c.SSServerKey + ":" + base64.StdEncoding.EncodeToString(digest[:n])
}

func (c Client) render() (string, map[string]any) {
	if c.Protocol == "" {
		c.Protocol = "vless"
	}
	if c.Transport == "" {
		c.Transport = "tcp"
	}
	p := map[string]any{"name": c.Name, "type": c.Protocol, "server": c.Host, "port": c.Port, "udp": true}
	u := url.URL{Scheme: c.Protocol, Host: net.JoinHostPort(c.Host, strconv.Itoa(c.Port)), User: url.User(c.UUID), Fragment: c.Name}
	q := url.Values{}
	switch c.Protocol {
	case "shadowsocks":
		pwd := c.ssPassword()
		p["type"], p["cipher"], p["password"] = "ss", c.SSMethod, pwd
		u.Scheme = "ss"
		if strings.HasPrefix(c.SSMethod, "2022-") {
			// Go leaves '+' and '=' literal in userinfo. Escape them for SIP002 clients.
			user := url.UserPassword(c.SSMethod, pwd).String()
			user = strings.NewReplacer("+", "%2B", "=", "%3D").Replace(user)
			u.User = nil
			return strings.Replace(u.String(), "ss://", "ss://"+user+"@", 1), p
		}
		u.User = url.User(base64.RawURLEncoding.EncodeToString([]byte(c.SSMethod + ":" + pwd)))
		return u.String(), p
	case "hysteria":
		u.Scheme = "hysteria2"
		p["type"], p["password"], p["sni"], p["skip-cert-verify"] = "hysteria2", c.UUID, c.SNI, c.TLSInsecure
		q.Set("sni", c.SNI)
		if c.TLSInsecure {
			q.Set("insecure", "1")
		}
		if c.HyObfsPassword != "" {
			q.Set("obfs", "salamander")
			q.Set("obfs-password", c.HyObfsPassword)
			p["obfs"], p["obfs-password"] = "salamander", c.HyObfsPassword
		}
		for k, n := range map[string]int{"up": c.HyUpMbps, "down": c.HyDownMbps} {
			if n > 0 {
				q.Set(k, strconv.Itoa(n))
				p[k] = strconv.Itoa(n) + " Mbps"
			}
		}
		u.RawQuery = q.Encode()
		return u.String(), p
	}
	q.Set("type", c.Transport)
	q.Set("security", "none")
	p["network"], p["tls"] = c.Transport, c.SNI != ""
	if c.SNI != "" {
		q.Set("sni", c.SNI)
		q.Set("security", "tls")
		p["servername"] = c.SNI
		p["skip-cert-verify"] = c.TLSInsecure
		if c.TLSInsecure {
			q.Set("allowInsecure", "1")
		}
	}
	if c.PublicKey != "" {
		q.Set("security", "reality")
		q.Set("pbk", c.PublicKey)
		q.Set("sid", c.ShortID)
		q.Set("fp", "chrome")
		p["client-fingerprint"] = "chrome"
		p["reality-opts"] = map[string]any{"public-key": c.PublicKey, "short-id": c.ShortID, "support-x25519mlkem768": true}
	}
	host, path, kind := c.XHost, c.XPath, "none"
	switch c.Transport {
	case "ws", "httpupgrade", "xhttp":
		q.Set("path", path)
		opts := map[string]any{"path": path}
		if host != "" {
			q.Set("host", host)
		}
		if c.Transport == "xhttp" {
			q.Set("mode", c.XMode)
			opts["mode"] = c.XMode
			if host != "" {
				opts["host"] = host
			}
			p["xhttp-opts"] = opts
		} else {
			if host != "" {
				opts["headers"] = map[string]string{"Host": host}
			}
			if c.Transport == "httpupgrade" {
				p["network"] = "ws"
				opts["v2ray-http-upgrade"] = true
			}
			p["ws-opts"] = opts
		}
	case "grpc":
		host, path, kind = c.GrpcAuthority, c.GrpcServiceName, "gun"
		if c.GrpcMultiMode {
			kind = "multi"
		}
		q.Set("mode", kind)
		q.Set("serviceName", path)
		if host != "" {
			q.Set("authority", host)

		}
		p["grpc-opts"] = map[string]string{"grpc-service-name": path}
	}
	switch c.Protocol {
	case "trojan":
		p["password"], p["sni"] = c.UUID, c.SNI
		delete(p, "servername")
	case "vmess":
		p["uuid"], p["alterId"], p["cipher"] = c.UUID, 0, "auto"
		tls := ""
		if c.SNI != "" {
			tls = "tls"
		}
		v := map[string]string{"v": "2", "ps": c.Name, "add": c.Host, "port": strconv.Itoa(c.Port), "id": c.UUID, "aid": "0", "scy": "auto", "net": c.Transport, "type": kind, "host": host, "path": path, "tls": tls, "sni": c.SNI}
		if c.TLSInsecure {
			v["allowInsecure"] = "1"
		}
		data, _ := json.Marshal(v)
		return "vmess://" + base64.StdEncoding.EncodeToString(data), p
	default:
		p["uuid"] = c.UUID
		q.Set("encryption", "none")
		if c.Encrypted() {
			q.Set("encryption", c.VlessEncryption)
			p["encryption"] = c.VlessEncryption
		}
		if c.Flow != "" && c.Transport == "tcp" {
			q.Set("flow", c.Flow)
			p["flow"] = c.Flow
		}
	}
	u.RawQuery = q.Encode()
	return u.String(), p
}
