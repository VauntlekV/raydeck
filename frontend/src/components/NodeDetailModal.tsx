import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowDownToLine,
  ArrowUpCircle,
  ArrowUpFromLine,
  GitBranch,
  Lock,
  RefreshCw,
  Server,
  Shield,
  Users,
} from "lucide-react";
import type {
  FirewallTakeoverItem,
  ManagedExit,
  Member,
  NodeDetail,
  NodeDetailMember,
  NodeInfo,
  NodeRole,
  NodeRoutingView,
  Outbound,
  Route,
  RoutingRule,
  Seat,
} from "../types";
import {
  protocolDisplayLabel,
  transportDisplayLabel,
} from "../routeProtocol";
import {
  formatBytes,
  formatExpiry,
  formatHostPort,
  formatRate,
  formatRelative,
  isIPv6Address,
  isUnlimitedExpiry,
  isUnlimitedQuota,
  loadNodeDetail,
  portMessage,
} from "../api";
import { getAgentVersionView } from "../agentVersion";
import { resolveEffectiveExitStrategy } from "../exitStrategy";
import { Modal } from "./Overlays";
import { NavStrip } from "./Motion";
import { ExitChip, InboundChip } from "./NodeTargetChips";
import { buildFallbackDetail } from "./nodeDetailFallback";
import {
  FIREWALL_STATE_LABELS,
  FirewallConflictBanner,
} from "./FirewallConflictBanner";

type DetailTab = "inbounds" | "outbounds" | "routing" | "members";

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

const ROUTING_SYNC_LABELS: Record<NodeRoutingView["syncState"], string> = {
  applied: "已同步",
  pending: "发布中",
  failed: "发布失败",
  dirty: "待同步",
  unsupported: "不支持路由同步",
};

const IP_STRATEGY_LABELS: Record<string, string> = {
  auto: "自动",
  ipv4_only: "仅 IPv4",
  ipv6_only: "仅 IPv6",
  ipv4_first: "IPv4 优先",
  ipv6_first: "IPv6 优先",
  warp: "WARP",
};

const REASON_LABELS: Record<string, string> = {
  paused: "已暂停",
  expired: "已到期",
  ip_blocked: "IP 限流",
  exhausted: "额度耗尽",
  unassigned: "未分配",
};

const BINDING_LABELS: Record<NodeDetailMember["binding"], string> = {
  main: "主线",
  pending: "待生效",
  backup: "备用",
};

function latencyColor(ms: number): string {
  if (ms <= 60) return "var(--ping-fast)";
  if (ms <= 140) return "var(--ping-good)";
  if (ms <= 220) return "var(--ping-mid)";
  return "var(--ping-slow)";
}

