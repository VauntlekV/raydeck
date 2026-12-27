import { ArrowRight, ArrowUpCircle, RefreshCw, Trash2 } from "lucide-react";
import type { ManagedExit, NodeInfo, NodeRole, ProbeNode } from "../../types";
import { formatRate, formatRelative } from "../../api";
import { getAgentVersionView } from "../../agentVersion";
import {
  NODE_STATUS_LABELS,
  ROLE_LABELS,
  formatLoss,
  latencyTone,
  lossTone,
  type TopologyLink,
} from "./topologyModel";

export function TopologyMobileStack({
  exitSideNodes,
  links,
  exits,
  probeByNodeId,
  nodeRates,
  controllerRevision,
  onOpenDetail,
  onCycleRole,
  onRemoveNode,
  onUpgradeAgent,
}: {
  exitSideNodes: NodeInfo[];
  links: TopologyLink[];
  exits: ManagedExit[];
  probeByNodeId: Map<string, ProbeNode>;
  nodeRates: Map<string, { up: number; down: number }>;
  controllerRevision?: string;
  onOpenDetail: (node: NodeInfo) => void;
  onCycleRole: (node: NodeInfo) => void;
  onRemoveNode: (node: NodeInfo) => void;
  onUpgradeAgent?: (nodeId: string) => Promise<void>;
}) {
  return (
    <div className="topo-mobile-stack">
      {exitSideNodes.map((n) => {
        const role: NodeRole = n.role || "exit";
        const isPureExit = role === "exit";
        const inLinks = links.filter((l) => l.exitNodeId === n.id);
        const nodeExits = exits.filter((e) => e.nodeId === n.id);
        const probe = probeByNodeId.get(n.id);
        const rate = nodeRates.get(n.id);
        const isOffline =
          n.status === "offline" ||
          n.status === "incompatible" ||
          (probe ? !probe.online : false);
        const ledTone =
          n.status === "online"
            ? "on"
            : n.status === "waiting"
              ? "warn"
              : "fault";
        const versionView = getAgentVersionView(n, controllerRevision);
        return (
          <div
            key={`mob-${n.id}`}
            className={`plate-card topo-mobile-card${isOffline ? " fault-card" : versionView.outdated ? " outdated-card" : ""}`}
          >
            <div className="topo-node-head">
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span className={`led led-${ledTone}`} />
                <button
                  type="button"
                  className="key key-sm mono"
                  onClick={() => onOpenDetail(n)}
                >
                  {n.id}
                </button>
                <button
                  type="button"
                  className={`spec-tag${role === "exit" ? " spec-tag-signal" : ""}`}
                  onClick={() => onCycleRole(n)}
                >
                  {ROLE_LABELS[role]}
                </button>
                {n.region && <span className="spec-tag">{n.region}</span>}
                {versionView.status !== "hidden" && (
                  versionView.canAutoUpgrade && onUpgradeAgent ? (
                    <button
                      type="button"
                      className={`spec-tag mono agent-ver-tag${versionView.status === "failed" ? " spec-tag-fault" : " spec-tag-signal"}`}
                      title={`${versionView.tooltip}（点击立即升级）`}
                      onClick={() => void onUpgradeAgent(n.id)}
                    >
                      <ArrowUpCircle size={10} /> {versionView.label}
                    </button>
                  ) : (
                    <span
                      className={`spec-tag mono agent-ver-tag${versionView.status === "failed" ? " spec-tag-fault" : versionView.outdated ? " spec-tag-signal" : ""}`}
                      title={versionView.tooltip}
                    >
                      {versionView.label}
                    </span>
                  )
                )}
              </div>
              <span
                className="num"
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color:
                    n.status === "online"
                      ? "var(--power)"
                      : n.status === "waiting"
                        ? "var(--signal)"
                        : "var(--fault)",
                }}
              >
                {NODE_STATUS_LABELS[n.status]}
              </span>
            </div>

            {rate && !isOffline && (
              <div className="topo-node-speed mono num">
                <span className="topo-up-val">↑ {formatRate(rate.up)}</span>
                <span className="topo-down-val">↓ {formatRate(rate.down)}</span>
              </div>
            )}

            {nodeExits.length > 0 && (
              <div className="topo-exit-services">
                {nodeExits.map((ex) => (
                  <span
                    key={ex.id}
                    className={`spec-tag mono${ex.enabled ? " spec-tag-signal" : ""}`}
                  >
                    {ex.tag} · {ex.protocol.toUpperCase()}:{ex.listenPort}
                  </span>
                ))}
              </div>
            )}

            {inLinks.length > 0 && (
              <div className="topo-mobile-links">
                {inLinks.map((l) => {
                  const active =
                    l.probed && l.reachable && l.enabled && n.status === "online";
                  return (
                    <div className="topo-mobile-link-row mono num" key={l.id}>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                        <span
                          className={`led led-${active ? "on" : l.needsSync && l.routingSyncState !== "failed" ? "warn" : "fault"}`}
                          style={{ width: 6, height: 6, flexShrink: 0 }}
                        />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                          {l.edgeId}
                        </span>
                        <ArrowRight size={11} style={{ flexShrink: 0 }} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                          {l.exitTag}
                        </span>
                      </span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        {active && (l.txBps !== undefined || l.rxBps !== undefined) && (
                          <span style={{ fontSize: 10.5, color: "var(--ink-2)" }}>
                            ↑{formatRate(l.txBps, true)} ↓{formatRate(l.rxBps, true)}
                            {l.rateSource === "probe" ? " (整机)" : ""}
                          </span>
                        )}
                        <span
                          style={{
                            fontWeight: 700,
                            color: active
                              ? latencyTone(l.latencyMs)
                              : l.needsSync && l.routingSyncState !== "failed"
                                ? "var(--signal)"
                                : l.probed || l.routingSyncState === "failed"
                                  ? "var(--fault)"
                                  : "var(--ink-2)",
                          }}
                        >
                          {active
                            ? `${l.latencyMs}ms`
                            : l.needsSync
                              ? l.routingSyncState === "pending"
                                ? "同步中"
                                : l.routingSyncState === "failed"
                                  ? "同步失败"
                                  : "待同步"
                              : l.probed
                                ? "不可达"
                                : "未测"}
                          {l.loss !== undefined ? ` · ${formatLoss(l.loss)}` : ""}
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            {isPureExit && (
              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="key key-sm key-danger"
                  onClick={() => onRemoveNode(n)}
                >
                  <Trash2 size={12} /> 删除
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function TopologyInspectorBar({
  selectedLink,
  focusInfo,
  syncingNodeId,
  onSyncRoutingNode,
  onClear,
}: {
  selectedLink: TopologyLink | null;
  focusInfo: {
    active: boolean;
    label: string;
    relatedLinkCount: number;
    hiddenCount: number;
  };
  syncingNodeId?: string | null;
  onSyncRoutingNode?: (nodeId: string) => void;
  onClear: () => void;
}) {
  if (!focusInfo.active && !selectedLink) return null;
  return (
    <div className="topo-inspector-bar num">
      {selectedLink ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <strong className="mono">{selectedLink.edgeId}</strong>
          <ArrowRight size={13} />
          <strong className="mono">{selectedLink.exitNodeId}</strong>
          <span className="spec-tag mono spec-tag-signal">
            {selectedLink.exitTag} ({selectedLink.protocol.toUpperCase()}:{selectedLink.listenPort})
          </span>
          <span
            style={{
              fontWeight: 700,
              color: selectedLink.probed
                ? selectedLink.reachable
                  ? latencyTone(selectedLink.latencyMs)
                  : "var(--fault)"
                : selectedLink.needsSync && selectedLink.routingSyncState !== "failed"
                  ? "var(--signal)"
                  : "var(--fault)",
            }}
          >
            {selectedLink.probed
              ? selectedLink.reachable
                ? `延迟 ${selectedLink.latencyMs} ms`
                : `不可达${selectedLink.error ? ` · ${selectedLink.error}` : ""}`
              : selectedLink.needsSync
                ? selectedLink.routingSyncState === "pending"
                  ? "路由同步中…"
                  : selectedLink.routingSyncState === "failed"
                    ? "路由同步失败（出口未安装）"
                    : "路由待同步（尚未下发至前置节点）"
                : "尚未探测"}
          </span>
          {selectedLink.needsSync &&
            selectedLink.routingSyncState !== "pending" &&
            onSyncRoutingNode && (
              <button
                type="button"
                className="key key-sm key-signal"
                style={{ height: 22, padding: "0 8px", fontSize: 11 }}
                disabled={Boolean(syncingNodeId)}
                onClick={() => onSyncRoutingNode(selectedLink.edgeId)}
              >
                <RefreshCw
                  size={11}
                  className={
                    syncingNodeId === selectedLink.edgeId || syncingNodeId === "__all__"
                      ? "hw-spin"
                      : ""
                  }
                />{" "}
                同步 {selectedLink.edgeId}
              </button>
            )}
          {selectedLink.loss !== undefined && (
            <span style={{ fontWeight: 700, color: lossTone(selectedLink.loss) }}>
              丢包 {formatLoss(selectedLink.loss)}
              {selectedLink.samples ? ` (${selectedLink.samples}次)` : ""}
            </span>
          )}
          {selectedLink.txBps !== undefined || selectedLink.rxBps !== undefined ? (
            <span
              className="mono"
              style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
              title={
                selectedLink.rateSource === "probe"
                  ? "当前无 Xray 出站统计，借用落地机探针整机网卡速率推算（含其他服务流量）"
                  : "来自前置节点 Xray 出站统计计数器"
              }
            >
              <span className="topo-up-val">↑ {formatRate(selectedLink.txBps)}</span>
              <span className="topo-down-val">↓ {formatRate(selectedLink.rxBps)}</span>
              {selectedLink.rateSource === "probe" && (
                <span className="spec-tag" style={{ fontSize: 10, height: 18 }}>
                  探针整机推算
                </span>
              )}
            </span>
          ) : (
            selectedLink.probed && (
              <span style={{ fontSize: 11.5, color: "var(--ink-3)" }}>暂无出站统计</span>
            )
          )}
          {selectedLink.monitorCross && (
            <span className="spec-tag mono">
              探针互测 {selectedLink.monitorCross.taskName}{" "}
              {selectedLink.monitorCross.latencyMs !== null
                ? `${Math.round(selectedLink.monitorCross.latencyMs)}ms`
                : "超时"}{" "}
              · {formatLoss(selectedLink.monitorCross.loss)}
            </span>
          )}
          {selectedLink.ruleNames.length > 0 && (
            <span style={{ color: "var(--ink-2)" }}>
              规则：{selectedLink.ruleNames.join("、")}
            </span>
          )}
          {selectedLink.checkedAt > 0 && (
            <span style={{ color: "var(--ink-3)" }}>
              探测于 {formatRelative(selectedLink.checkedAt)}
            </span>
          )}
        </div>
      ) : (
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span className="spec-tag spec-tag-signal mono">{focusInfo.label}</span>
          <span>
            已突出 <strong>{focusInfo.relatedLinkCount}</strong> 条关联链路
            {focusInfo.hiddenCount > 0
              ? ` · 已隐藏其余 ${focusInfo.hiddenCount} 台无关服务器`
              : ""}
          </span>
        </div>
      )}
      <button
        type="button"
        className="key key-sm"
        style={{ height: 24, padding: "0 8px", fontSize: 11.5 }}
        onClick={onClear}
      >
        显示全部
      </button>
    </div>
  );
}
