package protocol

import (
	"strings"
	"testing"
)

func TestFirewallValidation(t *testing.T) {
	p := FirewallPort{65535, "udp"}
	item := FirewallConflictItem{1, "tcp", strings.Repeat("汉", 128), "allow 1/tcp"}
	r := FirewallStatusReport{ReportedAt: 1, State: "active", Error: strings.Repeat("好", 256), ManagedPorts: []FirewallPort{p}, Conflicts: []FirewallConflictItem{item}}
	for _, state := range []string{"active", "error", "absent", "inactive"} {
		r.State = state
		if !r.Valid() {
			t.Fatal(state)
		}
	}
	for i, change := range []func(*FirewallStatusReport){
		func(r *FirewallStatusReport) { r.ReportedAt = 0 },
		func(r *FirewallStatusReport) { r.HandledTakeoverIDs = []string{""} },
		func(r *FirewallStatusReport) { r.HandledTakeoverIDs = []string{"x", "x"} },
		func(r *FirewallStatusReport) { r.HandledTakeoverIDs = []string{"x\n"} },
		func(r *FirewallStatusReport) { r.HandledTakeoverIDs = make([]string, 129) },
		func(r *FirewallStatusReport) { r.State = "unknown" },
		func(r *FirewallStatusReport) { r.Error += "a" },
		func(r *FirewallStatusReport) { r.Error = "a\n" },
		func(r *FirewallStatusReport) { r.ManagedPorts = []FirewallPort{p, p} },
		func(r *FirewallStatusReport) { r.ManagedPorts[0].Port = 65536 },
		func(r *FirewallStatusReport) { r.ManagedPorts[0].Protocol = "TCP" },
		func(r *FirewallStatusReport) { r.Conflicts = []FirewallConflictItem{item, item} },
		func(r *FirewallStatusReport) { r.Conflicts[0].Port = 0 },
		func(r *FirewallStatusReport) { r.Conflicts[0].Protocol = "any" },
		func(r *FirewallStatusReport) { r.Conflicts[0].Rule = "" },
		func(r *FirewallStatusReport) { r.Conflicts[0].Rule = "x\x7f" },
		func(r *FirewallStatusReport) { r.Conflicts[0].Rule = strings.Repeat("x", 129) },
		func(r *FirewallStatusReport) { r.Conflicts[0].Comment += "a" },
		func(r *FirewallStatusReport) { r.Conflicts[0].Comment = "x\t" },
		func(r *FirewallStatusReport) {
			for i := 1; i <= 128; i++ {
				r.ManagedPorts = append(r.ManagedPorts, FirewallPort{i, "tcp"})
			}
		},
		func(r *FirewallStatusReport) {
			for i := 2; i <= 129; i++ {
				r.Conflicts = append(r.Conflicts, FirewallConflictItem{i, "udp", "", "allow"})
			}
		},
	} {
		v := r
		v.ManagedPorts = []FirewallPort{p}
		v.Conflicts = []FirewallConflictItem{item}
		change(&v)
		if v.Valid() {
			t.Fatal(i)
		}
	}
}
