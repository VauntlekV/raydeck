package main

import (
	"crypto/tls"
	"golang.org/x/net/websocket"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSocketForwardsBinary(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ready")) }))
	defer backend.Close()
	srv := httptest.NewTLSServer(socketHandler(http.NotFoundHandler(), backend.Listener.Addr().String()))
	defer srv.Close()
	config, e := websocket.NewConfig("wss"+strings.TrimPrefix(srv.URL, "https")+"/agent", srv.URL)
	if e != nil {
		t.Fatal(e)
	}
	config.TlsConfig = &tls.Config{RootCAs: srv.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs}
	ws, e := config.DialContext(t.Context())
	if e != nil {
		t.Fatal(e)
	}
	defer ws.Close()
	ws.PayloadType = websocket.BinaryFrame
	if _, e = io.WriteString(ws, "GET / HTTP/1.0\r\n\r\n"); e != nil {
		t.Fatal(e)
	}
	data, e := io.ReadAll(ws)
	if e != nil || !strings.HasSuffix(string(data), "ready") {
		t.Fatalf("socket forwarding: %q %v", data, e)
	}
}
