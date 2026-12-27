package subscriptions

import (
	"regexp"
	"strings"
	"testing"
)

func TestLookupPageUnlimited(t *testing.T) {
	html, err := LookupPage(LookupData{
		Statements: []Statement{{
			Group:    "HK-VIP",
			Quota:    0,
			Upload:   1 << 30,
			Download: 2 << 30,
			Expires:  0,
			Reset:    1_800_000_000_000,
			Sampled:  1_790_000_000_000,
		}},
		NodeCount: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	body := string(html)
	for _, want := range []string{
		`data-quota="0"`,
		`data-expires="0"`,
		"不限流量",
		"长期有效",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing %q in rendered lookup page", want)
		}
	}
	warning := regexp.MustCompile(`<[^>]*\blowQuotaWarn\b[^>]*>`).FindString(body)
	if !regexp.MustCompile(`\shidden(?:[\s=>])`).MatchString(warning) {
		t.Fatal("unlimited seat must not trigger low quota warning")
	}
}
