package protocol

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	AgentUpdater    = "agent-update-v1"
	AgentUpdatePath = "/v1/agent-update"
)

type AgentUpdateReport struct {
	Target string `json:"target"`
	State  string `json:"state"`
	Error  string `json:"error,omitempty"`
}

func (r AgentUpdateReport) Valid() bool {
	return IsReleaseTag(r.Target) && (r.State == "updating" || r.State == "restarting" || r.State == "failed") &&
		strings.IndexFunc(r.Error, unicode.IsControl) < 0 && utf8.RuneCountInString(r.Error) <= 512
}
