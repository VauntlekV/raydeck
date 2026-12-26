package protocol

const (
	PullPath        = "/v1/policies"
	AckPath         = "/v1/results"
	UsagePath       = "/v1/usage"
	BlockPath       = "/v1/blocks"
	BlockMinor      = 4
	Managed         = "managed-v1"
	UnlimitedPolicy = "unlimited-v1"
	Batch           = 128
)

type Policy struct {
	Assignment    string `json:"assignment"`
	Tag           string `json:"tag"`
	Exit          string `json:"exit"`
	Version       int64  `json:"version"`
	Opened        int64  `json:"opened"`
	Expires       int64  `json:"expires"`
	Quota         int64  `json:"quota"`
	OverrideStart int64  `json:"overrideStart"`
	OverrideBytes int64  `json:"overrideBytes"`
	IPLimit       int    `json:"ipLimit"`
	Paused        bool   `json:"paused"`
	Revoked       bool   `json:"revoked"`
}

func (p Policy) RequiresUnlimited() bool {
	return p.Expires == 0 || p.Quota == 0 || p.OverrideBytes < 0
}

type Result struct {
	Assignment string `json:"assignment"`
	Version    int64  `json:"version"`
	Applied    bool   `json:"applied"`
	UUID       string `json:"uuid,omitempty"`
	Flow       string `json:"flow,omitempty"`
}
type IPBlock struct {
	Assignment   string `json:"assignment"`
	Opened       int64  `json:"opened"`
	BlockedUntil int64  `json:"blockedUntil"`
}

type Usage struct {
	Assignment string `json:"assignment"`
	Period     int64  `json:"period"`
	Upload     int64  `json:"upload"`
	Download   int64  `json:"download"`
	Sampled    int64  `json:"sampled"`
	Sequence   int64  `json:"sequence"`
	Review     bool   `json:"review"`
}

const Publisher = "config-v1"
const ConfigPath = "/v1/config"

type Release struct {
	ExitSync              *ExitSync            `json:"exitSync,omitempty"`
	FirewallPolicies      []FirewallPortPolicy `json:"firewallPolicies,omitempty"`
	FirewallTakeovers     []FirewallTakeover   `json:"firewallTakeovers,omitempty"`
	SNIProbeRequested     bool                 `json:"sniProbeRequested,omitempty"`
	SNIProbeRequestedAt   int64                `json:"sniProbeRequestedAt,omitempty"`
	CarrierTraceRequested bool                 `json:"carrierTraceRequested,omitempty"`
	Routing               *RoutingSync         `json:"routing,omitempty"`
	ProbeRequested        bool                 `json:"probeRequested,omitempty"`
	RemoveInbound         string               `json:"removeInbound,omitempty"`
	Inbound               *InboundEdit         `json:"inbound,omitempty"`
	Version               int                  `json:"version"`
	Body                  string               `json:"body"`
}
type ConfigResult struct {
	PortError PortError `json:"portError,omitempty"`
	Version   int       `json:"version"`
	Applied   bool      `json:"applied"`
}
