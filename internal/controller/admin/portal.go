package admin

import (
	"context"
	"database/sql"
	"encoding/json"
	"math"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"raydeck/internal/controller/subscriptions"
	"raydeck/internal/protocol"
)

// Reject address-shaped fragments even when embedded in a label or URL.
var portalAddress = regexp.MustCompile(`(?i)https?://|(?:[0-9]{1,3}\.){3}[0-9]{1,3}|::|(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|[a-z0-9-]+\.[a-z]{2,}\b|:\d{2,5}\b|\bport\s*[:=]?\s*\d{2,5}\b`)
var shortRegion = regexp.MustCompile(`^[A-Za-z]{2,3}$`)

type portalSecrets struct {
	ids, labels []string
}

func containsLabel(value, key string) bool {
	if key == "" {
		return false
	}
	alnum := func(b byte) bool { return b >= 'a' && b <= 'z' || b >= '0' && b <= '9' }
	for start := 0; start < len(value); {
		i := strings.Index(value[start:], key)
		if i < 0 {
			return false
		}
		i += start
		end := i + len(key)
		if (i == 0 || !alnum(value[i-1])) && (end == len(value) || !alnum(value[end])) {
			return true
		}
		start = i + 1
	}
	return false
}

func (secrets portalSecrets) clean(value string) string {
	value = strings.TrimSpace(value)
	if portalAddress.MatchString(value) {
		return ""
	}
	lower := strings.ToLower(value)
	for _, keys := range [][]string{secrets.ids, secrets.labels} {
		for _, key := range keys {
			if containsLabel(lower, key) {
				return ""
			}
		}
	}
	return value
}

func (secrets portalSecrets) region(value string) string {
	if shortRegion.MatchString(strings.TrimSpace(value)) {
		secrets.ids = nil
	}
	return secrets.clean(value)
}

