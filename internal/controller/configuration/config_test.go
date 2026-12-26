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
	if _, err := tx.Exec(`CREATE TABLE routes(node_id, inbound_tag); INSERT INTO routes VALUES('used','raydeck-in')`); err != nil {
		t.Fatal(err)
	}
	const empty = `{"inbounds":[],"outbounds":[{"protocol":"freedom"}]}`
	if err := Validate(t.Context(), tx, "new", empty); err != nil {
		t.Fatal(err)
	}
	if Validate(t.Context(), tx, "used", empty) != Invalid {
		t.Fatal("missing route inbound accepted")
	}
	for _, body := range []string{`{"outbounds":[{}]}`, `{"inbounds":null,"outbounds":[{}]}`} {
		if Validate(t.Context(), tx, "new", body) != Invalid {
			t.Fatal(body)
		}
	}
}
