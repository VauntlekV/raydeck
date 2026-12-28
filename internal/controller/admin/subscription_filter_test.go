package admin

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"raydeck/internal/controller/subscriptions"
	"slices"
	"strings"
	"testing"
)

func subscriptionNames(t *testing.T, body string, yaml bool) []string {
	t.Helper()
	var names []string
	if yaml {
		_, data, ok := strings.Cut(body, "proxies: ")
		line, _, _ := strings.Cut(data, "\n")
		var proxies []struct{ Name string }
		if !ok || json.Unmarshal([]byte(line), &proxies) != nil {
			t.Fatal("missing Mihomo proxies")
		}
		for _, p := range proxies {
			names = append(names, p.Name)
		}
		return names
	}
	if body == "" {
		return nil
	}
	for uri := range strings.SplitSeq(body, "\n") {
		if encoded, ok := strings.CutPrefix(uri, "vmess://"); ok {
			data, err := base64.StdEncoding.DecodeString(encoded)
			var v struct{ PS string }
			if err != nil || json.Unmarshal(data, &v) != nil {
				t.Fatal("invalid VMess URI")
			}
			names = append(names, v.PS)
		} else {
			u, err := url.Parse(uri)
			if err != nil {
				t.Fatal(err)
			}
			names = append(names, u.Fragment)
		}
	}
	return names
}

func checkSubscriptionNames(t *testing.T, s Service, h http.Handler, want []string) {
	t.Helper()
	raw := portalGet(h, portalSub+"?raw=1").Body.String()
	if got := subscriptionNames(t, raw, false); !slices.Equal(got, want) {
		t.Fatalf("URI names %q want %q", got, want)
	}
	if got := subscriptionNames(t, portalGet(h, portalSub+"?format=mihomo").Body.String(), true); !slices.Equal(got, want) {
		t.Fatalf("Mihomo names %q want %q", got, want)
	}
	if portalGet(h, portalSub+"?format=base64").Body.String() != base64.StdEncoding.EncodeToString([]byte(raw)) {
		t.Fatal("base64 differs from raw")
	}
	m := http.NewServeMux()
	s.publicationRoutes(m)
	w := portalGet(m, "/members/m/preview?group=unknown")
	var preview string
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &preview) != nil || preview != raw {
		t.Fatal("preview differs from raw")
	}
}

func TestNodeNameTemplate(t *testing.T) {
	s := nodeFixture(t)
	h := s.Public()
	m := http.NewServeMux()
	s.templateRoutes(m)
	const def = "{flag} {inbound}"
	const custom = "custom {flag} {region} {node} {group} {inbound} {protocol} {transport}"
	request := func(method, body string, status int, want string) {
		t.Helper()
		r := httptest.NewRequest(method, "/subscriptions/node-name-template", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		m.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s: %d %s", method, w.Code, w.Body)
		}
		if status == 204 {
			if w.Body.Len() != 0 {
				t.Error("unexpected DELETE body")
			}
			return
		}
		var view struct {
			Template, DefaultTemplate, Error string
			IsDefault                        bool
			Variables                        []subscriptions.NodeNameVariable
		}
		if err := json.Unmarshal(w.Body.Bytes(), &view); err != nil {
			t.Fatal(err)
		}
		if status == 400 {
			if view.Error != "invalid_input" {
				t.Error(view.Error)
			}
			return
		}
		if view.Template != want || view.DefaultTemplate != def || view.IsDefault != (want == def) || !slices.Equal(view.Variables, subscriptions.NodeNameVariables()) {
			t.Fatalf("unexpected view: %+v", view)
		}
	}
	request("GET", "", 200, def)
	for _, value := range []string{"", "  " + def + " ", "{bad}", "{flag", "bad\x00value"} {
		portalExec(t, s, `INSERT OR REPLACE INTO controller_settings VALUES('subscription_node_name_template',?)`, value)
		request("GET", "", 200, def)
	}
	checkSubscriptionNames(t, s, h, []string{"🇭🇰 private-inbound"})
	put := func(value, want string) {
		t.Helper()
		data, _ := json.Marshal(map[string]string{"template": value})
		request("PUT", string(data), 200, want)
		var stored string
		err := s.DB.QueryRow(`SELECT coalesce((SELECT value FROM controller_settings WHERE key='subscription_node_name_template'),'absent')`).Scan(&stored)
		if want == def {
			want = "absent"
		}
		if err != nil || stored != want {
			t.Fatalf("stored %q want %q: %v", stored, want, err)
		}
	}
	put("  "+custom+"  ", custom)
	for _, body := range []string{`{}`, `{"template":null}`, `{"template":"{invalid}"}`, `{"template":"a\nb"}`} {
		request("PUT", body, 400, "")
	}
	request("GET", "", 200, custom)
	const name = "custom 🇭🇰 HK private-edge basic private-inbound VLESS TCP"
	checkSubscriptionNames(t, s, h, []string{name})
	if got := subscriptionNames(t, exportNode(t, h, portalSub, "basic", "vless"), false); !slices.Equal(got, []string{name}) {
		t.Fatal(got)
	}
	for _, path := range []string{portalSub, portalLookup, portalSub + "?format=telemetry", portalLookup + "?format=telemetry"} {
		w := portalGet(h, path)
		checkNodePrivacy(t, w.Body.String())
		if w.Code != 200 || strings.Contains(w.Body.String(), "private-edge") || strings.Contains(w.Body.String(), "custom 🇭🇰") {
			t.Fatal("unexpected portal response")
		}
	}
	put(" ", def)
	put("{node}", "{node}")
	put(" "+def, def)
	put(custom, custom)
	request("DELETE", "", 204, "")
	request("GET", "", 200, def)
	checkSubscriptionNames(t, s, h, []string{"🇭🇰 private-inbound"})
	var audit string
	var count int
	err := s.DB.QueryRow(`SELECT group_concat(result,',' ORDER BY id),(SELECT count(*) FROM controller_settings WHERE key='subscription_node_name_template') FROM audit_events WHERE action='settings' AND target='subscription_node_name_template'`).Scan(&audit, &count)
	if err != nil || count != 0 || audit != "saved,reset,saved,reset,saved,reset" {
		t.Fatalf("audit %q settings %d: %v", audit, count, err)
	}
}

