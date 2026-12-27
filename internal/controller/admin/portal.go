package admin

import (
	"context"
	"database/sql"
	"encoding/json"
	"math"
	"net"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"raydeck/internal/controller/subscriptions"
	"raydeck/internal/protocol"
)

// Reject address-shaped fragments even when embedded in a label or URL.
var portalAddress = regexp.MustCompile(`(?i)(?:[0-9]{1,3}\.){3}[0-9]{1,3}|::|(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}`)

type portalSecrets []string

func (secrets portalSecrets) clean(value string) string {
	value = strings.TrimSpace(value)
	if portalAddress.MatchString(value) {
		return ""
	}
	lower := strings.ToLower(value)
	for _, key := range secrets {
		if key != "" && strings.Contains(lower, key) {
			return ""
		}
	}
	return value
}

func (secrets portalSecrets) exitName(o desiredOutbound, link subscriptions.PortalExitLink) string {
	name := secrets.clean(o.Name)
	port := strconv.Itoa(o.Port)
	if name != "" && !strings.EqualFold(name, o.Tag) && !strings.EqualFold(name, o.Address) && !strings.EqualFold(name, net.JoinHostPort(o.Address, port)) && !strings.EqualFold(name, o.Address+":"+port) {
		return name
	}
	if !link.Managed {
		return "自定义出口"
	}
	if link.Region != "" {
		return link.Region
	}
	return "托管落地"
}

// Exact identities take precedence over a single delimited alias.
func portalMatch[T any](items []T, name func(*T) string, keys ...string) *T {
	var prefix *T
	ambiguous := false
	for _, alias := range keys {
		key := strings.ToLower(strings.TrimSpace(alias))
		if key == "" {
			continue
		}
		for i := range items {
			candidate := strings.ToLower(strings.TrimSpace(name(&items[i])))
			if candidate == key {
				return &items[i]
			}
			if rest, ok := strings.CutPrefix(candidate, key); ok && len(rest) > 0 && strings.ContainsRune(" -_", rune(rest[0])) {
				if prefix != nil && prefix != &items[i] {
					ambiguous = true
				}
				prefix = &items[i]
			}
		}
	}
	if ambiguous {
		return nil
	}
	return prefix
}

// Keep node identities and probe names on the controller side of the projection.
type portalNode struct {
	id, cn, region, status string
	probe                  *probeNode
}

func loadPortalNode(ctx context.Context, tx *sql.Tx, id string, now int64, probes []probeNode) (portalNode, error) {
	var d nodeDetail
	err := tx.QueryRowContext(ctx, `SELECT n.major,n.minor,n.last_seen,coalesce(m.ready,0),coalesce(meta.region,''),coalesce(c.cn,'')
 FROM nodes n LEFT JOIN managed_nodes m ON m.node_id=n.id LEFT JOIN node_meta meta ON meta.node_id=n.id
 LEFT JOIN node_certificates c ON c.node_id=n.id WHERE n.id=?`, id).Scan(&d.Major, &d.Minor, &d.LastSeen, &d.Managed, &d.Region, &d.CertificateID)
	if err != nil {
		return portalNode{}, err
	}
	d.setStatus(time.UnixMilli(now))
	n := portalNode{id: id, cn: d.CertificateID, region: d.Region, status: d.Status}
	n.probe = portalMatch(probes, func(p *probeNode) string { return p.Name }, n.id, n.cn)
	return n, nil
}

func (n portalNode) metrics() *subscriptions.PortalProbeMetrics {
	p := n.probe
	if p == nil {
		return nil
	}
	out := &subscriptions.PortalProbeMetrics{Online: p.Online, UpdatedAt: p.LastSeen}
	pct := func(v float64) float64 { return math.Round(min(100, max(0, v))*10) / 10 }
	if m := p.Metrics; m != nil && p.Online {
		out.CPU = pct(m.CPU)
		if m.MemoryTotal > 0 {
			out.MemoryPct = pct(100 * float64(m.Memory) / float64(m.MemoryTotal))
		}
		out.NetRxBps, out.NetTxBps = m.NetRX, m.NetTX
	}
	return out
}

