package subscriptions

import (
	"bytes"
	_ "embed"
	"fmt"
	"html/template"
	"strings"
	"time"
)

type PortalPingSample struct {
	TS        int64    `json:"ts"`
	LatencyMs *float64 `json:"latencyMs"`
}

type PortalCarrierRow struct {
	Slot      string             `json:"slot"`
	Label     string             `json:"label"`
	IPv6      bool               `json:"ipv6,omitempty"`
	Line      string             `json:"line,omitempty"`
	Tier      string             `json:"tier,omitempty"`
	LatencyMs *float64           `json:"latencyMs"`
	Loss      float64            `json:"loss"`
	CheckedAt int64              `json:"checkedAt,omitempty"`
	History   []PortalPingSample `json:"history,omitempty"`
}

type PortalProbeMetrics struct {
	Online    bool    `json:"online"`
	CPU       float64 `json:"cpu"`
	MemoryPct float64 `json:"memoryPct"`
	NetRxBps  int64   `json:"netRxBps"`
	NetTxBps  int64   `json:"netTxBps"`
	UpdatedAt int64   `json:"updatedAt,omitempty"`
}

type PortalNodeProbe struct {
	Region          string              `json:"region"`
	Status          string              `json:"status"`
	Metrics         *PortalProbeMetrics `json:"metrics,omitempty"`
	Carriers        []PortalCarrierRow  `json:"carriers,omitempty"`
	CarrierProbedAt int64               `json:"carrierProbedAt,omitempty"`
}

type PortalExitLink struct {
	Name        string              `json:"name"`
	Region      string              `json:"region,omitempty"`
	Managed     bool                `json:"managed,omitempty"`
	Online      bool                `json:"online"`
	Probed      bool                `json:"probed"`
	Reachable   bool                `json:"reachable"`
	LatencyMs   int64               `json:"latencyMs"`
	Loss        *float64            `json:"loss,omitempty"`
	TxBps       *int64              `json:"txBps,omitempty"`
	RxBps       *int64              `json:"rxBps,omitempty"`
	CheckedAt   int64               `json:"checkedAt,omitempty"`
	Rules       []string            `json:"rules,omitempty"`
	ExitMetrics *PortalProbeMetrics `json:"exitMetrics,omitempty"`
}

type PortalTelemetry struct {
	GeneratedAt      int64       `json:"generatedAt"`
	MonitorAvailable bool        `json:"monitorAvailable"`
	Statements       []Statement `json:"statements"`
}

type Statement struct {
	ID             string           `json:"id,omitempty"`
	NodeExportable bool             `json:"nodeExportable,omitempty"`
	NodeProtocol   string           `json:"nodeProtocol,omitempty"`
	NodeTransport  string           `json:"nodeTransport,omitempty"`
	Node           *PortalNodeProbe `json:"node,omitempty"`
	Exits          []PortalExitLink `json:"exits,omitempty"`
	Group          string           `json:"group"`
	Quota          int64            `json:"quotaBytes"`
	Upload         int64            `json:"uploadBytes"`
	Download       int64            `json:"downloadBytes"`
	Remaining      int64            `json:"remainingBytes"`
	Carried        int64            `json:"carriedBytes"`
	Expires        int64            `json:"expiresAt"`
	Reset          int64            `json:"resetsAt"`
	Sampled        int64            `json:"lastSampled"`
	Reasons        []string         `json:"reasons"`
}

//go:embed lookup.html
var lookupHTML string

var page = template.Must(template.New("lookup").Funcs(template.FuncMap{
	"date": func(ms int64) string {
		if ms == 0 {
			return "尚无快照"
		}
		return time.UnixMilli(ms).In(time.FixedZone("UTC+8", 28800)).Format("2006-01-02 15:04:05")
	},
	"expiry": func(ms int64) string {
		if ms == 0 {
			return "长期有效"
		}
		return time.UnixMilli(ms).In(time.FixedZone("UTC+8", 28800)).Format("2006-01-02 15:04:05")
	},
	"size": func(n int64) string {
		return strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.3f", float64(n)/(1<<30)), "0"), ".") + " GiB"
	},
	"low": func(left, total int64) bool { return total > 0 && left <= total/10 },
	"reason": func(r string) string {
		return map[string]string{"expired": "已到期", "paused": "已暂停", "exhausted": "额度耗尽", "ip_blocked": "IP 受限", "unassigned": "待分配"}[r]
	},
}).Parse(lookupHTML))

type LookupData struct {
	TelemetryJSON   string
	TelemetryURL    string
	Statements      []Statement
	Unified         bool
	SubscriptionURL string
	MihomoURL       string
	RawURL          string
	Base64URL       string
	VlessURL        string
	NodeCount       int
	GeneratedAt     int64
}

func LookupPage(data LookupData) ([]byte, error) {
	var buf bytes.Buffer
	err := page.Execute(&buf, data)
	return buf.Bytes(), err
}
