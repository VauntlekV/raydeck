package main

import (
	"golang.org/x/net/websocket"
	"io"
	"net"
	"net/http"
	"time"
)

// Only the fixed, authenticated enrollment listener is reachable here.
func agentSocket(public http.Handler) http.Handler {
	return socketHandler(public, "127.0.0.1:18444")
}
func socketHandler(public http.Handler, addr string) http.Handler {
	mux := http.NewServeMux()
	slots := make(chan struct{}, 128)
	mux.Handle("GET /agent", websocket.Server{Handler: func(ws *websocket.Conn) {
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			return
		}
		ws.PayloadType = websocket.BinaryFrame
		ws.MaxPayloadBytes = 64 << 10
		conn, e := net.DialTimeout("tcp", addr, 3*time.Second)
		if e != nil {
			return
		}
		defer conn.Close()
		_ = ws.SetDeadline(time.Time{})
		go func() { io.Copy(conn, ws); conn.Close() }()
		io.Copy(ws, conn)
	}})
	mux.Handle("/", public)
	return mux
}
