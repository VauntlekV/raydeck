package tests

import (
	"bytes"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"slices"
	"testing"
	"time"

	"raydeck/internal/protocol"
)

type nodeClient struct {
	t    *testing.T
	url  string
	http *http.Client
}

func testNode(t *testing.T, url string, cfg *tls.Config) nodeClient {
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: cfg}, Timeout: 5 * time.Second}
	t.Cleanup(client.CloseIdleConnections)
	return nodeClient{t, url, client}
}

func (c nodeClient) exchange(path string, input, output any, want int) {
	c.t.Helper()
	method := http.MethodPost
	var body bytes.Buffer
	if input == nil {
		method = http.MethodGet
	} else if err := json.NewEncoder(&body).Encode(input); err != nil {
		c.t.Fatal(err)
	}
	req, err := http.NewRequestWithContext(c.t.Context(), method, c.url+path, &body)
	if err != nil {
		c.t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if path == protocol.PullPath {
		req.Header.Set("X-Raydeck-Wait", "1")
	}
	res, err := c.http.Do(req)
	if err != nil {
		if want == 0 {
			return
		}
		c.t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != want {
		c.t.Fatalf("%s: got %d, want %d", path, res.StatusCode, want)
	}
	if output != nil {
		if path == protocol.ConfigPath && res.Header.Get("Raydeck-Port-Errors") != "1" {
			c.t.Fatal("missing port error support")
		}
		dec := json.NewDecoder(res.Body)
		dec.DisallowUnknownFields()
		if err := dec.Decode(output); err != nil {
			c.t.Fatal(err)
		}
	}
}

func (c nodeClient) hello(h protocol.Hello) protocol.Hello {
	c.t.Helper()
	var reply protocol.Hello
	c.exchange(protocol.Path, h, &reply, 200)
	if reply.Major != protocol.Major || reply.Minor != min(h.Minor, protocol.Minor) || !slices.Equal(reply.Capabilities, h.Capabilities) {
		c.t.Fatalf("unexpected negotiation: %+v", reply)
	}
	return reply
}
