package protocol

import (
	"strings"
	"testing"
)

func TestAgentVersions(t *testing.T) {
	for _, v := range []string{"dev", "1.2.3", "v1.2", "v1.2.3-rc", "v1.2.3\n", "v1.2.3.4", "v１.2.3"} {
		if _, ok := CompareSemver(v, "v1.2.3"); ok || IsReleaseTag(v) {
			t.Fatal(v)
		}
	}
	for _, tc := range []struct {
		a, b string
		want int
	}{
		{"v1.10.0", "v1.9.99", 1}, {"v2.0.0", "v10.0.0", -1}, {"v01.2.003", "v1.2.3", 0}, {"v1.0.9999999999999999999999", "v1.0.9", 1},
	} {
		if got, ok := CompareSemver(tc.a, tc.b); !ok || got != tc.want {
			t.Fatal(tc, got)
		}
	}
	if v, ok := NormalizeAgentVersion(" " + strings.Repeat("版", 64) + " "); !ok || v != strings.Repeat("版", 64) {
		t.Fatal(v)
	}
	for _, v := range []string{"\tv1", "a\x00", strings.Repeat("版", 65)} {
		if _, ok := NormalizeAgentVersion(v); ok {
			t.Fatal(v)
		}
	}
	r := AgentUpdateReport{Target: "v1.2.3", State: "failed", Error: strings.Repeat("错", 512)}
	if !r.Valid() {
		t.Fatal(r)
	}
	for _, msg := range []string{r.Error + "错", "bad\n"} {
		r.Error = msg
		if r.Valid() {
			t.Fatal(msg)
		}
	}
}
