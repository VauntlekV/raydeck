import type { CSSProperties } from "react";
import { Suspense, lazy, useMemo, useState } from "react";
import {
  ArrowUpCircle,
  Compass,
  Grip,
  Plus,
  RefreshCw,
  Server,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  FirewallTakeoverItem,
  ManagedExit,
  Member,
  NodeCarrierRoutesView,
  NodeInfo,
  NodeRemoval,
  NodeRole,
  NodeRoutingView,
  Outbound,
  ProbeNode,
  Route,
  RoutingRule,
  Seat,
  ToastItem,
} from "../types";
import { formatBytes, formatRelative } from "../api";
import { getAgentVersionView } from "../agentVersion";
import {
  isPointerStillInside,
  loadEdgeNodeOrder,
  moveNodeIdByOffset,
  renameOrderId,
  reorderNodeIds,
  saveEdgeNodeOrder,
  sortNodesByOrder,
} from "../nodeOrder";
import { Modal } from "../components/Overlays";
import { RemoveNodeModal } from "../components/RemoveNodeModal";
import { InstallModal } from "../components/InstallModal";
import { ProbeBar, ProbeLatencyPanel } from "../components/ProbeLatencyPanel";
import { FirewallConflictBanner } from "../components/FirewallConflictBanner";

const NodeDetailModal = lazy(() =>
  import("../components/NodeDetailModal").then((m) => ({
    default: m.NodeDetailModal,
  })),
);
const ExitTopologySection = lazy(() =>
  import("../components/ExitTopologySection").then((m) => ({
    default: m.ExitTopologySection,
  })),
);

const ROLE_LABELS: Record<NodeRole, string> = {
  edge: "线路机",
  exit: "落地机",
  both: "双角色",
};

const NODE_STATUS_LABELS: Record<NodeInfo["status"], string> = {
  online: "在线",
  offline: "离线",
  waiting: "待接入",
  incompatible: "协议不兼容",
};

function matchProbe(nodeId: string, probes: ProbeNode[]): ProbeNode | undefined {
  const key = nodeId.toLowerCase();
  return (
    probes.find((p) => p.name.toLowerCase() === key) ??
    probes.find((p) => p.name.toLowerCase().startsWith(key + " ")) ??
    probes.find((p) => p.name.toLowerCase().includes(key))
  );
}

