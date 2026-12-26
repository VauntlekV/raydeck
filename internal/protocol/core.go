package protocol

import "regexp"

const (
	CoreManager    = "core-v1"
	CoreJobsPath   = "/v1/core/jobs"
	CoreStatusPath = "/v1/core/status"
)

var CoreTag = regexp.MustCompile(`^v[0-9]+\.[0-9]+\.[0-9]+$`)

type CoreStatus struct {
	ReportedAt       int64    `json:"reportedAt"`
	XrayVersion      string   `json:"xrayVersion"`
	XrayBinary       string   `json:"xrayBinary"`
	XrayState        string   `json:"xrayState"`
	XrayHealthy      bool     `json:"xrayHealthy"`
	XrayStartedAt    int64    `json:"xrayStartedAt"`
	AgentVersion     string   `json:"agentVersion"`
	Arch             string   `json:"arch"`
	GeoIPUpdatedAt   int64    `json:"geoipUpdatedAt"`
	GeoIPSize        int64    `json:"geoipSize"`
	GeoSiteUpdatedAt int64    `json:"geositeUpdatedAt"`
	GeoSiteSize      int64    `json:"geositeSize"`
	Capabilities     []string `json:"capabilities"`
}

type CoreJob struct {
	ID      string `json:"id"`
	Action  string `json:"action"`
	Version string `json:"version,omitempty"`
	Service string `json:"service,omitempty"`
	Lines   int    `json:"lines,omitempty"`
}

type CoreJobResult struct {
	ID         string      `json:"id"`
	Success    bool        `json:"success"`
	Error      string      `json:"error,omitempty"`
	Message    string      `json:"message,omitempty"`
	Status     *CoreStatus `json:"status,omitempty"`
	Logs       string      `json:"logs,omitempty"`
	ConfigBody string      `json:"configBody,omitempty"`
}
