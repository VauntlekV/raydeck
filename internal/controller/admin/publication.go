package admin

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"raydeck/internal/controller/subscriptions"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

type links struct {
	PublicOrigin string `json:"publicOrigin"`
	Subscription string `json:"subscription"`
	Lookup       string `json:"lookup"`
	Fetched      int64  `json:"fetched"`
}

func (s Service) links(ctx context.Context, member, reset string) (links, error) {
	l := links{PublicOrigin: s.origin().Origin}
	err := s.write(ctx, func(tx *sql.Tx, _ time.Time) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO access_links(member,subscription,lookup) SELECT id,?,? FROM members WHERE id=?
 ON CONFLICT(member) DO NOTHING`, rand.Text(), rand.Text(), member)
		if err != nil {
			return err
		}
		switch reset {
		case "subscription":
			_, err = tx.ExecContext(ctx, "UPDATE access_links SET subscription=?,fetched=0 WHERE member=?", rand.Text(), member)
		case "lookup":
			_, err = tx.ExecContext(ctx, "UPDATE access_links SET lookup=? WHERE member=?", rand.Text(), member)
		case "":
		default:
			return ErrInput
		}
		if err != nil {
			return err
		}
		return tx.QueryRowContext(ctx, "SELECT subscription,lookup,fetched FROM access_links WHERE member=?", member).Scan(&l.Subscription, &l.Lookup, &l.Fetched)
	})
	return l, err
}

func (s Service) publicationRoutes(m *http.ServeMux) {
	m.HandleFunc("POST /members/{id}/links", func(w http.ResponseWriter, r *http.Request) {
		if v, ok := read[struct {
			Reset string `json:"reset"`
		}](w, r); ok {
			l, e := s.links(r.Context(), r.PathValue("id"), v.Reset)
			result(w, l, e)
		}
	})
	s.endpointRoutes(m)
	m.HandleFunc("GET /members/{id}/preview", func(w http.ResponseWriter, r *http.Request) {
		var token string
		if e := s.DB.QueryRowContext(r.Context(), "SELECT subscription FROM access_links WHERE member=?", r.PathValue("id")).Scan(&token); e != nil {
			fail(w, e)
			return
		}
		data, e := s.publicData(r.Context(), "sub", token, nil, nil, false, nil)
		result(w, string(data), e)
	})
	s.configRoutes(m)
}

func publicKind(r *http.Request, path string) string {
	q := r.URL.Query()
	if q.Get("format") == "node" {
		switch path {
		case "sub":
			return "sub_node"
		case "lookup":
			return ""
		}
	}
	if (path == "sub" || path == "lookup") && q.Get("format") == "telemetry" {
		return path + "_telemetry"
	}
	html := strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/html")
	if path == "lookup" && html {
		return "html"
	}
	if path != "sub" {
		return path
	}
	ua := strings.ToLower(r.UserAgent())
	match := func(clients ...string) bool {
		return slices.ContainsFunc(clients, func(c string) bool { return strings.Contains(ua, c) })
	}
	switch {
	case q.Get("format") == "vless", q.Get("format") == "base64":
		return q.Get("format")
	case q.Get("format") == "mihomo" || match("clash", "mihomo", "stash", "flclash", "meta"):
		return "mihomo"
	case q.Get("raw") == "1" || !html || match("v2ray", "shadowrocket", "sing-box", "surge", "quantumult", "nekobox", "hiddify", "loon", "karing", "curl", "wget"):
		return "sub"
	default:
		return "unified"
	}
}

func userInfo(seats []Seat, now int64) string {
	var up, down, total, expire int64
	var unlimited bool
	active := slices.ContainsFunc(seats, func(v Seat) bool { return v.Expires == 0 || v.Expires > now })
	for _, v := range seats {
		if active && v.Expires > 0 && v.Expires <= now {
			continue
		}
		up = satAdd(up, v.Upload)
		down = satAdd(satAdd(down, v.Download), v.Carried)
		unlimited = unlimited || v.Quota == 0
		total = satAdd(total, v.Quota)
		if v.Expires > 0 && (expire == 0 || v.Expires < expire) {
			expire = v.Expires
		}
	}
	if unlimited {
		total = 0
	}
	return fmt.Sprintf("upload=%d; download=%d; total=%d; expire=%d", up, down, total, expire/1000)
}

var publicToken = regexp.MustCompile("^[A-Z2-7]{26,64}$")

func (s Service) Public() http.Handler {
	var mu sync.Mutex
	var minute int64
	hits := make(map[netip.Addr]int)
	allow := func(r *http.Request) bool {
		peer, _ := netip.ParseAddrPort(r.RemoteAddr)
		ip := peer.Addr().Unmap()
		if ip.IsLoopback() {
			if real, err := netip.ParseAddr(r.Header.Get("X-Real-IP")); err == nil {
				ip = real.Unmap()
			}
		}
		mu.Lock()
		defer mu.Unlock()
		if now := time.Now().Unix() / 60; now != minute {
			clear(hits)
			minute = now
		}
		if hits[ip] >= 120 || hits[ip] == 0 && len(hits) >= 4096 {
			return false
		}
		hits[ip]++
		return true
	}
	m := http.NewServeMux()
	for _, path := range []string{"sub", "mihomo", "lookup"} {
		m.HandleFunc("GET /"+path+"/{token}", func(w http.ResponseWriter, r *http.Request) {
			if !allow(r) {
				w.WriteHeader(429)
				return
			}
			if !publicToken.MatchString(r.PathValue("token")) {
				http.NotFound(w, r)
				return
			}
			kind := publicKind(r, path)
			if kind == "" {
				http.NotFound(w, r)
				return
			}
			q := r.URL.Query()
			data, e := s.publicData(r.Context(), kind, r.PathValue("token"), q["group"], q["seat"], r.Method == "GET", w.Header())
			if e != nil {
				if errors.Is(e, sql.ErrNoRows) || errors.Is(e, ErrInput) {
					http.NotFound(w, r)
				} else {
					w.WriteHeader(http.StatusInternalServerError)
				}
				return
			}
			if kind == "html" || kind == "unified" {
				kind = "html"
				w.Header().Set("Content-Security-Policy", "default-src 'none'; connect-src 'self'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
			}
			if kind == "sub_node" || kind == "sub_telemetry" || kind == "lookup_telemetry" {
				kind = "lookup"
			}
			media := map[string]string{"sub": "text/plain; charset=utf-8", "base64": "text/plain; charset=utf-8", "vless": "text/plain; charset=utf-8", "mihomo": "application/yaml", "lookup": "application/json", "html": "text/html; charset=utf-8"}[kind]
			w.Header().Set("Content-Type", media)
			w.Write(data)
		})
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		m.ServeHTTP(w, r)
	})
}

func appliedClient(ctx context.Context, tx *sql.Tx, v Seat, nameTemplate string) (*subscriptions.Client, error) {
	if v.EffectiveRoute == nil {
		return nil, nil
	}
	var c subscriptions.Client
	var inboundTag, region, nodeID string
	err := tx.QueryRowContext(ctx, `SELECT r.node_id,r.inbound_tag,coalesce(m.region,''),e.host,e.port,e.sni,e.public_key,e.short_id,e.transport,e.client_flow,e.x_path,e.x_host,e.x_mode,i.uuid,i.flow,`+endpointV2Columns+` FROM identities i JOIN policies p USING(assignment) JOIN endpoints e ON e.route=p.route_id
 JOIN routes r ON r.id=p.route_id LEFT JOIN node_meta m ON m.node_id=r.node_id
 WHERE p.assignment=? AND p.revoked=0 AND p.state='applied'`, v.Current.ID).Scan(append([]any{&nodeID, &inboundTag, &region, &c.Host, &c.Port, &c.SNI, &c.PublicKey, &c.ShortID, &c.Transport, &c.ClientFlow, &c.XPath, &c.XHost, &c.XMode, &c.UUID, &c.Flow}, endpointV2Scan(&c.Endpoint)...)...)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if c.Protocol == "" {
		c.Protocol = "vless"
	}
	switch c.ClientFlow {
	case "none":
		c.Flow = ""
	case "xtls-rprx-vision":
		c.Flow = c.ClientFlow
	}
	if c.Protocol != "vless" || c.Transport != "tcp" {
		c.Flow = ""
	}
	if c.Flow != "" && c.SNI == "" {
		return nil, nil
	}
	if nameTemplate != "" {
		c.Name = subscriptions.FormatNodeName(nameTemplate, subscriptions.NodeNameContext{
			Region: region, InboundTag: inboundTag, GroupID: v.GroupID, NodeID: nodeID, Protocol: c.Protocol, Transport: c.Transport,
		})
	}
	return &c, nil
}

// Resolve collisions across all active clients before filtering by group or protocol.
func appliedClients(ctx context.Context, tx *sql.Tx, seats []Seat) ([]subscriptions.Client, []int, error) {
	nameTemplate, _, err := LoadNodeNameTemplate(ctx, tx)
	if err != nil {
		return nil, nil, err
	}
	var clients []subscriptions.Client
	var groups []string
	var seatIndices []int
	for i, v := range seats {
		c, err := appliedClient(ctx, tx, v, nameTemplate)
		if err != nil {
			return nil, nil, err
		}
		if c != nil {
			clients = append(clients, *c)
			groups = append(groups, v.GroupID)
			seatIndices = append(seatIndices, i)
		}
	}
	subscriptions.DisambiguateNames(clients, groups)
	return clients, seatIndices, nil
}

func (s Service) publicData(ctx context.Context, kind, token string, groups, seatIDs []string, track bool, header http.Header) ([]byte, error) {
	if kind == "sub_node" && (len(groups)+len(seatIDs) != 1 || !valid(groups...) || !valid(seatIDs...)) {
		return nil, ErrInput
	}
	q := "SELECT member FROM access_links WHERE subscription=?"
	if kind == "lookup" || kind == "html" || kind == "lookup_telemetry" {
		q = "SELECT member FROM access_links WHERE lookup=?"
	}
	telemetry := kind == "sub_telemetry" || kind == "lookup_telemetry"
	portal := telemetry || kind == "html" || kind == "unified"
	var probes []probeNode
	if telemetry {
		// Authenticate before refreshing, then revalidate in the snapshot after the network wait.
		var assigned bool
		if err := s.DB.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM active_seats s JOIN assignments a ON a.seat_id=s.id
 WHERE a.ended_at IS NULL AND s.member_id=(`+q+`))`, token).Scan(&assigned); err != nil {
			return nil, err
		}
		if assigned {
			probes, _ = s.cachedMonitorNodes(ctx, true)
		}
	}
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: portal || kind == "lookup" || kind == "sub_node"})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var member string
	if err = tx.QueryRowContext(ctx, q, token).Scan(&member); err != nil {
		return nil, err
	}
	now := s.Now().UnixMilli()
	seats, err := listSeats(ctx, tx, member, "", now)
	if err != nil {
		return nil, err
	}
	if kind == "lookup" {
		return json.Marshal(billingStatements(seats))
	}
	origin := s.origin().Origin
	subURL := origin + "/sub/" + token
	if portal {
		if !telemetry && slices.ContainsFunc(seats, func(v Seat) bool { return v.Current != nil }) {
			probes, _ = s.cachedMonitorNodes(ctx, false)
		}
		out, err := portalStatements(ctx, tx, member, seats, now, probes)
		if err != nil {
			return nil, err
		}
		if kind == "unified" || kind == "sub_telemetry" {
			for i, v := range seats {
				c, err := appliedClient(ctx, tx, v, "")
				if err != nil {
					return nil, err
				}
				if c != nil {
					out[i].NodeExportable = true
					out[i].NodeProtocol = c.Protocol
					out[i].NodeTransport = c.Transport
				}
			}
		}
		data, err := json.Marshal(subscriptions.PortalTelemetry{GeneratedAt: now, MonitorAvailable: probes != nil, Statements: out})
		if err != nil || telemetry {
			return data, err
		}
		page := subscriptions.LookupData{Statements: out, GeneratedAt: now, NodeCount: len(out), Unified: kind == "unified", TelemetryJSON: string(data), TelemetryURL: "?format=telemetry"}
		if page.Unified {
			page.SubscriptionURL = subURL
			page.MihomoURL = origin + "/mihomo/" + token
			page.RawURL = subURL + "?raw=1"
			page.Base64URL = subURL + "?format=base64"
			page.VlessURL = subURL + "?format=vless"
		}
		return subscriptions.LookupPage(page)
	}
	filter := func(values []string) map[string]bool {
		set := make(map[string]bool)
		for _, value := range values {
			if value != "" {
				set[value] = true
			}
		}
		return set
	}
	selectedGroups, selectedIDs := filter(groups), filter(seatIDs)
	if groups != nil && len(selectedGroups) == 0 || seatIDs != nil && len(selectedIDs) == 0 {
		return nil, ErrInput
	}
	selected := func(v Seat) bool {
		return groups == nil && seatIDs == nil || selectedGroups[v.GroupID] || selectedIDs[v.ID]
	}
	var selectedSeats []Seat
	for _, v := range seats {
		if selected(v) {
			selectedSeats = append(selectedSeats, v)
		}
	}
	clients, seatIndices, err := appliedClients(ctx, tx, seats)
	if err != nil {
		return nil, err
	}
	list := clients[:0]
	for i, c := range clients {
		seat := seats[seatIndices[i]]
		if !selected(seat) || kind == "vless" && c.Protocol != "vless" {
			continue
		}
		if kind == "sub_node" {
			uri := c.Link()
			if uri == "" {
				return nil, sql.ErrNoRows
			}
			return json.Marshal(map[string]string{"id": seat.ID, "group": seat.GroupID, "protocol": c.Protocol, "uri": uri})
		}
		list = append(list, c)
	}
	if kind == "sub_node" {
		return nil, sql.ErrNoRows
	}
	var template string
	if kind == "mihomo" {
		err = tx.QueryRowContext(ctx, "SELECT yaml FROM subscription_templates WHERE id=1").Scan(&template)
		if err == sql.ErrNoRows {
			template = defaultTemplate
		} else if err != nil {
			return nil, err
		}
	}
	if track {
		if _, err = tx.ExecContext(ctx, "UPDATE access_links SET fetched=? WHERE member=?", now, member); err != nil {
			return nil, err
		}
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	if header != nil {
		header.Set("Subscription-Userinfo", userInfo(selectedSeats, now))
		header.Set("Profile-Title", "Raydeck")
		header.Set("Profile-Web-Page-Url", subURL)
	}
	if template != "" {
		return subscriptions.RenderTemplate(list, template), nil
	}
	if kind == "base64" {
		return subscriptions.RenderBase64(list), nil
	}
	return subscriptions.Render(list, kind == "mihomo"), nil
}
