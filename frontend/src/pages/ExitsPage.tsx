import type { CSSProperties } from "react";
import { useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  Check,
  Globe,
  Grip,
  KeyRound,
  Network,
  Plus,
  RefreshCw,
  Server,
  Shield,
  ShieldOff,
  Trash2,
} from "lucide-react";
import type {
  ManagedExit,
  ManagedExitIPStrategy,
  ManagedExitProtocol,
  ManagedExitSyncState,
  ManagedExitWhitelistMode,
  NodeInfo,
  Outbound,
  Route,
  RoutingRule,
  ToastItem,
} from "../types";
import {
  formatHostPort,
  isIPv6Address,
  isValidIPv4,
  isValidIPv6,
  portMessage,
} from "../api";
import {
  applyQuickExitIp,
  getExitIpBindingMode,
  isExitStrategyLocked,
  reconcileExitStrategy,
  resolveEffectiveExitStrategy,
} from "../exitStrategy";
import {
  isPointerStillInside,
  loadExitOrder,
  reorderFilteredIds,
  saveExitOrder,
  sortNodesByOrder,
} from "../nodeOrder";
import { Modal } from "../components/Overlays";
import { NavStrip } from "../components/Motion";
import {
  ExitChip,
  ExitTargetChain,
  ServerChip,
} from "../components/NodeTargetChips";

export type ManagedExitDraft = {
  nodeId: string;
  name: string;
  tag: string;
  protocol: ManagedExitProtocol;
  listenIp: string;
  listenPort: number;
  address: string;
  credential: string;
  ipStrategy: ManagedExitIPStrategy;
  outboundIpv4: string;
  outboundIpv6: string;
  whitelistEnabled: boolean;
  whitelistMode: ManagedExitWhitelistMode;
  whitelistExtraIps: string[];
  allowOnlyDeployedEdges: boolean;
  enabled: boolean;
};

const PROTOCOL_LABELS: Record<ManagedExitProtocol, string> = {
  ss2022: "SS-2022",
  vless: "VLESS",
  socks: "SOCKS5",
};

const IP_STRATEGY_LABELS: Record<ManagedExitIPStrategy, string> = {
  auto: "自动",
  ipv4_only: "仅 IPv4",
  ipv6_only: "仅 IPv6",
  ipv4_first: "IPv4 优先",
  ipv6_first: "IPv6 优先",
  warp: "WARP",
};

const SYNC_STATE_LABELS: Record<Exclude<ManagedExitSyncState, "">, string> = {
  applied: "已同步",
  pending: "同步中",
  dirty: "待同步",
  failed: "同步失败",
  unsupported: "需升级 Agent",
};

function genCredential(protocol: ManagedExitProtocol): string {
  if (protocol === "vless") {
    if (typeof crypto !== "undefined" && crypto.randomUUID)
      return crypto.randomUUID();
  }
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  if (protocol === "socks") {
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const pass = Array.from(
      bytes.slice(0, 14),
      (b) => alphabet[b % alphabet.length],
    ).join("");
    return `exit:${pass}`;
  }
  return btoa(String.fromCharCode(...bytes));
}

function parseExtraIpsText(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\s,，;；]+/)) {
    const clean = part.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function looksLikeIpLiteral(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    return s.split(".").every((part) => Number(part) <= 255);
  }
  return s.includes(":") && /^[0-9a-fA-F:]+$/.test(s);
}

function splitIpsByFamily(ips: string[]): { v4: string[]; v6: string[] } {
  const v4: string[] = [];
  const v6: string[] = [];
  for (const ip of ips) {
    if (isIPv6Address(ip)) v6.push(ip);
    else v4.push(ip);
  }
  return { v4, v6 };
}