func (secrets portalSecrets) exitName(o desiredOutbound, link subscriptions.PortalExitLink) string {
	name := secrets.clean(o.Name)
	lower := strings.ToLower(name)
	if name != "" && !containsLabel(lower, strings.ToLower(o.Tag)) && !containsLabel(lower, strings.ToLower(o.Address)) {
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

func portalPrefix(candidate, key string) bool {
	rest, ok := strings.CutPrefix(candidate, key)
	return ok && key != "" && len(rest) > 0 && strings.ContainsRune(" -_", rune(rest[0]))
}

// Only a unique exact identity or a unique unclaimed alias may be projected.
func portalMatch[T any](items []T, name func(*T) string, target portalNode, keys ...string) *T {
	var exact, prefix *T
	ambiguous := false
	for i := range items {
		candidate := strings.ToLower(strings.TrimSpace(name(&items[i])))
		if candidate == "" {
			continue
		}
		if owner, ok := target.owners[candidate]; ok && owner != target.id {
			continue
		}
		for _, alias := range keys {
			key := strings.ToLower(strings.TrimSpace(alias))
			if candidate == key {
				if exact != nil && exact != &items[i] {
					return nil
				}
				exact = &items[i]
				continue
			}
			if !portalPrefix(candidate, key) {
				continue
			}
			claimed := false
			for other, owner := range target.owners {
				if owner != target.id && len(other) >= len(key) && portalPrefix(candidate, other) {
					claimed = true
					break
				}
			}
			if claimed {
				continue
			}
			if prefix != nil && prefix != &items[i] {
				ambiguous = true
			}
			prefix = &items[i]
		}
	}
	if exact != nil {
		return exact
	}
	if ambiguous {
		return nil
	}
	return prefix
}

type portalNode struct {
	id, cn, region, status string
	probe                  *probeNode
	owners                 map[string]string
}

func loadPortalNodes(ctx context.Context, tx *sql.Tx, now int64, probes []probeNode) (map[string]portalNode, portalSecrets, error) {
	var secrets portalSecrets
	nodes, err := query(ctx, tx, `SELECT n.id,n.major,n.minor,n.last_seen,coalesce(m.ready,0),coalesce(meta.region,''),coalesce(c.cn,'')
 FROM nodes n LEFT JOIN managed_nodes m ON m.node_id=n.id LEFT JOIN node_meta meta ON meta.node_id=n.id
 LEFT JOIN node_certificates c ON c.node_id=n.id`, func(rows *sql.Rows, n *portalNode) error {
		var d nodeDetail
		if err := rows.Scan(&n.id, &d.Major, &d.Minor, &d.LastSeen, &d.Managed, &n.region, &n.cn); err != nil {
			return err
		}
		d.setStatus(time.UnixMilli(now))
		n.status = d.Status
		return nil
	})
	if err != nil {
		return nil, secrets, err
	}
	owners := map[string]string{}
	for _, n := range nodes {
		secrets.ids = append(secrets.ids, strings.ToLower(n.id))
		if n.cn != "" {
			secrets.labels = append(secrets.labels, strings.ToLower(n.cn))
		}
		for _, key := range []string{n.id, n.cn} {
			key = strings.ToLower(strings.TrimSpace(key))
			if key == "" {
				continue
			}
			if owner, ok := owners[key]; ok && owner != n.id {
				owners[key] = ""
			} else {
				owners[key] = n.id
			}
		}
	}
	byID := make(map[string]portalNode, len(nodes))
	for _, n := range nodes {
		n.owners = owners
		n.probe = portalMatch(probes, func(p *probeNode) string { return p.Name }, n, n.id, n.cn)
		byID[n.id] = n
	}
	return byID, secrets, nil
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
			old, ok := rows[slot]
			if slot == "" || old.CheckedAt > ping.CheckedAt {
				continue
			}
			if ok && old.CheckedAt == ping.CheckedAt && (old.LatencyMs != nil || ping.LatencyMs == nil) {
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
	}, target, aliases...)
}

type portalRouting struct {
	view    routingView
	secrets portalSecrets
	targets map[string]string
}

func loadPortalRouting(ctx context.Context, tx *sql.Tx, id string, secrets portalSecrets) (portalRouting, error) {
	r := portalRouting{secrets: secrets, targets: map[string]string{}}
	r.secrets.labels = slices.Clip(secrets.labels)
	rows, err := tx.QueryContext(ctx, `SELECT o.id,o.tag,o.address,coalesce(e.node_id,''),coalesce(m.source,'external')!='managed' OR (e.enabled=1 AND e.node_id!=?)
 FROM outbound_nodes a JOIN outbounds o ON o.id=a.outbound_id
 LEFT JOIN outbound_meta m ON m.outbound_id=o.id
 LEFT JOIN managed_exits e ON m.source='managed' AND e.id=m.managed_exit_id
 WHERE a.node_id=?`, id, id)
	if err != nil {
		return r, err
	}
	defer rows.Close()
	for rows.Next() {
		var key, tag, address, node string
		var enabled sql.NullBool
		if err := rows.Scan(&key, &tag, &address, &node, &enabled); err != nil {
			return r, err
		}
		r.secrets.labels = append(r.secrets.labels, strings.ToLower(tag), strings.ToLower(address))
		if enabled.Bool {
			r.targets[key] = node
		}
	}
	return r, rows.Err()
}

func portalExits(edge portalNode, seat Seat, inbound string, nodes map[string]portalNode, routing portalRouting) []subscriptions.PortalExitLink {
	view, secrets := routing.view, routing.secrets
	synced := view.AppliedHash != "" && view.AppliedHash == view.DesiredHash
	policy := ""
	if seat.SyncState == "applied" {
		policy = seat.Current.Exit
	}
	rules := map[string][]string{}
	for _, r := range view.DesiredRules {
		if !r.ActiveOnNode || len(r.MemberIDs) > 0 && !slices.Contains(r.MemberIDs, seat.MemberID) || len(r.InboundTags) > 0 && !slices.Contains(r.InboundTags, inbound) {
			continue
		}
		if !synced && !slices.ContainsFunc(view.LiveRules, func(live protocol.ActiveRuleReport) bool {
			return (live.RuleTag == r.ID || live.RuleTag == "raydeck:"+r.ID) &&
				live.OutboundTag != "" && live.OutboundTag == r.OutboundTag &&
				(len(live.InboundTag) == 0 || slices.Contains(live.InboundTag, inbound)) &&
				(len(live.User) == 0 || slices.Contains(live.User, "raydeck-"+seat.Current.ID+"@local.invalid"))
		}) {
			continue
		}
		names := rules[r.OutboundTag]
		if name := secrets.clean(r.Name); synced && name != "" && !slices.Contains(names, name) {
			names = append(names, name)
		}
		rules[r.OutboundTag] = names
	}
	if tag := view.DefaultOutbound; view.DefaultOutboundActive && tag != "" && tag != "direct" && tag != "block" {
		if synced {
			if !slices.Contains(rules[tag], "默认出口") {
				rules[tag] = append(rules[tag], "默认出口")
			}
		} else if slices.ContainsFunc(view.LiveRules, func(live protocol.ActiveRuleReport) bool {
			return (live.RuleTag == "default-outbound" || live.RuleTag == "raydeck:default-outbound") && live.OutboundTag == tag
		}) {
			rules[tag] = nil
		}
	}
	var out []subscriptions.PortalExitLink
	for _, b := range view.DesiredOutbounds {
		names, matched := rules[b.Tag]
		if b.Builtin || b.Tag == "" || b.Tag == "direct" || b.Tag == "block" || (!matched && b.Tag != policy) {
			continue
		}
		node, ok := routing.targets[b.ID]
		if !ok {
			continue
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
			exit := nodes[node]
			link.Region, link.Online, link.ExitMetrics = secrets.region(exit.region), exit.status == "online", exit.metrics()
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
	return out
}

func billingStatements(seats []Seat) []subscriptions.Statement {
	out := make([]subscriptions.Statement, len(seats))
	for i, v := range seats {
		out[i] = subscriptions.Statement{ID: v.ID, Group: v.GroupID, Quota: v.Quota, Upload: v.Upload, Download: v.Download, Remaining: v.Remaining, Carried: v.Carried, Expires: v.Expires, Reset: v.Reset, Sampled: v.LastSampled, Reasons: v.Reasons}
	}
	return out
}

func portalStatements(ctx context.Context, tx *sql.Tx, member string, seats []Seat, now int64, probes []probeNode) ([]subscriptions.Statement, error) {
	out := billingStatements(seats)
	var nodes map[string]portalNode
	var secrets portalSecrets
	views := map[string]portalRouting{}
	for i, v := range seats {
		st := &out[i]
		if v.Current == nil {
			continue
		}
		if v.MemberID != member {
			return nil, ErrInput
		}
		if nodes == nil {
			var err error
			nodes, secrets, err = loadPortalNodes(ctx, tx, now, probes)
			if err != nil {
				return nil, err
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
		edge := nodes[id]
		routing, ok := views[id]
		if !ok {
			routing, err = loadPortalRouting(ctx, tx, id, secrets)
			if err != nil {
				return nil, err
			}
			views[id] = routing
		}
		var carrier protocol.CarrierRouteReport
		if err := json.Unmarshal(carrierJSON, &carrier); err != nil {
			return nil, err
		}
		st.Node = &subscriptions.PortalNodeProbe{Region: routing.secrets.region(edge.region), Status: edge.status, Metrics: edge.metrics(), Carriers: edge.carriers(carrier.Routes, routing.secrets), CarrierProbedAt: at}
		if v.EffectiveRoute == nil {
			continue
		}
		if routing.view.NodeID == "" {
			routing.view, _, err = compileRouting(ctx, tx, id, now)
			if err != nil {
				return nil, err
			}
			views[id] = routing
		}
		st.Exits = portalExits(edge, v, inbound, nodes, routing)
	}
	return out, nil
}