export function NodesPage({
  nodes,
  members,
  seats,
  routes,
  exits,
  outbounds,
  rules,
  nodeRouting,
  carrierRoutes,
  probes,
  enrollmentEnabled,
  controllerRevision,
  agentAutoUpdate = true,
  onRegisterNode,
  onUpdateNodeMeta,
  onRemoveNode,
  onProbeOutboundNodes,
  onProbeCarrierRoutes,
  onSyncRoutingNode,
  onToggleAgentAutoUpdate,
  onUpgradeAgent,
  onUpgradeAllAgents,
  onTakeoverFirewall,
  onRefreshProbes,
  onToast,
}: {
  nodes: NodeInfo[];
  members: Member[];
  seats: Seat[];
  routes: Route[];
  exits: ManagedExit[];
  outbounds: Outbound[];
  rules: RoutingRule[];
  nodeRouting: NodeRoutingView[];
  carrierRoutes: NodeCarrierRoutesView[];
  probes: ProbeNode[];
  enrollmentEnabled: boolean;
  controllerRevision?: string;
  agentAutoUpdate?: boolean;
  onRegisterNode: (id: string, region: string, role: NodeRole) => Promise<boolean>;
  onUpdateNodeMeta: (
    id: string,
    patch: { id?: string; region?: string; role?: NodeRole },
  ) => Promise<boolean>;
  onRemoveNode: (id: string, links?: NodeRemoval) => Promise<boolean>;
  onProbeOutboundNodes: (nodeIds: string[]) => Promise<void>;
  onProbeCarrierRoutes: (nodeIds: string[]) => Promise<void>;
  onSyncRoutingNode?: (nodeId: string) => Promise<boolean>;
  onToggleAgentAutoUpdate: (enabled: boolean) => Promise<void>;
  onUpgradeAgent: (nodeId: string) => Promise<void>;
  onUpgradeAllAgents: () => Promise<void>;
  onTakeoverFirewall: (nodeId: string, ports: FirewallTakeoverItem[]) => Promise<boolean>;
  onRefreshProbes: () => Promise<void>;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const [registerOpen, setRegisterOpen] = useState(false);
  const [newNodeId, setNewNodeId] = useState("");
  const [newNodeRegion, setNewNodeRegion] = useState("");
  const [newNodeRole, setNewNodeRole] = useState<NodeRole>("edge");
  const [detailNodeId, setDetailNodeId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [removal, setRemoval] = useState<
    ({ id: string; certificateId?: string } & NodeRemoval) | null
  >(null);
  const [inviteNodeId, setInviteNodeId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [tracingAll, setTracingAll] = useState(false);
  const [togglingAutoUpdate, setTogglingAutoUpdate] = useState(false);
  const [upgradingAll, setUpgradingAll] = useState(false);
  const [upgradingNodeId, setUpgradingNodeId] = useState<string | null>(null);
  const [edgeOrder, setEdgeOrder] = useState<string[]>(() => loadEdgeNodeOrder());
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [dragOverNodeId, setDragOverNodeId] = useState<string | null>(null);

  const edgeNodes = useMemo(
    () =>
      sortNodesByOrder(
        nodes.filter((n) => (n.role || "edge") !== "exit"),
        edgeOrder,
      ),
    [nodes, edgeOrder],
  );
  const canReorderEdgeNodes = edgeNodes.length > 1;

  const commitEdgeOrder = (nextIds: string[] | null) => {
    if (!nextIds) return;
    setEdgeOrder(nextIds);
    saveEdgeNodeOrder(nextIds);
  };

  const endEdgeDrag = () => {
    setDraggingNodeId(null);
    setDragOverNodeId(null);
  };

  const moveEdgeNodeByOffset = (nodeId: string, offset: number) => {
    const ids = edgeNodes.map((item) => item.id);
    commitEdgeOrder(moveNodeIdByOffset(ids, nodeId, offset));
  };

  const carrierByNodeId = useMemo(
    () => new Map(carrierRoutes.map((c) => [c.nodeId, c])),
    [carrierRoutes],
  );

  const traceableEdgeIds = useMemo(
    () =>
      edgeNodes
        .filter((n) => n.status === "online" && n.managed && Boolean(n.telemetryCapable))
        .map((n) => n.id),
    [edgeNodes],
  );

  const versionViews = useMemo(
    () =>
      new Map(nodes.map((n) => [n.id, getAgentVersionView(n, controllerRevision)])),
    [nodes, controllerRevision],
  );

  const outdatedSummary = useMemo(() => {
    let total = 0;
    let upgradable = 0;
    let manualOnly = 0;
    for (const n of nodes) {
      const view = versionViews.get(n.id);
      if (!view?.outdated) continue;
      total++;
      if (view.canAutoUpgrade) upgradable++;
      if (!n.agentUpdateCapable) manualOnly++;
    }
    return { total, upgradable, manualOnly };
  }, [nodes, versionViews]);

  const detailNode = useMemo(
    () => (detailNodeId ? nodes.find((n) => n.id === detailNodeId) ?? null : null),
    [detailNodeId, nodes],
  );

  const firewallConflictEntries = useMemo(
    () =>
      nodes.flatMap((n) =>
        (n.firewallConflicts ?? []).map((conflict) => ({
          nodeId: n.id,
          capable: Boolean(n.firewallCapable),
          conflict,
        })),
      ),
    [nodes],
  );

  const availableProbes = useMemo(
    () =>
      probes.filter(
        (p) =>
          !nodes.some((n) => {
            const k = n.id.toLowerCase();
            const cn = n.certificateId?.toLowerCase();
            const pn = p.name.toLowerCase();
            return (
              pn === k ||
              pn.startsWith(k + " ") ||
              (cn && (pn === cn || pn.startsWith(cn + " ")))
            );
          }),
      ),
    [probes, nodes],
  );

  const openRemoval = (id: string) => {
    const target = nodes.find((n) => n.id === id);
    if (target?.status === "waiting") {
      if (!confirm(`确定取消登记服务器 ${id}？`)) return;
      void onRemoveNode(id);
      return;
    }
    const local = routes.filter((r) => r.nodeId === id);
    const ids = new Set(local.map((r) => r.id));
    const bindings: string[] = [];
    for (const { current, pending } of seats) {
      if (current && ids.has(current.routeId)) bindings.push("main:" + current.id);
      if (pending && ids.has(pending.routeId)) bindings.push("pending:" + pending.id);
      for (const assignment of [current, pending]) {
        if (assignment?.backupRouteId && ids.has(assignment.backupRouteId)) {
          bindings.push("backup:" + assignment.id);
        }
      }
    }
    setRemoval({
      id,
      certificateId: target?.certificateId,
      routes: local,
      exits: exits.filter((e) => e.nodeId === id),
      bindings,
    });
  };

  const handleCycleRole = (n: NodeInfo) => {
    const role: NodeRole = n.role || "edge";
    const order: NodeRole[] = ["edge", "exit", "both"];
    const next = order[(order.indexOf(role) + 1) % order.length];
    void onUpdateNodeMeta(n.id, { role: next });
  };

  const handleSubmitRegister = async () => {
    const cleanId = newNodeId.trim();
    if (!cleanId) {
      onToast("请填写服务器 ID", "warning");
      return;
    }
    setSaving(true);
    try {
      const ok = await onRegisterNode(cleanId, newNodeRegion.trim(), newNodeRole);
      if (ok) {
        setRegisterOpen(false);
        setNewNodeId("");
        setNewNodeRegion("");
        setNewNodeRole("edge");
        if (enrollmentEnabled) {
          setInviteNodeId(cleanId);
        }
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="hw-scroll">
      <div className="hw-container">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 12,
          }}
        >
          <div className="hw-plate-title">
            <Server size={17} /> 服务器 ({nodes.length})
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button
              type="button"
              className={`key key-sm${agentAutoUpdate ? "" : " key-muted"}`}
              disabled={togglingAutoUpdate}
              title="开启后，主控升级到新发布版本时将自动同步升级支持在线更新的旧版 Agent（仅重启 Agent，不中断 Xray 流量）"
              onClick={async () => {
                setTogglingAutoUpdate(true);
                try {
                  await onToggleAgentAutoUpdate(!agentAutoUpdate);
                } finally {
                  setTogglingAutoUpdate(false);
                }
              }}
            >
              <span className={`led led-${agentAutoUpdate ? "on" : "off"}`} />
              自动更新 Agent
            </button>
            <button
              className="key key-sm"
              disabled={refreshing}
              onClick={async () => {
                setRefreshing(true);
                try {
                  await onRefreshProbes();
                } finally {
                  setRefreshing(false);
                }
              }}
            >
              <RefreshCw size={13} className={refreshing ? "hw-spin" : ""} /> 刷新状态
            </button>
            <button
              className="key key-sm key-signal"
              onClick={() => {
                setNewNodeId("");
                setNewNodeRegion("");
                setNewNodeRole("edge");
                setRegisterOpen(true);
              }}
            >
              <Plus size={14} /> 添加服务器
            </button>
          </div>
        </div>

        {outdatedSummary.total > 0 && (
          <div className="agent-outdated-banner" role="status">
            <div className="agent-outdated-banner-text">
              <span className="led led-warn" />
              <strong>{outdatedSummary.total} 台服务器运行旧版 Agent</strong>
              {controllerRevision && (
                <span className="mono" style={{ fontSize: 12, color: "var(--ink-2)" }}>
                  主控版本 {controllerRevision}
                </span>
              )}
              {outdatedSummary.manualOnly > 0 && (
                <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                  （其中 {outdatedSummary.manualOnly} 台早于自动更新版本，需先手动更新一次）
                </span>
              )}
            </div>
            {outdatedSummary.upgradable > 0 && (
              <button
                type="button"
                className="key key-sm key-signal"
                disabled={upgradingAll}
                onClick={async () => {
                  setUpgradingAll(true);
                  try {
                    await onUpgradeAllAgents();
                  } finally {
                    setUpgradingAll(false);
                  }
                }}
              >
                <ArrowUpCircle size={13} className={upgradingAll ? "hw-spin" : ""} />
                {upgradingAll ? "下发升级中…" : `升级全部 (${outdatedSummary.upgradable})`}
              </button>
            )}
          </div>
        )}

        <FirewallConflictBanner
          entries={firewallConflictEntries}
          onTakeover={onTakeoverFirewall}
        />

        {nodes.length === 0 ? (
          <div
            className="plate-card"
            style={{ alignItems: "center", padding: "36px 20px", textAlign: "center" }}
          >
            <div style={{ fontWeight: 700, fontSize: 15 }}>暂无服务器</div>
            <div style={{ fontSize: 13, color: "var(--ink-2)" }}>
              点击右上角「添加服务器」预登记节点并获取一次性安装命令。
            </div>
          </div>
        ) : (
          <>
            {/* Section 1: Edge / Dual-Role Servers */}
            <section className="nodes-zone">
              <div className="nodes-zone-head">
                <div className="hw-plate-title">
                  <Server size={15} /> 线路机 ({edgeNodes.length})
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                    拖动左上角圆点排序，点击服务器名或地区查看主控设置与编辑
                  </span>
                  {traceableEdgeIds.length > 0 && (
                    <button
                      type="button"
                      className="key key-sm"
                      disabled={tracingAll}
                      onClick={async () => {
                        setTracingAll(true);
                        try {
                          await onProbeCarrierRoutes(traceableEdgeIds);
                        } finally {
                          setTracingAll(false);
                        }
                      }}
                      title="手动触发全部在线线路机的三网回程路由探测（默认每天自动探测一次）"
                    >
                      <Compass size={13} className={tracingAll ? "hw-spin" : ""} /> 探测回程路由
                    </button>
                  )}
                </div>
              </div>

              {edgeNodes.length === 0 ? (
                <div
                  className="plate-card"
                  style={{
                    alignItems: "center",
                    padding: "24px 18px",
                    textAlign: "center",
                    gap: 4,
                  }}
                >
                  <div style={{ fontWeight: 700, fontSize: 13.5 }}>暂无线路机</div>
                  <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
                    当前全部服务器均为纯落地机，展示在下方拓扑区。
                  </div>
                </div>
              ) : (
                <div className="probe-card-grid">
                  {edgeNodes.map((n, idx) => {
                    const role: NodeRole = n.role || "edge";
                    const probe =
                      matchProbe(n.id, probes) ??
                      matchProbe(n.certificateId ?? n.id, probes);
                    const metrics = probe?.metrics ?? null;
                    const cpuPct = metrics ? Math.round(metrics.cpu) : 0;
                    const memPct =
                      metrics && metrics.mem_total
                        ? Math.round((metrics.mem_used / metrics.mem_total) * 100)
                        : 0;
                    const diskPct =
                      metrics && metrics.disk_total
                        ? Math.round((metrics.disk_used / metrics.disk_total) * 100)
                        : 0;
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
                    const versionView = versionViews.get(n.id);
                    const isOutdated = Boolean(versionView?.outdated);
                    const isUpgradingThis = upgradingNodeId === n.id;
                    const isDragging = draggingNodeId === n.id;
                    const isDragOver =
                      dragOverNodeId === n.id &&
                      draggingNodeId !== null &&
                      draggingNodeId !== n.id;

                    return (
                      <div
                        className={`plate-card probe-card hw-stagger-card${isOffline ? " fault-card" : isOutdated ? " outdated-card" : ""}${isDragging ? " is-dragging" : ""}${isDragOver ? " is-drag-over" : ""}`}
                        style={{ "--stagger": idx } as CSSProperties}
                        key={n.id}
                        onDragOver={(e) => {
                          if (!draggingNodeId || draggingNodeId === n.id) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = "move";
                          setDragOverNodeId(n.id);
                        }}
                        onDragLeave={(e) => {
                          if (
                            isPointerStillInside(
                              e.currentTarget,
                              e.relatedTarget,
                              e.clientX,
                              e.clientY,
                            )
                          ) {
                            return;
                          }
                          setDragOverNodeId((prev) =>
                            prev === n.id ? null : prev,
                          );
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const fromId = draggingNodeId;
                          if (canReorderEdgeNodes && fromId && fromId !== n.id) {
                            const ids = edgeNodes.map((item) => item.id);
                            if (ids.includes(fromId) && ids.includes(n.id)) {
                              commitEdgeOrder(reorderNodeIds(ids, fromId, n.id));
                            }
                          }
                          endEdgeDrag();
                        }}
                      >
                        <div className="probe-card-head">
                          <div className="probe-card-title-row">
                            <div className="probe-card-id-group">
                              <button
                                type="button"
                                className={`probe-drag-handle${canReorderEdgeNodes ? "" : " is-disabled"}`}
                                draggable={canReorderEdgeNodes}
                                aria-label={`拖动排序 ${n.id}`}
                                title={
                                  canReorderEdgeNodes
                                    ? "按住拖动调整线路机顺序（聚焦后也可用方向键调整）"
                                    : "至少 2 台线路机时可拖动排序"
                                }
                                onDragStart={(e) => {
                                  if (!canReorderEdgeNodes) return;
                                  setDraggingNodeId(n.id);
                                  e.dataTransfer.effectAllowed = "move";
                                  e.dataTransfer.setData("text/plain", n.id);
                                  const card = e.currentTarget.closest(".probe-card");
                                  if (card instanceof HTMLElement) {
                                    e.dataTransfer.setDragImage(card, 24, 24);
                                  }
                                }}
                                onDragEnd={endEdgeDrag}
                                onKeyDown={(e) => {
                                  if (!canReorderEdgeNodes) return;
                                  if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                                    e.preventDefault();
                                    moveEdgeNodeByOffset(n.id, -1);
                                  } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                                    e.preventDefault();
                                    moveEdgeNodeByOffset(n.id, 1);
                                  }
                                }}
                              >
                                <Grip size={15} />
                              </button>
                              <span
                                className={`led led-${ledTone}${n.status === "online" ? " led-live" : ""}`}
                              />
                              <button
                                type="button"
                                className="key key-sm mono probe-node-id-btn"
                                title={`${n.id} · 查看服务器详情、修改 ID 与地区`}
                                onClick={() => setDetailNodeId(n.id)}
                              >
                                <span className="probe-ellipsis">{n.id}</span>
                              </button>
                            </div>
                            <span
                              className="num probe-card-status"
                              style={{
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

                          <div className="probe-card-meta-row">
                            <div className="probe-card-meta-left">
                              <button
                                type="button"
                                className="spec-tag probe-meta-tag"
                                title="点击切换服务器角色（线路机 / 落地机 / 双角色）"
                                onClick={() => handleCycleRole(n)}
                              >
                                {ROLE_LABELS[role]}
                              </button>
                              <button
                                type="button"
                                className="spec-tag probe-meta-tag probe-meta-region"
                                aria-label={`修改地区 ${n.id}`}
                                title={
                                  n.region
                                    ? `${n.region} · 查看服务器详情与修改地区`
                                    : "查看服务器详情与修改地区"
                                }
                                onClick={() => setDetailNodeId(n.id)}
                              >
                                <span className="probe-ellipsis">
                                  {n.region || "+ 地区"}
                                </span>
                              </button>
                              {(n.firewallConflicts?.length ?? 0) > 0 && (
                                <button
                                  type="button"
                                  className="spec-tag spec-tag-signal probe-meta-tag"
                                  title="存在已有 UFW 规则待管理员确认接管，点击查看详情"
                                  onClick={() => setDetailNodeId(n.id)}
                                >
                                  UFW 待接管 {n.firewallConflicts!.length}
                                </button>
                              )}
                              {n.firewallState === "error" && (
                                <button
                                  type="button"
                                  className="spec-tag spec-tag-fault probe-meta-tag"
                                  title="UFW 防火墙对账异常，点击查看详情"
                                  onClick={() => setDetailNodeId(n.id)}
                                >
                                  UFW 异常
                                </button>
                              )}
                            </div>
                            {versionView && versionView.status !== "hidden" && (
                              <span
                                className={`spec-tag mono agent-ver-tag probe-meta-ver${
                                  versionView.status === "failed"
                                    ? " spec-tag-fault"
                                    : versionView.outdated
                                      ? " spec-tag-signal"
                                      : ""
                                }`}
                                title={versionView.tooltip}
                              >
                                {versionView.label}
                              </span>
                            )}
                          </div>
                        </div>

                        {probe && probe.online && metrics ? (
                          <div className="probe-res-row num">
                            <div className="probe-res-item">
                              <div className="probe-res-head">
                                <span>CPU</span>
                                <strong>{cpuPct}%</strong>
                              </div>
                              <ProbeBar pct={cpuPct} warnAt={65} faultAt={85} />
                            </div>
                            <div className="probe-res-item">
                              <div className="probe-res-head">
                                <span>内存</span>
                                <strong>{memPct}%</strong>
                              </div>
                              <ProbeBar pct={memPct} warnAt={75} faultAt={90} />
                            </div>
                            <div className="probe-res-item">
                              <div className="probe-res-head">
                                <span>磁盘</span>
                                <strong>{diskPct}%</strong>
                              </div>
                              <ProbeBar pct={diskPct} warnAt={80} faultAt={92} />
                            </div>
                          </div>
                        ) : (
                          <div className="probe-res-row num" style={{ opacity: 0.55 }}>
                            {["CPU", "内存", "磁盘"].map((k) => (
                              <div className="probe-res-item" key={k}>
                                <div className="probe-res-head">
                                  <span>{k}</span>
                                  <strong>—</strong>
                                </div>
                                <ProbeBar pct={0} warnAt={65} faultAt={85} />
                              </div>
                            ))}
                          </div>
                        )}

                        <ProbeLatencyPanel
                          node={n}
                          probe={probe}
                          carrierView={carrierByNodeId.get(n.id)}
                          onProbeRoutes={(id) => onProbeCarrierRoutes([id])}
                        />

                        {n.status === "waiting" ? (
                          <div style={{ display: "flex", gap: 6, marginTop: "auto" }}>
                            <button
                              className="key key-sm key-dark"
                              style={{ flex: 1 }}
                              onClick={() => setInviteNodeId(n.id)}
                            >
                              <Terminal size={13} /> 安装命令
                            </button>
                            <button
                              className="key key-sm key-danger"
                              onClick={() => openRemoval(n.id)}
                            >
                              <Trash2 size={13} /> 取消登记
                            </button>
                          </div>
                        ) : (
                          <div className="probe-foot-meta num" style={{ flexWrap: "wrap" }}>
                            {probe ? (
                              probe.online ? (
                                <>
                                  <span>
                                    本月 {formatBytes(probe.month_rx + probe.month_tx, 0)}
                                  </span>
                                  <span>
                                    {metrics
                                      ? `${formatBytes(metrics.mem_used, 0)}/${formatBytes(metrics.mem_total, 0)}`
                                      : "探针在线"}
                                  </span>
                                </>
                              ) : (
                                <span style={{ color: "var(--fault)" }}>
                                  探针离线 · {formatRelative(probe.last_seen)}
                                </span>
                              )
                            ) : (
                              <>
                                <span>最近心跳 {formatRelative(n.lastSeen)}</span>
                                <span>未匹配探针</span>
                              </>
                            )}
                            <div style={{ display: "flex", gap: 6, marginLeft: "auto" }}>
                              {versionView?.canAutoUpgrade && (
                                <button
                                  type="button"
                                  className="key key-sm key-signal"
                                  disabled={isUpgradingThis}
                                  title={versionView.tooltip}
                                  onClick={async () => {
                                    setUpgradingNodeId(n.id);
                                    try {
                                      await onUpgradeAgent(n.id);
                                    } finally {
                                      setUpgradingNodeId(null);
                                    }
                                  }}
                                >
                                  <ArrowUpCircle size={13} className={isUpgradingThis ? "hw-spin" : ""} />
                                  {versionView.status === "failed" ? "重试升级" : "升级 Agent"}
                                </button>
                              )}
                              <button
                                className="key key-sm key-danger"
                                aria-label={`删除服务器 ${n.id}`}
                                onClick={() => openRemoval(n.id)}
                              >
                                <Trash2 size={13} /> 删除
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Section 2: Exit Nodes & Edge-to-Exit Network Topology */}
            <Suspense fallback={null}>
              <ExitTopologySection
                nodes={nodes}
                routes={routes}
                seats={seats}
                exits={exits}
                outbounds={outbounds}
                rules={rules}
                nodeRouting={nodeRouting}
                probes={probes}
                controllerRevision={controllerRevision}
                onOpenDetail={(n) => setDetailNodeId(n.id)}
                onCycleRole={handleCycleRole}
                onRemoveNode={(n) => openRemoval(n.id)}
                onOpenInstall={(id) => setInviteNodeId(id)}
                onProbeEdges={onProbeOutboundNodes}
                onSyncRoutingNode={onSyncRoutingNode}
                onUpgradeAgent={onUpgradeAgent}
              />
            </Suspense>
          </>
        )}
      </div>

      <Modal
        open={registerOpen}
        onClose={() => !saving && setRegisterOpen(false)}
        title="添加服务器"
        footer={
          <>
            <button
              className="key key-sm"
              disabled={saving}
              onClick={() => setRegisterOpen(false)}
            >
              取消
            </button>
            <button
              className="key key-sm key-signal"
              disabled={saving}
              onClick={() => void handleSubmitRegister()}
            >
              {saving ? "保存中…" : "确认"}
            </button>
          </>
        }
      >
        {availableProbes.length > 0 && (
          <div className="field">
            <label>从极简探针发现（点击一键填入）</label>
            <div className="probe-pick-list">
              {availableProbes.map((p) => {
                const candidateId = p.name.split(/\s+/)[0] || p.name;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`key key-sm${newNodeId.toLowerCase() === candidateId.toLowerCase() ? " key-dark" : ""}`}
                    onClick={() => setNewNodeId(candidateId)}
                  >
                    <span className={`led led-${p.online ? "on" : "fault"}`} />
                    <span className="mono">{p.name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="field-row">
          <div className="field">
            <label>服务器 ID</label>
            <input
              className="hw-input mono"
              name="nodeId"
              autoFocus
              placeholder="例如：hk-edge-01"
              value={newNodeId}
              onChange={(e) => setNewNodeId(e.target.value)}
            />
          </div>
          <div className="field">
            <label>角色</label>
            <select
              className="hw-select"
              value={newNodeRole}
              onChange={(e) => setNewNodeRole(e.target.value as NodeRole)}
            >
              <option value="edge">线路机</option>
              <option value="exit">落地机</option>
              <option value="both">双角色（线路 + 落地）</option>
            </select>
          </div>
        </div>

        <div className="field">
          <label>地区（选填，留空自动探测）</label>
          <input
            className="hw-input"
            name="region"
            placeholder="留空则接入后由 Agent 自动探测（广播 IP 可手动填写）"
            value={newNodeRegion}
            onChange={(e) => setNewNodeRegion(e.target.value)}
          />
        </div>
      </Modal>

      {detailNode && (
        <Suspense fallback={null}>
          <NodeDetailModal
            key={detailNode.id}
            node={detailNode}
            controllerRevision={controllerRevision}
            routes={routes}
            seats={seats}
            members={members}
            exits={exits}
            outbounds={outbounds}
            rules={rules}
            nodeRouting={nodeRouting}
            onClose={() => setDetailNodeId(null)}
            onSaveMeta={async (id, patch) => {
              const ok = await onUpdateNodeMeta(id, patch);
              if (ok && patch.id) {
                setDetailNodeId(patch.id);
                commitEdgeOrder(renameOrderId(edgeOrder, id, patch.id));
              }
              return ok;
            }}
            onProbeNode={(nid) => onProbeOutboundNodes([nid])}
            onUpgradeAgent={onUpgradeAgent}
            onTakeoverFirewall={onTakeoverFirewall}
          />
        </Suspense>
      )}

      {removal && (
        <RemoveNodeModal
          id={removal.id}
          certificateId={removal.certificateId}
          links={removal}
          onRemove={() => onRemoveNode(removal.id, removal)}
          onClose={() => setRemoval(null)}
          onToast={onToast}
        />
      )}

      <InstallModal
        nodeId={inviteNodeId}
        onClose={() => setInviteNodeId(null)}
        onToast={onToast}
      />
    </div>
  );
}
