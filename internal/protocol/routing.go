package protocol

import (
	"encoding/json"
	"regexp"
)

const RoutingPublisher = "routing-v1"
const RoutingDefaultOutboundPublisher = "routing-default-outbound-v1"
const RoutingStatusPath = "/v1/routing-status"

var outboundTag = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$")

func CustomTag(tag string) bool {
	return outboundTag.MatchString(tag) && tag != "direct" && tag != "block" && tag != "api"
}

type OutboundSpec struct {
	Tag      string          `json:"tag"`
	Protocol string          `json:"protocol"`
	Address  string          `json:"address,omitempty"`
	Port     int             `json:"port,omitempty"`
	Raw      json.RawMessage `json:"raw"`
}

type RoutingRuleSpec struct {
	RuleID      string   `json:"ruleId,omitempty"`
	Name        string   `json:"name,omitempty"`
	OutboundTag string   `json:"outboundTag"`
	Domain      []string `json:"domain,omitempty"`
	IP          []string `json:"ip,omitempty"`
	Port        string   `json:"port,omitempty"`
	Network     string   `json:"network,omitempty"`
	Protocol    []string `json:"protocol,omitempty"`
	InboundTag  []string `json:"inboundTag,omitempty"`
	User        []string `json:"user,omitempty"`
}

type RoutingSync struct {
	Hash      string            `json:"hash"`
	Outbounds []OutboundSpec    `json:"outbounds"`
	Rules     []RoutingRuleSpec `json:"rules"`
}

func (s RoutingSync) RequiresDefaultOutbound() bool {
	for _, rule := range s.Rules {
		if rule.RuleID == "default-outbound" {
			return true
		}
	}
	return false
}

type OutboundProbe struct {
	Loss      *float64 `json:"loss,omitempty"`
	Samples   int      `json:"samples,omitempty"`
	TxBps     *int64   `json:"txBps,omitempty"`
	RxBps     *int64   `json:"rxBps,omitempty"`
	Tag       string   `json:"tag"`
	Protocol  string   `json:"protocol"`
	Address   string   `json:"address,omitempty"`
	Port      int      `json:"port,omitempty"`
	Reachable bool     `json:"reachable"`
	LatencyMs int64    `json:"latencyMs"`
	Error     string   `json:"error,omitempty"`
	CheckedAt int64    `json:"checkedAt"`
}

type ActiveRuleReport struct {
	Index       int      `json:"index"`
	RuleTag     string   `json:"ruleTag,omitempty"`
	OutboundTag string   `json:"outboundTag"`
	Domain      []string `json:"domain,omitempty"`
	IP          []string `json:"ip,omitempty"`
	Port        string   `json:"port,omitempty"`
	Network     string   `json:"network,omitempty"`
	Protocol    []string `json:"protocol,omitempty"`
	InboundTag  []string `json:"inboundTag,omitempty"`
	User        []string `json:"user,omitempty"`
}

type RoutingStatusReport struct {
	ReportedAt  int64              `json:"reportedAt"`
	AppliedHash string             `json:"appliedHash"`
	Outbounds   []OutboundProbe    `json:"outbounds"`
	Rules       []ActiveRuleReport `json:"rules"`
}
