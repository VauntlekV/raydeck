import type { CSSProperties } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, CheckCircle2, RefreshCw, Scale } from "lucide-react";
import type {
  Seat,
  SeatHistoryPeriod,
  ToastItem,
  UsageReviewItem,
  UsageSettlement,
} from "../types";
import {
  GiB,
  formatBytes,
  formatDate,
  formatDateTime,
  loadSeatHistory,
  loadUsageReviews,
  loadUsageSettlements,
  submitUsageSettlement,
} from "../api";
import { Modal } from "./Overlays";
import { NavStrip } from "./Motion";

type ReviewGroup = {
  key: string;
  assignment: string;
  period: number;
  sequence: number;
  anomalies: number;
  uploadBytes: number;
  downloadBytes: number;
  sampled: number;
  rejected: {
    seq: number;
    uploadBytes: number;
    downloadBytes: number;
    sampled: number;
  }[];
};

function groupReviews(items: UsageReviewItem[]): ReviewGroup[] {
  const map = new Map<string, ReviewGroup>();
  for (const it of items) {
    const key = `${it.assignment}:${it.period}`;
    let g = map.get(key);
    if (!g) {
      g = {
        key,
        assignment: it.assignment,
        period: it.period,
        sequence: it.sequence,
        anomalies: it.anomalies,
        uploadBytes: it.uploadBytes,
        downloadBytes: it.downloadBytes,
        sampled: it.sampled,
        rejected: [],
      };
      map.set(key, g);
    }
    if (it.rejectedSequence > 0) {
      g.rejected.push({
        seq: it.rejectedSequence,
        uploadBytes: it.rejectedUploadBytes,
        downloadBytes: it.rejectedDownloadBytes,
        sampled: it.rejectedSampled,
      });
    }
  }
  return Array.from(map.values());
}

function findHistoryPeriod(
  periodMs: number,
  sampledMs: number,
  history: SeatHistoryPeriod[],
  seat: Seat | null,
): { quotaBytes: number; usedBytes: number; startsAt: number; resetsAt: number } | null {
  // Match backend accounting.go rule:
  // - custom resetDay: watermark sampled time falls in [startsAt, resetsAt)
  // - default anchor: period matches u.starts_at
  const bySampled =
    seat?.resetDay != null && sampledMs > 0
      ? history.find((p) => sampledMs >= p.startsAt && sampledMs < p.resetsAt)
      : undefined;
  const matched =
    bySampled ??
    history.find((p) => p.startsAt === periodMs) ??
    history.find((p) => sampledMs >= p.startsAt && sampledMs < p.resetsAt);
  if (matched) {
    return {
      quotaBytes: matched.quotaBytes,
      usedBytes:
        matched.uploadBytes + matched.downloadBytes + matched.carriedBytes,
      startsAt: matched.startsAt,
      resetsAt: matched.resetsAt,
    };
  }
  if (
    seat &&
    (periodMs === seat.startsAt ||
      (sampledMs >= seat.startsAt && sampledMs < seat.resetsAt))
  ) {
    return {
      quotaBytes: seat.quotaBytes,
      usedBytes: seat.uploadBytes + seat.downloadBytes + seat.carriedBytes,
      startsAt: seat.startsAt,
      resetsAt: seat.resetsAt,
    };
  }
  return null;
}

const SHARD_TRAJECTORIES = [
  { sx: "-8px", sy: "12px", sr: "-24deg" },
  { sx: "5px", sy: "16px", sr: "19deg" },
  { sx: "-4px", sy: "14px", sr: "-15deg" },
  { sx: "10px", sy: "11px", sr: "28deg" },
  { sx: "-11px", sy: "15px", sr: "-31deg" },
  { sx: "7px", sy: "18px", sr: "22deg" },
  { sx: "-6px", sy: "13px", sr: "16deg" },
  { sx: "9px", sy: "15px", sr: "-26deg" },
];

function ShatterText({ text, active }: { text: string; active: boolean }) {
  if (!active) return <>{text}</>;
  return (
    <>
      {Array.from(text).map((ch, idx) => {
        const t = SHARD_TRAJECTORIES[idx % SHARD_TRAJECTORIES.length];
        return (
          <span
            key={idx}
            className="shatter-char"
            style={
              {
                "--sx": t.sx,
                "--sy": t.sy,
                "--sr": t.sr,
                "--sd": `${idx * 24}ms`,
              } as CSSProperties
            }
          >
            {ch === " " ? "\u00A0" : ch}
          </span>
        );
      })}
    </>
  );
}

