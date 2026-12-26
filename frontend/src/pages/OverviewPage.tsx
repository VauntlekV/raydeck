import type { CSSProperties } from "react";
import { useState } from "react";
import { Activity, ArrowRight } from "lucide-react";
import type {
  Member,
  NavPageId,
  NodeInfo,
  ProbeNode,
  Seat,
  StatsTrendMonth,
  Transfer,
} from "../types";
import {
  GiB,
  daysUntil,
  formatBytes,
  formatRelative,
  isExpiringSeat,
  isLowQuotaSeat,
  isUnlimitedQuota,
} from "../api";

export function OverviewPage({
  members,
  seats,
  nodes,
  probes,
  monitorConfigured,
  trend,
  transfers,
  onNavigate,
  onJumpToSeat,
}: {
  members: Member[];
  seats: Seat[];
  nodes: NodeInfo[];
  probes: ProbeNode[];
  monitorConfigured: boolean;
  trend: StatsTrendMonth[];
  transfers: Transfer[];
  onNavigate: (page: NavPageId, filter?: string) => void;
  onJumpToSeat: (memberId: string) => void;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const unexpired = seats.filter((s) => !s.reasons.includes("expired"));
  const effectiveCount = seats.filter((s) => Boolean(s.effectiveRouteId)).length;
  const expiringSeats = unexpired.filter((s) => isExpiringSeat(s));
  const lowSeats = unexpired.filter((s) => isLowQuotaSeat(s));
  const reviewSeats = seats.filter((s) => s.review);
  const activeTransfers = transfers.filter(
    (t) => t.state === "pending" || t.state === "revoking",
  );
  const offlineNodes = nodes.filter(
    (n) => n.status === "offline" || n.status === "incompatible",
  );
  const onlineNodes = nodes.filter((n) => n.status === "online").length;

  const totalUsed = unexpired.reduce(
    (a, s) => a + s.uploadBytes + s.downloadBytes + s.carriedBytes,
    0,
  );
  const finiteUnexpired = unexpired.filter((s) => !isUnlimitedQuota(s.quotaBytes));
  const finiteUsed = finiteUnexpired.reduce(
    (a, s) => a + s.uploadBytes + s.downloadBytes + s.carriedBytes,
    0,
  );
  const hasUnlimitedQuota = finiteUnexpired.length < unexpired.length;
  const allUnlimitedQuota = hasUnlimitedQuota && finiteUnexpired.length === 0;
  const totalQuota = finiteUnexpired.reduce((a, s) => a + s.quotaBytes, 0);
  const usedPct =
    totalQuota > 0 ? Math.min(100, Math.round((finiteUsed / totalQuota) * 100)) : 0;
  const alertTotal =
    lowSeats.length +
    expiringSeats.length +
    offlineNodes.length +
    reviewSeats.length +
    activeTransfers.length;

  const memberMap = new Map(members.map((m) => [m.id, m]));

  const actionItems = [
    ...offlineNodes.map((n) => ({
      id: `off-${n.id}`,
      led: "fault" as const,
      title: `服务器 ${n.id}${n.region ? `（${n.region}）` : ""}${n.status === "incompatible" ? "协议不兼容" : "当前离线"}`,
      cta: "看节点",
      onClick: () => onNavigate("nodes"),
    })),
    ...reviewSeats.map((s) => ({
      id: `rev-${s.id}`,
      led: "fault" as const,
      title: `${memberMap.get(s.memberId)?.nickname ?? s.memberId} · ${s.groupId} 存在待核对计量异常`,
      cta: "去核对",
      onClick: () => onJumpToSeat(s.memberId),
    })),
    ...activeTransfers.map((t) => ({
      id: `tr-${t.request}`,
      led: "warn" as const,
      title: `迁移任务 ${t.request.slice(0, 8)} ${t.state === "pending" ? "等待目标确认" : "待旧机撤权对账"}`,
      cta: "看记录",
      onClick: () => onNavigate("ops"),
    })),
    ...lowSeats.map((s) => ({
      id: `low-${s.id}`,
      led: "fault" as const,
      title: `${memberMap.get(s.memberId)?.nickname ?? s.memberId} · ${s.groupId} 仅剩 ${formatBytes(s.remainingBytes)}`,
      cta: "去调额",
      onClick: () => onJumpToSeat(s.memberId),
    })),
    ...expiringSeats.map((s) => ({
      id: `exp-${s.id}`,
      led: "warn" as const,
      title: `${memberMap.get(s.memberId)?.nickname ?? s.memberId} · ${s.groupId} 还有 ${Math.max(0, daysUntil(s.expiresAt))} 天到期`,
      cta: "去续费",
      onClick: () => onJumpToSeat(s.memberId),
    })),
  ];

  const maxTotal = Math.max(
    ...trend.map((t) => t.uploadBytes + t.downloadBytes + t.carriedBytes),
    10 * GiB,
  );
  const safeHoverIdx =
    hoverIdx === null
      ? Math.max(0, trend.length - 1)
      : Math.min(hoverIdx, Math.max(0, trend.length - 1));
  const activePoint = trend[safeHoverIdx];

  return (
    <div className="hw-scroll">
      <div className="hw-container">
        <section className="overview-hero-strip">
          <button
            className="hero-focal-cell focal-surface"
            onClick={() => onNavigate("members", "all")}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <span
                style={{ fontSize: 14, fontWeight: 700, color: "var(--ink-2)" }}
              >
                当期全员已用流量
              </span>
              <span className="spec-tag spec-tag-signal mono">
                {allUnlimitedQuota
                  ? "不限额度"
                  : hasUnlimitedQuota
                    ? `有限已占 ${usedPct}% · 含无限`
                    : `已占 ${usedPct}%`}
              </span>
            </div>
            <div>
              <span className="focal-big-val num">
                {formatBytes(totalUsed, 0)}
              </span>
              <span className="focal-unit num">
                /{" "}
                {allUnlimitedQuota
                  ? "无限"
                  : hasUnlimitedQuota
                    ? `${formatBytes(totalQuota, 0)} + 无限`
                    : formatBytes(totalQuota, 0)}
              </span>
            </div>
            <div className="seg-meter">
              {Array.from({ length: 20 }, (_, i) => (
                <div
                  key={i}
                  style={{ "--seg-i": i } as CSSProperties}
                  className={`seg-cell${
                    allUnlimitedQuota
                      ? " lit-ok"
                      : i < Math.round((usedPct / 100) * 20)
                        ? " lit-signal"
                        : ""
                  }`}
                />
              ))}
            </div>
          </button>

          <button
            className="support-cell"
            onClick={() => onNavigate("members", "active")}
          >
            <span
              style={{ fontSize: 14, fontWeight: 700, color: "var(--ink-2)" }}
            >
              生效车位
            </span>
            <div className="support-num num">
              {effectiveCount}{" "}
              <span style={{ fontSize: 18, color: "var(--ink-2)" }}>
                / {seats.length}
              </span>
            </div>
            <span
              style={{ fontSize: 13.5, fontWeight: 600, color: "var(--ink-2)" }}
            >
              {members.length} 位车友持有
            </span>
          </button>

          <button
            className="support-cell"
            onClick={() => onNavigate("members", lowSeats.length > 0 ? "low" : "expiring")}
          >
            <span
              style={{ fontSize: 14, fontWeight: 700, color: "var(--ink-2)" }}
            >
              待关注提醒
            </span>
            <div
              className="support-num num"
              style={{ color: alertTotal > 0 ? "var(--signal)" : "var(--ink)" }}
            >
              {alertTotal}
            </div>
            <span
              style={{ fontSize: 13.5, fontWeight: 600, color: "var(--ink-2)" }}
            >
              临期 {expiringSeats.length} · 低额 {lowSeats.length} · 离线{" "}
              {offlineNodes.length}
            </span>
          </button>

          <button className="support-cell" onClick={() => onNavigate("nodes")}>
            <span
              style={{ fontSize: 14, fontWeight: 700, color: "var(--ink-2)" }}
            >
              在线服务器
            </span>
            <div className="support-num num">
              {onlineNodes}{" "}
              <span style={{ fontSize: 18, color: "var(--ink-2)" }}>
                / {nodes.length}
              </span>
            </div>
            <span
              style={{ fontSize: 13.5, fontWeight: 600, color: "var(--ink-2)" }}
            >
              {offlineNodes.length} 异常 ·{" "}
              {nodes.filter((n) => n.status === "waiting").length} 待接入
            </span>
          </button>
        </section>

        <div className="two-col-asym">
          <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
            <section className="hw-plate">
              <div className="hw-plate-head">
                <div className="hw-plate-title">每月总流量走势</div>
                {activePoint && (
                  <div
                    className="num mono"
                    style={{
                      display: "flex",
                      gap: 10,
                      fontSize: 13.5,
                      fontWeight: 700,
                    }}
                  >
                    <span>{activePoint.month}</span>
                    <span style={{ color: "var(--signal)" }}>
                      合计{" "}
                      {formatBytes(
                        activePoint.uploadBytes +
                          activePoint.downloadBytes +
                          activePoint.carriedBytes,
                        0,
                      )}
                    </span>
                  </div>
                )}
              </div>
              <div style={{ padding: "18px 20px 14px" }}>
                {trend.length === 0 ? (
                  <div
                    style={{
                      padding: "46px 0",
                      textAlign: "center",
                      color: "var(--ink-2)",
                      fontWeight: 600,
                    }}
                  >
                    暂无月度账期统计数据
                  </div>
                ) : (
                  <svg
                    viewBox="0 0 660 202"
                    style={{ width: "100%", height: 202, display: "block" }}
                  >
                    {[0.25, 0.5, 0.75, 1].map((g) => {
                      const y = 166 - g * 134;
                      const tickGiB = Math.round((maxTotal * g) / GiB);
                      return (
                        <g key={g}>
                          <line
                            x1={46}
                            x2={654}
                            y1={y}
                            y2={y}
                            stroke="var(--seam)"
                            strokeDasharray="2 4"
                          />
                          <text
                            x={40}
                            y={y + 4}
                            textAnchor="end"
                            fontSize="11.5"
                            fontWeight="700"
                            className="mono"
                            fill="var(--ink-2)"
                          >
                            {tickGiB}G
                          </text>
                        </g>
                      );
                    })}
                    {trend.map((pt, i) => {
                      const plotX = 52;
                      const plotW = 600;
                      const slotW = plotW / trend.length;
                      const barW = Math.min(36, Math.max(16, slotW - 24));
                      const x = plotX + i * slotW + (slotW - barW) / 2;
                      const sumBytes =
                        pt.uploadBytes + pt.downloadBytes + pt.carriedBytes;
                      const totalH = (sumBytes / maxTotal) * 134;
                      const topY = 166 - totalH;
                      const isHover = safeHoverIdx === i;
                      return (
                        <g
                          key={pt.month}
                          onMouseEnter={() => setHoverIdx(i)}
                          style={{ cursor: "pointer" }}
                        >
                          <rect
                            className="chart-hover-bg-rect"
                            x={plotX + i * slotW + 6}
                            y={10}
                            width={Math.max(20, slotW - 12)}
                            height={184}
                            rx={6}
                            fill={
                              isHover ? "var(--chart-hover-bg)" : "transparent"
                            }
                            stroke={
                              isHover
                                ? "var(--chart-hover-border)"
                                : "transparent"
                            }
                            strokeWidth={1}
                          />
                          {isHover && (
                            <text
                              className="mono chart-val-pop"
                              x={x + barW / 2}
                              y={Math.max(24, topY - 7)}
                              textAnchor="middle"
                              fontSize="12"
                              fontWeight="800"
                              fill="var(--signal)"
                            >
                              {formatBytes(sumBytes, 0)}
                            </text>
                          )}
                          <rect
                            className="chart-bar-rect"
                            style={{ "--bar-i": i } as CSSProperties}
                            x={x}
                            y={topY}
                            width={barW}
                            height={Math.max(6, totalH)}
                            rx={3}
                            fill={
                              isHover
                                ? "var(--chart-bar-down-active)"
                                : "var(--chart-bar-down)"
                            }
                          />
                          <text
                            className="chart-month-label"
                            x={x + barW / 2}
                            y={188}
                            textAnchor="middle"
                            fontSize="13.5"
                            fontWeight="700"
                            fill={isHover ? "var(--signal)" : "var(--ink-2)"}
                          >
                            {pt.month.slice(5)}月
                          </text>
                        </g>
                      );
                    })}
                  </svg>
                )}
              </div>
            </section>

            <section className="hw-plate">
              <div className="hw-plate-head">
                <div className="hw-plate-title">
                  待处理事项 ({actionItems.length})
                </div>
              </div>
              {actionItems.map((item, idx) => (
                <div
                  className="spec-row hw-stagger-row"
                  style={{ "--stagger": idx } as CSSProperties}
                  key={item.id}
                >
                  <div className="led-status">
                    <span className={`led led-${item.led}`} />
                    <span style={{ fontSize: 14.5, fontWeight: 700 }}>
                      {item.title}
                    </span>
                  </div>
                  <button className="key key-sm" onClick={item.onClick}>
                    {item.cta} <ArrowRight size={14} />
                  </button>
                </div>
              ))}
              {actionItems.length === 0 && (
                <div style={{ padding: 28, textAlign: "center", fontWeight: 700 }}>
                  全员车位与节点正常，暂无待办
                </div>
              )}
            </section>
          </div>

          <section className="hw-plate">
            <div className="hw-plate-head">
              <div className="hw-plate-title">
                <Activity size={16} /> 服务器探针
              </div>
              <span
                className="mono"
                style={{ fontSize: 12.5, fontWeight: 700, color: "var(--ink-2)" }}
              >
                {monitorConfigured ? `${probes.length} 台` : "未配置"}
              </span>
            </div>
            {probes.length === 0 ? (
              <div
                style={{
                  padding: 28,
                  textAlign: "center",
                  color: "var(--ink-2)",
                  fontSize: 13.5,
                  fontWeight: 600,
                }}
              >
                {monitorConfigured
                  ? "暂无探针在线数据"
                  : "配置 RAYDECK_MONITOR_ORIGIN 后展示实时探针"}
              </div>
            ) : (
              probes.map((p, idx) => {
                const cpu = p.metrics ? Math.round(p.metrics.cpu) : 0;
                const memPct =
                  p.metrics && p.metrics.mem_total
                    ? Math.round((p.metrics.mem_used / p.metrics.mem_total) * 100)
                    : 0;
                return (
                  <div
                    className={`spec-row hw-stagger-row${p.online ? "" : " fault-row"}`}
                    key={p.id}
                    style={{
                      "--stagger": idx,
                      flexDirection: "column",
                      alignItems: "stretch",
                      gap: 10,
                    } as CSSProperties}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                      }}
                    >
                      <span className="led-status">
                        <span
                          className={`led ${p.online ? "led-on led-live" : "led-fault"}`}
                        />
                        <strong className="mono" style={{ fontSize: 15 }}>
                          {p.name}
                        </strong>
                      </span>
                      <span
                        className="num"
                        style={{
                          fontSize: 13.5,
                          fontWeight: 700,
                          color: p.online ? "var(--ink-2)" : "var(--fault)",
                        }}
                      >
                        {p.online
                          ? `本月已用 ${formatBytes(p.month_rx + p.month_tx, 0)}`
                          : `离线 ${formatRelative(p.last_seen)}`}
                      </span>
                    </div>
                    {p.online && p.metrics && (
                      <div
                        className="num"
                        style={{
                          display: "grid",
                          gridTemplateColumns: "1fr 1fr",
                          gap: 12,
                        }}
                      >
                        <div>
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              fontSize: 13,
                              fontWeight: 700,
                              marginBottom: 4,
                            }}
                          >
                            <span>CPU</span>
                            <span>{cpu}%</span>
                          </div>
                          <div
                            className="seg-meter"
                            style={{
                              gridTemplateColumns: "repeat(10, 1fr)",
                              height: 8,
                            }}
                          >
                            {Array.from({ length: 10 }, (_, i) => (
                              <div
                                key={i}
                                style={{ "--seg-i": i } as CSSProperties}
                                className={`seg-cell${
                                  i < Math.round(cpu / 10)
                                    ? cpu >= 80
                                      ? " lit-fault"
                                      : cpu >= 60
                                        ? " lit-signal"
                                        : " lit-neutral"
                                    : ""
                                }`}
                              />
                            ))}
                          </div>
                        </div>
                        <div>
                          <div
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              fontSize: 13,
                              fontWeight: 700,
                              marginBottom: 4,
                            }}
                          >
                            <span>MEM</span>
                            <span>{memPct}%</span>
                          </div>
                          <div
                            className="seg-meter"
                            style={{
                              gridTemplateColumns: "repeat(10, 1fr)",
                              height: 8,
                            }}
                          >
                            {Array.from({ length: 10 }, (_, i) => (
                              <div
                                key={i}
                                style={{ "--seg-i": i } as CSSProperties}
                                className={`seg-cell${
                                  i < Math.round(memPct / 10)
                                    ? memPct >= 85
                                      ? " lit-fault"
                                      : memPct >= 70
                                        ? " lit-signal"
                                        : " lit-neutral"
                                    : ""
                                }`}
                              />
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
