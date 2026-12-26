package seats

import (
	"testing"
	"time"
)

func TestWindow(t *testing.T) {
	parse := func(s string) time.Time {
		v, err := time.ParseInLocation("2006-01-02 15:04", s, time.FixedZone("UTC+8", 8*3600))
		if err != nil {
			t.Fatal(err)
		}
		return v.UTC()
	}
	for _, tc := range [][4]string{
		{"2024-01-31 12:30", "2024-02-28 23:59", "2024-01-31 12:30", "2024-02-29 00:00"},
		{"2024-01-31 12:30", "2024-02-29 00:00", "2024-02-29 00:00", "2024-03-31 00:00"},
		{"2024-01-31 12:30", "2025-03-30 23:59", "2025-02-28 00:00", "2025-03-31 00:00"},
		{"2024-01-31 12:30", "2025-01-01 00:00", "2024-12-31 00:00", "2025-01-31 00:00"},
	} {
		a, b, err := Window(parse(tc[0]), parse(tc[1]))
		if err != nil || !a.Equal(parse(tc[2])) || !b.Equal(parse(tc[3])) {
			t.Errorf("%v: %v %v %v", tc, a, b, err)
		}
	}
}
