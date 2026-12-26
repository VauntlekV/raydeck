import type { CSSProperties } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Plus,
  Radar,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from "lucide-react";
import type {
  Endpoint,
  FirewallTakeoverItem,
  NodeInfo,
  NodeSNIProbeView,
  Route,
  Seat,
  ToastItem,
} from "../types";
import {
  loadNodeSNICandidates,
  loadRouteEndpoint,
  portMessage,
  probeNodeSNICandidates,
  saveRouteEndpoint,
} from "../api";
import { Modal } from "../components/Overlays";
import { ExpandCollapse, NavStrip } from "../components/Motion";
import {
  InboundChip,
  RouteTargetChain,
  ServerChip,
} from "../components/NodeTargetChips";
import { FirewallConflictBanner } from "../components/FirewallConflictBanner";
import { SniPickerPanel } from "../components/SniPickerPanel";

function shortID(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function RoutesPage({
  nodes,
  routes,
  seats,
  onAddRoute,
  onChangeRoute,
  onDeleteRoute,
  onTakeoverFirewall,
  onRefresh,
  onToast,
}: {
  nodes: NodeInfo[];
  routes: Route[];
  seats: Seat[];
  onAddRoute: (payload: {
    nodeId: string;
    inboundTag: string;
    groupId: string;
  }) => Promise<string | null>;
  onChangeRoute: (
    id: string,
    v: Pick<Route, "nodeId" | "groupId" | "inboundTag">,
    destChanged: boolean,
  ) => Promise<{ ok: boolean; nextId?: string }>;
  onDeleteRoute: (routeId: string) => Promise<boolean>;
  onTakeoverFirewall: (nodeId: string, ports: FirewallTakeoverItem[]) => Promise<boolean>;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const [groupFilter, setGroupFilter] = useState<string>("all");

  const [changing, setChanging] = useState<Route | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [newNodeId, setNewNodeId] = useState("");
  const [newTag, setNewTag] = useState("raydeck-in");
  const [newGroup, setNewGroup] = useState("");
  const [creating, setCreating] = useState(false);

  // Endpoint edit modal
  const [editRouteId, setEditRouteId] = useState<string | null>(null);
  const [epLoading, setEpLoading] = useState(false);
  const [epBusy, setEpBusy] = useState(false);
  const [epDone, setEpDone] = useState(false);
  const [syncedRouteId, setSyncedRouteId] = useState<string | null>(null);
  const [epDraft, setEpDraft] = useState<Endpoint | null>(null);
  const [security, setSecurity] = useState<"none" | "tls" | "reality">("none");
  const [secret, setSecret] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [epError, setEpError] = useState("");
  const [epStatus, setEpStatus] = useState("");

  // SNI auto-screening state
  const [sniOpen, setSniOpen] = useState(false);
  const [sniData, setSniData] = useState<NodeSNIProbeView | null>(null);
  const [sniTriggering, setSniTriggering] = useState(false);
  const [sniError, setSniError] = useState("");
  const sniRequest = useRef<AbortController | null>(null);

  const closeTimerRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const syncRefreshTimerRef = useRef<number | null>(null);
  const epReqSeqRef = useRef(0);
  const epDraftRouteIdRef = useRef<string | null>(null);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const closeEditModal = () => {
    epReqSeqRef.current += 1;
    sniRequest.current?.abort();
    epDraftRouteIdRef.current = null;
    clearCloseTimer();
    setGenerating(false);
    setEpLoading(false);
    setEpDone(false);
    setEditRouteId(null);
  };

  useEffect(() => {
    return () => {
      clearCloseTimer();
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
      if (syncRefreshTimerRef.current !== null) {
        window.clearTimeout(syncRefreshTimerRef.current);
        syncRefreshTimerRef.current = null;
      }
    };
  }, []);

  const finishSync = (routeId: string) => {
    setSecret("");
    setEpError("");
    setEpStatus("服务器已同步，订阅已更新");
    setEpDone(true);
    onToast("线路配置已同步", "success");
    void onRefresh();
    if (syncRefreshTimerRef.current !== null) {
      window.clearTimeout(syncRefreshTimerRef.current);
    }
    syncRefreshTimerRef.current = window.setTimeout(() => {
      syncRefreshTimerRef.current = null;
      void onRefresh();
    }, 1800);
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeEditModal();
      setSyncedRouteId(routeId);
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
      flashTimerRef.current = window.setTimeout(() => {
        flashTimerRef.current = null;
        setSyncedRouteId((prev) => (prev === routeId ? null : prev));
      }, 1200);
    }, 850);
  };

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const eligibleNodes = useMemo(
    () => nodes.filter((n) => n.status !== "waiting" && n.major > 0),
    [nodes],
  );
  const groups = useMemo(
    () => Array.from(new Set(routes.map((r) => r.groupId))),
    [routes],
  );
  const filteredRoutes = useMemo(
    () =>
      groupFilter === "all"
        ? routes
        : routes.filter((r) => r.groupId === groupFilter),
    [routes, groupFilter],
  );

  const editRoute = editRouteId
    ? routes.find((r) => r.id === editRouteId) ?? null
    : null;

  const routeFirewallConflicts = useMemo(() => {
    const relatedNodeIds = new Set(routes.map((r) => r.nodeId));
    return nodes
      .filter((n) => relatedNodeIds.has(n.id))
      .flatMap((n) =>
        (n.firewallConflicts ?? []).map((conflict) => ({
          nodeId: n.id,
          capable: Boolean(n.firewallCapable),
          conflict,
        })),
      );
  }, [nodes, routes]);

  const editRouteConflicts = useMemo(() => {
    if (!editRoute) return [];
    const node = nodeMap.get(editRoute.nodeId);
    const list = node?.firewallConflicts ?? [];
    if (list.length === 0) return [];
    const activePort = epDraft ? epDraft.serverPort || epDraft.port : 0;
    if (activePort <= 0) return [];
    const matched = list.filter((c) => c.port === activePort && c.protocol === "tcp");
    return matched.map((conflict) => ({
      nodeId: editRoute.nodeId,
      capable: Boolean(node?.firewallCapable),
      conflict,
    }));
  }, [editRoute, nodeMap, epDraft]);

  const openEditRoute = async (routeId: string) => {
    const seq = ++epReqSeqRef.current;
    sniRequest.current?.abort();
    epDraftRouteIdRef.current = null;
    clearCloseTimer();
    setEditRouteId(routeId);
    setEpLoading(true);
    setEpDone(false);
    setEpDraft(null);
    setSecret("");
    setRevealed(false);
    setEpError("");
    setEpStatus("");
    try {
      const ep = await loadRouteEndpoint(routeId);
      if (epReqSeqRef.current !== seq) return;
      epDraftRouteIdRef.current = routeId;
      setEpDraft(ep);
      setSecurity(ep.publicKey ? "reality" : ep.sni ? "tls" : "none");
      if (ep.portError) setEpError(portMessage(ep.portError));
      else if (ep.state === "pending") setEpStatus("等待服务器确认，订阅暂未变更");
      else if (ep.nodeBusy) setEpStatus("该服务器有未完成的入站清理或发布任务，待完成后即可保存（当前填写内容会保留）");
      else if (ep.state === "failed") setEpError("上次同步失败，请检查配置后重试");
    } catch (e) {
      if (epReqSeqRef.current !== seq) return;
      setEpError(e instanceof Error ? e.message : "读取线路配置失败");
    } finally {
      if (epReqSeqRef.current === seq) {
        setEpLoading(false);
      }
    }
  };

  // Poll while endpoint state is pending or node has another pending release (e.g. inbound removal)
  useEffect(() => {
    if (!editRouteId || !epDraft || (epDraft.state !== "pending" && !epDraft.nodeBusy)) return;
    const activeId = editRouteId;
    const activeSeq = epReqSeqRef.current;
    const wasPending = epDraft.state === "pending";
    let cancelled = false;
    let inFlight = false;
    const timer = setInterval(async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const next = await loadRouteEndpoint(activeId);
        if (cancelled || epReqSeqRef.current !== activeSeq) return;
        if (wasPending) {
          epDraftRouteIdRef.current = activeId;
          setEpDraft(next);
          if (next.portError) {
            setEpError(portMessage(next.portError));
            setEpStatus("");
          } else if (next.state === "applied") {
            finishSync(activeId);
          } else if (next.state === "failed") {
            setEpError("服务器同步失败，请检查端口或参数");
            setEpStatus("");
          }
        } else {
          // Never advance a draft's optimistic lock past another editor's release.
          if (!next.nodeBusy) {
            setEpDraft((prev) => prev && { ...prev, nodeBusy: false });
            setEpStatus("");
            if (next.version !== epDraft.version) {
              setEpError("服务器配置已变更，请重新打开线路核对后再保存");
            }
          }
        }
      } catch {
        // ignore transient poll failure
      } finally {
        inFlight = false;
      }
    }, 900);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [editRouteId, epDraft?.state, epDraft?.nodeBusy]);

  const sniNode = epDraft && security === "reality" ? editRoute?.nodeId : undefined;
  useEffect(() => {
    setSniOpen(false);
    setSniData(null);
    setSniTriggering(false);
    setSniError("");
    if (!sniNode) return;
    const controller = new AbortController();
    sniRequest.current = controller;
    void loadNodeSNICandidates(sniNode, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setSniData(data);
        if (data.probePending) setSniOpen(true);
      })
      .catch(() => {}); // Optional cache read. Explicit requests show errors.
    return () => sniRequest.current?.abort();
  }, [editRouteId, sniNode]);

  const sniPending = Boolean(sniData?.probePending && !sniError);
  useEffect(() => {
    if (!sniNode || !sniOpen || !sniPending || sniTriggering) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    const deadline = window.setTimeout(() => {
      controller.abort();
      window.clearTimeout(timer);
      setSniError("等待节点返回超时，请确认节点在线后重试");
    }, 180_000);
    const poll = async () => {
      try {
        const next = await loadNodeSNICandidates(sniNode, signal);
        if (signal.aborted) return;
        setSniData(next);
        if (!next.probePending) {
          window.clearTimeout(deadline);
          if (next.probedAt > (sniData?.probedAt ?? 0) && next.candidates.length) {
            onToast(`${sniNode} 筛选完成，找到 ${next.candidates.length} 个可用 SNI 域名`, "success");
          }
          return;
        }
      } catch {
        // Retry transient errors until the deadline.
      }
      if (!signal.aborted) timer = window.setTimeout(poll, 1200);
    };
    timer = window.setTimeout(poll, 1200);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.clearTimeout(deadline);
    };
  }, [editRouteId, sniNode, sniOpen, sniPending, sniTriggering]);

  const handleTriggerSniProbe = async () => {
    if (!sniNode || sniTriggering) return;
    setSniOpen(true);
    if (sniPending) return;
    sniRequest.current?.abort();
    const controller = new AbortController();
    sniRequest.current = controller;
    const { signal } = controller;
    setSniTriggering(true);
    setSniError("");
    try {
      await probeNodeSNICandidates(sniNode, signal);
      const next = await loadNodeSNICandidates(sniNode, signal);
      if (!signal.aborted) setSniData(next);
    } catch (e) {
      if (!signal.aborted) setSniError(e instanceof Error ? e.message : "下发 SNI 筛选任务失败");
    } finally {
      if (!signal.aborted) setSniTriggering(false);
    }
  };

  const handleGenerateReality = async () => {
    if (!epDraft) return;
    if (
      (epDraft.publicKey || epDraft.shortId) &&
      !confirm("替换现有密钥对和短 ID？同步成功后旧配置将无法连接。")
    ) {
      return;
    }
    const seq = epReqSeqRef.current;
    setGenerating(true);
    setEpError("");
    try {
      const pair = (await crypto.subtle.generateKey("X25519", true, [
        "deriveBits",
      ])) as CryptoKeyPair;
      const { x, d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
      if (epReqSeqRef.current !== seq) return;
      if (!x || !d) throw Error();
      const shortId = shortID();
      setEpDraft((prev) => prev && { ...prev, publicKey: x, shortId });
      setSecret(d);
      setRevealed(false);
      setSecurity("reality");
      onToast("已生成新 Reality 密钥对", "info");
    } catch {
      if (epReqSeqRef.current !== seq) return;
      setEpError(
        "生成失败。请通过 HTTPS 或 localhost 打开，并使用支持 X25519 的浏览器。",
      );
    } finally {
      if (epReqSeqRef.current === seq) setGenerating(false);
    }
  };

  const handleSaveEndpoint = async () => {
    if (
      !editRouteId ||
      !epDraft ||
      epDraftRouteIdRef.current !== editRouteId ||
      epBusy ||
      generating ||
      epDraft.nodeBusy
    ) {
      return;
    }
    const reality = security === "reality";
    if (reality && !window.isSecureContext) {
      setEpError("请使用 HTTPS 或 localhost 同步 Reality 密钥。");
      return;
    }
    if (!epDraft.host.trim() || !epDraft.port) {
      setEpError("请填写订阅主机和对外端口");
      return;
    }
    if (security !== "none" && !epDraft.sni.trim()) {
      setEpError("TLS / Reality 必须填写 SNI 伪装域名");
      return;
    }
    const activeId = editRouteId;
    const seq = epReqSeqRef.current;
    setEpBusy(true);
    setEpDone(false);
    setEpError("");
    setEpStatus("");
    try {
      const payload: Record<string, unknown> = {
        version: epDraft.version,
        listen: epDraft.listen,
        serverPort: epDraft.serverPort || 0,
        host: epDraft.host.trim(),
        port: Number(epDraft.port),
        transport: epDraft.transport || "tcp",
        clientFlow:
          epDraft.transport === "xhttp" ? "none" : epDraft.clientFlow || "",
        xPath: epDraft.transport === "xhttp" ? epDraft.xPath || "/" : "",
        xHost: epDraft.transport === "xhttp" ? epDraft.xHost || "" : "",
        xMode: epDraft.transport === "xhttp" ? epDraft.xMode || "auto" : "",
        sni: security === "none" ? "" : epDraft.sni.trim(),
        publicKey: reality ? epDraft.publicKey.trim() : "",
        shortId: reality ? epDraft.shortId.trim() : "",
      };
      if (reality && secret) {
        payload.privateKey = secret;
      }
      await saveRouteEndpoint(activeId, payload);
      const next = await loadRouteEndpoint(activeId);
      if (epReqSeqRef.current !== seq) return;
      epDraftRouteIdRef.current = activeId;
      setEpDraft(next);
      if (next.portError) {
        setEpError(portMessage(next.portError));
      } else if (next.state === "applied") {
        finishSync(activeId);
      } else if (next.state === "pending") {
        setEpStatus("等待服务器确认，订阅暂未变更");
      } else if (next.state === "failed") {
        setEpError("服务器同步失败");
      }
    } catch (e) {
      if (epReqSeqRef.current !== seq) return;
      setEpError(e instanceof Error ? e.message : "保存失败");
    } finally {
      if (epReqSeqRef.current === seq) {
        setEpBusy(false);
      }
    }
  };

  const destChanged = Boolean(
    changing &&
      (newNodeId !== changing.nodeId || newTag.trim() !== changing.inboundTag),
  );
  const groupChanged = Boolean(
    changing && newGroup.trim() !== changing.groupId,
  );

  const handleAddRoute = async () => {
    if (!newNodeId || !newTag.trim() || !newGroup.trim()) {
      onToast("请完整填写服务器、入站标识和线路分组", "warning");
      return;
    }
    setCreating(true);
    try {
      if (changing) {
        const res = await onChangeRoute(
          changing.id,
          {
            nodeId: newNodeId,
            inboundTag: newTag.trim(),
            groupId: newGroup.trim(),
          },
          destChanged,
        );
        if (res.ok) {
          setChanging(null);
          setGroupFilter("all");
          if (destChanged && res.nextId) {
            await openEditRoute(res.nextId);
          }
        }
        return;
      }
      const id = await onAddRoute({
        nodeId: newNodeId,
        inboundTag: newTag.trim(),
        groupId: newGroup.trim(),
      });
      if (id) {
        setAddOpen(false);
        await openEditRoute(id);
      }
    } finally {
      setCreating(false);
    }
  };

  const xhttp = epDraft?.transport === "xhttp";
  const reality = security === "reality";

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
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <div className="hw-plate-title">
              <SlidersHorizontal size={16} /> 线路 ({filteredRoutes.length})
            </div>

            <NavStrip activeKey={groupFilter}>
              <button
                className={`hw-nav-key${groupFilter === "all" ? " active" : ""}`}
                onClick={() => setGroupFilter("all")}
              >
                {groupFilter === "all" && <span className="nav-dot" />}
                全部 ({routes.length})
              </button>
              {groups.map((g) => (
                <button
                  key={g}
                  className={`hw-nav-key${groupFilter === g ? " active" : ""}`}
                  onClick={() => setGroupFilter(g)}
                >
                  {groupFilter === g && <span className="nav-dot" />}
                  {g}
                </button>
              ))}
            </NavStrip>
          </div>

          <button
            className="key key-sm key-signal"
            disabled={eligibleNodes.length === 0}
            onClick={() => {
              setNewNodeId(eligibleNodes[0]?.id ?? "");
              setNewTag("raydeck-in");
              setNewGroup(groups[0] ?? "");
              setAddOpen(true);
            }}
          >
            <Plus size={14} /> 添加线路
          </button>
        </div>

        <FirewallConflictBanner
          entries={routeFirewallConflicts}
          onTakeover={onTakeoverFirewall}
        />

        {filteredRoutes.length === 0 ? (
          <div
            className="plate-card"
            style={{ alignItems: "center", padding: "36px 20px", textAlign: "center" }}
          >
            <div style={{ fontWeight: 700, fontSize: 15 }}>暂无线路</div>
            <div style={{ fontSize: 13, color: "var(--ink-2)" }}>
              {eligibleNodes.length === 0
                ? "请先在「服务器」中接入至少一台在线节点。"
                : "点击右上角「添加线路」绑定服务器入站并配置订阅端点。"}
            </div>
          </div>
        ) : (
          <div key={groupFilter} className="plate-grid-3 subview-stage">
            {filteredRoutes.map((r, idx) => {
              const node = nodeMap.get(r.nodeId);
              const seatCount = seats.filter((s) => s.current?.routeId === r.id).length;
              const backupCount = seats.filter(
                (s) => s.current?.backupRouteId === r.id,
              ).length;
              const sec = r.publicKey ? "Reality" : r.sni ? "TLS" : "Plain";
              const transport = (r.transport || "tcp").toUpperCase();
              const matchedConflict = (node?.firewallConflicts ?? []).find(
                (c) => r.port > 0 && c.port === r.port && c.protocol === "tcp",
              );
              return (
                <div
                  className={`plate-card clickable hw-stagger-card${syncedRouteId === r.id ? " route-synced-flash" : ""}`}
                  style={{ "--stagger": idx } as CSSProperties}
                  key={r.id}
                  onClick={() => void openEditRoute(r.id)}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <span className="spec-tag spec-tag-signal">{r.groupId}</span>
                      <ServerChip
                        nodeId={r.nodeId}
                        status={node?.status ?? "offline"}
                        compact
                      />
                    </div>
                    <span className="spec-tag mono">
                      {transport} · {sec}
                    </span>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <InboundChip inboundTag={r.inboundTag} compact />
                    {matchedConflict && (
                      <span
                        className="spec-tag spec-tag-signal"
                        title={`已有 UFW 规则 ${matchedConflict.rule}${matchedConflict.comment ? `（备注：${matchedConflict.comment}）` : ""}`}
                      >
                        {matchedConflict.takeoverPending ? "UFW 接管中" : "UFW 待接管"}
                      </span>
                    )}
                  </div>

                  <div className="mono" style={{ fontSize: 15, fontWeight: 700 }}>
                    {r.host ? `${r.host}:${r.port}` : "待配置订阅端点"}
                  </div>

                  <div
                    className="num"
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 8,
                      fontSize: 13,
                      fontWeight: 600,
                      color: "var(--ink-2)",
                      paddingTop: 8,
                      borderTop: "1px solid var(--seam)",
                    }}
                  >
                    <span
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      SNI：<span className="mono">{r.sni || "未设置"}</span>
                    </span>
                    <span style={{ flexShrink: 0 }}>
                      主用 {seatCount} · 备用 {backupCount}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Add Route Modal */}
      <Modal
        open={addOpen || !!changing}
        onClose={() => { if (!creating) { setChanging(null); setAddOpen(false); } }}
        title={changing ? "修改线路归属与入站标识" : "添加入站线路"}
        footer={
          <>
            <button
              className="key key-sm"
              disabled={creating}
              onClick={() => { setChanging(null); setAddOpen(false); }}
            >
              取消
            </button>
            <button
              className="key key-sm key-signal"
              disabled={creating}
              onClick={() => void handleAddRoute()}
            >
              {creating ? "保存中…" : changing ? "保存修改" : "确认"}
            </button>
          </>
        }
      >
        <div className="field">
          {changing && !destChanged && !groupChanged && (
            <div className="hw-info-box">
              仅改车位分组会保留现有入站配置；更换服务器或入站标识后，支持入站同步的服务器将排队移除原 Xray 入站以释放端口，保存后进入新线路配置页。
            </div>
          )}
          {changing && !destChanged && groupChanged && (
            <div className="hw-alert-box">
              仅变更车位分组：保留当前入站配置，但会解除主备/待生效绑定并排队撤回原授权（在线节点同步后失效，离线节点重连后撤权；保留车位、额度和历史），保存后请在车位中重新分配。
            </div>
          )}
          {changing && destChanged && (
            <div className="hw-alert-box">
              更换服务器或入站标识后，将解除主备/待生效绑定并排队撤回原授权（离线节点重连后撤权，保留车位、额度和历史）；支持入站清理的服务器将排队移除原 Xray 入站（未启用入站同步或旧版 Agent 需升级/手动处理）。请确认新入站标识已在目标服务器的托管白名单中，保存后将进入新线路配置页。
            </div>
          )}
          <label>所属服务器</label>
          <select
            className="hw-select"
            value={newNodeId}
            onChange={(e) => setNewNodeId(e.target.value)}
          >
            {eligibleNodes.map((n) => (
              <option key={n.id} value={n.id}>
                {n.id}
                {n.region ? ` (${n.region})` : ""}
              </option>
            ))}
          </select>
        </div>
        <div className="field-row">
          <div className="field">
            <label>入站标识（inboundTag）</label>
            <input
              className="hw-input mono"
              name="tag"
              placeholder="例如：raydeck-in"
              value={newTag}
              onChange={(e) => setNewTag(e.target.value)}
            />
          </div>
          <div className="field">
            <label>车位分组（groupId）</label>
            <input
              className="hw-input"
              name="group"
              placeholder="例如：HK-BGP"
              value={newGroup}
              onChange={(e) => setNewGroup(e.target.value)}
            />
          </div>
        </div>
      </Modal>

      {/* Edit Route Endpoint Modal */}
      <Modal
        open={Boolean(editRouteId)}
        onClose={() => {
          if (epBusy) return;
          closeEditModal();
        }}
        wide
        title={
          editRoute ? (
            <div className="route-modal-title">
              <span>线路配置</span>
              <RouteTargetChain
                nodeId={editRoute.nodeId}
                inboundTag={editRoute.inboundTag}
                status={nodeMap.get(editRoute.nodeId)?.status}
              />
            </div>
          ) : (
            "线路配置"
          )
        }
        subtitle="保存将重载 Xray 并同步至服务器，确认后自动更新订阅"
        footer={
          <>
            {editRoute && (
              <button className="key key-sm" disabled={epBusy || epLoading || epDone} onClick={() => {
                setNewNodeId(editRoute.nodeId);
                setNewTag(editRoute.inboundTag);
                setNewGroup(editRoute.groupId);
                setChanging(editRoute);
                closeEditModal();
              }}>修改线路归属</button>
            )}
            {editRoute && (
              <button
                className="key key-sm key-danger"
                style={{ marginRight: "auto" }}
                disabled={epBusy || epDone}
                onClick={async () => {
                  if (!confirm(`删除线路 ${editRoute.nodeId} / ${editRoute.inboundTag}？\n将解除主备和待生效绑定并排队撤权（保留车位和用量）；支持入站清理的服务器将排队移除对应 Xray 入站（离线节点重连后执行）。`))
                    return;
                  clearCloseTimer();
                  const seq = epReqSeqRef.current;
                  const ok = await onDeleteRoute(editRoute.id);
                  if (ok && epReqSeqRef.current === seq) closeEditModal();
                }}
              >
                <Trash2 size={13} /> 删除线路
              </button>
            )}
            <button
              className="key key-sm"
              disabled={epBusy}
              onClick={() => closeEditModal()}
            >
              收起
            </button>
            <button
              className={`key key-sm ${epDone ? "key-power" : "key-signal"}`}
              disabled={epBusy || epLoading || generating || epDone || !epDraft || epDraft.state === "pending" || Boolean(epDraft.nodeBusy)}
              onClick={() => void handleSaveEndpoint()}
            >
              {epDone ? (
                <>
                  <Check size={14} className="hw-icon-pop" /> 已同步
                </>
              ) : epBusy || epDraft?.state === "pending" ? (
                <>
                  <RefreshCw size={13} className="hw-spin" /> 同步中…
                </>
              ) : epDraft?.nodeBusy ? (
                <>
                  <RefreshCw size={13} className="hw-spin" /> 等待服务器空闲…
                </>
              ) : (
                "保存并同步"
              )}
            </button>
          </>
        }
      >
        {epLoading && <div className="hw-info-box hw-loading-box">正在读取入站配置…</div>}
        {epError && (
          <div role="alert" className="hw-alert-box">
            {epError}
          </div>
        )}
        {epStatus && (
          <div
            className={
              epDone
                ? "hw-ok-box"
                : epDraft?.state === "pending" || epDraft?.nodeBusy
                  ? "hw-info-box hw-loading-box"
                  : "hw-info-box"
            }
          >
            {epDone && <CheckCircle2 size={15} className="hw-icon-pop" style={{ flexShrink: 0 }} />}
            <span>{epStatus}</span>
          </div>
        )}
        {editRouteConflicts.length > 0 && (
          <FirewallConflictBanner
            entries={editRouteConflicts}
            showNode={false}
            compact
            onTakeover={onTakeoverFirewall}
          />
        )}

        {epDraft && (
          <div className="nodeEditor" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div className="field-row">
              <div className="field">
                <label>订阅主机（域名或 IP）</label>
                <input
                  className="hw-input mono"
                  name="host"
                  placeholder="hk.example.com"
                  value={epDraft.host}
                  onChange={(e) =>
                    setEpDraft({ ...epDraft, host: e.target.value })
                  }
                />
              </div>
              <div className="field">
                <label>对外端口</label>
                <input
                  className="hw-input num"
                  name="port"
                  type="number"
                  min={1}
                  max={65535}
                  value={epDraft.port || ""}
                  onChange={(e) =>
                    setEpDraft({ ...epDraft, port: Number(e.target.value) })
                  }
                />
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label>服务端监听 IP（留空保持原值）</label>
                <input
                  className="hw-input mono"
                  name="listen"
                  placeholder="例如：0.0.0.0"
                  value={epDraft.listen}
                  onChange={(e) =>
                    setEpDraft({ ...epDraft, listen: e.target.value })
                  }
                />
              </div>
              <div className="field">
                <label>服务端监听端口（留空同对外端口）</label>
                <input
                  className="hw-input num"
                  name="serverPort"
                  type="number"
                  min={1}
                  max={65535}
                  value={epDraft.serverPort || ""}
                  onChange={(e) =>
                    setEpDraft({
                      ...epDraft,
                      serverPort: Number(e.target.value),
                    })
                  }
                />
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label>传输方式</label>
                <select
                  className="hw-select"
                  name="transport"
                  value={epDraft.transport || "tcp"}
                  onChange={(e) => {
                    const tr = e.target.value;
                    setEpDraft(
                      tr === "xhttp"
                        ? {
                            ...epDraft,
                            transport: "xhttp",
                            clientFlow: "none",
                            xPath: epDraft.xPath || "/",
                            xMode: epDraft.xMode || "auto",
                          }
                        : {
                            ...epDraft,
                            transport: "tcp",
                            xPath: "",
                            xHost: "",
                            xMode: "",
                          },
                    );
                  }}
                >
                  <option value="tcp">TCP</option>
                  <option value="xhttp">XHTTP</option>
                </select>
              </div>

              <div className="field">
                <label>加密设置</label>
                <select
                  className="hw-select"
                  name="security"
                  value={security}
                  onChange={(e) => {
                    const next = e.target.value as "none" | "tls" | "reality";
                    setSecurity(next);
                    if (
                      next === "none" &&
                      epDraft.clientFlow === "xtls-rprx-vision"
                    ) {
                      setEpDraft({ ...epDraft, clientFlow: "none" });
                    }
                  }}
                >
                  <option value="none">无</option>
                  <option value="tls">TLS</option>
                  <option value="reality">Reality</option>
                </select>
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label>客户端 Flow</label>
                <select
                  className="hw-select"
                  name="clientFlow"
                  disabled={xhttp}
                  value={epDraft.clientFlow}
                  onChange={(e) =>
                    setEpDraft({ ...epDraft, clientFlow: e.target.value })
                  }
                >
                  <option value="">跟随 Agent</option>
                  <option value="none">none（关闭）</option>
                  <option value="xtls-rprx-vision" disabled={security === "none"}>
                    xtls-rprx-vision
                  </option>
                </select>
              </div>

              <div className="field">
                <div className="sni-label-row">
                  <label>SNI 伪装域名</label>
                  {reality && editRoute && (
                    <div className="sni-label-actions">
                      {!sniOpen && sniData && sniData.candidates.length > 0 && (
                        <button
                          type="button"
                          className="key key-xs"
                          onClick={() => setSniOpen(true)}
                        >
                          上次候选 ({sniData.candidates.length})
                        </button>
                      )}
                      <button
                        type="button"
                        className={`key key-xs${sniOpen || sniPending ? " key-dark" : ""}`}
                        disabled={sniTriggering || (sniOpen && sniPending) || (sniData !== null && !sniData.capable)}
                        title={
                          sniData !== null && !sniData.capable
                            ? "当前节点 Agent 版本暂不支持 SNI 自动筛选"
                            : "在目标服务器上运行 SNI 伪装域名自动筛选"
                        }
                        onClick={() => void handleTriggerSniProbe()}
                      >
                        {sniTriggering || sniPending ? (
                          <RefreshCw size={11} className="hw-spin" />
                        ) : (
                          <Radar size={11} />
                        )}
                        {sniTriggering || sniPending
                          ? sniOpen ? "筛选中…" : "查看进度"
                          : "自动筛选"}
                      </button>
                    </div>
                  )}
                </div>
                <input
                  className="hw-input mono"
                  name="sni"
                  disabled={security === "none"}
                  placeholder={security === "none" ? "无需填写" : "TLS / Reality 必填"}
                  value={epDraft.sni}
                  onChange={(e) =>
                    setEpDraft({ ...epDraft, sni: e.target.value })
                  }
                />
              </div>
            </div>

            {reality && editRoute && (
              <ExpandCollapse open={sniOpen}>
                <SniPickerPanel
                  nodeId={editRoute.nodeId}
                  nodeStatus={nodeMap.get(editRoute.nodeId)?.status}
                  data={sniData}
                  triggering={sniTriggering}
                  error={sniError}
                  selectedSni={epDraft.sni}
                  onTriggerProbe={() => void handleTriggerSniProbe()}
                  onSelectDomain={(domain) => {
                    setEpDraft((prev) => (prev ? { ...prev, sni: domain } : prev));
                    onToast(`已填入 SNI：${domain}`, "info");
                  }}
                  onClose={() => setSniOpen(false)}
                />
              </ExpandCollapse>
            )}

            {xhttp && (
              <div className="field-row">
                <div className="field">
                  <label>XHTTP 路径</label>
                  <input
                    className="hw-input mono"
                    name="xPath"
                    value={epDraft.xPath}
                    onChange={(e) =>
                      setEpDraft({ ...epDraft, xPath: e.target.value })
                    }
                  />
                </div>
                <div className="field">
                  <label>XHTTP Host / 模式</label>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      className="hw-input mono"
                      name="xHost"
                      placeholder="选填 Host"
                      value={epDraft.xHost}
                      onChange={(e) =>
                        setEpDraft({ ...epDraft, xHost: e.target.value })
                      }
                    />
                    <select
                      className="hw-select"
                      name="xMode"
                      style={{ width: 130, flexShrink: 0 }}
                      value={epDraft.xMode || "auto"}
                      onChange={(e) =>
                        setEpDraft({ ...epDraft, xMode: e.target.value })
                      }
                    >
                      {["auto", "packet-up", "stream-up", "stream-one"].map(
                        (m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ),
                      )}
                    </select>
                  </div>
                </div>
              </div>
            )}

            <div className="field">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <label>Reality 公钥与 ShortID</label>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="key key-sm"
                    disabled={epBusy || generating}
                    onClick={() => void handleGenerateReality()}
                  >
                    <KeyRound size={13} /> 生成密钥对
                  </button>
                  <button
                    type="button"
                    className="key key-sm"
                    disabled={!reality}
                    onClick={() =>
                      setEpDraft({ ...epDraft, shortId: shortID() })
                    }
                  >
                    <Sparkles size={13} /> 换短 ID
                  </button>
                </div>
              </div>
              <input
                className="hw-input mono"
                name="publicKey"
                disabled={!reality}
                placeholder="43 位 Base64URL 公钥"
                value={epDraft.publicKey}
                onChange={(e) => {
                  setEpDraft({ ...epDraft, publicKey: e.target.value });
                  setSecret("");
                }}
              />
              <input
                className="hw-input mono"
                name="shortId"
                disabled={!reality}
                placeholder="最多 16 位十六进制短 ID"
                value={epDraft.shortId}
                onChange={(e) =>
                  setEpDraft({ ...epDraft, shortId: e.target.value })
                }
              />
            </div>

            {secret && reality && (
              <div className="field">
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <label>新私钥（自动加密下发，回执后清空）</label>
                  <button
                    type="button"
                    className="key key-sm"
                    onClick={() => setRevealed((v) => !v)}
                  >
                    {revealed ? <EyeOff size={13} /> : <Eye size={13} />}
                    {revealed ? "隐藏" : "显示"}
                  </button>
                </div>
                <input
                  className="hw-input mono"
                  type={revealed ? "text" : "password"}
                  readOnly
                  autoComplete="off"
                  value={secret}
                />
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
