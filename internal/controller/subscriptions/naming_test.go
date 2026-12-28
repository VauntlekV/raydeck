package subscriptions

import "testing"

func TestRegionFlag(t *testing.T) {
	for region, want := range map[string]string{
		"日本🇨🇦🇭🇰":            "🇨🇦",
		"🇯-🇵":               "",
		"中国香港":              "🇭🇰",
		"中国台湾":              "🇹🇼",
		"中国澳门":              "🇲🇴",
		"台灣":                "🇹🇼",
		"台北":                "🇹🇼",
		"高雄":                "🇹🇼",
		"澳門":                "🇲🇴",
		"大陆":                "🇨🇳",
		"内地":                "🇨🇳",
		"印度尼西亚":             "🇮🇩",
		"印尼":                "🇮🇩",
		"雅加达":               "🇮🇩",
		"印度":                "🇮🇳",
		"罗马尼亚":              "🇷🇴",
		"春川":                "🇰🇷",
		"Hong Kong, China":  "🇭🇰",
		"San Jose":          "🇺🇸",
		"Frankfurt am Main": "🇩🇪",
		"in London":         "🇬🇧",
		"são paulo":         "🇧🇷",
		"  uk ":             "🇬🇧",
		"HK · BGP":          "🇭🇰",
		"JP-Tokyo":          "🇯🇵",
		"US West":           "🇺🇸",
		"edge/za":           "🇿🇦",
		"IN West":           "🇮🇳",
		"is":                "🇮🇸",
		"ZW":                "🇿🇼",
		"zz":                "",
		"JP2":               "",
		"localhost":         "",
		"":                  "",
		"private-region":    "",
		"this is my home":   "",
		"in transit":        "",
		"edge AT":           "",
		"no route":          "",
		"singaporean":       "",
	} {
		if got := RegionFlag(region); got != want {
			t.Errorf("%q: got %q want %q", region, got, want)
		}
	}
}

func TestNodeDisplayName(t *testing.T) {
	for _, tc := range []struct{ region, tag, fallback, want string }{
		{"HK", " foo ", "group", "🇭🇰 | foo"},
		{"HK", "  ", " group ", "🇭🇰 | group"},
		{"HK", " 🇭🇰 | foo ", "group", "🇭🇰 | foo"},
		{"", " tag ", "group", "tag"},
		{"unknown", "", " group ", "group"},
		{"JP", "", " ", ""},
	} {
		if got := NodeDisplayName(tc.region, tc.tag, tc.fallback); got != tc.want {
			t.Errorf("%+v got %q", tc, got)
		}
	}
}

func TestDisambiguateNames(t *testing.T) {
	clients := []Client{{Name: "x"}, {Name: "x"}, {Name: "x"}, {Name: "x"}, {Name: "x (B)"}, {Name: "x (B) #2"}}
	DisambiguateNames(clients, []string{"A", "A", "A", "B", "C", "D"})
	for i, want := range []string{"x (A)", "x (A) #2", "x (A) #3", "x (B) #3", "x (B)", "x (B) #2"} {
		if clients[i].Name != want {
			t.Errorf("%d: got %q want %q", i, clients[i].Name, want)
		}
	}
}