func sameGroupFixture(t *testing.T) Service {
	t.Helper()
	s := nodeFixture(t)
	portalExec(t, s, `INSERT INTO seats(id,member_id,group_id,quota_bytes) VALUES('!idle','m','basic',50),('~second','m','basic',200),('foreign','other','basic',400);
 INSERT INTO terms VALUES('!idle',1800000000000,1800000200000),('~second',1800000000000,1800000200000);
 INSERT INTO usage_periods(seat_id,opened_at,starts_at,resets_at,quota_bytes,upload_bytes,download_bytes)
 VALUES('~second',1800000000000,1800000000000,1800000200000,200,4,6);
 INSERT INTO routes VALUES('second-route','basic','private-edge','second');
 INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES('second-route','example.invalid',443,'','','');
 INSERT INTO assignments VALUES('second-assignment','~second','basic','second-route',NULL,'direct',1,NULL);
 INSERT INTO policies(assignment,seat_id,route_id,exit_policy,state,payload) VALUES('second-assignment','~second','second-route','direct','applied','{}');
 INSERT INTO identities VALUES('second-assignment','second-credential','')`)
	return s
}

func TestSubscriptionSeatFilter(t *testing.T) {
	h := sameGroupFixture(t).Public()
	all := portalGet(h, portalSub+"?raw=1&group=basic")
	first, second, ok := strings.Cut(all.Body.String(), "\n")
	if !ok || !strings.Contains(second, "second-credential") || strings.Contains(first, "second-credential") {
		t.Fatal("unexpected group output")
	}
	for _, q := range []string{"raw=1", "format=vless", "format=base64", "format=mihomo"} {
		w := portalGet(h, portalSub+"?"+q+"&seat=~second&seat=&seat=~second&seat=foreign&group=missing")
		if w.Code != 200 || w.Header().Get("Subscription-Userinfo") != "upload=4; download=6; total=200; expire=1800000200" {
			t.Fatal(q, w.Code, w.Header())
		}
		body := w.Body.String()
		switch q {
		case "format=base64":
			if body != base64.StdEncoding.EncodeToString([]byte(second)) {
				t.Fatal(q)
			}
		case "format=mihomo":
			if !slices.Equal(subscriptionNames(t, body, true), subscriptionNames(t, second, false)) {
				t.Fatal(q)
			}
		default:
			if body != second {
				t.Fatal(q)
			}
		}
	}
	for _, q := range []string{"group=basic&seat=~second", "seat=~second&group=basic&seat=!idle"} {
		w := portalGet(h, portalSub+"?raw=1&"+q)
		if w.Body.String() != all.Body.String() || w.Header().Get("Subscription-Userinfo") != all.Header().Get("Subscription-Userinfo") {
			t.Fatal(q)
		}
	}
	for _, q := range []string{"seat=", "seat=&seat=&group=basic", "seat=~second&group="} {
		if w := portalGet(h, portalSub+"?raw=1&"+q); w.Code != 404 {
			t.Fatal(q, w.Code)
		}
	}
}

