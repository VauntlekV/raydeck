import type { CSSProperties } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Lock,
  Plus,
  Radar,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  XCircle,
} from "lucide-react";
import type {
  Endpoint,
  FirewallTakeoverItem,
  NodeInfo,
  NodeSNIProbeView,
  Route,
  RouteProtocol,
  RouteRelocationStatus,
  RouteSecurity,
  Seat,
  SSMethod,
  TLSCertMode,
  ToastItem,
} from "../types";
import {
  ApiError,
  generateVlessEncryption,
  loadNodeSNICandidates,
  loadRouteEndpoint,
  loadRouteRelocation,
  portMessage,
  probeNodeSNICandidates,
  relocateErrorMessage,
  retryRouteRelocationSync,
  saveRouteEndpoint,
  startRouteRelocation,
} from "../api";
import { copyToClipboard } from "../clipboard";
import { extractRegionCode } from "../regionCode";
import { Modal } from "../components/Overlays";
import { ExpandCollapse, NavStrip } from "../components/Motion";
import {
  InboundChip,
  RouteTargetChain,
  ServerChip,
} from "../components/NodeTargetChips";
import { FirewallConflictBanner } from "../components/FirewallConflictBanner";
import { SniPickerPanel } from "../components/SniPickerPanel";
import {
  findMatchedNodeIpIndex,
  pickNextNodeIp,
  splitNodeHostIps,
} from "../nodeIps";
import {
  allowedSecurities,
  allowedTransports,
  applyProtocolSwitch,
  buildEndpointPayload,
  deriveSecurity,
  formatRouteFooterSummary,
  formatRouteSpecTag,
  generateObfsPassword,
  generateSS2022Key,
  isSS2022Method,
  mergeRouteDraftCarryover,
  normalizeProtocol,
  ROUTE_PROTOCOLS,
  routePortProtocolLabel,
  routePortProtocols,
  type RouteDraftCarryover,
  SS_METHODS_2022,
  SS_METHODS_LEGACY,
  STREAM_TRANSPORTS,
  supportsRealityTransport,
  validateEndpointDraft,
} from "../routeProtocol";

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
  const [groupMenuOpen, setGroupMenuOpen] = useState(false);
  const groupMenuRef = useRef<HTMLDivElement | null>(null);

  // Direct relocation sync state
  const [relocStatus, setRelocStatus] = useState<RouteRelocationStatus | null>(null);
  const [relocError, setRelocError] = useState<{
    errorCode: string;
    message: string;
    detail?: string;
    portError?: string;
  } | null>(null);
  const [relocDone, setRelocDone] = useState(false);
  const [relocRetrying, setRelocRetrying] = useState(false);
  const relocKeyNotesRef = useRef<string[]>([]);
  const relocSeqRef = useRef(0);
  const relocCloseTimerRef = useRef<number | null>(null);

  // Endpoint edit modal
  const [editRouteId, setEditRouteId] = useState<string | null>(null);
  const [epLoading, setEpLoading] = useState(false);
  const [epBusy, setEpBusy] = useState(false);
  const [epDone, setEpDone] = useState(false);
  const [syncedRouteId, setSyncedRouteId] = useState<string | null>(null);
  const [epDraft, setEpDraft] = useState<Endpoint | null>(null);
  const [initialProtocol, setInitialProtocol] = useState<RouteProtocol>("vless");
  const [security, setSecurity] = useState<RouteSecurity>("none");
  const [secret, setSecret] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [vlessEncEnabled, setVlessEncEnabled] = useState(false);
  const [initialVlessEncryption, setInitialVlessEncryption] = useState("");
  const [vlessDecryption, setVlessDecryption] = useState("");
  const [vlessDecRevealed, setVlessDecRevealed] = useState(false);
  const [generatingVlessEnc, setGeneratingVlessEnc] = useState(false);
  const [obfsRevealed, setObfsRevealed] = useState(false);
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
  const keygenSeqRef = useRef(0);
  const epDraftRouteIdRef = useRef<string | null>(null);
  const pendingCarryoverRef = useRef<RouteDraftCarryover | null>(null);
  const carryoverHintRef = useRef("");

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const closeEditModal = () => {
    epReqSeqRef.current += 1;
    keygenSeqRef.current += 1;
    sniRequest.current?.abort();
    epDraftRouteIdRef.current = null;
    carryoverHintRef.current = "";
    clearCloseTimer();
    setGenerating(false);
    setGeneratingVlessEnc(false);
    setInitialVlessEncryption("");
    setVlessDecryption("");
    setVlessDecRevealed(false);
    setObfsRevealed(false);
    setEpLoading(false);
    setEpDone(false);
    setEditRouteId(null);
  };

  useEffect(() => {
    return () => {
      epReqSeqRef.current += 1;
      keygenSeqRef.current += 1;
      relocSeqRef.current += 1;
      pendingCarryoverRef.current = null;
      sniRequest.current?.abort();
      clearCloseTimer();
      if (relocCloseTimerRef.current !== null) {
        window.clearTimeout(relocCloseTimerRef.current);
        relocCloseTimerRef.current = null;
      }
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

  useEffect(() => {
    if (!groupMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        groupMenuRef.current &&
        !groupMenuRef.current.contains(e.target as Node)
      ) {
        setGroupMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setGroupMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [groupMenuOpen]);

  const finishSync = (routeId: string) => {
    setSecret("");
    setVlessDecryption("");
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
  const existingGroupOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of routes) {
      counts.set(r.groupId, (counts.get(r.groupId) ?? 0) + 1);
    }
    for (const s of seats) {
      if (!counts.has(s.groupId)) counts.set(s.groupId, 0);
    }
    return Array.from(counts.entries())
      .map(([groupId, routeCount]) => ({ groupId, routeCount }))
      .sort((a, b) => a.groupId.localeCompare(b.groupId));
  }, [routes, seats]);
  const selectedNewNode = newNodeId ? nodeMap.get(newNodeId) ?? null : null;
  const selectedNewNodeRegionCode = useMemo(
    () => extractRegionCode(selectedNewNode?.region),
    [selectedNewNode?.region],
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
  const editNode = editRoute ? nodeMap.get(editRoute.nodeId) ?? null : null;
  const editNodeIps = useMemo(() => splitNodeHostIps(editNode), [editNode]);
  const matchedV4Index = epDraft
    ? findMatchedNodeIpIndex(editNodeIps.v4, epDraft.host)
    : -1;
  const matchedV6Index = epDraft
    ? findMatchedNodeIpIndex(editNodeIps.v6, epDraft.host)
    : -1;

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
    const wantProtos = routePortProtocols(epDraft?.protocol);
    const matched = list.filter(
      (c) => c.port === activePort && wantProtos.includes(c.protocol),
    );
    return matched.map((conflict) => ({
      nodeId: editRoute.nodeId,
      capable: Boolean(node?.firewallCapable),
      conflict,
    }));
  }, [editRoute, nodeMap, epDraft]);

  const generateRealityPair = async (): Promise<{
    publicKey: string;
    privateKey: string;
    shortId: string;
  } | null> => {
    try {
      const pair = (await crypto.subtle.generateKey("X25519", true, [
        "deriveBits",
      ])) as CryptoKeyPair;
      const { x, d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
      if (!x || !d) return null;
      return { publicKey: x, privateKey: d, shortId: shortID() };
    } catch {
      return null;
    }
  };

  const openEditRoute = async (
    routeId: string,
    carryover?: RouteDraftCarryover,
  ) => {
    const seq = ++epReqSeqRef.current;
    keygenSeqRef.current += 1;
    sniRequest.current?.abort();
    epDraftRouteIdRef.current = null;
    carryoverHintRef.current = "";
    clearCloseTimer();
    setEditRouteId(routeId);
    setEpLoading(true);
    setEpDone(false);
    setEpDraft(null);
    setSecret("");
    setRevealed(false);
    setVlessEncEnabled(false);
    setInitialVlessEncryption("");
    setVlessDecryption("");
    setVlessDecRevealed(false);
    setGenerating(false);
    setGeneratingVlessEnc(false);
    setObfsRevealed(false);
    setEpError("");
    setEpStatus("");
    try {
      const ep = await loadRouteEndpoint(routeId);
      if (epReqSeqRef.current !== seq) return;
      epDraftRouteIdRef.current = routeId;
      if (carryover) {
        const freshRealityPair =
          carryover.security === "reality" && !carryover.realitySecret
            ? await generateRealityPair()
            : null;
        if (epReqSeqRef.current !== seq) return;
        const merged = mergeRouteDraftCarryover({
          fresh: ep,
          carryover,
          freshRealityPair,
        });
        const mergedProto = normalizeProtocol(merged.draft.protocol);
        setInitialProtocol(mergedProto);
        setEpDraft(merged.draft);
        setSecurity(merged.security);
        setSecret(merged.realitySecret);
        setVlessEncEnabled(merged.vlessEncEnabled);
        setInitialVlessEncryption("");
        setVlessDecryption(merged.vlessDecryption);
        const notes: string[] = [];
        if (merged.autoGeneratedReality) {
          notes.push("因旧入站私钥不回显，已自动生成新 Reality 密钥对");
        } else if (merged.needsRealityRegen) {
          notes.push("新入站需重新生成 Reality 密钥对");
        }
        if (merged.needsVlessEncRegen) {
          notes.push("VLESS 原生加密需重新生成密钥对");
        }
        const detail = notes.length > 0 ? `（${notes.join("；")}）` : "";
        const readyHint = `已保留上一轮填写的配置${detail}，核对后点击「保存并同步」即可`;
        carryoverHintRef.current = readyHint;
        if (ep.portError) setEpError(portMessage(ep.portError));
        else if (ep.state === "pending") setEpStatus("等待服务器确认，订阅暂未变更");
        else if (ep.nodeBusy) {
          setEpStatus(
            `已保留上一轮填写的配置${detail}；等待原入站清理完成后即可点击「保存并同步」`,
          );
        } else {
          setEpStatus(readyHint);
        }
        return;
      }
      const proto = normalizeProtocol(ep.protocol);
      const initVlessEnc =
        proto === "vless" && ep.vlessEncryption && ep.vlessEncryption !== "none"
          ? ep.vlessEncryption.trim()
          : "";
      setInitialProtocol(proto);
      setEpDraft({
        ...ep,
        protocol: proto,
        listen: ep.listen || (!ep.host ? "0.0.0.0" : ""),
      });
      setSecurity(deriveSecurity(proto, ep));
      setVlessEncEnabled(Boolean(initVlessEnc));
      setInitialVlessEncryption(initVlessEnc);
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
          if (next.state === "applied" && !next.portError) {
            const nextProto = normalizeProtocol(next.protocol);
            const nextVlessEnc =
              nextProto === "vless" && next.vlessEncryption && next.vlessEncryption !== "none"
                ? next.vlessEncryption.trim()
                : "";
            setInitialProtocol(nextProto);
            setEpDraft({ ...next, protocol: nextProto });
            setSecurity(deriveSecurity(nextProto, next));
            setVlessEncEnabled(Boolean(nextVlessEnc));
            setInitialVlessEncryption(nextVlessEnc);
            finishSync(activeId);
          } else {
            // Preserve the submitted draft while pending or when failed so user can inspect and retry.
            setEpDraft((prev) =>
              prev
                ? {
                    ...prev,
                    version: next.version,
                    state: next.state,
                    nodeBusy: next.nodeBusy,
                    portError: next.portError,
                  }
                : prev,
            );
            if (next.portError) {
              setEpError(portMessage(next.portError));
              setEpStatus("");
            } else if (next.state === "failed") {
              setEpError(
                "服务器同步失败，请检查端口与参数，或确认该服务器 Agent 已升级至最新版本",
              );
              setEpStatus("");
            }
          }
        } else {
          // Never advance a draft's optimistic lock past another editor's release.
          if (!next.nodeBusy) {
            setEpDraft((prev) => prev && { ...prev, nodeBusy: false });
            setEpStatus(carryoverHintRef.current);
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

  const activeProtocol = normalizeProtocol(epDraft?.protocol);
  const sniNode =
    epDraft &&
    security === "reality" &&
    (activeProtocol === "vless" || activeProtocol === "trojan")
      ? editRoute?.nodeId
      : undefined;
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
    if (!epDraft || epBusy || epDone || epDraft.state === "pending") return;
    if (
      (epDraft.publicKey || epDraft.shortId) &&
      !confirm("替换现有密钥对和短 ID？同步成功后旧配置将无法连接。")
    ) {
      return;
    }
    const seq = epReqSeqRef.current;
    const kseq = ++keygenSeqRef.current;
    setGenerating(true);
    setEpError("");
    try {
      const pair = (await crypto.subtle.generateKey("X25519", true, [
        "deriveBits",
      ])) as CryptoKeyPair;
      const { x, d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
      if (epReqSeqRef.current !== seq || keygenSeqRef.current !== kseq) return;
      if (!x || !d) throw Error();
      const shortId = shortID();
      setEpDraft((prev) => prev && { ...prev, publicKey: x, shortId });
      setSecret(d);
      setRevealed(false);
      setSecurity("reality");
      onToast("已生成新 Reality 密钥对", "info");
    } catch {
      if (epReqSeqRef.current !== seq || keygenSeqRef.current !== kseq) return;
      setEpError(
        "生成失败。请通过 HTTPS 或 localhost 打开，并使用支持 X25519 的浏览器。",
      );
    } finally {
      if (epReqSeqRef.current === seq && keygenSeqRef.current === kseq) {
        setGenerating(false);
      }
    }
  };

  const handleGenerateVlessEnc = async (mode: "mlkem768" | "x25519") => {
    if (!epDraft || epBusy || epDone || epDraft.state === "pending") return;
    if (
      (epDraft.vlessEncryption || vlessDecryption) &&
      !confirm("替换现有 VLESS 原生加密密钥对？同步成功后旧订阅将无法连接。")
    ) {
      return;
    }
    const seq = epReqSeqRef.current;
    const kseq = ++keygenSeqRef.current;
    setGeneratingVlessEnc(true);
    setEpError("");
    try {
      const pair = await generateVlessEncryption(mode);
      if (epReqSeqRef.current !== seq || keygenSeqRef.current !== kseq) return;
      setEpDraft((prev) =>
        prev ? { ...prev, vlessEncryption: pair.encryption } : prev,
      );
      setVlessDecryption(pair.decryption);
      setVlessEncEnabled(true);
      setVlessDecRevealed(false);
      onToast(
        mode === "mlkem768"
          ? "已生成 ML-KEM-768 后量子加密密钥对"
          : "已生成 X25519 原生加密密钥对",
        "info",
      );
    } catch (e) {
      if (epReqSeqRef.current !== seq || keygenSeqRef.current !== kseq) return;
      setEpError(
        e instanceof Error ? e.message : "生成 VLESS 原生加密密钥对失败",
      );
    } finally {
      if (epReqSeqRef.current === seq && keygenSeqRef.current === kseq) {
        setGeneratingVlessEnc(false);
      }
    }
  };

  const handleProtocolChange = (nextProtocol: RouteProtocol) => {
    if (!epDraft || epBusy || epDone || epDraft.state === "pending") return;
    keygenSeqRef.current += 1;
    setGenerating(false);
    setGeneratingVlessEnc(false);
    const { draft: nextDraft, security: nextSecurity } = applyProtocolSwitch(
      epDraft,
      nextProtocol,
      security,
    );
    if (
      nextProtocol === "shadowsocks" &&
      isSS2022Method(nextDraft.ssMethod) &&
      !nextDraft.ssServerKey
    ) {
      nextDraft.ssServerKey = generateSS2022Key(
        (nextDraft.ssMethod || "2022-blake3-aes-128-gcm") as SSMethod,
      );
    }
    setEpDraft(nextDraft);
    setSecurity(nextSecurity);
    setEpError("");
    if (nextSecurity !== "reality") {
      setSecret("");
      setRevealed(false);
    }
    if (nextProtocol !== "vless") {
      setVlessEncEnabled(false);
      setVlessDecryption("");
      setVlessDecRevealed(false);
    }
    if (nextProtocol !== "hysteria") {
      setObfsRevealed(false);
    }
  };

  const handleSaveEndpoint = async () => {
    if (
      !editRouteId ||
      !epDraft ||
      epDraftRouteIdRef.current !== editRouteId ||
      epBusy ||
      epDone ||
      epDraft.state === "pending" ||
      generating ||
      generatingVlessEnc ||
      epDraft.nodeBusy
    ) {
      return;
    }
    const validationError = validateEndpointDraft({
      draft: epDraft,
      security,
      vlessEncEnabled,
      vlessDecryption,
      initialVlessEncryption,
      secureContext: window.isSecureContext,
    });
    if (validationError) {
      setEpError(validationError);
      return;
    }
    const activeId = editRouteId;
    const seq = epReqSeqRef.current;
    setEpBusy(true);
    setEpDone(false);
    setEpError("");
    setEpStatus("");
    try {
      const payload = buildEndpointPayload({
        draft: epDraft,
        security,
        realitySecret: secret,
        vlessEncEnabled,
        vlessDecryption,
      });
      await saveRouteEndpoint(activeId, payload);
      const next = await loadRouteEndpoint(activeId);
      if (epReqSeqRef.current !== seq) return;
      epDraftRouteIdRef.current = activeId;
      if (next.state === "applied" && !next.portError) {
        const nextProto = normalizeProtocol(next.protocol);
        const nextVlessEnc =
          nextProto === "vless" && next.vlessEncryption && next.vlessEncryption !== "none"
            ? next.vlessEncryption.trim()
            : "";
        setInitialProtocol(nextProto);
        setEpDraft({ ...next, protocol: nextProto });
        setSecurity(deriveSecurity(nextProto, next));
        setVlessEncEnabled(Boolean(nextVlessEnc));
        setInitialVlessEncryption(nextVlessEnc);
        finishSync(activeId);
      } else {
        // Keep the user's submitted draft intact while pending or when failed so retries don't lose edits.
        setEpDraft((prev) =>
          prev
            ? {
                ...prev,
                version: next.version,
                state: next.state,
                nodeBusy: next.nodeBusy,
                portError: next.portError,
              }
            : prev,
        );
        if (next.portError) {
          setEpError(portMessage(next.portError));
        } else if (next.state === "pending") {
          setEpStatus("等待服务器确认，订阅暂未变更");
        } else if (next.state === "failed") {
          setEpError(
            "服务器同步失败，请检查端口与参数，或确认该服务器 Agent 已升级至最新版本",
          );
        }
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
  const relocRunning = Boolean(
    relocStatus?.status === "running" || creating || relocRetrying,
  );

  const resetRelocModal = () => {
    relocSeqRef.current += 1;
    if (relocCloseTimerRef.current !== null) {
      window.clearTimeout(relocCloseTimerRef.current);
      relocCloseTimerRef.current = null;
    }
    pendingCarryoverRef.current = null;
    relocKeyNotesRef.current = [];
    setRelocStatus(null);
    setRelocError(null);
    setRelocDone(false);
    setRelocRetrying(false);
    setGroupMenuOpen(false);
    setChanging(null);
    setAddOpen(false);
  };

  const finishRelocationSuccess = (st: RouteRelocationStatus) => {
    setRelocStatus(st);
    setRelocError(null);
    setRelocDone(true);
    const notes = relocKeyNotesRef.current;
    const extra = notes.length > 0 ? `（${notes.join("；")}）` : "";
    onToast(
      st.syncRequired
        ? `原线路配置已删除，新线路已同步生效${extra}`
        : st.removalRequired
          ? "原线路配置已删除，线路归属已更新"
          : "线路车位分组已更新",
      "success",
    );
    void onRefresh();
    if (relocCloseTimerRef.current !== null) {
      window.clearTimeout(relocCloseTimerRef.current);
    }
    const targetRouteId = st.newRouteId;
    relocCloseTimerRef.current = window.setTimeout(() => {
      relocCloseTimerRef.current = null;
      resetRelocModal();
      setGroupFilter("all");
      if (targetRouteId) {
        setSyncedRouteId(targetRouteId);
        if (flashTimerRef.current !== null) {
          window.clearTimeout(flashTimerRef.current);
        }
        flashTimerRef.current = window.setTimeout(() => {
          flashTimerRef.current = null;
          setSyncedRouteId((prev) => (prev === targetRouteId ? null : prev));
        }, 1200);
      }
    }, 850);
  };

  const applyRelocationOutcome = (
    next: RouteRelocationStatus,
    refreshOnFailure = true,
  ) => {
    setRelocStatus(next);
    if (next.status === "succeeded") {
      finishRelocationSuccess(next);
    } else if (next.status === "failed") {
      const code = next.errorCode || "RD-RM-500";
      setRelocError({
        errorCode: code,
        message: relocateErrorMessage(code, next.portError, next.errorDetail),
        detail: next.errorDetail,
        portError: next.portError,
      });
      if (refreshOnFailure) void onRefresh();
    }
  };

  // Poll active route relocation until controller confirms both old removal and new sync (or failure)
  useEffect(() => {
    if (!relocStatus || relocStatus.status !== "running" || !relocStatus.id) return;
    const opId = relocStatus.id;
    const seq = relocSeqRef.current;
    let cancelled = false;
    let inFlight = false;
    let consecutiveErrors = 0;
    const startedAt = Date.now();
    const MAX_POLL_ERRORS = 5;
    const MAX_POLL_MS = 200_000;
    const abortPoll = (
      code: string,
      message: string,
      detail: string,
      canRetry: boolean,
    ) => {
      cancelled = true;
      window.clearInterval(timer);
      setRelocError({ errorCode: code, message, detail });
      setRelocStatus((prev) =>
        prev
          ? {
              ...prev,
              status: "failed",
              stage: "failed",
              errorCode: code,
              errorDetail: detail,
              canRetrySync: canRetry,
            }
          : prev,
      );
      void onRefresh();
    };
    const timer = window.setInterval(async () => {
      if (cancelled || inFlight) return;
      if (Date.now() - startedAt > MAX_POLL_MS) {
        abortPoll(
          "RD-RM-304",
          "前端等待同步回执超过预期时长，请刷新列表或点击「重试同步」核对最新状态。",
          `poll_deadline_exceeded (opId=${opId})`,
          true,
        );
        return;
      }
      inFlight = true;
      try {
        const next = await loadRouteRelocation(opId);
        if (cancelled || relocSeqRef.current !== seq) return;
        consecutiveErrors = 0;
        applyRelocationOutcome(next, true);
      } catch (e) {
        if (cancelled || relocSeqRef.current !== seq) return;
        if (e instanceof ApiError && e.status === 404) {
          abortPoll(
            "RD-RM-102",
            "同步任务记录已失效，请刷新线路列表核对实际同步状态。",
            `relocation_not_found (opId=${opId})`,
            false,
          );
          return;
        }
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
          abortPoll(
            "RD-RM-500",
            "管理台登录会话已失效，请刷新页面重新登录后核对同步结果。",
            `auth_error_${e.status} (opId=${opId})`,
            false,
          );
          return;
        }
        consecutiveErrors += 1;
        if (consecutiveErrors >= MAX_POLL_ERRORS) {
          const errDetail = e instanceof Error ? e.message : "network_error";
          abortPoll(
            "RD-RM-500",
            "查询后台同步状态连续失败，已停止自动等待。请核对网络与主控状态后刷新列表或重试。",
            `poll_failed_${consecutiveErrors}x: ${errDetail} (opId=${opId})`,
            true,
          );
        }
      } finally {
        inFlight = false;
      }
    }, 700);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [relocStatus?.id, relocStatus?.status]);

  const handleAutoRegionGroup = () => {
    if (!newNodeId) {
      onToast("请先选择所属服务器", "warning");
      return;
    }
    const node = nodeMap.get(newNodeId);
    const code = extractRegionCode(node?.region);
    if (!code) {
      onToast(
        node?.region
          ? `无法从服务器地区「${node.region}」识别大写英文简写，请手动填写`
          : "当前服务器未设置地区信息，请先在「服务器」页设置地区或手动填写",
        "warning",
      );
      return;
    }
    setNewGroup(code);
    setGroupMenuOpen(false);
    onToast(`已自动填入地区分组：${code}`, "info");
  };

  const handleRetryRelocSync = async () => {
    if (!relocStatus?.id || relocRetrying || relocRunning) return;
    const opId = relocStatus.id;
    const seq = ++relocSeqRef.current;
    setRelocRetrying(true);
    setRelocError(null);
    try {
      const next = await retryRouteRelocationSync(opId);
      if (relocSeqRef.current !== seq) return;
      applyRelocationOutcome(next, false);
    } catch (e) {
      if (relocSeqRef.current !== seq) return;
      const code = e instanceof ApiError && e.errorCode ? e.errorCode : "RD-RM-500";
      if (code === "RD-RM-113") {
        // Reconcile authoritative server state: the op may still be running or already succeeded.
        try {
          const latest = await loadRouteRelocation(opId);
          if (relocSeqRef.current !== seq) return;
          if (latest.status === "running" || latest.status === "succeeded") {
            applyRelocationOutcome(latest, true);
            return;
          }
          setRelocStatus({ ...latest, canRetrySync: Boolean(latest.canRetrySync) });
          const finalCode = latest.errorCode || code;
          setRelocError({
            errorCode: finalCode,
            message: relocateErrorMessage(finalCode, latest.portError, latest.errorDetail),
            detail: latest.errorDetail,
            portError: latest.portError,
          });
          void onRefresh();
          return;
        } catch (getErr) {
          if (relocSeqRef.current !== seq) return;
          if (getErr instanceof ApiError && getErr.status === 404) {
            setRelocStatus((prev) =>
              prev ? { ...prev, status: "failed", stage: "failed", errorCode: "RD-RM-102", canRetrySync: false } : prev,
            );
            setRelocError({
              errorCode: "RD-RM-102",
              message: "同步任务记录已失效，请刷新线路列表核对实际同步状态。",
              detail: `relocation_not_found (opId=${opId})`,
            });
            void onRefresh();
            return;
          }
        }
      }
      setRelocError({
        errorCode: code,
        message:
          e instanceof ApiError
            ? e.message
            : relocateErrorMessage(code),
        detail: e instanceof ApiError ? e.detail : e instanceof Error ? e.message : undefined,
        portError: e instanceof ApiError ? e.portError : undefined,
      });
      if (
        code === "RD-RM-102" ||
        code === "RD-RM-113" ||
        code === "RD-RM-201" ||
        code === "RD-RM-202"
      ) {
        setRelocStatus((prev) =>
          prev
            ? {
                ...prev,
                status: "failed",
                stage: "failed",
                removalState:
                  code === "RD-RM-201" || code === "RD-RM-202"
                    ? "failed"
                    : prev.removalState,
                errorCode: code,
                canRetrySync: false,
              }
            : prev,
        );
        void onRefresh();
      }
    } finally {
      if (relocSeqRef.current === seq) setRelocRetrying(false);
    }
  };

  const handleCopyRelocDiagnosis = async () => {
    if (!relocError) return;
    const lines = [
      `错误代码: ${relocError.errorCode}`,
      `说明: ${relocError.message}`,
      changing
        ? `原线路: ${changing.nodeId} / ${changing.inboundTag} (分组 ${changing.groupId})`
        : "",
      `目标归属: ${newNodeId} / ${newTag.trim()} (分组 ${newGroup.trim()})`,
      relocStatus
        ? `阶段状态: stage=${relocStatus.stage}, removal=${relocStatus.removalState}${relocStatus.removalVersion ? `#v${relocStatus.removalVersion}` : ""}, sync=${relocStatus.syncState}${relocStatus.syncVersion ? `#v${relocStatus.syncVersion}` : ""}`
        : "阶段状态: 前置校验阶段",
      relocError.portError ? `端口预检: ${relocError.portError}` : "",
      relocError.detail ? `技术细节: ${relocError.detail}` : "",
    ].filter(Boolean);
    const ok = await copyToClipboard(lines.join("\n"));
    onToast(ok ? "已复制错误排查信息" : "复制失败，请手动选中复制", ok ? "success" : "warning");
  };

  const handleAddRoute = async () => {
    if (!newNodeId || !newTag.trim() || !newGroup.trim()) {
      onToast("请完整填写服务器、入站标识和车位分组", "warning");
      return;
    }
    if (changing) {
      if (!destChanged && !groupChanged) {
        onToast("线路归属和分组未发生变化", "info");
        return;
      }
      const seq = ++relocSeqRef.current;
      setCreating(true);
      setRelocError(null);
      setRelocDone(false);
      relocKeyNotesRef.current = [];
      try {
        let endpointPayload: Record<string, unknown> | undefined;
        if (destChanged) {
          let carry = pendingCarryoverRef.current;
          if (!carry) {
            // Fallback: fetch existing saved endpoint if user entered without cached carryover
            const loaded = await loadRouteEndpoint(changing.id);
            if (relocSeqRef.current !== seq) return;
            if (loaded.host && loaded.port > 0) {
              const proto = normalizeProtocol(loaded.protocol);
              const initVlessEnc =
                proto === "vless" && loaded.vlessEncryption && loaded.vlessEncryption !== "none"
                  ? loaded.vlessEncryption.trim()
                  : "";
              carry = {
                draft: {
                  ...loaded,
                  protocol: proto,
                  listen: loaded.listen || "0.0.0.0",
                },
                security: deriveSecurity(proto, loaded),
                realitySecret: "",
                vlessEncEnabled: Boolean(initVlessEnc),
                vlessDecryption: "",
              };
            }
          }
          const hadConfiguredRoute = Boolean(changing.host && changing.port > 0);
          const hasDraftContent = Boolean(
            carry &&
              (carry.draft.host.trim() ||
                Number(carry.draft.port) > 0 ||
                carry.draft.sni.trim() ||
                carry.draft.publicKey.trim()),
          );
          if (hadConfiguredRoute || hasDraftContent) {
            if (!carry) {
              setRelocError({
                errorCode: "RD-RM-101",
                message: "原线路已配置端点，但未能读取到有效配置，请重新打开线路配置后再迁移。",
                detail: "missing_endpoint_draft",
              });
              return;
            }
            const nextDraft: Endpoint = {
              ...carry.draft,
              protocol: normalizeProtocol(carry.draft.protocol),
              listen: carry.draft.listen || "0.0.0.0",
            };
            let nextRealitySecret = carry.realitySecret;
            let nextVlessDecryption = carry.vlessDecryption;
            const notes: string[] = [];

            if (carry.security === "reality" && !nextRealitySecret) {
              const pair = await generateRealityPair();
              if (relocSeqRef.current !== seq) return;
              if (!pair) {
                setRelocError({
                  errorCode: "RD-RM-114",
                  message: relocateErrorMessage("RD-RM-114"),
                  detail: "reality_keygen_unavailable",
                });
                return;
              }
              nextDraft.publicKey = pair.publicKey;
              nextDraft.shortId = nextDraft.shortId || pair.shortId;
              nextRealitySecret = pair.privateKey;
              notes.push("已自动生成新 Reality 密钥对");
            }

            if (
              normalizeProtocol(nextDraft.protocol) === "vless" &&
              carry.vlessEncEnabled &&
              !nextVlessDecryption.trim()
            ) {
              const encParts = (nextDraft.vlessEncryption || "").split(".");
              const hasMlkem = encParts.slice(3).some((seg) => seg.length > 100);
              try {
                const pair = await generateVlessEncryption(hasMlkem ? "mlkem768" : "x25519");
                if (relocSeqRef.current !== seq) return;
                nextDraft.vlessEncryption = pair.encryption;
                nextVlessDecryption = pair.decryption;
                notes.push("已自动生成新 VLESS 原生加密密钥对");
              } catch (e) {
                if (relocSeqRef.current !== seq) return;
                setRelocError({
                  errorCode: "RD-RM-114",
                  message: relocateErrorMessage("RD-RM-114"),
                  detail: e instanceof Error ? e.message : "vlessenc_keygen_failed",
                });
                return;
              }
            }

            const validationErr = validateEndpointDraft({
              draft: nextDraft,
              security: carry.security,
              vlessEncEnabled: carry.vlessEncEnabled,
              vlessDecryption: nextVlessDecryption,
              initialVlessEncryption: "",
              secureContext: window.isSecureContext,
            });
            if (validationErr) {
              setRelocError({
                errorCode: "RD-RM-101",
                message: validationErr,
                detail: "endpoint_validation_failed",
              });
              return;
            }

            const built = buildEndpointPayload({
              draft: nextDraft,
              security: carry.security,
              realitySecret: nextRealitySecret,
              vlessEncEnabled: carry.vlessEncEnabled,
              vlessDecryption: nextVlessDecryption,
            });
            delete built.version;
            endpointPayload = built;
            pendingCarryoverRef.current = {
              draft: nextDraft,
              security: carry.security,
              realitySecret: nextRealitySecret,
              vlessEncEnabled: carry.vlessEncEnabled,
              vlessDecryption: nextVlessDecryption,
            };
            relocKeyNotesRef.current = notes;
          }
        }

        const res = await startRouteRelocation(changing.id, {
          groupId: newGroup.trim(),
          nodeId: newNodeId,
          inboundTag: newTag.trim(),
          ...(endpointPayload ? { endpoint: endpointPayload } : {}),
        });
        if (relocSeqRef.current !== seq) return;
        applyRelocationOutcome(res, true);
      } catch (e) {
        if (relocSeqRef.current !== seq) return;
        const code = e instanceof ApiError && e.errorCode ? e.errorCode : "RD-RM-500";
        setRelocError({
          errorCode: code,
          message: e instanceof ApiError ? e.message : relocateErrorMessage(code),
          detail: e instanceof ApiError ? e.detail : e instanceof Error ? e.message : undefined,
          portError: e instanceof ApiError ? e.portError : undefined,
        });
      } finally {
        if (relocSeqRef.current === seq) setCreating(false);
      }
      return;
    }

    setCreating(true);
    try {
      const id = await onAddRoute({
        nodeId: newNodeId,
        inboundTag: newTag.trim(),
        groupId: newGroup.trim(),
      });
      if (id) {
        setAddOpen(false);
        setGroupMenuOpen(false);
        await openEditRoute(id);
      }
    } finally {
      setCreating(false);
    }
  };

  const editorLocked = epBusy || epDone || epDraft?.state === "pending";
  const canV2 = Boolean(epDraft?.inboundV2Capable ?? editNode?.inboundV2Capable);
  const editActiveSeatCount = useMemo(
    () =>
      editRoute
        ? seats.filter((s) => s.current?.routeId === editRoute.id).length
        : 0,
    [editRoute, seats],
  );
  const protocolChangedWithSeats =
    Boolean(editRoute) &&
    editActiveSeatCount > 0 &&
    activeProtocol !== initialProtocol;
  const activeTransport = epDraft?.transport || "tcp";
  const xhttp = activeTransport === "xhttp";
  const wsOrHttpUpgrade =
    activeTransport === "ws" || activeTransport === "httpupgrade";
  const isGrpc = activeTransport === "grpc";
  const reality = security === "reality";
  const isTls = security === "tls";
  const isStreamProtocol =
    activeProtocol === "vless" ||
    activeProtocol === "trojan" ||
    activeProtocol === "vmess";
  const activePortProtoLabel = routePortProtocolLabel(activeProtocol);
  const activeTransportSet = useMemo(
    () => new Set(allowedTransports(activeProtocol, true)),
    [activeProtocol],
  );
  const activeSecurityOptions = allowedSecurities(
    activeProtocol,
    activeTransport,
  );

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
              const firstNode = eligibleNodes[0];
              setNewNodeId(firstNode?.id ?? "");
              setNewTag("raydeck-in");
              setNewGroup(groups[0] ?? extractRegionCode(firstNode?.region) ?? "");
              setGroupMenuOpen(false);
              setRelocStatus(null);
              setRelocError(null);
              setRelocDone(false);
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
              const specTag = formatRouteSpecTag(r);
              const footerSummary = formatRouteFooterSummary(r);
              const wantProtos = routePortProtocols(r.protocol);
              const activePort = r.serverPort || r.port;
              const matchedConflict = (node?.firewallConflicts ?? []).find(
                (c) =>
                  activePort > 0 &&
                  c.port === activePort &&
                  wantProtos.includes(c.protocol),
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
                    <span className="spec-tag mono">{specTag}</span>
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
                      {footerSummary.label}：<span className="mono">{footerSummary.value}</span>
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

      {/* Add / Relocate Route Modal */}
      <Modal
        open={addOpen || !!changing}
        wide
        onClose={() => {
          if (relocRunning || relocDone) return;
          resetRelocModal();
        }}
        title={changing ? "修改线路归属与入站标识" : "添加入站线路"}
        footer={
          <>
            {relocStatus?.status === "failed" &&
              relocStatus.canRetrySync &&
              relocStatus.newRouteId &&
              (relocStatus.removalState === "applied" ||
                relocStatus.removalState === "skipped") && (
              <button
                className="key key-sm"
                style={{ marginRight: "auto" }}
                disabled={relocRunning}
                onClick={async () => {
                  const nextId = relocStatus.newRouteId;
                  const carry = pendingCarryoverRef.current ?? undefined;
                  resetRelocModal();
                  await onRefresh();
                  await openEditRoute(nextId, carry);
                }}
              >
                前往新线路配置修改
              </button>
            )}
            <button
              className="key key-sm"
              disabled={relocRunning || relocDone}
              onClick={() => resetRelocModal()}
            >
              {relocStatus?.status === "failed" ? "关闭" : "取消"}
            </button>
            {relocStatus?.status === "failed" && relocStatus.canRetrySync ? (
              <button
                className="key key-sm key-signal"
                disabled={relocRunning}
                onClick={() => void handleRetryRelocSync()}
              >
                {relocRetrying ? (
                  <>
                    <RefreshCw size={13} className="hw-spin" /> 重试同步中…
                  </>
                ) : (
                  <>
                    <RefreshCw size={13} /> 重试同步
                  </>
                )}
              </button>
            ) : (
              <button
                className={`key key-sm ${relocDone ? "key-power" : "key-signal"}`}
                disabled={relocRunning || relocDone || Boolean(relocStatus && relocStatus.status === "failed")}
                onClick={() => void handleAddRoute()}
              >
                {relocDone ? (
                  <>
                    <Check size={14} className="hw-icon-pop" /> 同步完成
                  </>
                ) : relocRunning ? (
                  <>
                    <RefreshCw size={13} className="hw-spin" />{" "}
                    {changing && destChanged ? "正在同步修改…" : "保存中…"}
                  </>
                ) : changing ? (
                  destChanged ? "保存并直接同步" : "保存修改"
                ) : (
                  "确认"
                )}
              </button>
            )}
          </>
        }
      >
        {/* Sync progress / completion / diagnostic panels */}
        {changing && (relocRunning || relocDone || relocStatus) && (
          <div
            className={`route-reloc-panel${
              relocDone
                ? " is-done"
                : relocStatus?.status === "failed"
                  ? " is-failed"
                  : " is-running"
            }`}
            role="status"
            aria-live="polite"
          >
            <div className="route-reloc-head">
              {relocDone ? (
                <CheckCircle2 size={16} className="hw-icon-pop route-reloc-icon-ok" />
              ) : relocStatus?.status === "failed" ? (
                <XCircle size={16} className="route-reloc-icon-fault" />
              ) : (
                <RefreshCw size={15} className="hw-spin route-reloc-icon-run" />
              )}
              <div className="route-reloc-title-wrap">
                <div className="route-reloc-title">
                  {relocDone
                    ? "后台同步已完成，正在关闭窗口…"
                    : relocStatus?.status === "failed"
                      ? "后台同步中断，请排查后处理"
                      : "后台正在同步修改，请耐心等待…"}
                </div>
                <div className="route-reloc-sub">
                  {relocDone
                    ? "主控已收到服务器确认回执，线路配置已生效。"
                    : relocStatus?.status === "failed"
                      ? "主控未收到全部确认回执，窗口已保持打开以便排查。"
                      : "主控将在收到原服务器删除原配置与目标服务器同步新配置的确认回执后自动关闭。"}
                </div>
              </div>
            </div>

            {relocStatus && (relocStatus.removalRequired || relocStatus.syncRequired) && (
              <div className="route-reloc-steps">
                <div
                  className={`route-reloc-step state-${
                    relocStatus.status === "failed" && relocStatus.removalState === "pending"
                      ? "failed"
                      : relocStatus.removalState
                  }`}
                >
                  <span className="route-reloc-step-badge mono">01</span>
                  <div className="route-reloc-step-body">
                    <div className="route-reloc-step-name">
                      删除原服务器旧入站（
                      <span className="mono">
                        {relocStatus.sourceNodeId} / {relocStatus.sourceInboundTag}
                      </span>
                      ）
                    </div>
                    <div className="route-reloc-step-state">
                      {relocStatus.removalState === "applied"
                        ? "已收到服务器确认，原入站配置已删除"
                        : relocStatus.removalState === "pending"
                          ? relocStatus.status === "failed"
                            ? "等待原服务器删除确认超时或节点离线，恢复在线后可点击「重试同步」继续确认"
                            : "已下发删除指令，等待原服务器确认…"
                          : relocStatus.removalState === "failed"
                            ? "原服务器删除旧入站失败"
                            : "无需删除原入站"}
                    </div>
                  </div>
                </div>

                <div className={`route-reloc-step state-${relocStatus.syncState}`}>
                  <span className="route-reloc-step-badge mono">02</span>
                  <div className="route-reloc-step-body">
                    <div className="route-reloc-step-name">
                      同步最新配置至目标服务器（
                      <span className="mono">
                        {relocStatus.targetNodeId} / {relocStatus.targetInboundTag}
                      </span>
                      ）
                    </div>
                    <div className="route-reloc-step-state">
                      {relocStatus.syncState === "applied"
                        ? "已收到目标服务器确认，最新配置已同步生效"
                        : relocStatus.syncState === "pending"
                          ? "已下发最新配置，等待目标服务器重载确认…"
                          : relocStatus.syncState === "waiting"
                            ? "等待步骤 01 确认删除原配置后自动下发…"
                            : relocStatus.syncState === "failed"
                              ? "目标服务器同步最新配置失败"
                              : "原线路尚未配置端点，无需同步配置"}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {relocError && (
          <div role="alert" className="hw-alert-box route-reloc-error">
            <div className="route-reloc-error-head">
              <span className="route-reloc-error-code mono">
                <AlertTriangle size={13} /> 错误代码 {relocError.errorCode}
              </span>
              <button
                type="button"
                className="key key-xs"
                onClick={() => void handleCopyRelocDiagnosis()}
              >
                <Copy size={11} /> 复制排查信息
              </button>
            </div>
            <div className="route-reloc-error-msg">{relocError.message}</div>
            {(relocError.portError || relocError.detail) && (
              <div className="route-reloc-error-meta mono">
                {relocError.portError ? `portError: ${relocError.portError}` : ""}
                {relocError.portError && relocError.detail ? " · " : ""}
                {relocError.detail ? `detail: ${relocError.detail}` : ""}
              </div>
            )}
          </div>
        )}

        <fieldset
          className={`route-reloc-form${changing ? " is-changing" : ""}`}
          disabled={relocRunning || relocDone || Boolean(relocStatus && relocStatus.status === "failed")}
        >
          <div className="field">
            {!changing && (
              <div className="hw-info-box">
                先指定所属服务器、入站标识与车位分组，点击「确认」后会自动进入线路配置，继续设置协议、端口与传输参数。
              </div>
            )}
            {changing && !relocStatus && !destChanged && !groupChanged && (
              <div className="hw-info-box">
                仅修改车位分组会保留现有入站配置；更换服务器或入站标识后，主控会自动删除原服务器旧入站并将当前线路配置直接同步至目标服务器，等待两端确认后完成。
              </div>
            )}
            {changing && !relocStatus && !destChanged && groupChanged && (
              <div className="hw-alert-box">
                仅变更车位分组：保留当前入站配置，但会解除主备/待生效绑定并排队撤回原授权（在线节点同步后失效，离线节点重连后撤权；保留车位、额度和历史），保存后请在车友车位中重新分配。
              </div>
            )}
            {changing && !relocStatus && destChanged && (
              <div className="hw-alert-box">
                更换所属服务器或入站标识后，系统将解绑并撤回原线路授权，随后自动删除原服务器旧入站并直接将当前线路配置同步至目标服务器（Reality / VLESS 原生加密若无明文私钥将自动轮换密钥对）。同步确认前请勿关闭页面。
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
                  {n.status !== "online" ? " · 离线" : ""}
                </option>
              ))}
            </select>
          </div>
          <div className="field-row">
            <div className="field">
              <div className="sni-label-row">
                <label>入站标识（inboundTag）</label>
              </div>
              <input
                className="hw-input mono"
                name="tag"
                placeholder="例如：raydeck-in"
                value={newTag}
                onChange={(e) => setNewTag(e.target.value)}
              />
            </div>
            <div className="field">
              <div className="sni-label-row">
                <label>车位分组（groupId）</label>
                <button
                  type="button"
                  className="key key-xs"
                  disabled={relocRunning || relocDone || !newNodeId}
                  title={
                    selectedNewNodeRegionCode
                      ? `点击填入当前服务器地区简写：${selectedNewNodeRegionCode}`
                      : "获取当前服务器所在地区的大写英文简写（如 HK、JP、US）"
                  }
                  onClick={handleAutoRegionGroup}
                >
                  <Globe size={11} /> 自动地区
                  {selectedNewNodeRegionCode ? ` ${selectedNewNodeRegionCode}` : ""}
                </button>
              </div>
              <div className="hw-combobox" ref={groupMenuRef}>
                <input
                  className="hw-input"
                  name="group"
                  placeholder="例如：HK / JP / US"
                  autoComplete="off"
                  value={newGroup}
                  onChange={(e) => setNewGroup(e.target.value)}
                />
                <button
                  type="button"
                  className={`hw-combobox-toggle${groupMenuOpen ? " is-open" : ""}`}
                  aria-label="选择已有车位分组"
                  aria-expanded={groupMenuOpen}
                  aria-haspopup="listbox"
                  disabled={relocRunning || relocDone}
                  title="选择已有车位分组 ID"
                  onClick={() => setGroupMenuOpen((v) => !v)}
                >
                  <ChevronDown size={14} />
                </button>
                {groupMenuOpen && (
                  <div className="hw-combobox-menu" role="listbox" aria-label="已有车位分组">
                    {existingGroupOptions.length === 0 ? (
                      <div className="hw-combobox-empty">暂无已有分组，请直接输入或点击「自动地区」</div>
                    ) : (
                      existingGroupOptions.map((opt) => {
                        const selected = opt.groupId === newGroup.trim();
                        return (
                          <button
                            key={opt.groupId}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            className={`hw-combobox-item${selected ? " is-selected" : ""}`}
                            onClick={() => {
                              setNewGroup(opt.groupId);
                              setGroupMenuOpen(false);
                            }}
                          >
                            <span className="hw-combobox-item-name mono">{opt.groupId}</span>
                            <span className="hw-combobox-item-meta num">
                              {opt.routeCount} 条线路
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </fieldset>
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
                pendingCarryoverRef.current = epDraft
                  ? {
                      draft: { ...epDraft },
                      security,
                      realitySecret: secret,
                      vlessEncEnabled,
                      vlessDecryption,
                    }
                  : null;
                setNewNodeId(editRoute.nodeId);
                setNewTag(editRoute.inboundTag);
                setNewGroup(editRoute.groupId);
                setRelocStatus(null);
                setRelocError(null);
                setRelocDone(false);
                setGroupMenuOpen(false);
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
              disabled={epBusy || epLoading || generating || generatingVlessEnc || epDone || !epDraft || epDraft.state === "pending" || Boolean(epDraft.nodeBusy)}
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
          <fieldset
            className="nodeEditor"
            disabled={editorLocked}
            style={{ border: 0, padding: 0, margin: 0, minWidth: 0, display: "flex", flexDirection: "column", gap: 12 }}
          >
            <div className="field">
              <div className="route-proto-panel-head">
                <label>入站协议</label>
                <span
                  className={`route-port-badge mono${activeProtocol === "hysteria" || activeProtocol === "shadowsocks" ? " is-udp" : ""}`}
                >
                  {activePortProtoLabel}
                </span>
              </div>
              <div className="seg-switch route-proto-bar" role="radiogroup" aria-label="入站协议">
                {ROUTE_PROTOCOLS.map((p) => {
                  const disabled = p.id !== "vless" && !canV2;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="radio"
                      aria-checked={activeProtocol === p.id}
                      className={`seg-switch-btn${activeProtocol === p.id ? " active" : ""}`}
                      disabled={epBusy || disabled}
                      title={
                        disabled
                          ? "需升级该服务器 Agent 至支持 inbound-v2 的版本"
                          : p.label
                      }
                      onClick={() => handleProtocolChange(p.id)}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
              {!canV2 && (
                <div className="route-field-hint">
                  当前服务器 Agent 仅支持 VLESS + TCP/XHTTP；升级该节点 Agent 后可解锁全部多协议、扩展传输与自签证书。
                </div>
              )}
            </div>

            {protocolChangedWithSeats && (
              <div className="hw-alert-box">
                该线路当前有 {editActiveSeatCount} 个活跃车位。切换协议保存后会重载 Xray 并自动按新协议重发授权，同时更新订阅，旧连接会短暂中断。
              </div>
            )}

            <div className="field-row">
              <div className="field">
                <label>订阅主机（域名或 IP）</label>
                <div className="hw-input-addon-wrap">
                  <input
                    className="hw-input mono"
                    name="host"
                    placeholder="hk.example.com"
                    value={epDraft.host}
                    onChange={(e) =>
                      setEpDraft({ ...epDraft, host: e.target.value })
                    }
                  />
                  <div className="hw-input-addons" role="group" aria-label="快速填入服务器 IP">
                    <button
                      type="button"
                      className={`hw-input-chip${matchedV4Index >= 0 ? " is-active" : ""}`}
                      disabled={epBusy || editNodeIps.v4.length === 0}
                      title={
                        editNodeIps.v4.length === 0
                          ? "该服务器未上报公网 IPv4"
                          : matchedV4Index >= 0 && editNodeIps.v4.length > 1
                            ? `当前第 ${matchedV4Index + 1}/${editNodeIps.v4.length} 个 IPv4：${editNodeIps.v4[matchedV4Index]}（点击切换）`
                            : editNodeIps.v4.length > 1
                              ? `填入服务器 IPv4：${editNodeIps.v4[0]}（共 ${editNodeIps.v4.length} 个，点击切换）`
                              : `填入服务器 IPv4：${editNodeIps.v4[0]}`
                      }
                      onClick={() => {
                        const next = pickNextNodeIp(editNodeIps.v4, epDraft.host);
                        if (next) setEpDraft({ ...epDraft, host: next });
                      }}
                    >
                      v4
                    </button>
                    <button
                      type="button"
                      className={`hw-input-chip${matchedV6Index >= 0 ? " is-active" : ""}`}
                      disabled={epBusy || editNodeIps.v6.length === 0}
                      title={
                        editNodeIps.v6.length === 0
                          ? "该服务器未上报公网 IPv6"
                          : matchedV6Index >= 0 && editNodeIps.v6.length > 1
                            ? `当前第 ${matchedV6Index + 1}/${editNodeIps.v6.length} 个 IPv6：${editNodeIps.v6[matchedV6Index]}（点击切换）`
                            : editNodeIps.v6.length > 1
                              ? `填入服务器 IPv6：${editNodeIps.v6[0]}（共 ${editNodeIps.v6.length} 个，点击切换）`
                              : `填入服务器 IPv6：${editNodeIps.v6[0]}`
                      }
                      onClick={() => {
                        const next = pickNextNodeIp(editNodeIps.v6, epDraft.host);
                        if (next) setEpDraft({ ...epDraft, host: next });
                      }}
                    >
                      v6
                    </button>
                  </div>
                </div>
              </div>
              <div className="field">
                <label>对外端口（{activePortProtoLabel}）</label>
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
                <label>服务端监听 IP</label>
                <div className="hw-input-addon-wrap hw-input-addon-wide">
                  <input
                    className="hw-input mono"
                    name="listen"
                    placeholder="0.0.0.0"
                    value={epDraft.listen}
                    onChange={(e) =>
                      setEpDraft({ ...epDraft, listen: e.target.value })
                    }
                  />
                  <div className="hw-input-addons" role="group" aria-label="快捷切换监听地址">
                    <button
                      type="button"
                      className={`hw-input-chip${epDraft.listen.trim() === "127.0.0.1" ? " is-active" : ""}`}
                      disabled={editorLocked}
                      title={
                        epDraft.listen.trim() === "127.0.0.1"
                          ? "当前为本机回环（127.0.0.1），点击切回公网直连 0.0.0.0"
                          : "设为 127.0.0.1（本机反代模式），并将监听端口默认设为 443（可自行修改）"
                      }
                      onClick={() => {
                        if (epDraft.listen.trim() === "127.0.0.1") {
                          setEpDraft({ ...epDraft, listen: "0.0.0.0" });
                        } else {
                          setEpDraft({
                            ...epDraft,
                            listen: "127.0.0.1",
                            serverPort: 443,
                          });
                        }
                      }}
                    >
                      Localhost
                    </button>
                  </div>
                </div>
                {epDraft.host && !epDraft.listen.trim() && (
                  <div className="field-hint" style={{ color: "var(--warn, var(--signal))" }}>
                    历史未指定监听 IP（旧版可能回落 127.0.0.1），直连请填 0.0.0.0，本机反代请选 Localhost。
                  </div>
                )}
              </div>
              <div className="field">
                <label>服务端监听端口（留空同对外端口）</label>
                <input
                  className="hw-input num"
                  name="serverPort"
                  type="number"
                  min={1}
                  max={65535}
                  placeholder={epDraft.listen.trim() === "127.0.0.1" ? "443" : String(epDraft.port || "")}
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

            {/* Shadowsocks Exclusive Settings */}
            {activeProtocol === "shadowsocks" && (
              <div className="route-proto-panel">
                <div className="route-proto-panel-head">
                  <span className="route-proto-panel-title">
                    <Lock size={13} /> Shadowsocks 加密参数
                  </span>
                </div>
                <div className="field">
                  <label>加密方式</label>
                  <select
                    className="hw-select mono"
                    name="ssMethod"
                    value={epDraft.ssMethod || "2022-blake3-aes-128-gcm"}
                    onChange={(e) => {
                      const nextMethod = e.target.value as SSMethod;
                      const nextKey = isSS2022Method(nextMethod)
                        ? generateSS2022Key(nextMethod)
                        : "";
                      setEpDraft({
                        ...epDraft,
                        ssMethod: nextMethod,
                        ssServerKey: nextKey,
                      });
                    }}
                  >
                    <optgroup label="Shadowsocks 2022（多用户推荐）">
                      {SS_METHODS_2022.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </optgroup>
                    <optgroup label="传统 AEAD（多用户）">
                      {SS_METHODS_LEGACY.map((m) => (
                        <option key={m.value} value={m.value}>
                          {m.label}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                </div>

                {isSS2022Method(epDraft.ssMethod || "2022-blake3-aes-128-gcm") ? (
                  <div className="field">
                    <div className="route-proto-panel-head">
                      <label>服务端主密钥（serverKey）</label>
                      <button
                        type="button"
                        className="key key-xs"
                        disabled={epBusy}
                        onClick={() =>
                          setEpDraft({
                            ...epDraft,
                            ssServerKey: generateSS2022Key(
                              (epDraft.ssMethod || "2022-blake3-aes-128-gcm") as SSMethod,
                            ),
                          })
                        }
                      >
                        <KeyRound size={11} /> 随机生成
                      </button>
                    </div>
                    <input
                      className="hw-input mono"
                      name="ssServerKey"
                      placeholder="Base64 编码服务端主密钥"
                      value={epDraft.ssServerKey || ""}
                      onChange={(e) =>
                        setEpDraft({ ...epDraft, ssServerKey: e.target.value })
                      }
                    />
                    <div className="route-field-hint">
                      同时开启 TCP 与 UDP；车位子密钥由车位 UUID 确定性派生，订阅自动拼装为 <code>主密钥:子密钥</code>。
                    </div>
                  </div>
                ) : (
                  <div className="route-field-hint">
                    同时开启 TCP 与 UDP；每个车位自动使用独立随机密码并按人计量，无需额外配置。
                  </div>
                )}
              </div>
            )}

            {/* Hysteria 2 Exclusive Settings */}
            {activeProtocol === "hysteria" && (
              <div className="route-proto-panel">
                <div className="route-proto-panel-head">
                  <span className="route-proto-panel-title">
                    <ShieldCheck size={13} /> Hysteria 2（QUIC / UDP + TLS）
                  </span>
                </div>
                <div className="route-field-hint">
                  固定使用 UDP 传输与 TLS 加密，请确认宿主机防火墙与云厂商安全组已放行对应 UDP 端口。
                </div>
                <div className="field">
                  <label>SNI 域名（必填）</label>
                  <input
                    className="hw-input mono"
                    name="sni"
                    placeholder="例如：hy2.example.com"
                    value={epDraft.sni}
                    onChange={(e) =>
                      setEpDraft({ ...epDraft, sni: e.target.value })
                    }
                  />
                </div>
                <div className="field">
                  <div className="route-proto-panel-head">
                    <label>Salamander 混淆密码（选填，留空关闭）</label>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="key key-xs"
                        disabled={epBusy}
                        onClick={() =>
                          setEpDraft({
                            ...epDraft,
                            hyObfsPassword: generateObfsPassword(24),
                          })
                        }
                      >
                        <Sparkles size={11} /> 随机生成
                      </button>
                      {epDraft.hyObfsPassword && (
                        <button
                          type="button"
                          className="key key-xs"
                          onClick={() => setObfsRevealed((v) => !v)}
                        >
                          {obfsRevealed ? <EyeOff size={11} /> : <Eye size={11} />}
                          {obfsRevealed ? "隐藏" : "显示"}
                        </button>
                      )}
                    </div>
                  </div>
                  <input
                    className="hw-input mono"
                    name="hyObfsPassword"
                    type={obfsRevealed ? "text" : "password"}
                    autoComplete="off"
                    placeholder="留空不使用 Salamander 混淆"
                    value={epDraft.hyObfsPassword || ""}
                    onChange={(e) =>
                      setEpDraft({ ...epDraft, hyObfsPassword: e.target.value })
                    }
                  />
                </div>
                <div className="field-row">
                  <div className="field">
                    <label>客户端上行提示（Mbps，选填）</label>
                    <input
                      className="hw-input num"
                      name="hyUpMbps"
                      type="number"
                      min={0}
                      max={10000}
                      placeholder="留空不限"
                      value={epDraft.hyUpMbps || ""}
                      onChange={(e) =>
                        setEpDraft({
                          ...epDraft,
                          hyUpMbps: Number(e.target.value) || 0,
                        })
                      }
                    />
                  </div>
                  <div className="field">
                    <label>客户端下行提示（Mbps，选填）</label>
                    <input
                      className="hw-input num"
                      name="hyDownMbps"
                      type="number"
                      min={0}
                      max={10000}
                      placeholder="留空不限"
                      value={epDraft.hyDownMbps || ""}
                      onChange={(e) =>
                        setEpDraft({
                          ...epDraft,
                          hyDownMbps: Number(e.target.value) || 0,
                        })
                      }
                    />
                  </div>
                </div>
                <div className="field">
                  <label>伪装反代地址（选填，如 https://example.com）</label>
                  <input
                    className="hw-input mono"
                    name="hyMasqUrl"
                    placeholder="留空返回默认 404"
                    value={epDraft.hyMasqUrl || ""}
                    onChange={(e) =>
                      setEpDraft({ ...epDraft, hyMasqUrl: e.target.value })
                    }
                  />
                </div>
              </div>
            )}

            {/* VLESS / Trojan / VMess Stream + Security Settings */}
            {isStreamProtocol && (
              <>
                <div className="field-row">
                  <div className="field">
                    <label>传输方式</label>
                    <select
                      className="hw-select"
                      name="transport"
                      value={activeTransport}
                      onChange={(e) => {
                        const tr = e.target.value;
                        if (
                          security === "reality" &&
                          !supportsRealityTransport(tr)
                        ) {
                          setSecurity("tls");
                        }
                        setEpDraft({
                          ...epDraft,
                          transport: tr,
                          clientFlow:
                            activeProtocol === "vless" && tr === "tcp"
                              ? epDraft.clientFlow
                              : "none",
                          xPath:
                            tr === "xhttp" || tr === "ws" || tr === "httpupgrade"
                              ? epDraft.xPath || "/"
                              : "",
                          xHost:
                            tr === "xhttp" || tr === "ws" || tr === "httpupgrade"
                              ? epDraft.xHost || ""
                              : "",
                          xMode: tr === "xhttp" ? epDraft.xMode || "auto" : "",
                          grpcServiceName:
                            tr === "grpc"
                              ? epDraft.grpcServiceName || "grpc"
                              : "",
                          grpcAuthority:
                            tr === "grpc" ? epDraft.grpcAuthority || "" : "",
                          grpcMultiMode:
                            tr === "grpc" ? Boolean(epDraft.grpcMultiMode) : false,
                        });
                      }}
                    >
                      {STREAM_TRANSPORTS.filter((t) =>
                        activeTransportSet.has(t.value),
                      ).map((t) => (
                        <option
                          key={t.value}
                          value={t.value}
                          disabled={Boolean(t.v2Only && !canV2)}
                        >
                          {t.label}
                          {t.v2Only && !canV2 ? "（需新版 Agent）" : ""}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="field">
                    <div className="sni-label-row">
                      <label>加密设置</label>
                      {!reality && activeSecurityOptions.includes("reality") && (
                        <button
                          type="button"
                          className="key key-xs"
                          disabled={epBusy || generating}
                          title="自动切换至 Reality 并生成新密钥对与短 ID"
                          onClick={() => void handleGenerateReality()}
                        >
                          <KeyRound size={11} /> 生成密钥对
                        </button>
                      )}
                    </div>
                    <select
                      className="hw-select"
                      name="security"
                      value={security}
                      onChange={(e) => {
                        const next = e.target.value as RouteSecurity;
                        keygenSeqRef.current += 1;
                        setGenerating(false);
                        setSecurity(next);
                        if (next !== "reality") {
                          setRevealed(false);
                        }
                        if (
                          next === "none" &&
                          epDraft.clientFlow === "xtls-rprx-vision"
                        ) {
                          setEpDraft({ ...epDraft, clientFlow: "none" });
                        }
                      }}
                    >
                      {activeSecurityOptions.includes("none") && (
                        <option value="none">无</option>
                      )}
                      {activeSecurityOptions.includes("tls") && (
                        <option value="tls">TLS</option>
                      )}
                      {activeSecurityOptions.includes("reality") && (
                        <option value="reality">Reality</option>
                      )}
                    </select>
                  </div>
                </div>

                {activeProtocol === "vless" ? (
                  <div className="field-row">
                    <div className="field">
                      <label>客户端 Flow</label>
                      <select
                        className="hw-select"
                        name="clientFlow"
                        disabled={activeTransport !== "tcp"}
                        value={epDraft.clientFlow}
                        onChange={(e) =>
                          setEpDraft({ ...epDraft, clientFlow: e.target.value })
                        }
                      >
                        <option value="">跟随 Agent</option>
                        <option value="none">none（关闭）</option>
                        <option
                          value="xtls-rprx-vision"
                          disabled={security === "none"}
                        >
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
                ) : (
                  security !== "none" && (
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
                        placeholder="TLS / Reality 必填"
                        value={epDraft.sni}
                        onChange={(e) =>
                          setEpDraft({ ...epDraft, sni: e.target.value })
                        }
                      />
                    </div>
                  )
                )}

                {activeProtocol === "vmess" && (
                  <div className="route-field-hint">
                    VMess 统一使用 AEAD（alterId = 0，客户端自动加密 auto）。
                  </div>
                )}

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
                  <>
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
                  <div className="field-hint">
                    客户端兼容提示：XHTTP 适用于 Xray-core（v2rayN / v2rayNG / Shadowrocket 等）与 Mihomo 系客户端，部分 sing-box 版本暂不支持 xhttp。
                  </div>
                  </>
                )}

                {wsOrHttpUpgrade && (
                  <div className="field-row">
                    <div className="field">
                      <label>{activeTransport === "ws" ? "WebSocket 路径" : "HTTPUpgrade 路径"}</label>
                      <input
                        className="hw-input mono"
                        name="xPath"
                        placeholder="/"
                        value={epDraft.xPath}
                        onChange={(e) =>
                          setEpDraft({ ...epDraft, xPath: e.target.value })
                        }
                      />
                    </div>
                    <div className="field">
                      <label>Host 请求头（选填）</label>
                      <input
                        className="hw-input mono"
                        name="xHost"
                        placeholder="留空跟随订阅主机"
                        value={epDraft.xHost}
                        onChange={(e) =>
                          setEpDraft({ ...epDraft, xHost: e.target.value })
                        }
                      />
                    </div>
                  </div>
                )}

                {isGrpc && (
                  <div className="route-proto-panel">
                    <div className="field-row">
                      <div className="field">
                        <label>gRPC ServiceName</label>
                        <input
                          className="hw-input mono"
                          name="grpcServiceName"
                          placeholder="例如：grpc"
                          value={epDraft.grpcServiceName || ""}
                          onChange={(e) =>
                            setEpDraft({
                              ...epDraft,
                              grpcServiceName: e.target.value,
                            })
                          }
                        />
                      </div>
                      <div className="field">
                        <label>Authority（选填）</label>
                        <input
                          className="hw-input mono"
                          name="grpcAuthority"
                          placeholder="选填域名"
                          value={epDraft.grpcAuthority || ""}
                          onChange={(e) =>
                            setEpDraft({
                              ...epDraft,
                              grpcAuthority: e.target.value,
                            })
                          }
                        />
                      </div>
                    </div>
                    <label className="route-inline-check">
                      <input
                        type="checkbox"
                        checked={Boolean(epDraft.grpcMultiMode)}
                        onChange={(e) =>
                          setEpDraft({
                            ...epDraft,
                            grpcMultiMode: e.target.checked,
                          })
                        }
                      />
                      启用 gRPC MultiMode（多路复用流）
                    </label>
                    <div className="route-field-hint">
                      Authority 与 MultiMode 仅写入通用 URI（供 Xray 原生客户端使用）；Mihomo 订阅统一使用 ServiceName。
                    </div>
                  </div>
                )}
              </>
            )}

            {/* Shared TLS Certificate Panel (VLESS / Trojan / VMess / Hysteria 2) */}
            {isTls && (
              <div className="route-proto-panel">
                <div className="route-proto-panel-head">
                  <span className="route-proto-panel-title">
                    <Lock size={13} /> TLS 证书配置
                  </span>
                  <div className="seg-switch" role="radiogroup" aria-label="TLS 证书来源">
                    {(
                      [
                        { id: "self_signed", label: "自动自签", v2Only: true },
                        { id: "files", label: "手填路径", v2Only: true },
                        { id: "", label: "沿用已有证书", v2Only: false },
                      ] as const
                    ).map((opt) => {
                      const mode = (epDraft.tlsCertMode || "") as TLSCertMode;
                      const disabled = Boolean(opt.v2Only && !canV2);
                      return (
                        <button
                          key={opt.id || "existing"}
                          type="button"
                          role="radio"
                          aria-checked={mode === opt.id}
                          className={`seg-switch-btn${mode === opt.id ? " active" : ""}`}
                          disabled={epBusy || disabled}
                          onClick={() =>
                            setEpDraft({
                              ...epDraft,
                              tlsCertMode: opt.id,
                              tlsInsecure:
                                opt.id === "self_signed"
                                  ? true
                                  : opt.id === "files"
                                    ? false
                                    : epDraft.tlsInsecure,
                            })
                          }
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {epDraft.tlsCertMode === "files" && (
                  <div className="field-row">
                    <div className="field">
                      <label>证书文件路径（certificateFile）</label>
                      <input
                        className="hw-input mono"
                        name="tlsCertFile"
                        placeholder="/etc/ssl/certs/fullchain.pem"
                        value={epDraft.tlsCertFile || ""}
                        onChange={(e) =>
                          setEpDraft({ ...epDraft, tlsCertFile: e.target.value })
                        }
                      />
                    </div>
                    <div className="field">
                      <label>私钥文件路径（keyFile）</label>
                      <input
                        className="hw-input mono"
                        name="tlsKeyFile"
                        placeholder="/etc/ssl/private/privkey.pem"
                        value={epDraft.tlsKeyFile || ""}
                        onChange={(e) =>
                          setEpDraft({ ...epDraft, tlsKeyFile: e.target.value })
                        }
                      />
                    </div>
                  </div>
                )}

                {epDraft.tlsCertMode === "self_signed" && (
                  <div className="route-field-hint">
                    由节点 Agent 按当前 SNI 自动签发并维护 10 年期 ECDSA 自签证书，无需手动部署 ACME 证书。
                  </div>
                )}

                {!epDraft.tlsCertMode && (
                  <div className="route-field-hint">
                    沿用该服务器 Xray 入站已配置好的 TLS 证书与私钥文件。
                  </div>
                )}

                {canV2 && (
                  <label className="route-inline-check">
                    <input
                      type="checkbox"
                      checked={Boolean(epDraft.tlsInsecure)}
                      onChange={(e) =>
                        setEpDraft({ ...epDraft, tlsInsecure: e.target.checked })
                      }
                    />
                    客户端跳过证书校验（allowInsecure / skip-cert-verify，自签证书推荐开启）
                  </label>
                )}
              </div>
            )}

            {/* Shared Reality Keys Panel (VLESS / Trojan) */}
            {reality && (
              <div className="route-proto-panel">
                <div className="field">
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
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
                    placeholder="最多 16 位十六进制短 ID"
                    value={epDraft.shortId}
                    onChange={(e) =>
                      setEpDraft({ ...epDraft, shortId: e.target.value })
                    }
                  />
                </div>

                {secret && (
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

            {/* VLESS Native Encryption (vlessenc) */}
            {activeProtocol === "vless" && canV2 && (
              <div className="route-proto-panel">
                <div className="route-proto-panel-head">
                  <label className="route-inline-check">
                    <input
                      type="checkbox"
                      checked={vlessEncEnabled}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        keygenSeqRef.current += 1;
                        setGeneratingVlessEnc(false);
                        setVlessEncEnabled(checked);
                        if (!checked) {
                          setVlessDecryption("");
                          setVlessDecRevealed(false);
                          setEpDraft({ ...epDraft, vlessEncryption: "" });
                        }
                      }}
                    />
                    VLESS 原生加密（vlessenc · 0-RTT 后量子）
                  </label>
                  {vlessEncEnabled && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="key key-xs"
                        disabled={epBusy || generatingVlessEnc}
                        onClick={() => void handleGenerateVlessEnc("mlkem768")}
                      >
                        <KeyRound size={11} />{" "}
                        {generatingVlessEnc ? "生成中…" : "生成后量子 (ML-KEM-768)"}
                      </button>
                      <button
                        type="button"
                        className="key key-xs"
                        disabled={epBusy || generatingVlessEnc}
                        onClick={() => void handleGenerateVlessEnc("x25519")}
                      >
                        生成 X25519
                      </button>
                    </div>
                  )}
                </div>

                {vlessEncEnabled ? (
                  <>
                    <div className="field">
                      <label>客户端加密串（encryption，写入订阅）</label>
                      <input
                        className="hw-input mono"
                        name="vlessEncryption"
                        placeholder="mlkem768x25519plus.native.0rtt.<公钥>"
                        value={epDraft.vlessEncryption || ""}
                        onChange={(e) =>
                          setEpDraft({
                            ...epDraft,
                            vlessEncryption: e.target.value,
                          })
                        }
                      />
                    </div>
                    <div className="field">
                      <div className="route-proto-panel-head">
                        <label>
                          服务端解密串（decryption，不回显）
                        </label>
                        {vlessDecryption && (
                          <button
                            type="button"
                            className="key key-xs"
                            onClick={() => setVlessDecRevealed((v) => !v)}
                          >
                            {vlessDecRevealed ? (
                              <EyeOff size={11} />
                            ) : (
                              <Eye size={11} />
                            )}
                            {vlessDecRevealed ? "隐藏" : "显示"}
                          </button>
                        )}
                      </div>
                      <input
                        className="hw-input mono"
                        name="vlessDecryption"
                        type={vlessDecRevealed ? "text" : "password"}
                        autoComplete="off"
                        placeholder={
                          initialVlessEncryption &&
                          (epDraft.vlessEncryption || "").trim() === initialVlessEncryption
                            ? "留空沿用节点已有 decryption 密钥"
                            : "mlkem768x25519plus.native.600s.<私钥>"
                        }
                        value={vlessDecryption}
                        onChange={(e) => setVlessDecryption(e.target.value)}
                      />
                    </div>
                    <div className="route-field-hint">
                      启用后需客户端支持 Xray VLESS Encryption；可与无加密（Plain）或 TLS/Reality 叠加使用。
                    </div>
                  </>
                ) : (
                  <div className="route-field-hint">
                    默认关闭（decryption: none），开启后可获得协议级后量子 0-RTT 加密。
                  </div>
                )}
              </div>
            )}
          </fieldset>
        )}
      </Modal>
    </div>
  );
}