var carrierV6 = regexp.MustCompile(`(?i)v6|(?:电信|联通|移动|ct|cu|cm|cmcc|ctcc|chinanet|unicom|mobile)6\b`)
var portalCarriers = []struct {
	code, label string
	pattern     *regexp.Regexp
}{
	{"ct", "电信", regexp.MustCompile(`(?i)电信|\b(?:ct|ctcc|chinanet)(?:v?[46])?\b`)},
	{"cu", "联通", regexp.MustCompile(`(?i)联通|\b(?:cu|unicom)(?:v?[46])?\b`)},
	{"cm", "移动", regexp.MustCompile(`(?i)移动|\b(?:cm|cmcc|mobile)(?:v?[46])?\b`)},
}

func carrierSlot(name string) string {
	for _, c := range portalCarriers {
		if c.pattern.MatchString(name) {
			if carrierV6.MatchString(name) {
				return c.code + "6"
			}
			return c.code + "4"
		}
	}
	return ""
}

func (n portalNode) carriers(routes []protocol.CarrierRouteEntry, secrets portalSecrets) []subscriptions.PortalCarrierRow {
	rows := make(map[string]subscriptions.PortalCarrierRow)
	if p := n.probe; p != nil && p.Online {
		for _, ping := range p.Pings {
			slot := carrierSlot(ping.Name)
			if _, ok := rows[slot]; ok || slot == "" {
				continue
			}
			row := subscriptions.PortalCarrierRow{LatencyMs: ping.LatencyMs, Loss: ping.Loss, CheckedAt: ping.CheckedAt}
			for _, sample := range ping.History[max(0, len(ping.History)-10):] {
				row.History = append(row.History, subscriptions.PortalPingSample(sample))
			}
			if len(row.History) == 0 && ping.CheckedAt > 0 {
				row.History = []subscriptions.PortalPingSample{{TS: ping.CheckedAt, LatencyMs: ping.LatencyMs}}
			}
			rows[slot] = row
		}
	}
	for _, r := range routes {
		row := rows[r.Slot]
		if line := secrets.clean(r.Line); line != "" && line != "未知" && utf8.RuneCountInString(line) <= 32 {
			row.Line, row.Tier = line, r.Tier
		}
		rows[r.Slot] = row
	}
	var out []subscriptions.PortalCarrierRow
	for _, family := range []string{"4", "6"} {
		for _, c := range portalCarriers {
			slot := c.code + family
			if row, ok := rows[slot]; ok {
				row.Slot, row.Label, row.IPv6 = slot, c.label, family == "6"
				out = append(out, row)
			}
		}
	}
	return out
}

func (n portalNode) pingTo(target portalNode) *probePing {
	if n.probe == nil || !n.probe.Online {
		return nil
	}
	aliases := []string{target.id, target.cn}
	if target.probe != nil {
		aliases = append(aliases, target.probe.Name)
	}
	return portalMatch(n.probe.Pings, func(p *probePing) string {
		if p.CheckedAt == 0 || carrierSlot(p.Name) != "" {
			return ""
		}
		return p.Name
	}, aliases...)
}