func TestSubscriptionGroups(t *testing.T) {
	s := nodeFixture(t)
	h := s.Public()
	portalExec(t, s, `DELETE FROM node_meta WHERE node_id='private-edge'`)
	checkSubscriptionNames(t, s, h, []string{"private-inbound"})
	portalExec(t, s, `INSERT INTO node_meta(node_id,region) VALUES('private-edge','香港'); UPDATE node_meta SET region='HK' WHERE node_id='private-backup'`)
	const special = "香港, 线路 3"
	for _, v := range []struct {
		member, group, node, tag string
		quota                    int64
	}{
		{"m", "middle", "private-edge", "second", 200},
		{"m", special, "private-backup", "private-inbound", 300},
		{"other", "other-only", "private-edge", "foreign", 400},
	} {
		seat, err := s.Open(t.Context(), Opening{MemberID: v.member, GroupID: v.group, Quota: v.quota, Expires: 1800000000000 + v.quota*1000})
		if err != nil {
			t.Fatal(err)
		}
		portalExec(t, s, `INSERT INTO routes VALUES(?,?,?,?)`, seat, v.group, v.node, v.tag)
		portalExec(t, s, `INSERT INTO endpoints(route,host,port,sni,public_key,short_id) VALUES(?,'example.invalid',443,'','','')`, seat)
		portalExec(t, s, `INSERT INTO assignments(id,seat_id,group_id,route_id,exit_policy,started_at) VALUES(?,?,?,?,'direct',1)`, seat, seat, v.group, seat)
		portalExec(t, s, `INSERT INTO policies(assignment,seat_id,route_id,exit_policy,state,payload) VALUES(?,?,?,'direct','applied','{}')`, seat, seat, seat)
		portalExec(t, s, `INSERT INTO identities VALUES(?,?,'')`, seat, seat)
	}
	portalExec(t, s, `UPDATE usage_periods SET upload_bytes=1,download_bytes=2,carried=3`)
	const first = "🇭🇰 private-inbound (basic)"
	const last = "🇭🇰 private-inbound (" + special + ")"
	checkSubscriptionNames(t, s, h, []string{first, "🇭🇰 second", last})
	uri := exportNode(t, h, portalSub, "basic", "vless")
	if !slices.Equal(subscriptionNames(t, uri, false), []string{first}) || portalGet(h, portalSub+"?raw=1&group=basic").Body.String() != uri {
		t.Fatal("unstable filtered node name")
	}
	all := portalGet(h, portalSub+"?raw=1").Header()
	if all.Get("Subscription-Userinfo") != "upload=3; download=15; total=600; expire=1800000200" {
		t.Fatal(all)
	}
	query := "?group=" + url.QueryEscape(special) + "&group=&group=basic&group=basic&group=other-only&group=retired"
	for _, tc := range []struct {
		path, ua, extra string
		yaml            bool
	}{
		{portalSub, "Clash", "", true},
		{portalSub, "curl", "", false},
		{strings.Replace(portalSub, "/sub/", "/mihomo/", 1), "", "", true},
		{portalSub, "", "&raw=1", false},
		{portalSub, "", "&format=base64", false},
		{portalSub, "", "&format=vless", false},
		{portalSub, "", "&format=mihomo", true},
	} {
		r := httptest.NewRequest("GET", tc.path+query+tc.extra, nil)
		r.Header.Set("Accept", "text/html")
		r.Header.Set("User-Agent", tc.ua)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		body := w.Body.String()
		if tc.extra == "&format=base64" {
			b, err := base64.StdEncoding.DecodeString(body)
			if err != nil {
				t.Fatal(err)
			}
			body = string(b)
		}
		if got := subscriptionNames(t, body, tc.yaml); w.Code != 200 || !slices.Equal(got, []string{first, last}) {
			t.Fatalf("%+v: %q", tc, got)
		}
		if w.Header().Get("Subscription-Userinfo") != "upload=2; download=10; total=400; expire=1800000300" || w.Header().Get("Profile-Title") != "Raydeck" || w.Header().Get("Profile-Web-Page-Url") != all.Get("Profile-Web-Page-Url") {
			t.Fatal(w.Header())
		}
	}
	for _, q := range []string{"raw=1&group=", "format=base64&group=&group=", "format=node", "format=node&group=basic&group=basic", "format=node&group=basic&group="} {
		if w := portalGet(h, portalSub+"?"+q); w.Code != 404 {
			t.Errorf("%s: %d", q, w.Code)
		}
	}
	if w := portalGet(h, portalSub+"?raw=1&group=other-only&group=retired"); w.Code != 200 || w.Body.Len() != 0 || w.Header().Get("Subscription-Userinfo") != "upload=0; download=0; total=0; expire=0" {
		t.Fatal("unmatched subscription must be empty")
	}
	portalExec(t, s, `INSERT INTO controller_settings VALUES('subscription_node_name_template','{protocol}')`)
	checkSubscriptionNames(t, s, h, []string{"VLESS (basic)", "VLESS (middle)", "VLESS (" + special + ")"})
	if got := subscriptionNames(t, exportNode(t, h, portalSub, "basic", "vless"), false); !slices.Equal(got, []string{"VLESS (basic)"}) {
		t.Fatal(got)
	}
	for _, path := range []string{portalSub, portalLookup, portalSub + "?format=telemetry", portalLookup + "?format=telemetry"} {
		sep := "?"
		if strings.Contains(path, "?") {
			sep = "&"
		}
		w := portalGet(h, path+sep+"group=basic")
		if w.Code != 200 || !strings.Contains(w.Body.String(), "middle") {
			t.Errorf("filtered portal %s", path)
		}
		checkNodePrivacy(t, w.Body.String())
	}
}
