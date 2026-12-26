package protocol

import (
	"fmt"
	"strings"
	"testing"
)

func TestSNIProbeValidation(t *testing.T) {
	r := SNIProbeReport{ProbedAt: 1, Tested: 128, Error: strings.Repeat("中", 256)}
	for i := range 64 {
		r.Candidates = append(r.Candidates, SNICandidate{fmt.Sprintf("a%d.example", i), "speed", 60000})
	}
	for _, region := range []string{"", "jp", "hk", "sg", "us-west"} {
		r.Region = region
		if !r.Valid() {
			t.Fatal(region)
		}
	}
	for _, change := range []func(*SNIProbeReport){
		func(r *SNIProbeReport) { r.Region = "us" }, func(r *SNIProbeReport) { r.ProbedAt = 0 },
		func(r *SNIProbeReport) { r.Tested = 63 }, func(r *SNIProbeReport) { r.Tested = -1 }, func(r *SNIProbeReport) { r.Tested = 129 },
		func(r *SNIProbeReport) { r.Error += "中" }, func(r *SNIProbeReport) { r.Error = "bad\x7f" },
		func(r *SNIProbeReport) { r.Candidates = append(r.Candidates, SNICandidate{"x.test", "near", 0}) },
		func(r *SNIProbeReport) { r.Candidates[0].Group = "bad" },
		func(r *SNIProbeReport) { r.Candidates[0].LatencyMs = -1 },
		func(r *SNIProbeReport) { r.Candidates[0].LatencyMs = 60001 },
	} {
		v := r
		v.Candidates = append([]SNICandidate{}, r.Candidates...)
		change(&v)
		if v.Valid() {
			t.Errorf("accepted %+v", v)
		}
	}
	for _, domain := range []string{"", "-a.test", "a-.test", "a..test", "a_b.test", "a.test:443", "1.2.3.4", "a.test/", "A1.EXAMPLE", strings.Repeat("a", 64) + ".test"} {
		r.Candidates[0].Domain = domain
		if r.Valid() {
			t.Error(domain)
		}
	}
}
