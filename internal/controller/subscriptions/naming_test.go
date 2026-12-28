package subscriptions

import (
	"strings"
	"testing"
)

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

func TestDefaultNodeName(t *testing.T) {
	for _, tc := range []struct{ region, tag, fallback, want string }{
		{"HK", " foo ", "group", "🇭🇰 foo"},
		{"HK", "  ", " group ", "🇭🇰 group"},
		{"HK", " 🇭🇰 | foo ", "group", "🇭🇰 | foo"},
		{"", " tag ", "group", "tag"},
		{"unknown", "", " group ", "group"},
		{"JP", "", " ", ""},
		{"JP", "", "", ""},
	} {
		if got := FormatNodeName(DefaultNodeNameTemplate, NodeNameContext{Region: tc.region, InboundTag: tc.tag, GroupID: tc.fallback}); got != tc.want {
			t.Errorf("%+v got %q", tc, got)
		}
	}
}

func TestNodeNameWithoutRegion(t *testing.T) {
	ctx := NodeNameContext{InboundTag: "jp-ws-443", Protocol: "trojan"}
	for tpl, want := range map[string]string{
		"| {flag} {inbound}":                     "| jp-ws-443",
		"{inbound} - {region} |":                 "jp-ws-443 -",
		"{inbound} {flag} {region} | {protocol}": "jp-ws-443 | Trojan",
	} {
		if got := FormatNodeName(tpl, ctx); got != want {
			t.Errorf("%q got %q want %q", tpl, got, want)
		}
	}
}

func TestValidateNodeNameTemplate(t *testing.T) {
	for _, tpl := range []string{"", "literal", "{flag}{inbound} {group} {region} {node} {protocol} {transport}", strings.Repeat("界", 128)} {
		if got, ok := ValidateNodeNameTemplate(" \t" + tpl + " \n"); !ok || got != tpl {
			t.Errorf("normalize %q: %q, %v", tpl, got, ok)
		}
	}
	for _, tpl := range []string{"{", "}", "foo}bar", "{flag}}", "{{flag}", "{a{flag}}", "{}", "{ FLAG }", "{Flag}", "{unknown}", "a\nb", "a\x00", "a\x7f", strings.Repeat("界", 129)} {
		if _, ok := ValidateNodeNameTemplate(tpl); ok {
			t.Errorf("accepted %q", tpl)
		}
	}
}

func TestFormatNodeName(t *testing.T) {
	ctx := NodeNameContext{Region: " 中国香港 ", InboundTag: " hk-reality ", GroupID: " HK-PRO ", NodeID: " hk-edge-01 ", Protocol: " VLeSS ", Transport: " tCp "}
	for i, v := range NodeNameVariables() {
		if i >= 7 || v.Token != "{"+v.Name+"}" || v.Name != strings.Fields("flag inbound group region node protocol transport")[i] || v.Label == "" || v.Description == "" || FormatNodeName(v.Token, ctx) != v.Example {
			t.Errorf("variable %d: %+v", i, v)
		}
	}
	if len(NodeNameVariables()) != 7 {
		t.Fatal("missing variables")
	}
	for _, tpl := range []string{" ", "{bad}", "{flag} {inbound}"} {
		if got := FormatNodeName(tpl, ctx); got != "🇭🇰 hk-reality" {
			t.Errorf("%q: %q", tpl, got)
		}
	}
	for _, tag := range []string{"🇭🇰", "🇭🇰 foo", "🇭🇰 | foo"} {
		ctx.InboundTag = tag
		for _, tpl := range []string{"{flag}{inbound}", "{flag}   {inbound}"} {
			if got := FormatNodeName(tpl, ctx); got != tag {
				t.Errorf("%s: %q", tpl, got)
			}
		}
		if got := FormatNodeName("{flag} | {inbound}", ctx); got != "🇭🇰 | "+tag {
			t.Error(got)
		}
	}
	ctx = NodeNameContext{GroupID: " fallback ", InboundTag: " {node}  x\x00y\x7f ", Protocol: "ss", Transport: "ws"}
	for tpl, want := range map[string]string{
		"{inbound}": "{node} xy", "{flag} | {inbound}": "{node} xy", "| {inbound}": "| {node} xy",
		"{group} - {transport}": "fallback", "{group} | {region} / {protocol}": "fallback | SS",
		"{group} {region} | {protocol}": "fallback | SS", "{flag} / {node} — {group} · {region} : {transport}": "fallback",
		"{group} ( {transport} )": "fallback", "[{node}] {group}": "fallback", "{group}（{region}）": "fallback",
		"【 {flag} 】 {group}": "fallback", "{group} [{node})": "fallback [)", "{region}": "{node} xy",
		"{group} - [{transport}] / {protocol}": "fallback - SS", "{group}   {protocol}": "fallback SS",
	} {
		if got := FormatNodeName(tpl, ctx); got != want {
			t.Errorf("%q got %q want %q", tpl, got, want)
		}
	}
	ctx.InboundTag = " "
	if got := FormatNodeName("{node}", ctx); got != "fallback" {
		t.Error(got)
	}
}

func TestNodeProtocolAndTransport(t *testing.T) {
	for _, tc := range []struct{ p, tr, want string }{
		{"", "", "VLESS TCP"}, {"vless", "WS", "VLESS WS"}, {"vmEss", "Grpc", "VMess gRPC"}, {"Trojan", "xhttp", "Trojan XHTTP"},
		{" other ", "httpUpgrade", "other HTTPUpgrade"}, {"unknown", " Foo ", "unknown Foo"},
		{"sS", "tcp", "SS"}, {"Shadowsocks", "ws", "SS"}, {"Hysteria", "", "Hysteria2"}, {"Hysteria2", "tcp", "Hysteria2"}, {"HY2", "udp", "Hysteria2"},
	} {
		if got := FormatNodeName("{protocol} {transport}", NodeNameContext{Protocol: tc.p, Transport: tc.tr}); got != tc.want {
			t.Errorf("%+v: %q", tc, got)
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