function PreviewMeter({
  beforeRem,
  afterRem,
  total,
  shatterDeduct,
}: {
  beforeRem: number;
  afterRem: number;
  total: number;
  shatterDeduct: boolean;
}) {
  const denom = Math.max(1, total);
  const beforeLit = Math.round(
    Math.max(0, Math.min(1, beforeRem / denom)) * 20,
  );
  const afterLit = Math.round(Math.max(0, Math.min(1, afterRem / denom)) * 20);
  const afterRatio = afterRem / denom;
  const keepClass =
    afterRatio <= 0.1
      ? "lit-fault"
      : afterRatio <= 0.25
        ? "lit-signal"
        : "lit-ok";

  return (
    <div
      className="seg-meter"
      title={`结算后剩余 ${Math.round(afterRatio * 100)}%`}
    >
      {Array.from({ length: 20 }, (_, i) => {
        const isKeep = i < afterLit;
        const isDeduct = !isKeep && i < beforeLit;
        if (isDeduct) {
          const dIdx = beforeLit - 1 - i;
          const t = SHARD_TRAJECTORIES[dIdx % SHARD_TRAJECTORIES.length];
          return (
            <div key={i} className="seg-cell seg-cell-slot">
              <span
                className={`seg-cell-shard${shatterDeduct ? " is-shattering" : ""}`}
                style={
                  {
                    "--sx": t.sx,
                    "--sy": t.sy,
                    "--sr": t.sr,
                    "--sd": `${dIdx * 45}ms`,
                  } as CSSProperties
                }
              />
            </div>
          );
        }
        return (
          <div
            key={i}
            style={{ "--seg-i": i } as CSSProperties}
            className={`seg-cell${isKeep ? ` ${keepClass}` : ""}`}
          />
        );
      })}
    </div>
  );
}

