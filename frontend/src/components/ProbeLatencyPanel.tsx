import type { CSSProperties } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Compass } from "lucide-react";
import type {
  CarrierRouteEntry,
  CarrierSlotKey,
  NodeCarrierRoutesView,
  NodeInfo,
  ProbeNode,
  ProbePing,
  ProbePingSample,
} from "../types";
import { formatRelative } from "../api";

export function ProbeBar({
  pct,
  warnAt,
  faultAt,
}: {
  pct: number;
  warnAt: number;
  faultAt: number;
}) {
  const lit = Math.round((Math.max(0, Math.min(100, pct)) / 100) * 8);
  const tone =
    pct >= faultAt ? "lit-fault" : pct >= warnAt ? "lit-signal" : "lit-neutral";
  return (
    <div
      className="seg-meter"
      style={{ gridTemplateColumns: "repeat(8, 1fr)", height: 6, gap: 2 }}
    >
      {Array.from({ length: 8 }, (_, i) => (
        <div
          key={i}
          style={{ "--seg-i": i } as CSSProperties}
          className={`seg-cell${i < lit ? ` ${tone}` : ""}`}
        />
      ))}
    </div>
  );
}

type CarrierPingRow = {
  slot: CarrierSlotKey;
  label: string;
  isV6: boolean;
  latencyMs: number | null;
  loss: number;
  checkedAt: number;
  history: ProbePingSample[];
};

const PING_SEGMENTS = 10;

const CARRIER_SLOT_META: Record<
  CarrierSlotKey,
  { label: string; isV6: boolean }
> = {
  ct4: { label: "电信", isV6: false },
  cu4: { label: "联通", isV6: false },
  cm4: { label: "移动", isV6: false },
  ct6: { label: "电信", isV6: true },
  cu6: { label: "联通", isV6: true },
  cm6: { label: "移动", isV6: true },
};

const CARRIER_ORDER: CarrierSlotKey[] = [
  "ct4",
  "cu4",
  "cm4",
  "ct6",
  "cu6",
  "cm6",
];

function classifyCarrierSlot(rawName: string): CarrierSlotKey | null {
  const name = rawName.replaceAll("_", " ");
  const isV6 = /v6|(?:电信|联通|移动|ct|cu|cm|cmcc|ctcc|chinanet|unicom|mobile)6\b/i.test(name);
  if (name.includes("电信") || /\b(?:ct|ctcc|chinanet)(?:v?[46])?\b/i.test(name))
    return isV6 ? "ct6" : "ct4";
  if (name.includes("联通") || /\b(?:cu|unicom)(?:v?[46])?\b/i.test(name))
    return isV6 ? "cu6" : "cu4";
  if (name.includes("移动") || /\b(?:cm|cmcc|mobile)(?:v?[46])?\b/i.test(name))
    return isV6 ? "cm6" : "cm4";
  return null;
}

function selectCarrierPings(
  pings: ProbePing[],
  routes: CarrierRouteEntry[],
): CarrierPingRow[] {
  const matched = new Map<CarrierSlotKey, CarrierPingRow>();
  for (const p of pings) {
    const slot = classifyCarrierSlot(p.name);
    if (!slot || matched.has(slot)) continue;
    const meta = CARRIER_SLOT_META[slot];
    matched.set(slot, {
      slot,
      label: meta.label,
      isV6: meta.isV6,
      latencyMs: p.latency_ms,
      loss: p.loss,
      checkedAt: p.checked_at,
      history:
        p.history && p.history.length > 0
          ? p.history
          : p.checked_at > 0
            ? [{ ts: p.checked_at, latency_ms: p.latency_ms }]
            : [],
    });
  }
  for (const { slot } of routes) {
    if (!matched.has(slot)) {
      matched.set(slot, {
        slot,
        ...CARRIER_SLOT_META[slot],
        latencyMs: null,
        loss: 0,
        checkedAt: 0,
        history: [],
      });
    }
  }
  const ordered: CarrierPingRow[] = [];
  for (const slot of CARRIER_ORDER) {
    const item = matched.get(slot);
    if (item) ordered.push(item);
  }
  return ordered;
}

function pingColor(ms: number | null): string {
  if (ms === null) return "var(--fault)";
  if (ms <= 60) return "var(--ping-fast)";
  if (ms <= 140) return "var(--ping-good)";
  if (ms <= 220) return "var(--ping-mid)";
  return "var(--ping-slow)";
}

function routeBadgeVariant(entry?: CarrierRouteEntry): string {
  if (!entry || !entry.line || entry.line === "未知") return "is-none";
  const up = entry.line.toUpperCase();
  if (
    up.includes("GIA") ||
    up.includes("CTG") ||
    up.includes("IEPL") ||
    up.includes("IPLC")
  ) {
    return "is-gia";
  }
  if (up.includes("9929") || up.includes("CUII")) return "is-9929";
  if (up.includes("CMIN2")) return "is-cmin2";
  if (entry.tier === "premium") return "is-gia";
  if (
    entry.tier === "optimized" ||
    up.includes("GT") ||
    up.includes("IIJ") ||
    up.includes("HKBN") ||
    entry.line.includes("软银")
  ) {
    return "is-opt";
  }
  if (entry.tier === "detour" || entry.line.includes("绕路")) return "is-detour";
  if (entry.tier === "unknown") return "is-none";
  return "is-std";
}

