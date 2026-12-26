import { useMemo, useState } from "react";
import { Check, Radar, RefreshCw, Sparkles, X } from "lucide-react";
import type { NodeSNIProbeView, NodeStatus, SNICandidate } from "../types";
import { formatRelative } from "../api";

const REGION_LABELS: Record<string, string> = {
  jp: "日本就近库",
  hk: "香港就近库",
  sg: "新加坡就近库",
  "us-west": "美西就近库",
};

function sniLatencyColor(ms: number): string {
  if (ms <= 25) return "var(--ping-fast)";
  if (ms <= 75) return "var(--ping-good)";
  if (ms <= 150) return "var(--ping-mid)";
  return "var(--ping-slow)";
}

function signalBars(ms: number): number {
  if (ms <= 20) return 5;
  if (ms <= 50) return 4;
  if (ms <= 100) return 3;
  if (ms <= 180) return 2;
  return 1;
}

export function SniPickerPanel({
  nodeId,
  nodeStatus,
  data,
  triggering,
  error,
  selectedSni,
  onTriggerProbe,
  onSelectDomain,
  onClose,
}: {
  nodeId: string;
  nodeStatus?: NodeStatus;
  data: NodeSNIProbeView | null;
  triggering: boolean;
  error: string;
  selectedSni: string;
  onTriggerProbe: () => void;
  onSelectDomain: (domain: string) => void;
  onClose: () => void;
}) {
  const [groupFilter, setGroupFilter] = useState<"all" | "speed" | "near">("all");

  const candidates = data?.candidates ?? [];
  const speedCount = useMemo(
    () => candidates.filter((c) => c.group === "speed").length,
    [candidates],
  );
  const nearCount = useMemo(
    () => candidates.filter((c) => c.group === "near").length,
    [candidates],
  );

  const effectiveFilter =
    groupFilter === "near" && nearCount === 0
      ? "all"
      : groupFilter === "speed" && speedCount === 0
        ? "all"
        : groupFilter;

  const visibleCandidates = useMemo(() => {
    if (effectiveFilter === "all") return candidates;
    return candidates.filter((c) => c.group === effectiveFilter);
  }, [candidates, effectiveFilter]);

  const bestDomain = candidates[0]?.domain ?? "";
  const normalizedSelected = selectedSni.trim().toLowerCase();
  const probing = triggering || Boolean(data?.probePending && !error);
  const unsupported = data !== null && !data.capable;
  const offline = nodeStatus && nodeStatus !== "online";

  const ledTone = error || data?.error
    ? "fault"
    : probing
      ? "warn"
      : unsupported
        ? "off"
        : candidates.length > 0
          ? "on"
          : "off";

  const regionTag = data?.region ? REGION_LABELS[data.region] ?? data.region : "";

  return (
    <div className="sni-picker-tray" role="region" aria-label="SNI 伪装域名自动筛选">
      <div className="sni-picker-head">
        <div className="sni-picker-title-group">
          <span className={`led led-${ledTone}${probing ? " sni-led-pulse" : ""}`} />
          <Radar size={14} style={{ color: "var(--signal)", flexShrink: 0 }} />
          <span className="sni-picker-title">SNI 候选筛选</span>
          <span className="spec-tag mono">{nodeId}</span>
          {regionTag && <span className="spec-tag">{regionTag}</span>}
        </div>

        <div className="sni-picker-actions">
          <button
            type="button"
            className="key key-sm"
            disabled={probing || unsupported}
            onClick={onTriggerProbe}
          >
            <RefreshCw size={12} className={probing ? "hw-spin" : undefined} />
            {probing ? "筛选中…" : "重新筛选"}
          </button>
          <button
            type="button"
            className="key key-icon"
            style={{ width: 28, height: 28 }}
            aria-label="收起 SNI 候选面板"
            title="收起"
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {probing && (
        <div className="sni-scan-banner">
          <div className="sni-scan-track" aria-hidden="true">
            <div className="sni-scan-sweep" />
          </div>
          <div className="sni-scan-text">
            {offline
              ? `节点 ${nodeId} 当前离线，已下发筛选任务，恢复在线后将自动执行并返回结果…`
              : `正在节点 ${nodeId} 上测量 TCP 延迟、验证 TLS 1.3 和 HTTP/2 并过滤 CDN…`}
          </div>
        </div>
      )}

      {error && (
        <div role="alert" className="hw-alert-box" style={{ margin: "10px 12px 0" }}>
          {error}
        </div>
      )}

      {!error && data?.error && !probing && (
        <div role="alert" className="hw-alert-box" style={{ margin: "10px 12px 0" }}>
          节点筛选返回异常：{data.error}
        </div>
      )}

      {unsupported ? (
        <div className="sni-picker-empty">
          <strong>当前节点 Agent 暂不支持 SNI 自动筛选</strong>
          <span>请先在「服务器」页将该节点 Agent 升级到最新版（支持 sni-probe-v1）。</span>
        </div>
      ) : probing && candidates.length === 0 ? (
        <div className="sni-candidate-grid sni-picker-body">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="sni-skeleton-card" aria-hidden="true" />
          ))}
        </div>
      ) : candidates.length === 0 ? (
        <div className="sni-picker-empty">
          <strong>{data?.probedAt ? "未筛出可用候选域名" : "尚未执行过 SNI 筛选"}</strong>
          <span>
            {data?.probedAt
              ? `已检测 ${data.tested} 个站点，均未通过 TLS 1.3 + HTTP/2 直连校验，可点击「重新筛选」或手动输入。`
              : "点击右上角「重新筛选」，将在目标服务器上按地区执行直连域名测速与 CDN 过滤。"}
          </span>
        </div>
      ) : (
        <div className="sni-picker-body">
          <div className="sni-picker-toolbar">
            <div className="sni-meta-summary num">
              {data && data.tested > 0 && <span>已测 {data.tested} 站</span>}
              <span>可用 {candidates.length} 项</span>
              {data && data.probedAt > 0 && (
                <span>{formatRelative(data.probedAt)}</span>
              )}
              {probing && (
                <span style={{ color: "var(--signal)", fontWeight: 700 }}>
                  正在更新…
                </span>
              )}
            </div>

            {speedCount > 0 && nearCount > 0 && (
              <div className="seg-switch sni-group-tabs" role="group" aria-label="候选来源筛选">
                <button
                  type="button"
                  className={`seg-switch-btn${effectiveFilter === "all" ? " active" : ""}`}
                  onClick={() => setGroupFilter("all")}
                >
                  全部 {candidates.length}
                </button>
                <button
                  type="button"
                  className={`seg-switch-btn${effectiveFilter === "speed" ? " active" : ""}`}
                  onClick={() => setGroupFilter("speed")}
                >
                  测速站 {speedCount}
                </button>
                <button
                  type="button"
                  className={`seg-switch-btn${effectiveFilter === "near" ? " active" : ""}`}
                  onClick={() => setGroupFilter("near")}
                >
                  就近 {nearCount}
                </button>
              </div>
            )}
          </div>

          <div
            className={`sni-candidate-grid${probing ? " is-stale" : ""}`}
            role="listbox"
            aria-label="可用 SNI 伪装域名列表"
          >
            {visibleCandidates.map((item: SNICandidate, idx: number) => {
              const isSelected = normalizedSelected === item.domain.toLowerCase();
              const isBest = item.domain === bestDomain;
              const bars = signalBars(item.latencyMs);
              const color = sniLatencyColor(item.latencyMs);
              return (
                <button
                  key={item.domain}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`sni-candidate-card${isSelected ? " is-selected" : ""}${isBest ? " is-best" : ""}`}
                  onClick={() => onSelectDomain(item.domain)}
                >
                  <div className="sni-card-left">
                    <div className="sni-card-domain-row">
                      <span className="sni-card-rank mono num">
                        {String(idx + 1).padStart(2, "0")}
                      </span>
                      <span className="sni-card-domain mono" title={item.domain}>
                        {item.domain}
                      </span>
                    </div>
                    <div className="sni-card-tags">
                      <span className={`sni-pill${item.group === "near" ? " is-near" : ""}`}>
                        {item.group === "near" ? "就近网站" : "测速站"}
                      </span>
                      {isBest && (
                        <span className="sni-pill is-best">
                          <Sparkles size={10} /> 推荐
                        </span>
                      )}
                      {isSelected && (
                        <span className="sni-pill is-selected">
                          <Check size={10} /> 已选
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="sni-card-right">
                    <span className="sni-card-latency mono num" style={{ color }}>
                      {item.latencyMs}ms
                    </span>
                    <span className="sni-signal-bars" aria-hidden="true">
                      {Array.from({ length: 5 }, (_, i) => (
                        <span
                          key={i}
                          className={`sni-bar${i < bars ? " lit" : ""}`}
                          style={{
                            height: `${5 + i * 2.5}px`,
                            background: i < bars ? color : undefined,
                          }}
                        />
                      ))}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="sni-picker-foot">
            已按节点本机 TCP 握手延迟排序并过滤 CDN / 微软系域名，点击任意候选即填入 SNI
          </div>
        </div>
      )}
    </div>
  );
}
