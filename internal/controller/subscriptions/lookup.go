package subscriptions

import (
	"bytes"
	_ "embed"
	"fmt"
	"html/template"
	"strings"
	"time"
)

type Statement struct {
	Group     string   `json:"group"`
	Quota     int64    `json:"quotaBytes"`
	Upload    int64    `json:"uploadBytes"`
	Download  int64    `json:"downloadBytes"`
	Remaining int64    `json:"remainingBytes"`
	Carried   int64    `json:"carriedBytes"`
	Expires   int64    `json:"expiresAt"`
	Reset     int64    `json:"resetsAt"`
	Sampled   int64    `json:"lastSampled"`
	Reasons   []string `json:"reasons"`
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
	Statements      []Statement
	Unified         bool
	SubscriptionURL string
	MihomoURL       string
	RawURL          string
	VlessURL        string
	NodeCount       int
	GeneratedAt     int64
}

func LookupPage(data LookupData) ([]byte, error) {
	var buf bytes.Buffer
	err := page.Execute(&buf, data)
	return buf.Bytes(), err
}