function mergeUniqueIps(...lists: (string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const ip of list ?? []) {
      const clean = ip.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out;
}

export function ExitsPage({
  nodes,
  routes,
  exits,
  outbounds,
  rules,
  focusExitId,
  onClearFocus,
  onAddExit,
  onUpdateExit,
  onDeleteExit,
  onSyncNodeExits,
  onGoRouting,
  onToast,
}: {
  nodes: NodeInfo[];
  routes: Route[];
  exits: ManagedExit[];
  outbounds: Outbound[];
  rules: RoutingRule[];
  focusExitId: string | null;
  onClearFocus: () => void;
  onAddExit: (draft: ManagedExitDraft) => Promise<boolean>;
  onUpdateExit: (id: string, draft: ManagedExitDraft) => Promise<boolean>;
  onDeleteExit: (id: string) => Promise<boolean>;
  onSyncNodeExits: (nodeId: string) => Promise<boolean>;
  onGoRouting: () => void;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const [nodeFilter, setNodeFilter] = useState<string>("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<ManagedExitDraft | null>(null);
  const [preferredStrategy, setPreferredStrategy] =
    useState<ManagedExitIPStrategy>("auto");
  const [extraIpsText, setExtraIpsText] = useState("");
  const [saving, setSaving] = useState(false);
  const [syncingNodeId, setSyncingNodeId] = useState<string | null>(null);
  const [exitOrder, setExitOrder] = useState<string[]>(() => loadExitOrder());
  const [draggingExitId, setDraggingExitId] = useState<string | null>(null);
  const [dragOverExitId, setDragOverExitId] = useState<string | null>(null);

  const exitNodes = useMemo(
    () =>
      nodes
        .filter((n) => n.status !== "waiting")
        .sort(
          (a, b) =>
            Number((a.role ?? "edge") === "edge") -
            Number((b.role ?? "edge") === "edge"),
        ),
    [nodes],
  );
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const fallbackIpsByNode = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const r of routes) {
      const host = r.host?.trim() ?? "";
      if (!looksLikeIpLiteral(host)) continue;
      const list = map.get(r.nodeId) ?? [];
      if (!list.includes(host)) list.push(host);
      map.set(r.nodeId, list);
    }
    return map;
  }, [routes]);

  const outboundByExitId = useMemo(() => {
    const m = new Map<string, Outbound>();
    for (const o of outbounds) {
      if (o.managedExitId) m.set(o.managedExitId, o);
    }
    return m;
  }, [outbounds]);

  useEffect(() => {
    if (!focusExitId) return;
    const found = exits.find((e) => e.id === focusExitId);
    if (found) openEdit(found);
    onClearFocus();
  }, [focusExitId, exits]);

  const sortedExits = useMemo(
    () => sortNodesByOrder(exits, exitOrder),
    [exits, exitOrder],
  );

  const filteredExits = useMemo(
    () =>
      nodeFilter === "all"
        ? sortedExits
        : sortedExits.filter((e) => e.nodeId === nodeFilter),
    [sortedExits, nodeFilter],
  );

  const canReorderExits = filteredExits.length > 1;

  const commitExitOrder = (nextIds: string[] | null) => {
    if (!nextIds) return;
    setExitOrder(nextIds);
    saveExitOrder(nextIds);
  };

  const endExitDrag = () => {
    setDraggingExitId(null);
    setDragOverExitId(null);
  };

  const moveExitByOffset = (exitId: string, offset: number) => {
    const visibleIds = filteredExits.map((item) => item.id);
    const currentIdx = visibleIds.indexOf(exitId);
    if (currentIdx < 0) return;
    const targetIdx = Math.max(
      0,
      Math.min(visibleIds.length - 1, currentIdx + offset),
    );
    if (targetIdx === currentIdx) return;
    const allIds = sortedExits.map((item) => item.id);
    commitExitOrder(
      reorderFilteredIds(allIds, visibleIds, exitId, visibleIds[targetIdx]),
    );
  };

  const openCreate = () => {
    const firstNode = exitNodes[0];
    setCreating(true);
    setEditingId(null);
    setExtraIpsText("");
    setPreferredStrategy("auto");
    setDraft({
      nodeId: firstNode?.id ?? "",
      name: "",
      tag: "",
      protocol: "ss2022",
      listenIp: "",
      listenPort: 40000 + Math.floor(Math.random() * 900),
      address: "",
      credential: genCredential("ss2022"),
      ipStrategy: "auto",
      outboundIpv4: "",
      outboundIpv6: "",
      whitelistEnabled: true,
      whitelistMode: "all_edges",
      whitelistExtraIps: [],
      allowOnlyDeployedEdges: false,
      enabled: true,
    });
  };

  const openEdit = (item: ManagedExit) => {
    setCreating(false);
    setEditingId(item.id);
    const extra = item.whitelistExtraIps ?? [];
    setExtraIpsText(extra.join("\n"));
    const whitelistEnabled = item.whitelistEnabled ?? true;
    const whitelistMode: ManagedExitWhitelistMode =
      item.whitelistMode ||
      (item.allowOnlyDeployedEdges ? "deployed_edges" : "all_edges");
    const outboundIpv4 = item.outboundIpv4 ?? "";
    const outboundIpv6 = item.outboundIpv6 ?? "";
    const effectiveStrategy = resolveEffectiveExitStrategy(
      item.ipStrategy,
      outboundIpv4,
      outboundIpv6,
    );
    setPreferredStrategy(item.ipStrategy);
    setDraft({
      nodeId: item.nodeId,
      name: item.name,
      tag: item.tag,
      protocol: item.protocol,
      listenIp: item.listenIp ?? "",
      listenPort: item.listenPort,
      address: item.address,
      credential: item.credential,
      ipStrategy: effectiveStrategy,
      outboundIpv4,
      outboundIpv6,
      whitelistEnabled,
      whitelistMode,
      whitelistExtraIps: extra,
      allowOnlyDeployedEdges: whitelistEnabled && whitelistMode === "deployed_edges",
      enabled: item.enabled,
    });
  };

  const closeModal = () => {
    if (saving) return;
    setCreating(false);
    setEditingId(null);
    setDraft(null);
  };

  const selectedNode = draft ? nodeMap.get(draft.nodeId) ?? null : null;
  const selectedNodePublicIps = useMemo(
    () => mergeUniqueIps(selectedNode?.publicIps, selectedNode?.localIps),
    [selectedNode],
  );
  const selectedNodeLocalIps = useMemo(
    () => mergeUniqueIps(selectedNode?.localIps),
    [selectedNode],
  );
  const selectedNodeLocalSet = useMemo(
    () => new Set(selectedNodeLocalIps),
    [selectedNodeLocalIps],
  );
  const publicByFamily = useMemo(
    () => splitIpsByFamily(selectedNodePublicIps),
    [selectedNodePublicIps],
  );
  const bindableByFamily = useMemo(
    () => splitIpsByFamily(selectedNodeLocalIps),
    [selectedNodeLocalIps],
  );

  const editingExit = editingId
    ? exits.find((e) => e.id === editingId) ?? null
    : null;

  const whitelistPreview = useMemo(() => {
    if (!draft) {
      return {
        nodeEntries: [] as { id: string; ips: string[] }[],
        extraIps: [] as string[],
        totalUniqueIps: 0,
      };
    }
    const deployedIds = editingId
      ? outboundByExitId.get(editingId)?.nodeIds ?? []
      : [];
    const candidateNodes =
      draft.whitelistMode === "deployed_edges"
        ? nodes.filter((n) => deployedIds.includes(n.id))
        : nodes.filter((n) => (n.role ?? "edge") !== "exit");

    const allSet = new Set<string>();
    const nodeEntries = candidateNodes.map((n) => {
      const ips =
        (n.publicIps && n.publicIps.length > 0
          ? n.publicIps
          : fallbackIpsByNode.get(n.id)) ?? [];
      for (const ip of ips) allSet.add(ip);
      return { id: n.id, ips };
    });
    const extraIps = parseExtraIpsText(extraIpsText);
    for (const ip of extraIps) allSet.add(ip);
    return { nodeEntries, extraIps, totalUniqueIps: allSet.size };
  }, [draft, editingId, outboundByExitId, nodes, fallbackIpsByNode, extraIpsText]);

  const updateDraftOutboundIps = (
    patch: Partial<Pick<ManagedExitDraft, "outboundIpv4" | "outboundIpv6">>,
  ) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const outboundIpv4 = patch.outboundIpv4 ?? prev.outboundIpv4;
      const outboundIpv6 = patch.outboundIpv6 ?? prev.outboundIpv6;
      return {
        ...prev,
        outboundIpv4,
        outboundIpv6,
        ipStrategy: reconcileExitStrategy(
          preferredStrategy,
          outboundIpv4,
          outboundIpv6,
        ),
      };
    });
  };

  const handleQuickApplyIp = (ip: string) => {
    if (!draft) return;
    const patch = applyQuickExitIp({
      ip,
      isIPv6: isIPv6Address(ip),
      isBindable: selectedNodeLocalSet.has(ip),
      preferredStrategy,
      current: {
        address: draft.address,
        listenIp: draft.listenIp,
        ipStrategy: draft.ipStrategy,
        outboundIpv4: draft.outboundIpv4,
        outboundIpv6: draft.outboundIpv6,
      },
      availablePublicIps: publicByFamily,
      bindableByFamily,
    });
    setDraft({
      ...draft,
      ...patch,
    });
  };

  const handleSave = async () => {
    if (!draft) return;
    const cleanTag = draft.tag
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, "-");
    const cleanName = draft.name.trim() || cleanTag;
    if (!draft.nodeId) {
      onToast("请选择落地服务器", "warning");
      return;
    }
    if (!cleanTag) {
      onToast("请填写标签", "warning");
      return;
    }
    const conflict = outbounds.find(
      (o) => o.tag === cleanTag && o.managedExitId !== editingId,
    );
    if (conflict) {
      onToast(`标签 ${cleanTag} 已被占用`, "warning");
      return;
    }
    const cleanCredential = draft.credential.trim();
    if (!cleanCredential || /\s/.test(cleanCredential)) {
      onToast("请填写有效的密钥或凭据（不能留空或包含空格）", "warning");
      return;
    }
    if (draft.protocol === "socks") {
      const sep = cleanCredential.indexOf(":");
      const user = sep >= 0 ? cleanCredential.slice(0, sep) : "";
      const pass = sep >= 0 ? cleanCredential.slice(sep + 1) : "";
      if (!user || !pass) {
        onToast("SOCKS5 凭据必须为「用户名:密码」格式，禁止空认证", "warning");
        return;
      }
    }
    const cleanListenIp = draft.listenIp.trim();
    const cleanAddress = draft.address.trim() || cleanListenIp;
    const cleanOutV4 =
      draft.ipStrategy === "warp" ? "" : draft.outboundIpv4.trim();
    const cleanOutV6 =
      draft.ipStrategy === "warp" ? "" : draft.outboundIpv6.trim();

    if (cleanOutV4 && !isValidIPv4(cleanOutV4)) {
      onToast("指定出站 IPv4 必须填写有效的 IPv4 地址", "warning");
      return;
    }
    if (cleanOutV6 && !isValidIPv6(cleanOutV6)) {
      onToast("指定出站 IPv6 必须填写有效的 IPv6 地址", "warning");
      return;
    }

    const effectiveStrategy = resolveEffectiveExitStrategy(
      draft.ipStrategy,
      cleanOutV4,
      cleanOutV6,
    );
    const extraIps = parseExtraIpsText(extraIpsText);
    const nextDraft: ManagedExitDraft = {
      ...draft,
      tag: cleanTag,
      name: cleanName,
      credential: cleanCredential,
      listenIp: cleanListenIp,
      address: cleanAddress,
      listenPort: Number(draft.listenPort) || 40001,
      ipStrategy: effectiveStrategy,
      outboundIpv4: cleanOutV4,
      outboundIpv6: cleanOutV6,
      whitelistExtraIps: extraIps,
      allowOnlyDeployedEdges:
        draft.whitelistEnabled && draft.whitelistMode === "deployed_edges",
    };
    setSaving(true);
    try {
      const ok = creating
        ? await onAddExit(nextDraft)
        : editingId
          ? await onUpdateExit(editingId, nextDraft)
          : false;
      if (ok) {
        setCreating(false);
        setEditingId(null);
        setDraft(null);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (item: ManagedExit) => {
    const usedBy = rules.filter((r) => r.outboundTag === item.tag);
    if (
      usedBy.length &&
      !confirm(
        `删除落地「${item.name}」及对应出口？关联的 ${usedBy.length} 条规则将改为 BLOCK，重新发布分流后生效。`,
      )
    )
      return;
    setSaving(true);
    try {
      const ok = await onDeleteExit(item.id);
      if (ok) {
        setCreating(false);
        setEditingId(null);
        setDraft(null);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSyncNode = async (nodeId: string) => {
    if (syncingNodeId) return;
    setSyncingNodeId(nodeId);
    try {
      await onSyncNodeExits(nodeId);
    } finally {
      setSyncingNodeId(null);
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
            gap: 10,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <div className="hw-plate-title">
              <Server size={16} /> 落地节点 ({filteredExits.length})
            </div>
            <NavStrip activeKey={nodeFilter}>
              <button
                className={`hw-nav-key${nodeFilter === "all" ? " active" : ""}`}
                onClick={() => setNodeFilter("all")}
              >
                {nodeFilter === "all" && <span className="nav-dot" />}
                全部
              </button>
              {exitNodes.map((n) => (
                <button
                  key={n.id}
                  className={`hw-nav-key${nodeFilter === n.id ? " active" : ""}`}
                  onClick={() => setNodeFilter(n.id)}
                >
                  {nodeFilter === n.id && <span className="nav-dot" />}
                  {n.id}
                </button>
              ))}
            </NavStrip>
          </div>

          <div style={{ display: "flex", gap: 8 }}>
            <button className="key key-sm" onClick={onGoRouting}>
              去分配到线路机 <ArrowUpRight size={14} />
            </button>
            <button
              className="key key-sm key-signal"
              disabled={exitNodes.length === 0}
              onClick={openCreate}
            >
              <Plus size={14} /> 添加落地
            </button>
          </div>
        </div>

        {exitNodes.length === 0 ? (
          <div
            className="plate-card"
            style={{
              alignItems: "center",
              padding: "32px 20px",
              textAlign: "center",
            }}
          >
            <div style={{ fontWeight: 600 }}>暂无已接入服务器</div>
            <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
              请在「服务器」中接入一台服务器。
            </div>
          </div>
        ) : filteredExits.length === 0 ? (
          <div
            className="plate-card"
            style={{
              alignItems: "center",
              padding: "32px 20px",
              textAlign: "center",
            }}
          >
            <div style={{ fontWeight: 600 }}>暂无落地配置</div>
            <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
              点击右上角「添加落地」创建并自动同步到落地机与出口列表。
            </div>
          </div>
        ) : (
          <div key={nodeFilter} className="plate-grid-3 subview-stage">
            {filteredExits.map((item, idx) => {
              const node = nodeMap.get(item.nodeId);
              const linkedOb = outboundByExitId.get(item.id);
              const deployedCount = linkedOb?.nodeIds.length ?? 0;
              const whitelistOn = item.whitelistEnabled ?? true;
              const whitelistMode =
                item.whitelistMode ||
                (item.allowOnlyDeployedEdges ? "deployed_edges" : "all_edges");
              const effectiveCount = item.effectiveWhitelistIps?.length ?? 0;
              const syncState = item.syncState ?? "";
              const needsSync =
                (syncState === "dirty" || syncState === "failed") &&
                (item.exitCapable ?? node?.exitCapable);
              const isDragging = draggingExitId === item.id;
              const isDragOver =
                dragOverExitId === item.id &&
                draggingExitId !== null &&
                draggingExitId !== item.id;

              return (
                <div
                  className={`plate-card clickable hw-stagger-card${isDragging ? " is-dragging" : ""}${isDragOver ? " is-drag-over" : ""}`}
                  key={item.id}
                  style={
                    {
                      "--stagger": idx,
                      ...(isDragging
                        ? {}
                        : item.enabled
                          ? {}
                          : { opacity: 0.55 }),
                    } as CSSProperties
                  }
                  onDragOver={(e) => {
                    if (!draggingExitId || draggingExitId === item.id) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    setDragOverExitId(item.id);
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
                    setDragOverExitId((prev) =>
                      prev === item.id ? null : prev,
                    );
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const fromId = draggingExitId;
                    if (canReorderExits && fromId && fromId !== item.id) {
                      const visibleIds = filteredExits.map((x) => x.id);
                      if (visibleIds.includes(fromId) && visibleIds.includes(item.id)) {
                        const allIds = sortedExits.map((x) => x.id);
                        commitExitOrder(
                          reorderFilteredIds(allIds, visibleIds, fromId, item.id),
                        );
                      }
                    }
                    endExitDrag();
                  }}
                  onClick={() => openEdit(item)}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        minWidth: 0,
                      }}
                    >
                      <button
                        type="button"
                        className={`probe-drag-handle${canReorderExits ? "" : " is-disabled"}`}
                        draggable={canReorderExits}
                        aria-label={`拖动排序 ${item.name}`}
                        title={
                          canReorderExits
                            ? "按住拖动调整落地节点顺序（聚焦后也可用方向键调整）"
                            : "至少 2 个落地节点时可拖动排序"
                        }
                        onClick={(e) => e.stopPropagation()}
                        onDragStart={(e) => {
                          if (!canReorderExits) return;
                          setDraggingExitId(item.id);
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", item.id);
                          const card = e.currentTarget.closest(".plate-card");
                          if (card instanceof HTMLElement) {
                            e.dataTransfer.setDragImage(card, 24, 24);
                          }
                        }}
                        onDragEnd={endExitDrag}
                        onKeyDown={(e) => {
                          if (!canReorderExits) return;
                          if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                            e.preventDefault();
                            e.stopPropagation();
                            moveExitByOffset(item.id, -1);
                          } else if (
                            e.key === "ArrowRight" ||
                            e.key === "ArrowDown"
                          ) {
                            e.preventDefault();
                            e.stopPropagation();
                            moveExitByOffset(item.id, 1);
                          }
                        }}
                      >
                        <Grip size={15} />
                      </button>
                      <strong style={{ fontSize: 15, minWidth: 0 }}>
                        {item.name}
                      </strong>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 5,
                        flexShrink: 0,
                      }}
                    >
                      <span className="spec-tag mono">
                        {PROTOCOL_LABELS[item.protocol]}
                      </span>
                      {syncState && (
                        <span
                          className={`spec-tag${
                            syncState === "failed"
                              ? " spec-tag-fault"
                              : syncState === "dirty" || syncState === "pending"
                                ? " spec-tag-signal"
                                : ""
                          }`}
                          title={
                            item.lastError
                              ? item.lastError.includes("/") ||
                                item.lastError === "invalid" ||
                                item.lastError === "unavailable"
                                ? portMessage(item.lastError)
                                : item.lastError
                              : undefined
                          }
                        >
                          {SYNC_STATE_LABELS[syncState]}
                        </span>
                      )}
                    </div>
                  </div>

                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "flex-start",
                      gap: 6,
                    }}
                  >
                    <ServerChip
                      nodeId={item.nodeId}
                      status={node?.status ?? "offline"}
                      compact
                    />
                    <ExitChip tag={item.tag} compact />
                  </div>

                  <div
                    className="mono"
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
                      wordBreak: "break-all",
                    }}
                  >
                    {formatHostPort(
                      item.address || item.nodeId,
                      item.listenPort,
                    )}
                  </div>

                  {(item.listenIp || item.outboundIpv4 || item.outboundIpv6) && (
                    <div className="exit-ip-bindings">
                      {item.listenIp && (
                        <span className="exit-ip-binding-pill mono">
                          <span className="exit-ip-binding-label">监听</span>
                          {item.listenIp}
                        </span>
                      )}
                      {item.outboundIpv4 && (
                        <span className="exit-ip-binding-pill mono">
                          <span className="exit-ip-binding-label">出站 v4</span>
                          {item.outboundIpv4}
                        </span>
                      )}
                      {item.outboundIpv6 && (
                        <span className="exit-ip-binding-pill mono">
                          <span className="exit-ip-binding-label">出站 v6</span>
                          {item.outboundIpv6}
                        </span>
                      )}
                    </div>
                  )}

                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <span className="spec-tag">
                      {
                        IP_STRATEGY_LABELS[
                          resolveEffectiveExitStrategy(
                            item.ipStrategy,
                            item.outboundIpv4,
                            item.outboundIpv6,
                          )
                        ]
                      }
                    </span>
                    {whitelistOn ? (
                      <span
                        className={`spec-tag${effectiveCount === 0 ? " spec-tag-signal" : ""}`}
                        title={
                          effectiveCount > 0
                            ? `当前白名单放行：${item.effectiveWhitelistIps?.join(", ")}`
                            : "白名单已开启，但暂无可放行的线路机 IP"
                        }
                      >
                        <Shield size={11} />{" "}
                        {whitelistMode === "deployed_edges"
                          ? "仅已部署线路机"
                          : "线路机白名单"}{" "}
                        · {effectiveCount} IP
                      </span>
                    ) : (
                      <span className="spec-tag spec-tag-signal">
                        <ShieldOff size={11} /> 未启白名单
                      </span>
                    )}
                    {whitelistOn &&
                      node &&
                      (node.firewallState === "inactive" ||
                        node.firewallState === "absent" ||
                        node.firewallState === "error") && (
                        <span
                          className="spec-tag spec-tag-fault"
                          title={
                            node.firewallState === "error"
                              ? "落地机 UFW 防火墙对账异常（默认策略或 IPv6 覆盖异常），白名单未完整生效"
                              : "落地机未启用 UFW，白名单暂无法在防火墙层生效"
                          }
                        >
                          {node.firewallState === "error" ? "UFW 异常" : "UFW 未启用"}
                        </span>
                      )}
                  </div>

                  <div
                    className="num"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      fontSize: 12.5,
                      color: "var(--ink-2)",
                      paddingTop: 8,
                      borderTop: "1px solid var(--seam)",
                    }}
                  >
                    <span>已部署 {deployedCount} 台线路机</span>
                    {needsSync ? (
                      <button
                        type="button"
                        className="key key-sm key-signal"
                        style={{ height: 24, padding: "0 8px", fontSize: 11.5 }}
                        disabled={syncingNodeId === item.nodeId}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleSyncNode(item.nodeId);
                        }}
                      >
                        <RefreshCw
                          size={11}
                          className={
                            syncingNodeId === item.nodeId ? "hw-spin" : ""
                          }
                        />
                        {syncingNodeId === item.nodeId ? "同步中…" : "立即同步"}
                      </button>
                    ) : (
                      <span>已同步为出口</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Modal
        open={Boolean(draft)}
        onClose={closeModal}
        wide
        title={
          creating ? (
            "添加落地"
          ) : editingExit ? (
            <div className="route-modal-title">
              <span>编辑落地</span>
              <ExitTargetChain
                nodeId={editingExit.nodeId}
                tag={editingExit.tag}
                status={nodeMap.get(editingExit.nodeId)?.status}
              />
            </div>
          ) : (
            "编辑落地"
          )
        }
        subtitle={
          editingExit
            ? `${editingExit.name} · 保存后自动同步落地机配置、白名单与可选出口`
            : "保存后自动同步落地机配置、白名单与「出口与分流」的可选出口"
        }
        footer={
          <>
            {editingExit && (
              <button
                className="key key-sm key-danger"
                style={{ marginRight: "auto" }}
                disabled={saving}
                onClick={() => void handleDelete(editingExit)}
              >
                <Trash2 size={14} /> 删除
              </button>
            )}
            <button
              className="key key-sm"
              disabled={saving}
              onClick={closeModal}
            >
              取消
            </button>
            <button
              className="key key-sm key-signal"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? "保存中…" : "保存并同步"}
            </button>
          </>
        }
      >
        {draft && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div className="field-row">
              <div className="field">
                <label>落地服务器</label>
                <select
                  className="hw-select"
                  value={draft.nodeId}
                  onChange={(e) => {
                    const nextNodeId = e.target.value;
                    const oldAddr = draft.address.trim();
                    const resetAddr =
                      oldAddr !== "" && selectedNodePublicIps.includes(oldAddr);
                    setDraft({
                      ...draft,
                      nodeId: nextNodeId,
                      address: resetAddr ? "" : draft.address,
                      listenIp: "",
                      outboundIpv4: "",
                      outboundIpv6: "",
                      ipStrategy: reconcileExitStrategy(
                        preferredStrategy,
                        "",
                        "",
                      ),
                    });
                  }}
                >
                  {exitNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id}
                      {n.region ? ` (${n.region})` : ""}
                      {(n.role ?? "edge") === "edge" ? " · 线路机" : ""}
                      {n.publicIps?.length ? ` · ${n.publicIps.length} IP` : ""}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>协议</label>
                <select
                  className="hw-select"
                  value={draft.protocol}
                  onChange={(e) => {
                    const protocol = e.target.value as ManagedExitProtocol;
                    setDraft({
                      ...draft,
                      protocol,
                      credential: genCredential(protocol),
                    });
                  }}
                >
                  <option value="ss2022">SS-2022</option>
                  <option value="vless">VLESS</option>
                  <option value="socks">SOCKS5</option>
                </select>
              </div>
            </div>

            {selectedNodePublicIps.length > 0 && (
              <div className="exit-ip-bar">
                <div className="exit-ip-bar-head">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Network size={13} />
                    <strong>
                      {selectedNode?.id} 已探测到 {selectedNodePublicIps.length} 个公网 IP
                    </strong>
                  </span>
                  <span className="exit-ip-bar-hint">
                    点 IPv4 填连接与出站；点 IPv6 填出站（不覆盖已有连接地址，留空时优先用 IPv4 连接）
                  </span>
                </div>
                <div className="exit-ip-chips">
                  {selectedNodePublicIps.map((ip) => {
                    const v6 = isIPv6Address(ip);
                    const bindable = selectedNodeLocalSet.has(ip);
                    const isAddr = draft.address.trim() === ip;
                    const isOut =
                      bindable &&
                      draft.ipStrategy !== "warp" &&
                      (v6
                        ? draft.outboundIpv6.trim() === ip
                        : draft.outboundIpv4.trim() === ip);
                    const active = isAddr || isOut;
                    const roleLabel =
                      isAddr && isOut
                        ? "连接·出站"
                        : isAddr
                          ? "连接"
                          : isOut
                            ? "出站"
                            : "";
                    return (
                      <button
                        key={ip}
                        type="button"
                        className={`exit-ip-chip mono${active ? " is-active" : ""}`}
                        onClick={() => handleQuickApplyIp(ip)}
                        title={
                          v6
                            ? bindable
                              ? "点击填入出站 IPv6（不会覆盖已有连接地址；连接地址为空时优先自动填 IPv4）"
                              : "NAT IPv6：连接地址为空时作为连接地址填入"
                            : bindable
                              ? "网卡可绑定 IPv4：点击填入连接地址与出站 IPv4"
                              : "NAT 公网出口 IPv4：仅用于连接地址，不绑定本机网卡"
                        }
                      >
                        <span className="exit-ip-family">
                          {v6 ? "IPv6" : "IPv4"}
                          {!bindable ? " · NAT" : ""}
                        </span>
                        <span>{ip}</span>
                        {roleLabel && (
                          <span className="exit-ip-role">{roleLabel}</span>
                        )}
                        {active && <Check size={11} />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="field-row">
              <div className="field">
                <label>名称</label>
                <input
                  className="hw-input"
                  placeholder="例如：美国 AT&T"
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </div>
              <div className="field">
                <label>标签</label>
                <input
                  className="hw-input mono"
                  placeholder="例如：us-att"
                  value={draft.tag}
                  onChange={(e) => setDraft({ ...draft, tag: e.target.value })}
                />
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label>连接地址</label>
                <input
                  className="hw-input mono"
                  placeholder="域名或 IP"
                  value={draft.address}
                  onChange={(e) =>
                    setDraft({ ...draft, address: e.target.value })
                  }
                />
                {publicByFamily.v4.length + publicByFamily.v6.length > 0 && (
                  <div className="exit-ip-mini-row">
                    {[...publicByFamily.v4, ...publicByFamily.v6].map((ip) => (
                      <button
                        key={`addr-${ip}`}
                        type="button"
                        className={`exit-ip-mini mono${draft.address.trim() === ip ? " is-active" : ""}`}
                        title="仅修改连接地址，不影响出站 IP"
                        onClick={() => setDraft({ ...draft, address: ip })}
                      >
                        {isIPv6Address(ip) ? "v6" : "v4"} · {ip}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="field">
                <label>监听端口</label>
                <input
                  className="hw-input num"
                  type="number"
                  min={1}
                  max={65535}
                  value={draft.listenPort}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      listenPort: Number(e.target.value) || 40001,
                    })
                  }
                />
              </div>
            </div>

            <div className="field">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <label>监听 IP（可选）</label>
                {draft.listenIp && (
                  <button
                    type="button"
                    className="key key-sm"
                    style={{ height: 21, padding: "0 7px", fontSize: 11 }}
                    onClick={() => setDraft({ ...draft, listenIp: "" })}
                  >
                    改为全部接口
                  </button>
                )}
              </div>
              <input
                className="hw-input mono"
                placeholder="留空监听全部接口（推荐）；多 IP 隔离时可指定具体 IPv4 或 IPv6"
                value={draft.listenIp}
                onChange={(e) =>
                  setDraft({ ...draft, listenIp: e.target.value })
                }
              />
              {selectedNodeLocalIps.length > 0 && (
                <div className="exit-ip-mini-row">
                  {selectedNodeLocalIps.map((ip) => (
                    <button
                      key={`listen-${ip}`}
                      type="button"
                      className={`exit-ip-mini mono${draft.listenIp.trim() === ip ? " is-active" : ""}`}
                      onClick={() =>
                        setDraft({
                          ...draft,
                          listenIp: draft.listenIp.trim() === ip ? "" : ip,
                        })
                      }
                    >
                      {isIPv6Address(ip) ? "v6" : "v4"} · {ip}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {(() => {
              const bindingMode = getExitIpBindingMode(
                draft.outboundIpv4,
                draft.outboundIpv6,
              );
              const strategyLocked = isExitStrategyLocked(
                draft.outboundIpv4,
                draft.outboundIpv6,
              );
              const dualBound = bindingMode === "dual";
              const v4InputDisabled =
                bindingMode === "none" && draft.ipStrategy === "ipv6_only";
              const v6InputDisabled =
                bindingMode === "none" && draft.ipStrategy === "ipv4_only";
              return (
                <>
                  <div className="field-row">
                    <div className="field">
                      <label>出站策略</label>
                      <select
                        className="hw-select"
                        disabled={strategyLocked}
                        title={
                          bindingMode === "v4_only"
                            ? "已指定单一出站 IPv4，自动锁定为仅 IPv4"
                            : bindingMode === "v6_only"
                              ? "已指定单一出站 IPv6，自动锁定为仅 IPv6"
                              : undefined
                        }
                        value={draft.ipStrategy}
                        onChange={(e) => {
                          const ipStrategy = e.target
                            .value as ManagedExitIPStrategy;
                          setPreferredStrategy(ipStrategy);
                          setDraft({
                            ...draft,
                            ipStrategy,
                            outboundIpv4:
                              ipStrategy === "ipv6_only" ||
                              ipStrategy === "warp"
                                ? ""
                                : draft.outboundIpv4,
                            outboundIpv6:
                              ipStrategy === "ipv4_only" ||
                              ipStrategy === "warp"
                                ? ""
                                : draft.outboundIpv6,
                          });
                        }}
                      >
                        <option value="auto">自动</option>
                        <option value="ipv4_only" disabled={dualBound}>
                          仅 IPv4
                        </option>
                        <option value="ipv6_only" disabled={dualBound}>
                          仅 IPv6
                        </option>
                        <option value="ipv4_first">IPv4 优先</option>
                        <option value="ipv6_first">IPv6 优先</option>
                        <option value="warp" disabled={dualBound}>
                          WARP
                        </option>
                      </select>
                      {bindingMode === "v4_only" && (
                        <div className="exit-strategy-hint">
                          已指定出站 IPv4，锁定为仅 IPv4；清空或补充 IPv6 后可切换策略
                        </div>
                      )}
                      {bindingMode === "v6_only" && (
                        <div className="exit-strategy-hint">
                          已指定出站 IPv6，锁定为仅 IPv6；清空或补充 IPv4 后可切换策略
                        </div>
                      )}
                      {dualBound && (
                        <div className="exit-strategy-hint">
                          已同时指定 IPv4 和 IPv6，仅可选双栈策略；清空任一侧后可切单栈或 WARP
                        </div>
                      )}
                    </div>
                    <div className="field">
                      <label>状态</label>
                      <select
                        className="hw-select"
                        value={draft.enabled ? "on" : "off"}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            enabled: e.target.value === "on",
                          })
                        }
                      >
                        <option value="on">启用</option>
                        <option value="off">停用</option>
                      </select>
                    </div>
                  </div>

                  {draft.ipStrategy !== "warp" && (
                    <div className="field-row">
                      <div className="field">
                        <label>指定出站 IPv4（可选）</label>
                        <input
                          className="hw-input mono"
                          disabled={v4InputDisabled}
                          placeholder={
                            v4InputDisabled
                              ? "仅 IPv6 模式下不使用"
                              : bindingMode === "v6_only"
                                ? "留空仅走 IPv6；填写后解锁双栈策略"
                                : "留空由系统自动选择"
                          }
                          value={draft.outboundIpv4}
                          onChange={(e) =>
                            updateDraftOutboundIps({
                              outboundIpv4: e.target.value,
                            })
                          }
                        />
                        {!v4InputDisabled && bindableByFamily.v4.length > 0 && (
                          <div className="exit-ip-mini-row">
                            {bindableByFamily.v4.map((ip) => (
                              <button
                                key={`outv4-${ip}`}
                                type="button"
                                className={`exit-ip-mini mono${draft.outboundIpv4.trim() === ip ? " is-active" : ""}`}
                                onClick={() =>
                                  updateDraftOutboundIps({
                                    outboundIpv4:
                                      draft.outboundIpv4.trim() === ip ? "" : ip,
                                  })
                                }
                              >
                                {ip}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="field">
                        <label>指定出站 IPv6（可选）</label>
                        <input
                          className="hw-input mono"
                          disabled={v6InputDisabled}
                          placeholder={
                            v6InputDisabled
                              ? "仅 IPv4 模式下不使用"
                              : bindingMode === "v4_only"
                                ? "留空仅走 IPv4；填写后解锁双栈策略"
                                : "多 IPv6 机器可指定出口 IPv6"
                          }
                          value={draft.outboundIpv6}
                          onChange={(e) =>
                            updateDraftOutboundIps({
                              outboundIpv6: e.target.value,
                            })
                          }
                        />
                        {!v6InputDisabled && bindableByFamily.v6.length > 0 && (
                          <div className="exit-ip-mini-row">
                            {bindableByFamily.v6.map((ip) => (
                              <button
                                key={`outv6-${ip}`}
                                type="button"
                                className={`exit-ip-mini mono${draft.outboundIpv6.trim() === ip ? " is-active" : ""}`}
                                onClick={() =>
                                  updateDraftOutboundIps({
                                    outboundIpv6:
                                      draft.outboundIpv6.trim() === ip ? "" : ip,
                                  })
                                }
                              >
                                {ip}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </>
              );
            })()}

            <div className="field">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <label>密钥 / 凭据</label>
                <button
                  type="button"
                  className="key key-sm"
                  onClick={() => {
                    setDraft({
                      ...draft,
                      credential: genCredential(draft.protocol),
                    });
                    onToast("已生成新密钥，保存后同步", "info");
                  }}
                >
                  <KeyRound size={13} /> 换密钥
                </button>
              </div>
              <input
                className="hw-input mono"
                value={draft.credential}
                onChange={(e) =>
                  setDraft({ ...draft, credential: e.target.value })
                }
              />
            </div>

            {/* 线路机白名单配置区块 */}
            <div className="exit-whitelist-panel">
              <label className="exit-whitelist-toggle">
                <input
                  type="checkbox"
                  checked={draft.whitelistEnabled}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      whitelistEnabled: e.target.checked,
                    })
                  }
                />
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }}>
                    仅允许白名单内的线路机连接
                  </span>
                  <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                    通过落地机 UFW 防火墙执行；线路机 IPv4 / IPv6 变动时自动跟随同步
                  </span>
                </div>
              </label>

              {draft.whitelistEnabled ? (
                <div className="exit-whitelist-body">
                  <div className="exit-whitelist-modes">
                    <button
                      type="button"
                      className={`key key-sm${draft.whitelistMode === "all_edges" ? " key-signal" : ""}`}
                      onClick={() =>
                        setDraft({ ...draft, whitelistMode: "all_edges" })
                      }
                    >
                      主控全部线路机（默认）
                    </button>
                    <button
                      type="button"
                      className={`key key-sm${draft.whitelistMode === "deployed_edges" ? " key-signal" : ""}`}
                      onClick={() =>
                        setDraft({ ...draft, whitelistMode: "deployed_edges" })
                      }
                    >
                      仅已部署此落地的线路机
                    </button>
                  </div>

                  <div className="field">
                    <label>额外允许的 IP / CIDR（可选）</label>
                    <textarea
                      className="hw-input mono"
                      rows={2}
                      placeholder="每行一个或逗号分隔，如 1.2.3.4 或 2001:db8::/64"
                      value={extraIpsText}
                      onChange={(e) => setExtraIpsText(e.target.value)}
                    />
                  </div>

                  <div className="exit-whitelist-preview">
                    <div className="exit-whitelist-preview-head">
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                        }}
                      >
                        <Globe size={12} />
                        <strong>
                          计划白名单来源（共 {whitelistPreview.totalUniqueIps} 个 IP / 网段，实际生效以落地机 UFW 上报为准）
                        </strong>
                      </span>
                    </div>
                    {whitelistPreview.nodeEntries.length === 0 &&
                    whitelistPreview.extraIps.length === 0 ? (
                      <div className="exit-whitelist-empty">
                        {draft.whitelistMode === "deployed_edges"
                          ? "该落地尚未部署到任何线路机；未添加额外 IP 前，端口将默认拒绝所有公网连接。"
                          : "主控暂无线路机记录；接入线路机并上报 IP 后将自动放行。"}
                      </div>
                    ) : (
                      <div className="exit-whitelist-list">
                        {whitelistPreview.nodeEntries.map((entry) => (
                          <div
                            key={entry.id}
                            className="exit-whitelist-node-row"
                          >
                            <span className="spec-tag mono">{entry.id}</span>
                            {entry.ips.length > 0 ? (
                              <div className="exit-whitelist-node-ips">
                                {entry.ips.map((ip) => (
                                  <span
                                    key={`${entry.id}-${ip}`}
                                    className="exit-ip-mini mono"
                                  >
                                    {ip}
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span
                                style={{
                                  fontSize: 11.5,
                                  color: "var(--ink-3)",
                                }}
                              >
                                待上报 IP（升级线路机 Agent 后自动同步）
                              </span>
                            )}
                          </div>
                        ))}
                        {whitelistPreview.extraIps.length > 0 && (
                          <div className="exit-whitelist-node-row">
                            <span className="spec-tag">额外白名单</span>
                            <div className="exit-whitelist-node-ips">
                              {whitelistPreview.extraIps.map((ip) => (
                                <span
                                  key={`extra-${ip}`}
                                  className="exit-ip-mini mono"
                                >
                                  {ip}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                    {selectedNode &&
                      selectedNode.firewallWhitelistCapable === false && (
                        <div className="exit-whitelist-warn">
                          提示：{selectedNode.id} 当前 Agent 尚未支持 UFW 白名单跟随，请升级该落地机 Agent。
                        </div>
                      )}
                    {selectedNode &&
                      (selectedNode.firewallState === "inactive" ||
                        selectedNode.firewallState === "absent" ||
                        selectedNode.firewallState === "error") && (
                        <div className="exit-whitelist-warn">
                          {selectedNode.firewallState === "error"
                            ? `警告：${selectedNode.id} 的 UFW 防火墙对账异常（例如默认入站非拒绝或 IPv6 未启用），白名单未完整生效，请在服务器详情中排查。`
                            : `提示：${selectedNode.id} 的 UFW 当前未启用，启用 UFW 后白名单将自动生效。`}
                        </div>
                      )}
                  </div>
                </div>
              ) : (
                <div className="exit-whitelist-off-hint">
                  已关闭白名单：该落地端口将对所有来源 IP 放行（存在被扫描风险，建议仅在排查时临时关闭）。
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
