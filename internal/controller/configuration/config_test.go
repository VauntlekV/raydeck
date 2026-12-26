package configuration

import (
	"database/sql"
	"testing"

	_ "modernc.org/sqlite"
)

func TestEmptyInbounds(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`CREATE TABLE routes(id,node_id,inbound_tag); CREATE TABLE endpoints(route,protocol);
 INSERT INTO routes VALUES(1,'used','raydeck-in'),(2,'other','raydeck-in');
 INSERT INTO endpoints VALUES(2,'trojan')`); err != nil {
		t.Fatal(err)
	}
	const empty = `{"inbounds":[],"outbounds":[{"protocol":"freedom"}]}`
	if err := Validate(t.Context(), tx, "new", empty); err != nil {
		t.Fatal(err)
	}
	if Validate(t.Context(), tx, "used", empty) != Invalid {
		t.Fatal("missing route inbound accepted")
	}
	for _, proto := range []string{"vless", "trojan", "vmess", "shadowsocks", "hysteria", "socks"} {
		body := `{"inbounds":[{"tag":"raydeck-in","protocol":"` + proto + `","settings":{"clients":[]}}],"outbounds":[{"protocol":"freedom"}]}`
		if err := Validate(t.Context(), tx, "used", body); (err == nil) != (proto == "vless") {
			t.Fatal(proto, err)
		}
		if err := Validate(t.Context(), tx, "other", body); (err == nil) != (proto == "trojan") {
			t.Fatal(proto, err)
		}
	}
	for _, body := range []string{
		`{"inbounds":[],"outbounds":[{"settings":{"echServerKeys":"secret"}}]}`,
		`{"inbounds":[],"outbounds":[{"settings":{"mldsa65Seed":"secret"}}]}`,
		`{"inbounds":[{"tag":"raydeck-in","protocol":"vless","settings":{"decryption":"secret"}}],"outbounds":[{}]}`,
		`{"inbounds":[],"outbounds":[{"settings":{"PrivateKey":"secret"}}]}`,
		`{"inbounds":[],"outbounds":[{"key":["-----BEGIN EC PRIVATE KEY-----"]}]}`, `{"outbounds":[{}]}`, `{"inbounds":null,"outbounds":[{}]}`} {
		if Validate(t.Context(), tx, "new", body) != Invalid {
			t.Fatal(body)
		}
	}
}