export function UsageReviewModal({
  seat,
  memberName,
  onClose,
  onSettled,
  onToast,
}: {
  seat: Seat | null;
  memberName?: string;
  onClose: () => void;
  onSettled: () => Promise<void>;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const [tab, setTab] = useState<"pending" | "history">("pending");
  const [loading, setLoading] = useState(false);
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const [reviews, setReviews] = useState<UsageReviewItem[]>([]);
  const [settlements, setSettlements] = useState<UsageSettlement[]>([]);
  const [history, setHistory] = useState<SeatHistoryPeriod[]>([]);
  const [drafts, setDrafts] = useState<
    Record<string, { upGiB: string; downGiB: string }>
  >({});
  const [ignoreHoverKey, setIgnoreHoverKey] = useState<string | null>(null);

  const seatId = seat?.id ?? null;

  const refresh = useCallback(async () => {
    if (!seatId) return;
    setLoading(true);
    try {
      const [rev, setl, hist] = await Promise.all([
        loadUsageReviews(seatId),
        loadUsageSettlements(seatId),
        loadSeatHistory(seatId).catch(() => [] as SeatHistoryPeriod[]),
      ]);
      setReviews(rev);
      setSettlements(setl);
      setHistory(hist);
      if (rev.length === 0 && setl.length > 0) {
        setTab("history");
      } else {
        setTab("pending");
      }
    } catch (e) {
      onToast(e instanceof Error ? e.message : "读取核对记录失败", "error");
    } finally {
      setLoading(false);
    }
  }, [seatId, onToast]);

  useEffect(() => {
    if (!seatId) {
      setReviews([]);
      setSettlements([]);
      setHistory([]);
      setDrafts({});
      return;
    }
    void refresh();
  }, [seatId, refresh]);

  const groups = useMemo(() => groupReviews(reviews), [reviews]);
  const sortedSettlements = useMemo(
    () => [...settlements].sort((a, b) => b.settledAt - a.settledAt),
    [settlements],
  );

  const getDraft = (key: string) => drafts[key] ?? { upGiB: "0", downGiB: "0" };

  const setDraftField = (
    key: string,
    field: "upGiB" | "downGiB",
    val: string,
  ) => {
    setDrafts((prev) => ({
      ...prev,
      [key]: { ...getDraft(key), [field]: val },
    }));
  };

  const handleSettle = async (g: ReviewGroup, ignoreDiff: boolean) => {
    let addUploadBytes = 0;
    let addDownloadBytes = 0;
    if (!ignoreDiff) {
      const d = getDraft(g.key);
      const up = Number(d.upGiB.trim() || "0");
      const down = Number(d.downGiB.trim() || "0");
      if (
        !Number.isFinite(up) ||
        !Number.isFinite(down) ||
        up < 0 ||
        down < 0
      ) {
        onToast("补扣流量必须为非负数字", "warning");
        return;
      }
      addUploadBytes = Math.round(up * GiB);
      addDownloadBytes = Math.round(down * GiB);
    }
    setSubmittingKey(g.key);
    try {
      await submitUsageSettlement({
        assignment: g.assignment,
        period: g.period,
        sequence: g.sequence,
        anomalies: g.anomalies,
        addUploadBytes,
        addDownloadBytes,
      });
      setIgnoreHoverKey(null);
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[g.key];
        return next;
      });
      await Promise.all([refresh(), onSettled()]);
      onToast(
        addUploadBytes + addDownloadBytes > 0
          ? `已补扣 ${formatBytes(addUploadBytes + addDownloadBytes)} 并清除待核对标记`
          : "已忽略差异并清除待核对标记",
        "success",
      );
    } catch (e) {
      onToast(e instanceof Error ? e.message : "结算失败，请刷新重试", "error");
    } finally {
      setSubmittingKey(null);
    }
  };

  return (
    <Modal
      open={Boolean(seat)}
      onClose={() => !submittingKey && onClose()}
      wide
      title={
        seat
          ? `${seat.review ? "流量异常核对" : "流量结算记录"} · ${seat.groupId}${memberName ? ` (${memberName})` : ""}`
          : "流量异常核对"
      }
      footer={
        <>
          <button
            className="key key-sm"
            disabled={loading || Boolean(submittingKey)}
            onClick={() => void refresh()}
          >
            <RefreshCw size={13} className={loading ? "hw-spin" : ""} /> 刷新
          </button>
          <button
            className="key key-sm key-dark"
            disabled={Boolean(submittingKey)}
            onClick={onClose}
          >
            关闭
          </button>
        </>
      }
    >
      <NavStrip activeKey={tab} style={{ width: "fit-content" }}>
        <button
          type="button"
          className={`hw-nav-key${tab === "pending" ? " active" : ""}`}
          onClick={() => setTab("pending")}
        >
          {tab === "pending" && <span className="nav-dot" />}
          待核对 ({groups.length})
        </button>
        <button
          type="button"
          className={`hw-nav-key${tab === "history" ? " active" : ""}`}
          onClick={() => setTab("history")}
        >
          {tab === "history" && <span className="nav-dot" />}
          已结算记录 ({sortedSettlements.length})
        </button>
      </NavStrip>

      {loading && (
        <div className="hw-info-box hw-loading-box">
          正在读取计量水位与异常记录…
        </div>
      )}

      {!loading && tab === "pending" && (
        <div
          key="pending"
          className="subview-stage"
          style={{ display: "flex", flexDirection: "column", gap: 12 }}
        >
          {groups.length === 0 ? (
            <div
              className="plate-card"
              style={{
                alignItems: "center",
                padding: "24px 16px",
                textAlign: "center",
                gap: 6,
              }}
            >
              <CheckCircle2 size={22} color="var(--power-led)" />
              <div style={{ fontWeight: 700, fontSize: 14 }}>
                当前无计数异常
              </div>
              <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
                日常重启、配置发布与跨月重置均自动续算，仅在节点上报计数倒退或同序号冲突时才需要人工核对。
              </div>
            </div>
          ) : (
            groups.map((g) => {
              const hasDraft = Object.prototype.hasOwnProperty.call(
                drafts,
                g.key,
              );
              const d = getDraft(g.key);
              const busy = submittingKey === g.key;
              const latestRejected = g.rejected[0];

              const parsedUp = Number(d.upGiB.trim() || "0");
              const parsedDown = Number(d.downGiB.trim() || "0");
              const draftValid =
                Number.isFinite(parsedUp) &&
                Number.isFinite(parsedDown) &&
                parsedUp >= 0 &&
                parsedDown >= 0;
              const addUpBytes = draftValid ? Math.round(parsedUp * GiB) : 0;
              const addDownBytes = draftValid ? Math.round(parsedDown * GiB) : 0;
              const addTotalBytes = addUpBytes + addDownBytes;

              const targetPeriod = findHistoryPeriod(
                g.period,
                g.sampled,
                history,
                seat,
              );
              const baseQuota = targetPeriod?.quotaBytes ?? seat?.quotaBytes ?? 0;
              const baseUsed =
                targetPeriod?.usedBytes ??
                (seat
                  ? seat.uploadBytes + seat.downloadBytes + seat.carriedBytes
                  : g.uploadBytes + g.downloadBytes);
              const beforeRem = Math.max(0, baseQuota - baseUsed);
              const afterUsed = baseUsed + addTotalBytes;
              const afterRem = Math.max(0, baseQuota - afterUsed);
              const overageBytes = Math.max(0, afterUsed - baseQuota);
              const isPastPeriod = Boolean(
                targetPeriod && targetPeriod.resetsAt <= Date.now(),
              );
              const newCarryDebt =
                baseQuota > 0 &&
                isPastPeriod &&
                seat &&
                (seat.expiresAt === 0 || Date.now() < seat.expiresAt)
                  ? Math.max(0, afterUsed - baseQuota) -
                    Math.max(0, baseUsed - baseQuota)
                  : 0;
              const beforePct =
                baseQuota > 0
                  ? Math.round((beforeRem / baseQuota) * 100)
                  : 0;
              const afterPct =
                baseQuota > 0
                  ? Math.round((afterRem / baseQuota) * 100)
                  : 0;
              const showPreview = hasDraft && draftValid;
              const isIgnoreHover =
                ignoreHoverKey === g.key && addTotalBytes > 0;

              return (
                <div className="plate-card" key={g.key} style={{ gap: 10 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <div
                      style={{ display: "flex", alignItems: "center", gap: 7 }}
                    >
                      <span className="led led-fault" />
                      <strong className="mono" style={{ fontSize: 13.5 }}>
                        账期 {formatDate(g.period)}
                      </strong>
                      <span className="spec-tag mono">{g.assignment}</span>
                    </div>
                    <span className="spec-tag spec-tag-fault mono">
                      seq #{g.sequence} · {g.anomalies} 条异常
                    </span>
                  </div>

                  <div className="field-row">
                    <div className="eq-cell">
                      <span
                        style={{
                          fontSize: 12,
                          color: "var(--ink-2)",
                          fontWeight: 600,
                        }}
                      >
                        主控已确认水位
                      </span>
                      <strong className="mono num" style={{ fontSize: 13.5 }}>
                        ↑ {formatBytes(g.uploadBytes)} / ↓{" "}
                        {formatBytes(g.downloadBytes)}
                      </strong>
                      <span
                        className="mono"
                        style={{ fontSize: 11.5, color: "var(--ink-2)" }}
                      >
                        {formatDateTime(g.sampled, true)}
                      </span>
                    </div>

                    <div className="eq-cell">
                      <span
                        style={{
                          fontSize: 12,
                          color: "var(--ink-2)",
                          fontWeight: 600,
                        }}
                      >
                        最新拒收读数
                      </span>
                      {latestRejected ? (
                        <>
                          <strong
                            className="mono num"
                            style={{ fontSize: 13.5, color: "var(--fault)" }}
                          >
                            ↑ {formatBytes(latestRejected.uploadBytes)} / ↓{" "}
                            {formatBytes(latestRejected.downloadBytes)}
                          </strong>
                          <span
                            className="mono"
                            style={{ fontSize: 11.5, color: "var(--ink-2)" }}
                          >
                            seq #{latestRejected.seq} ·{" "}
                            {formatDateTime(latestRejected.sampled, true)}
                          </span>
                        </>
                      ) : (
                        <span style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
                          历史遗留待核对标记（无拒收快照，可直接忽略清除）
                        </span>
                      )}
                    </div>
                  </div>

                  {g.rejected.length > 1 && (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                        padding: "7px 10px",
                        borderRadius: "var(--radius-xs)",
                        background: "var(--plate-alt)",
                        border: "1px solid var(--seam)",
                        fontSize: 12,
                      }}
                    >
                      <span style={{ fontWeight: 700, color: "var(--ink-2)" }}>
                        全部拒收快照 ({g.rejected.length})
                      </span>
                      {g.rejected.map((r) => (
                        <div
                          key={r.seq}
                          className="mono num"
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            gap: 8,
                            color: "var(--ink-2)",
                          }}
                        >
                          <span>seq #{r.seq}</span>
                          <span>
                            ↑ {formatBytes(r.uploadBytes)} / ↓{" "}
                            {formatBytes(r.downloadBytes)}
                          </span>
                          <span>{formatDateTime(r.sampled, true)}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="field-row">
                    <div className="field">
                      <label>补扣上传 (GiB)</label>
                      <input
                        className="hw-input mono num"
                        type="number"
                        min={0}
                        step="0.1"
                        disabled={busy}
                        value={d.upGiB}
                        onChange={(e) =>
                          setDraftField(g.key, "upGiB", e.target.value)
                        }
                      />
                    </div>
                    <div className="field">
                      <label>补扣下载 (GiB)</label>
                      <input
                        className="hw-input mono num"
                        type="number"
                        min={0}
                        step="0.1"
                        disabled={busy}
                        value={d.downGiB}
                        onChange={(e) =>
                          setDraftField(g.key, "downGiB", e.target.value)
                        }
                      />
                    </div>
                  </div>

                  {showPreview && baseQuota > 0 && (
                    <div
                      className={`settle-preview-box${isIgnoreHover ? " is-ignore-hover" : ""}`}
                      role="status"
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          flexWrap: "wrap",
                        }}
                      >
                        <strong style={{ fontSize: 13 }}>
                          {isPastPeriod ? "历史账期结算预览" : "结算后用量预览"}
                        </strong>
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            flexWrap: "wrap",
                          }}
                        >
                          <span className="spec-tag spec-tag-signal mono num settle-delta-tag">
                            <ShatterText
                              text={
                                addTotalBytes > 0
                                  ? `+${formatBytes(addTotalBytes)}`
                                  : "补扣 0 B"
                              }
                              active={isIgnoreHover}
                            />
                          </span>
                          {newCarryDebt > 0 ? (
                            <span className="spec-tag spec-tag-fault mono num settle-delta-tag">
                              <ShatterText
                                text={`将结转至本期 +${formatBytes(newCarryDebt)}`}
                                active={isIgnoreHover}
                              />
                            </span>
                          ) : (
                            !isPastPeriod &&
                            afterRem === 0 && (
                              <span className="spec-tag spec-tag-fault settle-delta-tag">
                                <ShatterText
                                  text={
                                    overageBytes > 0
                                      ? `将耗尽（超 ${formatBytes(overageBytes)}）`
                                      : "将耗尽当期额度"
                                  }
                                  active={isIgnoreHover}
                                />
                              </span>
                            )
                          )}
                        </div>
                      </div>

                      <div className="settle-compare-grid num">
                        <div className="settle-compare-item">
                          <span className="settle-compare-label">已用流量</span>
                          <div className="settle-compare-flow mono">
                            <span className="settle-val-before">
                              {formatBytes(baseUsed)}
                            </span>
                            <span className="settle-after-group">
                              <ArrowRight
                                size={12}
                                className={isIgnoreHover ? "shatter-arrow" : ""}
                              />
                              <strong className="settle-val-after">
                                <ShatterText
                                  text={formatBytes(afterUsed)}
                                  active={isIgnoreHover}
                                />
                              </strong>
                            </span>
                          </div>
                        </div>

                        <div className="settle-compare-item">
                          <span className="settle-compare-label">
                            剩余可用（总额 {formatBytes(baseQuota, 0)}）
                          </span>
                          <div className="settle-compare-flow mono">
                            <span className="settle-val-before">
                              {formatBytes(beforeRem)} ({beforePct}%)
                            </span>
                            <span className="settle-after-group">
                              <ArrowRight
                                size={12}
                                className={isIgnoreHover ? "shatter-arrow" : ""}
                              />
                              <strong
                                className="settle-val-after"
                                style={{
                                  color:
                                    afterRem === 0 || afterPct <= 10
                                      ? "var(--fault)"
                                      : addTotalBytes > 0
                                        ? "var(--signal)"
                                        : "var(--power)",
                                }}
                              >
                                <ShatterText
                                  text={`${formatBytes(afterRem)} (${afterPct}%)`}
                                  active={isIgnoreHover}
                                />
                              </strong>
                            </span>
                          </div>
                        </div>
                      </div>

                      <PreviewMeter
                        beforeRem={beforeRem}
                        afterRem={afterRem}
                        total={baseQuota}
                        shatterDeduct={isIgnoreHover}
                      />
                    </div>
                  )}

                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                      paddingTop: 4,
                    }}
                  >
                    {latestRejected ? (
                      <button
                        type="button"
                        className="key key-sm"
                        disabled={busy}
                        onClick={() =>
                          setDrafts((prev) => ({
                            ...prev,
                            [g.key]: {
                              upGiB: Number(
                                (latestRejected.uploadBytes / GiB).toFixed(2),
                              ).toString(),
                              downGiB: Number(
                                (latestRejected.downloadBytes / GiB).toFixed(2),
                              ).toString(),
                            },
                          }))
                        }
                      >
                        <Scale size={13} /> 按最新异常读数填入
                      </button>
                    ) : (
                      <span />
                    )}

                    <div style={{ display: "flex", gap: 7, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="key key-sm"
                        disabled={busy}
                        onMouseEnter={() => setIgnoreHoverKey(g.key)}
                        onMouseLeave={() =>
                          setIgnoreHoverKey((prev) =>
                            prev === g.key ? null : prev,
                          )
                        }
                        onFocus={() => setIgnoreHoverKey(g.key)}
                        onBlur={() =>
                          setIgnoreHoverKey((prev) =>
                            prev === g.key ? null : prev,
                          )
                        }
                        onClick={() => void handleSettle(g, true)}
                      >
                        忽略差异并清除
                      </button>
                      <button
                        type="button"
                        className="key key-sm key-signal"
                        disabled={busy}
                        onClick={() => void handleSettle(g, false)}
                      >
                        {busy ? "结算中…" : "确认补扣结算"}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {!loading && tab === "history" && (
        <div
          key="history"
          className="subview-stage"
          style={{ display: "flex", flexDirection: "column", gap: 10 }}
        >
          {sortedSettlements.length === 0 ? (
            <div
              className="plate-card"
              style={{ textAlign: "center", padding: 24, color: "var(--ink-2)" }}
            >
              暂无人工结算记录
            </div>
          ) : (
            sortedSettlements.map((st, idx) => {
              const addTotal = Math.max(0, st.addUploadBytes + st.addDownloadBytes);
              return (
                <div
                  className="plate-card"
                  key={`${st.assignment}-${st.period}-${st.settledAt}-${idx}`}
                  style={{ gap: 9, padding: "13px 15px" }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                      <strong className="mono" style={{ fontSize: 13 }}>
                        账期 {formatDate(st.period)}
                      </strong>
                      <span className="spec-tag mono">{st.assignment}</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span
                        className={`spec-tag mono num${addTotal > 0 ? " spec-tag-signal" : ""}`}
                      >
                        {addTotal > 0
                          ? `补扣 +${formatBytes(addTotal)}`
                          : "忽略差异 (0 B)"}
                      </span>
                      <span className="spec-tag mono">
                        {formatDateTime(st.settledAt, true)}
                      </span>
                    </div>
                  </div>

                  <div
                    className="num"
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      fontSize: 12.5,
                      color: "var(--ink-2)",
                      flexWrap: "wrap",
                      gap: 6,
                    }}
                  >
                    <span>
                      {addTotal > 0
                        ? `补扣明细：↑ ${formatBytes(st.addUploadBytes)} / ↓ ${formatBytes(st.addDownloadBytes)}`
                        : "未增扣流量，仅清除待核对标记"}
                    </span>
                    <span className="mono">
                      seq #{st.sequence} · {st.anomalies} 异常
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
    </Modal>
  );
}