export function NodeDetailModal({
  node,
  controllerRevision,
  routes,
  seats,
  members,
  exits,
  outbounds,
  rules,
  nodeRouting,
  onClose,
  onSaveMeta,
  onProbeNode,
  onUpgradeAgent,
  onTakeoverFirewall,
}: {
  node: NodeInfo | null;
  controllerRevision?: string;
  routes: Route[];
  seats: Seat[];
  members: Member[];
  exits: ManagedExit[];
  outbounds: Outbound[];
  rules: RoutingRule[];
  nodeRouting: NodeRoutingView[];
  onClose: () => void;
  onSaveMeta: (
    id: string,
    patch: { id?: string; region?: string },
  ) => Promise<boolean>;
  onProbeNode: (nodeId: string) => Promise<void>;
  onUpgradeAgent?: (nodeId: string) => Promise<void>;
  onTakeoverFirewall?: (
    nodeId: string,
    ports: FirewallTakeoverItem[],
  ) => Promise<boolean>;
}) {
  const [nextId, setNextId] = useState(() => node?.id ?? "");
  const [regionDraft, setRegionDraft] = useState<string | null>(null);
  const [lockCurrent, setLockCurrent] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [remoteDetail, setRemoteDetail] = useState<NodeDetail | null>(null);
  const [activeTab, setActiveTab] = useState<DetailTab>(() =>
    node?.role === "exit" ? "outbounds" : "inbounds",
  );

  const nodeId = node?.id ?? null;

  const [reload, setReload] = useState(0);
  const [refreshFailed, setRefreshFailed] = useState(false);
  useEffect(() => {
    if (!nodeId) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    loadNodeDetail(nodeId, signal)
      .then((res) => {
        if (signal.aborted) return;
        setRemoteDetail(res);
        setRefreshFailed(false);
      })
      .catch(() => {
        if (!signal.aborted) setRefreshFailed(true);
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [nodeId, reload]);

  const [probeSent, setProbeSent] = useState(false);
  useEffect(() => {
    if (!probeSent) return;
    const timer = window.setTimeout(() => {
      setReload((n) => n + 1);
      setProbeSent(false);
    }, 3600);
    return () => clearTimeout(timer);
  }, [probeSent]);

  const [takeoverWatch, setTakeoverWatch] = useState(false);
  useEffect(() => {
    if (!takeoverWatch) return;
    const t1 = window.setTimeout(() => setReload((n) => n + 1), 2200);
    const t2 = window.setTimeout(() => {
      setReload((n) => n + 1);
      setTakeoverWatch(false);
    }, 5200);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [takeoverWatch]);

  const fallbackDetail = useMemo(() => {
    if (!node || remoteDetail) return null;
    return buildFallbackDetail(
      node,
      routes,
      seats,
      members,
      exits,
      outbounds,
      rules,
      nodeRouting,
    );
  }, [remoteDetail, node, routes, seats, members, exits, outbounds, rules, nodeRouting]);

  const detail = remoteDetail ?? fallbackDetail;

  if (!node || !detail) return null;

  const mergedNode = {
    ...node,
    telemetryCapable: detail.telemetryCapable ?? node.telemetryCapable,
    agentUpdateCapable: detail.agentUpdateCapable ?? node.agentUpdateCapable,
    agentVersion: detail.agentVersion ?? node.agentVersion,
    agentUpdateState: detail.agentUpdateState ?? node.agentUpdateState,
    agentUpdateTarget: detail.agentUpdateTarget ?? node.agentUpdateTarget,
    agentUpdateError: detail.agentUpdateError ?? node.agentUpdateError,
  };
  const versionView = getAgentVersionView(mergedNode, controllerRevision);

  const initialRegion = node.region ?? "";
  const regionVal = regionDraft ?? initialRegion;
  const regionManual = Boolean(node.regionManual);
  const role: NodeRole = node.role || "edge";
  const ledTone =
    node.status === "online"
      ? "on"
      : node.status === "waiting"
        ? "warn"
        : "fault";

  const customOutboundsCount =
    detail.outbounds.filter((o) => !o.builtin).length + detail.hostedExits.length;

  const handleSave = async () => {
    const cleanId = nextId.trim();
    const cleanRegion = regionVal.trim();
    const patch: { id?: string; region?: string } = {};
    if (cleanId && cleanId !== node.id) patch.id = cleanId;
    if (cleanRegion !== initialRegion || (lockCurrent && cleanRegion !== "")) {
      patch.region = cleanRegion;
    }
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    try {
      const ok = await onSaveMeta(node.id, patch);
      if (ok) onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleProbe = async () => {
    if (probing) return;
    setProbing(true);
    try {
      await onProbeNode(node.id);
      setProbeSent(true);
    } finally {
      setProbing(false);
    }
  };

  const tabs: { id: DetailTab; label: string; count: number }[] = [
    { id: "inbounds", label: "入站", count: detail.inbounds.length },
    { id: "outbounds", label: "出口", count: detail.outbounds.length + detail.hostedExits.length },
    { id: "routing", label: "路由", count: detail.routing.rules.length },
    { id: "members", label: "车友", count: detail.members.length },
  ];

  return (
    <Modal
      open
      wide
      onClose={() => !saving && onClose()}
      title={
        <div className="node-detail-head-title">
          <span className={`led led-${ledTone}${node.status === "online" ? " led-live" : ""}`} />
          <span className="mono">{node.id}</span>
          <span className={`spec-tag${role === "exit" ? " spec-tag-signal" : ""}`}>
            {ROLE_LABELS[role]}
          </span>
          <span
            className="num"
            style={{
              fontSize: 12,
              fontWeight: 600,
              color:
                node.status === "online"
                  ? "var(--power)"
                  : node.status === "waiting"
                    ? "var(--signal)"
                    : "var(--fault)",
            }}
          >
            {NODE_STATUS_LABELS[node.status]}
          </span>
        </div>
      }
      subtitle={
        <div className="node-detail-cap-strip">
          {versionView.status !== "hidden" && (
            <span
              className={`spec-tag mono agent-ver-tag${
                versionView.status === "failed"
                  ? " spec-tag-fault"
                  : versionView.outdated
                    ? " spec-tag-signal"
                    : ""
              }`}
              title={versionView.tooltip}
            >
              Agent {versionView.label}
            </span>
          )}
          {node.major > 0 && (
            <span className="spec-tag mono">
              协议 v{node.major}.{node.minor}
            </span>
          )}
          {node.managed && <span className="spec-tag">托管计量</span>}
          {node.publisher && <span className="spec-tag">入站同步</span>}
          {node.routingCapable && <span className="spec-tag">路由同步</span>}
          {node.coreCapable && <span className="spec-tag">核心管理</span>}
          {(detail.exitCapable ?? node.exitCapable) && (
            <span className="spec-tag">落地托管</span>
          )}
          {mergedNode.telemetryCapable && <span className="spec-tag">回程探测</span>}
          {mergedNode.agentUpdateCapable && <span className="spec-tag">自动更新</span>}
          {(detail.firewall?.capable ?? node.firewallCapable) && (
            <span className="spec-tag">
              {(detail.firewallWhitelistCapable ?? node.firewallWhitelistCapable)
                ? "UFW 托管 · 白名单"
                : "UFW 托管"}
            </span>
          )}
          {node.certificateId && node.certificateId !== node.id && (
            <span className="spec-tag mono" title="原 mTLS 证书 CN">
              CN: {node.certificateId}
            </span>
          )}
          {node.lastSeen > 0 && (
            <span className="num" style={{ fontSize: 11.5, color: "var(--ink-2)" }}>
              心跳 {formatRelative(node.lastSeen)}
            </span>
          )}
        </div>
      }
      footer={
        <>
          <button
            type="button"
            className="key key-sm"
            style={{ marginRight: "auto" }}
            disabled={loading}
            onClick={() => setReload((n) => n + 1)}
          >
            <RefreshCw size={13} className={loading ? "hw-spin" : ""} /> 刷新详情
          </button>
          <button
            type="button"
            className="key key-sm"
            disabled={saving}
            onClick={onClose}
          >
            关闭
          </button>
          <button
            type="button"
            className="key key-sm key-signal"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </>
      }
    >
      {refreshFailed && (
        <div role="alert" className="node-detail-err">
          {remoteDetail ? "详情刷新失败，当前显示上次结果" : "详情加载失败，当前显示列表摘要，发布状态可能不完整"}
        </div>
      )}
      {versionView.outdated && (
        <div
          className={`agent-outdated-banner${versionView.status === "failed" ? " is-fault" : ""}`}
          style={{ marginBottom: 10 }}
          role="status"
        >
          <div className="agent-outdated-banner-text">
            <span className={`led led-${versionView.status === "failed" ? "fault" : "warn"}`} />
            <span>{versionView.tooltip}</span>
          </div>
          {versionView.canAutoUpgrade && onUpgradeAgent && (
            <button
              type="button"
              className="key key-sm key-signal"
              disabled={upgrading}
              onClick={async () => {
                setUpgrading(true);
                try {
                  await onUpgradeAgent(node.id);
                  setReload((n) => n + 1);
                } finally {
                  setUpgrading(false);
                }
              }}
            >
              <ArrowUpCircle size={13} className={upgrading ? "hw-spin" : ""} />
              {upgrading ? "下发中…" : versionView.status === "failed" ? "重试升级" : "立即升级 Agent"}
            </button>
          )}
        </div>
      )}
      <div className="node-detail-editor">
        <div className="field-row">
          <div className="field">
            <label htmlFor="server-id">服务器 ID</label>
            <input
              id="server-id"
              className="hw-input mono"
              maxLength={64}
              value={nextId}
              onChange={(e) => setNextId(e.target.value)}
            />
          </div>
          <div className="field">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <label htmlFor="server-region">地区</label>
              <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                {initialRegion && (
                  <span className="spec-tag" style={{ height: 19, fontSize: 11 }}>
                    {regionManual
                      ? "手动锁定"
                      : lockCurrent
                        ? "保存后锁定"
                        : "自动探测"}
                  </span>
                )}
                {(lockCurrent || (!regionManual && initialRegion && regionVal.trim() === initialRegion)) && (
                    <button
                      type="button"
                      className="key key-sm"
                      style={{ height: 20, padding: "0 7px", fontSize: 11 }}
                      onClick={() => {
                        setRegionDraft(lockCurrent ? null : regionVal);
                        setLockCurrent(!lockCurrent);
                      }}
                    >
                      <Lock size={10} /> {lockCurrent ? "取消锁定" : "锁定"}
                    </button>
                  )}
              </div>
            </div>
            <input
              id="server-region"
              className="hw-input"
              aria-label="服务器地区"
              placeholder="留空保存可恢复自动探测"
              value={regionVal}
              onChange={(e) => {
                setRegionDraft(e.target.value);
                setLockCurrent(false);
              }}
            />
          </div>
        </div>
        <div className="node-detail-hint">
          手动填写地区会锁定并不被 Agent 自动探测覆盖；清空保存恢复自动探测。改名保留原证书身份。
        </div>
        {((detail.publicIps?.length ?? 0) > 0 || (node.publicIps?.length ?? 0) > 0) && (
          <div className="node-ips-strip">
            <span className="node-ips-label">节点公网 IP</span>
            <div className="exit-whitelist-node-ips">
              {(detail.publicIps?.length ? detail.publicIps : node.publicIps ?? []).map(
                (ip) => (
                  <span key={ip} className="exit-ip-mini mono">
                    {isIPv6Address(ip) ? "v6" : "v4"} · {ip}
                  </span>
                ),
              )}
            </div>
          </div>
        )}
      </div>

      {/* Controller Configuration Summary Bar + Tabs */}
      <div className="node-detail-tabs-head">
        <NavStrip activeKey={activeTab} ariaLabel="服务器主控配置分类">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`hw-nav-key${activeTab === t.id ? " active" : ""}`}
              onClick={() => setActiveTab(t.id)}
            >
              {activeTab === t.id && <span className="nav-dot" />}
              <span>{t.label}</span>
              <span className="mono num" style={{ fontSize: 11.5, opacity: 0.8 }}>
                {t.count}
              </span>
            </button>
          ))}
        </NavStrip>

        {activeTab === "outbounds" && detail.routing.routingCapable && customOutboundsCount > 0 && (
          <button
            type="button"
            className="key key-sm"
            disabled={probing}
            onClick={() => void handleProbe()}
          >
            <Activity size={13} className={probing ? "hw-spin" : ""} /> 测速探测
          </button>
        )}
      </div>

      {/* Tab Content */}
      <div className="node-detail-panel subview-stage" key={activeTab}>
        {activeTab === "inbounds" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {(detail.firewall?.capable || (detail.firewall?.conflicts?.length ?? 0) > 0) && (
              <div className="node-detail-subsec">
                <div className="node-detail-routing-bar">
                  <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                    <Shield size={13} />
                    <strong>UFW 防火墙</strong>
                    <span
                      className={`spec-tag${
                        detail.firewall?.state === "error"
                          ? " spec-tag-fault"
                          : (detail.firewall?.conflicts?.length ?? 0) > 0
                            ? " spec-tag-signal"
                            : ""
                      }`}
                    >
                      {FIREWALL_STATE_LABELS[detail.firewall?.state ?? ""] || "待上报"}
                    </span>
                    {(detail.firewall?.managedPorts?.length ?? 0) > 0 && (
                      <div className="firewall-ports-strip">
                        <span style={{ fontSize: 12, color: "var(--ink-2)" }}>已托管</span>
                        {detail.firewall!.managedPorts.map((p) => (
                          <span
                            key={`${p.port}/${p.protocol}`}
                            className="spec-tag mono num"
                          >
                            {p.port}/{p.protocol}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  {(detail.firewall?.reportedAt ?? 0) > 0 && (
                    <span className="num" style={{ fontSize: 11.5, color: "var(--ink-2)" }}>
                      同步于 {formatRelative(detail.firewall!.reportedAt)}
                    </span>
                  )}
                </div>

                {detail.firewall?.error && (
                  <div className="node-detail-err">
                    UFW 对账失败：{detail.firewall.error}
                  </div>
                )}

                {(detail.firewall?.whitelistedPorts?.length ?? 0) > 0 && (
                  <div className="node-firewall-wl-list">
                    {detail.firewall!.whitelistedPorts!.map((wp) => (
                      <div
                        key={`${wp.listenIp || "any"}-${wp.port}/${wp.protocol}`}
                        className="node-firewall-wl-row"
                      >
                        <span className="spec-tag spec-tag-signal mono num">
                          {wp.listenIp ? `${wp.listenIp} ` : ""}
                          {wp.port}/{wp.protocol}
                        </span>
                        <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                          {wp.sources.length > 0
                            ? `白名单仅放行 ${wp.sources.length} 个来源：`
                            : "白名单已启用（当前无放行来源，拒绝公网访问）"}
                        </span>
                        {wp.sources.length > 0 && (
                          <div className="exit-whitelist-node-ips">
                            {wp.sources.map((src) => (
                              <span key={src} className="exit-ip-mini mono">
                                {src}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {(detail.firewall?.conflicts?.length ?? 0) > 0 && onTakeoverFirewall && (
                  <FirewallConflictBanner
                    entries={detail.firewall!.conflicts.map((conflict) => ({
                      nodeId: node.id,
                      capable: Boolean(detail.firewall?.capable ?? node.firewallCapable),
                      conflict,
                    }))}
                    showNode={false}
                    compact
                    onTakeover={async (nid, ports) => {
                      const ok = await onTakeoverFirewall(nid, ports);
                      if (ok) {
                        setReload((n) => n + 1);
                        setTakeoverWatch(true);
                      }
                      return ok;
                    }}
                  />
                )}
              </div>
            )}

            {detail.inbounds.length === 0 ? (
              <div className="node-detail-empty">
                <ArrowDownToLine size={16} />
                <span>当前服务器尚未配置入站线路</span>
              </div>
            ) : (
              <div className="node-detail-list">
                {detail.inbounds.map((inb) => (
                  <div className="node-detail-row" key={inb.routeId}>
                    <div className="node-detail-row-top">
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <InboundChip inboundTag={inb.inboundTag} compact />
                        <span className="spec-tag mono">{inb.groupId}</span>
                        <span className="spec-tag mono">
                          {protocolDisplayLabel(inb.protocol)} · {transportDisplayLabel(inb.transport)}
                          {inb.clientFlow && inb.clientFlow !== "none" ? ` · ${inb.clientFlow}` : ""}
                        </span>
                        {inb.publishState && (
                          <span
                            className={`spec-tag${
                              inb.publishState === "failed"
                                ? " spec-tag-fault"
                                : inb.publishState === "pending"
                                  ? " spec-tag-signal"
                                  : ""
                            }`}
                          >
                            {inb.publishState === "applied"
                              ? `已同步 v${inb.publishVersion}`
                              : inb.publishState === "pending"
                                ? "发布中"
                                : "同步失败"}
                          </span>
                        )}
                      </div>
                      <div className="num" style={{ fontSize: 12, color: "var(--ink-2)" }}>
                        主绑 <strong>{inb.activeSeats}</strong>
                        {inb.backupSeats > 0 ? ` · 备绑 ${inb.backupSeats}` : ""}
                      </div>
                    </div>
                    <div className="node-detail-row-meta mono num">
                      <span>
                        端点 {inb.host ? `${inb.host}:${inb.port}` : "未配置端点"}
                      </span>
                      {(inb.serverPort > 0 || inb.port > 0 || inb.listen) && (
                        <span
                          style={
                            !inb.listen || inb.listen === "127.0.0.1"
                              ? { color: "var(--signal)" }
                              : undefined
                          }
                        >
                          监听{" "}
                          {inb.listen
                            ? `${inb.listen}:${inb.serverPort || inb.port}${inb.listen === "127.0.0.1" ? "（仅本机）" : ""}`
                            : `未指定:${inb.serverPort || inb.port}`}
                        </span>
                      )}
                      {inb.sni && <span>SNI {inb.sni}</span>}
                    </div>
                    {inb.portError && (
                      <div className="node-detail-err">
                        {portMessage(inb.portError)}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {activeTab === "outbounds" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {detail.hostedExits.length > 0 && (
              <div className="node-detail-subsec">
                <div className="node-detail-subsec-title">
                  <Server size={13} /> 本机对外提供的托管落地 ({detail.hostedExits.length})
                </div>
                <div className="node-detail-list">
                  {detail.hostedExits.map((ex) => (
                    <div className="node-detail-row" key={ex.id} style={{ opacity: ex.enabled ? 1 : 0.58 }}>
                      <div className="node-detail-row-top">
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <ExitChip tag={ex.tag} compact />
                          <strong style={{ fontSize: 13 }}>{ex.name}</strong>
                          <span className="spec-tag mono">{ex.protocol.toUpperCase()}</span>
                          <span className="spec-tag">
                            {IP_STRATEGY_LABELS[
                              resolveEffectiveExitStrategy(
                                ex.ipStrategy,
                                ex.outboundIpv4,
                                ex.outboundIpv6,
                              )
                            ] || ex.ipStrategy}
                          </span>
                          {ex.whitelistEnabled !== false ? (
                            <span className="spec-tag">
                              白名单 · {ex.effectiveWhitelistIps?.length ?? 0} IP
                            </span>
                          ) : (
                            <span className="spec-tag spec-tag-signal">未启白名单</span>
                          )}
                          {!ex.enabled && <span className="spec-tag spec-tag-fault">已停用</span>}
                        </div>
                        <span className="mono num" style={{ fontSize: 12, color: "var(--ink-2)" }}>
                          {formatHostPort(ex.address || node.id, ex.listenPort)}
                        </span>
                      </div>
                      {(ex.listenIp || ex.outboundIpv4 || ex.outboundIpv6) && (
                        <div className="node-detail-row-meta mono num">
                          {ex.listenIp && <span>监听 {ex.listenIp}</span>}
                          {ex.outboundIpv4 && <span>出站 v4 {ex.outboundIpv4}</span>}
                          {ex.outboundIpv6 && <span>出站 v6 {ex.outboundIpv6}</span>}
                        </div>
                      )}
                      <div className="node-detail-row-meta">
                        <span>
                          已部署前置：
                          {ex.deployedEdgeIds.length > 0
                            ? ex.deployedEdgeIds.join("、")
                            : "暂未部署到前置线路机"}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="node-detail-subsec">
              <div className="node-detail-subsec-title">
                <ArrowUpFromLine size={13} /> 当前服务器可用出口 ({detail.outbounds.length})
              </div>
              <div className="node-detail-list">
                {detail.outbounds.map((ob) => (
                  <div className="node-detail-row" key={ob.tag}>
                    <div className="node-detail-row-top">
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span
                          className={`spec-tag mono${
                            ob.tag === "block"
                              ? " spec-tag-fault"
                              : ob.builtin
                                ? ""
                                : " spec-tag-signal"
                          }`}
                        >
                          {ob.tag}
                        </span>
                        <strong style={{ fontSize: 13 }}>{ob.name}</strong>
                        <span className="spec-tag mono">{ob.protocol.toUpperCase()}</span>
                        {ob.source === "managed" && (
                          <span className="spec-tag">
                            托管落地{ob.exitNodeId ? ` → ${ob.exitNodeId}` : ""}
                          </span>
                        )}
                        {ob.source === "external" && (
                          <span className="spec-tag">外部出口</span>
                        )}
                        {ob.builtin && <span className="spec-tag">内置</span>}
                      </div>
                      {!ob.builtin && (
                        <span className="mono num" style={{ fontSize: 12, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 6 }}>
                          {ob.probed ? (
                            ob.reachable ? (
                              <span style={{ color: latencyColor(ob.latencyMs) }}>
                                {ob.latencyMs} ms
                              </span>
                            ) : (
                              <span style={{ color: "var(--fault)" }}>不可达</span>
                            )
                          ) : (
                            <span style={{ color: "var(--ink-3)" }}>未探测</span>
                          )}
                          {ob.loss !== undefined && (
                            <span
                              style={{
                                fontSize: 11,
                                color:
                                  ob.loss >= 10
                                    ? "var(--fault)"
                                    : ob.loss > 0
                                      ? "var(--signal)"
                                      : "var(--ink-3)",
                              }}
                            >
                              丢包 {ob.loss.toFixed(ob.loss % 1 === 0 ? 0 : 1)}%
                            </span>
                          )}
                        </span>
                      )}
                    </div>
                    {!ob.builtin && (
                      <div className="node-detail-row-meta mono num">
                        <span>{ob.address}:{ob.port}</span>
                        {(ob.txBps !== undefined || ob.rxBps !== undefined) && (
                          <span>
                            ↑ {formatRate(ob.txBps)} · ↓ {formatRate(ob.rxBps)}
                          </span>
                        )}
                        {ob.checkedAt > 0 && (
                          <span>探测于 {formatRelative(ob.checkedAt)}</span>
                        )}
                        {ob.error && (
                          <span style={{ color: "var(--fault)" }}>{ob.error}</span>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {activeTab === "routing" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="node-detail-routing-bar">
              <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                <GitBranch size={14} />
                <strong>路由状态：</strong>
                <span
                  className={`spec-tag${
                    detail.routing.syncState === "failed"
                      ? " spec-tag-fault"
                      : detail.routing.syncState === "dirty" ||
                          detail.routing.syncState === "pending"
                        ? " spec-tag-signal"
                        : ""
                  }`}
                >
                  {ROUTING_SYNC_LABELS[detail.routing.syncState] || detail.routing.syncState}
                </span>
                {detail.routing.releaseVersion > 0 && (
                  <span className="spec-tag mono">v{detail.routing.releaseVersion}</span>
                )}
              </div>
              <span className="num" style={{ fontSize: 12, color: "var(--ink-2)" }}>
                {detail.routing.reportedAt > 0
                  ? `上次上报 ${formatRelative(detail.routing.reportedAt)}`
                  : "暂无路由上报"}
              </span>
            </div>

            {detail.routing.lastError && (
              <div className="node-detail-err">{detail.routing.lastError}</div>
            )}

            {detail.routing.rules.length === 0 ? (
              <div className="node-detail-empty">
                <Shield size={16} />
                <span>
                  {detail.routing.defaultOutboundActive === false &&
                  detail.routing.defaultOutboundSkipReason ? (
                    <>
                      当前服务器未配置分流规则（已设默认出口{" "}
                      <strong className="mono">
                        {detail.routing.defaultOutbound || "direct"}
                      </strong>{" "}
                      未参与编译，
                      {detail.routing.syncState === "applied"
                        ? "当前回退"
                        : "同步后回退"}{" "}
                      <strong className="mono">direct</strong>）
                    </>
                  ) : (
                    <>
                      当前服务器未配置分流规则（其余流量默认走{" "}
                      <strong className="mono">
                        {detail.routing.defaultOutbound || "direct"}
                      </strong>
                      {detail.routing.syncState === "applied" ? "" : "，同步后生效"}
                      ）
                    </>
                  )}
                </span>
              </div>
            ) : (
              <div className="node-detail-list">
                {detail.routing.rules.map((r) => (
                  <div
                    className="node-detail-row"
                    key={r.id}
                    style={{ opacity: r.enabled && r.activeOnNode ? 1 : 0.6 }}
                  >
                    <div className="node-detail-row-top">
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span className="spec-tag mono">#{r.priority}</span>
                        <strong style={{ fontSize: 13 }}>{r.name}</strong>
                        {!r.activeOnNode && r.skipReason && (
                          <span className="spec-tag spec-tag-fault">{r.skipReason}</span>
                        )}
                      </div>
                      <span
                        className={`spec-tag mono${
                          r.outboundTag === "block"
                            ? " spec-tag-fault"
                            : r.outboundTag === "direct"
                              ? ""
                              : " spec-tag-signal"
                        }`}
                      >
                        → {r.outboundTag}
                      </span>
                    </div>
                    <div className="node-detail-row-meta mono">
                      {r.domains.length > 0 && (
                        <span>域名: {r.domains.slice(0, 4).join(", ")}{r.domains.length > 4 ? ` +${r.domains.length - 4}` : ""}</span>
                      )}
                      {r.ips.length > 0 && (
                        <span>IP: {r.ips.slice(0, 3).join(", ")}{r.ips.length > 3 ? ` +${r.ips.length - 3}` : ""}</span>
                      )}
                      {r.ports && <span>端口: {r.ports}</span>}
                      {r.protocols.length > 0 && <span>协议: {r.protocols.join(", ")}</span>}
                      {r.inboundTags.length > 0 && <span>入站: {r.inboundTags.join(", ")}</span>}
                      {r.memberNames.length > 0 && (
                        <span>限定车友: {r.memberNames.join("、")}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {(() => {
              const defTag = detail.routing.defaultOutbound || "direct";
              const defSkipped =
                detail.routing.defaultOutboundActive === false &&
                Boolean(detail.routing.defaultOutboundSkipReason);
              const defUnsupported =
                detail.routing.routingCapable &&
                detail.routing.defaultOutboundCapable === false &&
                detail.routing.defaultOutboundActive !== false &&
                defTag !== "direct";
              return (
                <div className="node-detail-routing-bar">
                  <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                    <span className="spec-tag mono">默认</span>
                    <span style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
                      其余流量走
                    </span>
                    {defUnsupported && (
                      <span className="spec-tag spec-tag-fault">
                        需升级 Agent 才能同步
                      </span>
                    )}
                    {defSkipped && (
                      <span className="spec-tag spec-tag-fault">
                        已跳过（
                        {detail.routing.syncState === "applied"
                          ? "当前回退 direct"
                          : "同步后回退 direct"}
                        ） · {detail.routing.defaultOutboundSkipReason}
                      </span>
                    )}
                  </div>
                  <span
                    className={`spec-tag mono${
                      defTag === "block"
                        ? " spec-tag-fault"
                        : defTag === "direct"
                          ? ""
                          : " spec-tag-signal"
                    }`}
                  >
                    → {defTag}
                  </span>
                </div>
              );
            })()}
          </div>
        )}

        {activeTab === "members" && (
          detail.members.length === 0 ? (
            <div className="node-detail-empty">
              <Users size={16} />
              <span>当前服务器下暂无绑定的车友车位</span>
            </div>
          ) : (
            <div className="node-detail-list">
              {detail.members.map((m) => {
                const unlimitedQuota = isUnlimitedQuota(m.quotaBytes);
                const usedBytes = unlimitedQuota
                  ? m.uploadBytes + m.downloadBytes
                  : Math.max(0, m.quotaBytes - m.remainingBytes);
                const pct =
                  !unlimitedQuota && m.quotaBytes > 0
                    ? Math.min(100, Math.round((usedBytes / m.quotaBytes) * 100))
                    : 0;
                const active = m.reasons.length === 0;
                return (
                  <div className="node-detail-row" key={`${m.seatId}-${m.routeId}-${m.binding}`}>
                    <div className="node-detail-row-top">
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <span className={`led led-${active ? "on" : m.paused ? "warn" : "fault"}`} />
                        <strong style={{ fontSize: 13.5 }}>{m.nickname}</strong>
                        {m.note && (
                          <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                            · {m.note}
                          </span>
                        )}
                        <span
                          className={`spec-tag${m.binding === "main" ? " spec-tag-signal" : ""}`}
                        >
                          {BINDING_LABELS[m.binding]}
                        </span>
                        <span className="spec-tag mono">
                          {m.groupId} / {m.inboundTag}
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                        {m.reasons.length > 0 ? (
                          m.reasons.map((rs) => (
                            <span className="spec-tag spec-tag-fault" key={rs}>
                              {REASON_LABELS[rs] || rs}
                            </span>
                          ))
                        ) : (
                          <span style={{ fontSize: 12, fontWeight: 600, color: "var(--power)" }}>
                            使用中
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="node-detail-row-meta num">
                      <span>
                        {unlimitedQuota
                          ? `已用 ${formatBytes(usedBytes)} / 无限`
                          : `已用 ${formatBytes(usedBytes)} / ${formatBytes(m.quotaBytes)} (${pct}%)`}
                      </span>
                      <span>
                        {unlimitedQuota
                          ? "余量 不限"
                          : `余量 ${formatBytes(m.remainingBytes)}`}
                      </span>
                      <span>
                        {isUnlimitedExpiry(m.expiresAt)
                          ? "长期有效"
                          : `到期 ${formatExpiry(m.expiresAt)}`}
                      </span>
                      {m.exitPolicy && m.exitPolicy !== "direct" && (
                        <span className="mono">出口 {m.exitPolicy}</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )
        )}
      </div>
    </Modal>
  );
}