func portalExits(ctx context.Context, tx *sql.Tx, edge portalNode, seat Seat, inbound string, now int64, probes []probeNode, secrets portalSecrets, view routingView) ([]subscriptions.PortalExitLink, error) {
	synced := view.AppliedHash != "" && view.AppliedHash == view.DesiredHash
	policy := ""
	if synced || seat.SyncState == "applied" {
		policy = seat.Current.Exit
	}
	rules := map[string][]string{}
	for _, r := range view.DesiredRules {
		if !r.ActiveOnNode || len(r.MemberIDs) > 0 && !slices.Contains(r.MemberIDs, seat.MemberID) || len(r.InboundTags) > 0 && !slices.Contains(r.InboundTags, inbound) {
			continue
		}
		if !synced && !slices.ContainsFunc(view.LiveRules, func(live protocol.ActiveRuleReport) bool {
			return (live.RuleTag == r.ID || live.RuleTag == "raydeck:"+r.ID) &&
				(live.OutboundTag == "" || live.OutboundTag == r.OutboundTag) &&
				(len(live.InboundTag) == 0 || slices.Contains(live.InboundTag, inbound)) &&
				(len(live.User) == 0 || slices.Contains(live.User, "raydeck-"+seat.Current.ID+"@local.invalid"))
		}) {
			continue
		}
		names := rules[r.OutboundTag]
		if name := secrets.clean(r.Name); name != "" && !slices.Contains(names, name) {
			names = append(names, name)
		}
		rules[r.OutboundTag] = names
	}
	var out []subscriptions.PortalExitLink
	for _, b := range view.DesiredOutbounds {
		names, matched := rules[b.Tag]
		if b.Builtin || b.Tag == "" || b.Tag == "direct" || b.Tag == "block" || (!matched && b.Tag != policy) {
			continue
		}
		var node string
		err := tx.QueryRowContext(ctx, `SELECT coalesce(e.node_id,'') FROM outbounds o
 LEFT JOIN outbound_meta m ON m.outbound_id=o.id
 LEFT JOIN managed_exits e ON m.source='managed' AND e.id=m.managed_exit_id
 WHERE o.id=? AND (coalesce(m.source,'external')!='managed' OR (e.enabled=1 AND e.node_id!=?))`, b.ID, edge.id).Scan(&node)
		if err == sql.ErrNoRows {
			continue
		}
		if err != nil {
			return nil, err
		}
		link := subscriptions.PortalExitLink{Rules: names, Managed: node != ""}
		for _, p := range view.LiveOutbounds {
			if p.Tag == b.Tag {
				link.Probed, link.Reachable, link.LatencyMs = true, p.Reachable, p.LatencyMs
				link.Loss, link.TxBps, link.RxBps, link.CheckedAt = p.Loss, p.TxBps, p.RxBps, p.CheckedAt
				break
			}
		}
		link.Online = link.Reachable
		if link.Managed {
			exit, err := loadPortalNode(ctx, tx, node, now, probes)
			if err != nil {
				return nil, err
			}
			link.Region, link.Online, link.ExitMetrics = secrets.clean(exit.region), exit.status == "online", exit.metrics()
			if !link.Probed {
				p := exit.pingTo(edge)
				if p == nil {
					p = edge.pingTo(exit)
				}
				if p != nil {
					link.Probed, link.Reachable, link.Loss, link.CheckedAt = true, p.LatencyMs != nil, &p.Loss, p.CheckedAt
					if p.LatencyMs != nil {
						link.LatencyMs = int64(math.Round(*p.LatencyMs))
					}
				}
			}
		}
		link.Name = secrets.exitName(b, link)
		out = append(out, link)
	}
	return out, nil
}

func portalStatements(ctx context.Context, tx *sql.Tx, member string, seats []Seat, now int64, probes []probeNode) ([]subscriptions.Statement, error) {
	out := make([]subscriptions.Statement, len(seats))
	var secrets portalSecrets
	views := map[string]routingView{}
	for i, v := range seats {
		st := &out[i]
		*st = subscriptions.Statement{Group: v.GroupID, Quota: v.Quota, Upload: v.Upload, Download: v.Download, Remaining: v.Remaining, Carried: v.Carried, Expires: v.Expires, Reset: v.Reset, Sampled: v.LastSampled, Reasons: v.Reasons}
		if v.Current == nil {
			continue
		}
		if v.MemberID != member {
			return nil, ErrInput
		}
		if secrets == nil {
			ids, err := query(ctx, tx, "SELECT id FROM nodes UNION ALL SELECT cn FROM node_certificates", scanString)
			if err != nil {
				return nil, err
			}
			for _, id := range ids {
				secrets = append(secrets, strings.ToLower(id))
			}
		}
		var id, inbound string
		var carrierJSON []byte
		var at int64
		err := tx.QueryRowContext(ctx, `SELECT r.node_id,r.inbound_tag,coalesce(c.probed_at,0),coalesce(c.payload_json,'{}')
 FROM routes r LEFT JOIN node_carrier_routes c ON c.node_id=r.node_id WHERE r.id=?`, v.Current.RouteID).Scan(&id, &inbound, &at, &carrierJSON)
		if err != nil {
			return nil, err
		}
		edge, err := loadPortalNode(ctx, tx, id, now, probes)
		if err != nil {
			return nil, err
		}
		var carrier protocol.CarrierRouteReport
		if json.Unmarshal(carrierJSON, &carrier) != nil {
			carrier.Routes = nil
		}
		st.Node = &subscriptions.PortalNodeProbe{Region: secrets.clean(edge.region), Status: edge.status, Metrics: edge.metrics(), Carriers: edge.carriers(carrier.Routes, secrets), CarrierProbedAt: at}
		if v.EffectiveRoute == nil {
			continue
		}
		view, ok := views[id]
		if !ok {
			view, _, err = compileRouting(ctx, tx, id, now)
			if err != nil {
				return nil, err
			}
			views[id] = view
		}
		st.Exits, err = portalExits(ctx, tx, edge, v, inbound, now, probes, secrets, view)
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}
