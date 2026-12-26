package nodes

import (
	"testing"
	"time"
)

func TestNodeTimeout(t *testing.T) {
	for _, tt := range []struct {
		minor   int
		managed bool
		want    time.Duration
	}{
		{1, true, 12 * time.Second},
		{2, false, 12 * time.Second},
		{2, true, 70 * time.Second},
		{3, true, 70 * time.Second},
	} {
		if got := nodeTimeout(tt.minor, tt.managed); got != tt.want {
			t.Errorf("minor=%d managed=%t: got %s, want %s", tt.minor, tt.managed, got, tt.want)
		}
	}
}
