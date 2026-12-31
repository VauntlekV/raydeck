package enroll

import (
	"context"
	"database/sql"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

func TestJoinStrictJSON(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	a := Authority{db: db}
	// Only a valid request should reach the ticket lookup.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	const body = `{"Ticket":"test","CSR":"YQ=="}`
	for _, tc := range []struct {
		body string
		want error
	}{
		{body + " \n", context.Canceled},
		{`{"Ticket":"test","CSR":"YQ==","extra":true}`, sql.ErrNoRows},
		{body + "{}", sql.ErrNoRows},
		{body + "garbage", sql.ErrNoRows},
	} {
		r := httptest.NewRequestWithContext(ctx, "POST", "/v1/enroll", strings.NewReader(tc.body))
		if _, err := a.join(r); !errors.Is(err, tc.want) {
			t.Errorf("join(%q) = %v, want %v", tc.body, err, tc.want)
		}
	}
}