function formatSampleClock(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms + 8 * 3600 * 1000);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export function ProbeLatencyPanel({
  node,
  probe,
  carrierView,
  onProbeRoutes,
}: {
  node: NodeInfo;
  probe?: ProbeNode;
  carrierView?: NodeCarrierRoutesView;
  onProbeRoutes: (nodeId: string) => Promise<void>;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const animRef = useRef<{ down: boolean; until: number } | null>(null);
  const [scrolledDown, setScrolledDown] = useState(false);
  const [tracing, setTracing] = useState(false);

  const rows = useMemo(
    () =>
      selectCarrierPings(
        probe?.online ? probe.pings ?? [] : [],
        carrierView?.routes ?? [],
      ),
    [probe?.online, probe?.pings, carrierView?.routes],
  );
  const routeBySlot = useMemo(() => {
    const m = new Map<CarrierSlotKey, CarrierRouteEntry>();
    for (const r of carrierView?.routes ?? []) m.set(r.slot, r);
    return m;
  }, [carrierView?.routes]);

  const showViewport = node.status !== "waiting" && rows.length > 0;
  const canScroll = rows.length > 3;
  const hasV6 = rows.some((r) => r.isV6);
  const telemetryReady = Boolean(node.telemetryCapable);
  const busy = tracing || (telemetryReady && Boolean(carrierView?.probePending));
  const showTraceBtn = node.status === "online" && node.managed;
  const canTrace = showTraceBtn && telemetryReady;

  const scrollToEdge = useCallback((down: boolean) => {
    const el = listRef.current;
    if (!el) return;
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (maxScroll <= 0) return;
    const targetTop = down ? maxScroll : 0;
    const now = performance.now();
    if (
      animRef.current &&
      animRef.current.down === down &&
      now < animRef.current.until
    ) {
      return;
    }
    if (Math.abs(el.scrollTop - targetTop) <= 1) {
      animRef.current = null;
      setScrolledDown(down);
      return;
    }
    const reducedMotion = Boolean(
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
    );
    animRef.current = reducedMotion ? null : { down, until: now + 500 };
    setScrolledDown(down);
    el.scrollTo({
      top: targetTop,
      behavior: reducedMotion ? "auto" : "smooth",
    });
  }, []);

  useEffect(() => {
    if (!showViewport || !canScroll) {
      animRef.current = null;
      setScrolledDown(false);
      return;
    }
    const el = listRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.deltaY === 0 || Math.abs(e.deltaY) < Math.abs(e.deltaX)) {
        return;
      }
      if (e.deltaMode === 0 && Math.abs(e.deltaY) < 4) return;
      const maxScroll = el.scrollHeight - el.clientHeight;
      if (maxScroll <= 1) return;
      const down = e.deltaY > 0;
      const atEdge = down ? el.scrollTop >= maxScroll - 1 : el.scrollTop <= 1;
      if (atEdge) return;
      e.preventDefault();
      scrollToEdge(down);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [showViewport, canScroll, scrollToEdge]);

  const handleToggleScroll = () => {
    scrollToEdge(!scrolledDown);
  };

  const handleManualTrace = async () => {
    if (busy || !canTrace) return;
    setTracing(true);
    try {
      await onProbeRoutes(node.id);
    } finally {
      setTracing(false);
    }
  };

  if (node.status === "waiting") {
    return (
      <div className="probe-ping-box is-empty">
        <span className="spec-tag spec-tag-signal">等待执行安装命令</span>
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="probe-ping-box is-empty">
        <span style={{ fontSize: 12, color: "var(--ink-3)" }}>
          {busy
            ? "探测中"
            : !probe
              ? "未匹配探针 · 暂无三网延迟"
              : !probe.online
                ? "探针离线 · 暂无延迟样本"
                : "暂无三网探针延迟"}
        </span>
      </div>
    );
  }

  return (
    <div className="probe-ping-box">
      <div className="probe-ping-head">
        <span className="probe-ping-title">三网延迟 · 线路</span>
        <div className="probe-ping-head-actions">
          {showTraceBtn && (
            <button
              type="button"
              className="probe-ping-trace-btn"
              disabled={busy || !canTrace}
              onClick={() => void handleManualTrace()}
              title={
                !telemetryReady
                  ? "当前 Agent 版本过旧，不支持三网回程探测，请先升级 Agent"
                  : carrierView?.probedAt
                    ? `手动探测三网回程路由（每日自动 1 次 · 上次 ${formatRelative(carrierView.probedAt)}）`
                    : "手动探测三网回程路由（每日自动 1 次）"
              }
            >
              <Compass size={10.5} className={busy ? "hw-spin" : ""} />
              <span>{busy ? "探测中" : telemetryReady ? "测路由" : "需升级"}</span>
            </button>
          )}
          {canScroll ? (
            <button
              type="button"
              className="probe-ping-toggle mono"
              onClick={handleToggleScroll}
              title={scrolledDown ? "滑回 IPv4 延迟" : "向下查看 IPv6 延迟"}
            >
              {scrolledDown ? (
                <>
                  v4 <ChevronUp size={11} />
                </>
              ) : (
                <>
                  {hasV6 ? "v6" : "更多"} <ChevronDown size={11} />
                </>
              )}
            </button>
          ) : (
            <span className="probe-ping-stack mono">
              {rows.every((r) => r.isV6)
                ? "IPv6"
                : rows.every((r) => !r.isV6)
                  ? "IPv4"
                  : "双栈"}
            </span>
          )}
        </div>
      </div>
      <div
        ref={listRef}
        className={`probe-ping-viewport${canScroll ? " is-scrollable" : ""}`}
        onScroll={(e) => {
          const el = e.currentTarget;
          const maxScroll = el.scrollHeight - el.clientHeight;
          if (maxScroll <= 0) {
            animRef.current = null;
            setScrolledDown(false);
            return;
          }
          if (animRef.current && performance.now() < animRef.current.until) {
            const targetTop = animRef.current.down ? maxScroll : 0;
            if (Math.abs(el.scrollTop - targetTop) <= 1) {
              animRef.current = null;
            }
            return;
          }
          animRef.current = null;
          setScrolledDown(el.scrollTop >= maxScroll / 2);
        }}
      >
        {rows.map((row) => {
          const color = row.checkedAt ? pingColor(row.latencyMs) : "var(--ink-3)";
          const routeEntry = routeBySlot.get(row.slot);
          const badgeClass = routeBadgeVariant(routeEntry);
          const badgeLabel =
            routeEntry && routeEntry.line && routeEntry.line !== "未知"
              ? routeEntry.line
              : "—";
          const badgeTitle = routeEntry
            ? [
                `${row.label}${row.isV6 ? "v6" : ""} 回程：${routeEntry.line}`,
                routeEntry.asn,
                routeEntry.detail,
                routeEntry.probedAt
                  ? `探测于 ${formatRelative(routeEntry.probedAt)}`
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")
            : `${row.label}${row.isV6 ? "v6" : ""} 尚未探测回程路由`;

          // Chronological oldest (left) -> newest (right); pad missing samples on the LEFT as empty dark slots
          const samples = row.history.slice(-PING_SEGMENTS);
          const padCount = Math.max(0, PING_SEGMENTS - samples.length);

          return (
            <div className="probe-ping-row num" key={row.slot}>
              <div className="probe-ping-carrier">
                <span
                  className="probe-ping-dot"
                  style={{ background: color }}
                  aria-hidden="true"
                />
                <span className="probe-ping-name">{row.label}</span>
                {row.isV6 && <span className="probe-ping-v6 mono">v6</span>}
              </div>

              <div className="probe-ping-mid">
                <span
                  className={`route-badge mono ${badgeClass}`}
                  title={badgeTitle}
                >
                  <span className="route-badge-text">{badgeLabel}</span>
                </span>

                <div
                  className="probe-ping-segs"
                  aria-label={`${row.label}${row.isV6 ? "v6" : ""} 延迟时间轴（左早右现）`}
                >
                  {Array.from({ length: PING_SEGMENTS }, (_, i) => {
                    if (i < padCount) {
                      return (
                        <span
                          key={i}
                          className="probe-ping-seg is-empty"
                          title="无历史数据"
                        />
                      );
                    }
                    const s = samples[i - padCount];
                    const segColor = pingColor(s.latency_ms);
                    const clock = formatSampleClock(s.ts);
                    const tip =
                      s.latency_ms === null
                        ? `${clock ? clock + " · " : ""}超时丢包`
                        : `${clock ? clock + " · " : ""}${Math.round(s.latency_ms)} ms`;
                    return (
                      <span
                        key={i}
                        className={`probe-ping-seg${s.latency_ms === null ? " is-loss" : " is-lit"}`}
                        style={
                          s.latency_ms === null
                            ? undefined
                            : { background: segColor }
                        }
                        title={tip}
                      />
                    );
                  })}
                </div>
              </div>

              <div className="probe-ping-val mono">
                {row.loss > 0 && (
                  <span
                    className="probe-ping-loss"
                    title={`近 1 小时丢包 ${row.loss}%`}
                  >
                    {Math.round(row.loss)}%
                  </span>
                )}
                <span style={{ color }}>
                  {!row.checkedAt
                    ? "—"
                    : row.latencyMs === null
                      ? "超时"
                      : `${Math.round(row.latencyMs)}ms`}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
