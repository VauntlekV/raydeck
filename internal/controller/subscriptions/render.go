package subscriptions

import (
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

func Render(list []Client, mihomo bool) []byte {
	return render(list, mihomo, "")
}

func RenderTemplate(list []Client, template string) []byte {
	return render(list, true, template)
}

func render(list []Client, mihomo bool, template string) []byte {
	links := []string{}
	proxies := []map[string]any{}
	for _, c := range list {
		q := url.Values{"type": {"tcp"}, "encryption": {"none"}, "security": {"none"}}
		p := map[string]any{"type": "vless", "name": c.Name, "uuid": c.UUID, "server": c.Host, "port": c.Port, "network": "tcp"}
		if c.Transport == "xhttp" {
			q.Set("type", "xhttp")
			q.Set("path", c.XPath)
			q.Set("mode", c.XMode)
			opts := map[string]string{"path": c.XPath, "mode": c.XMode}
			if c.XHost != "" {
				q.Set("host", c.XHost)
				opts["host"] = c.XHost
			}
			p["network"] = "xhttp"
			p["xhttp-opts"] = opts
		}
		if c.SNI != "" {
			q.Set("security", "tls")
			q.Set("sni", c.SNI)
			p["tls"] = true
			p["servername"] = c.SNI
		}
		if c.PublicKey != "" {
			q.Set("security", "reality")
			q.Set("pbk", c.PublicKey)
			q.Set("sid", c.ShortID)
			q.Set("fp", "chrome")
			p["client-fingerprint"] = "chrome"
			p["reality-opts"] = map[string]string{"public-key": c.PublicKey, "short-id": c.ShortID}
		}
		if c.Flow != "" && c.Transport != "xhttp" {
			q.Set("flow", c.Flow)
			p["flow"] = c.Flow
		}
		u := url.URL{Scheme: "vless", Host: net.JoinHostPort(c.Host, strconv.Itoa(c.Port)), User: url.User(c.UUID), RawQuery: q.Encode(), Fragment: c.Name}
		links = append(links, u.String())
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
