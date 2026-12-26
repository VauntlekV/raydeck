package protocol

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

const FirewallWhitelist = "firewall-whitelist-v1"

type FirewallPortPolicy struct {
	Port       int      `json:"port"`
	Protocol   string   `json:"protocol"`
	ListenIP   string   `json:"listenIp,omitempty"`
	Restricted bool     `json:"restricted"`
	Sources    []string `json:"sources,omitempty"`
}
type FirewallWhitelistPort struct {
	Port     int      `json:"port"`
	Protocol string   `json:"protocol"`
	ListenIP string   `json:"listenIp,omitempty"`
	Sources  []string `json:"sources"`
}

const FirewallManager = "firewall-v1"
const FirewallStatusPath = "/v1/firewall-status"

type FirewallPort struct {
	Port     int    `json:"port"`
	Protocol string `json:"protocol"`
}

type FirewallConflictItem struct {
	Port     int    `json:"port"`
	Protocol string `json:"protocol"`
	Comment  string `json:"comment"`
	Rule     string `json:"rule"`
}

type FirewallTakeover struct {
	FirewallConflictItem
	RequestID string `json:"requestId"`
}

type FirewallStatusReport struct {
	WhitelistedPorts   []FirewallWhitelistPort `json:"whitelistedPorts,omitempty"`
	HandledTakeoverIDs []string                `json:"handledTakeoverIds,omitempty"`
	ReportedAt         int64                   `json:"reportedAt"`
	State              string                  `json:"state"`
	Error              string                  `json:"error,omitempty"`
	ManagedPorts       []FirewallPort          `json:"managedPorts"`
	Conflicts          []FirewallConflictItem  `json:"conflicts"`
}

func ValidFirewallPorts(ports []FirewallPort) bool {
	seen := make(map[FirewallPort]bool)
	for _, p := range ports {
		if p.Port < 1 || p.Port > 65535 || p.Protocol != "tcp" && p.Protocol != "udp" || seen[p] {
			return false
		}
		seen[p] = true
	}
	return true
}

func firewallText(s string, n int) bool {
	return utf8.RuneCountInString(s) <= n && strings.IndexFunc(s, unicode.IsControl) < 0
}

func ValidFirewallConflicts(items []FirewallConflictItem) bool {
	ports := make([]FirewallPort, 0, len(items))
	for _, c := range items {
		if strings.TrimSpace(c.Rule) == "" || !firewallText(c.Rule, 128) || !firewallText(c.Comment, 128) {
			return false
		}
		ports = append(ports, FirewallPort{c.Port, c.Protocol})
	}
	return ValidFirewallPorts(ports)
}

func (r FirewallStatusReport) Valid() bool {
	if len(r.WhitelistedPorts) > 128 {
		return false
	}
	type key struct {
		FirewallPort
		ip string
	}
	ports := map[key]bool{}
	for i, p := range r.WhitelistedPorts {
		if !ValidFirewallPorts([]FirewallPort{{p.Port, p.Protocol}}) {
			return false
		}
		if p.ListenIP != "" {
			ip, ok := UnicastIP(p.ListenIP)
			if !ok {
				return false
			}
			r.WhitelistedPorts[i].ListenIP = ip.String()
		}
		ips, ok := NormalizeWhitelistIPs(p.Sources)
		if !ok {
			return false
		}
		listen := r.WhitelistedPorts[i].ListenIP
		k := key{FirewallPort{p.Port, p.Protocol}, listen}
		if ports[k] {
			return false
		}
		ports[k] = true
		if listen != "" {
			for _, source := range ips {
				if strings.Contains(source, ":") != strings.Contains(listen, ":") {
					return false
				}
			}
		}
		r.WhitelistedPorts[i].Sources = ips
	}
	switch r.State {
	case "active", "inactive", "absent", "error":
	default:
		return false
	}
	if r.ReportedAt <= 0 || !firewallText(r.Error, 256) || len(r.ManagedPorts) > 128 || len(r.Conflicts) > 128 || len(r.HandledTakeoverIDs) > 128 {
		return false
	}
	seen := make(map[string]bool)
	for _, id := range r.HandledTakeoverIDs {
		if strings.TrimSpace(id) == "" || !firewallText(id, 128) || seen[id] {
			return false
		}
		seen[id] = true
	}
	return ValidFirewallPorts(r.ManagedPorts) && ValidFirewallConflicts(r.Conflicts)
}
