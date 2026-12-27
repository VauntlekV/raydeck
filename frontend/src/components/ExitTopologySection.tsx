import type { PointerEvent as ReactPointerEvent } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowUpCircle,
  Eye,
  GitBranch,
  Maximize2,
  Minus,
  Move,
  Network,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  ManagedExit,
  NodeInfo,
  NodeRole,
  NodeRoutingView,
  Outbound,
  ProbeNode,
  Route,
  RoutingRule,
  Seat,
} from "../types";
import { formatBytes, formatRate, formatRelative } from "../api";
import { getAgentVersionView } from "../agentVersion";
import {
  ABSORB_MS,
  COL_GAP,
  DEFAULT_EDGE_H,
  DEFAULT_EXIT_H,
  EDGE_CARD_W,
  EXIT_CARD_W,
  IDLE_BPS,
  MAX_ZOOM,
  MIN_ZOOM,
  NODE_STATUS_LABELS,
  PAD_X,
  PAD_Y,
  ROLE_LABELS,
  ROW_GAP,
  clamp,
  cubicPoint,
  easeGlide,
  findMonitorCrossPing,
  formatLoss,
  latencyTone,
  lossTone,
  makeEmptyRipple,
  matchProbe,
  ratePhysics,
  renderRippleDom,
  separatePoints,
  triggerRipple,
  type BoxSize,
  type DotDomNodes,
  type FlowDir,
  type LinkAnimState,
  type LinkGeometry,
  type Point,
  type RippleDomNodes,
  type TopologyLink,
} from "./topology/topologyModel";
import {
  TopologyInspectorBar,
  TopologyMobileStack,
} from "./topology/TopologyMobileAndInspector";

export function ExitTopologySection({
  nodes,
  routes,
  seats,
  exits,
  outbounds,
  rules,
  nodeRouting,
  probes,
  controllerRevision,
  onOpenDetail,
  onCycleRole,
  onRemoveNode,
  onOpenInstall,
  onProbeEdges,
  onSyncRoutingNode,
  onUpgradeAgent,
}: {
  nodes: NodeInfo[];
  routes: Route[];
  seats: Seat[];
  exits: ManagedExit[];
  outbounds: Outbound[];
  rules: RoutingRule[];
  nodeRouting: NodeRoutingView[];
  probes: ProbeNode[];
  controllerRevision?: string;
  onOpenDetail: (node: NodeInfo) => void;
  onCycleRole: (node: NodeInfo) => void;
  onRemoveNode: (node: NodeInfo) => void;
  onOpenInstall: (nodeId: string) => void;
  onProbeEdges: (edgeNodeIds: string[]) => Promise<void>;
  onSyncRoutingNode?: (nodeId: string) => Promise<boolean>;
  onUpgradeAgent?: (nodeId: string) => Promise<void>;
}) {
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
  const [selectedLinkId, setSelectedLinkId] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [syncingNodeId, setSyncingNodeId] = useState<string | null>(null);

  // Canvas viewport transform (pan & zoom)
  const [view, setView] = useState({ x: 0, y: 0, zoom: 1 });
  const [smoothView, setSmoothView] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [smoothNodes, setSmoothNodes] = useState(false);

  // Custom node offsets keyed by "edge:<id>" or "exit:<id>"
  const [customPos, setCustomPos] = useState<Record<string, Point>>({});
  const [nodeSizes, setNodeSizes] = useState<Record<string, BoxSize>>({});
  const [vpSize, setVpSize] = useState<BoxSize>({ w: 960, h: 460 });

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const cardElMap = useRef<Map<string, HTMLDivElement>>(new Map());
  const viewRef = useRef(view);
  viewRef.current = view;

  // Imperative DOM refs for zero-rerender 60fps single-packet + cell-ripple animation
  const dotDomMap = useRef<Map<string, DotDomNodes>>(new Map());
  const rippleDomMap = useRef<Map<string, { a: RippleDomNodes; b: RippleDomNodes }>>(
    new Map(),
  );
  const animStateMap = useRef<Map<string, LinkAnimState>>(new Map());

  // Pointer gesture state (kept in ref for 60fps zero-overhead tracking)
  const gestureRef = useRef<
    | null
    | {
        kind: "pan";
        pointerId: number;
        startClientX: number;
        startClientY: number;
        startViewX: number;
        startViewY: number;
        moved: boolean;
      }
    | {
        kind: "node";
        pointerId: number;
        nodeKey: string;
        nodeId: string;
        startClientX: number;
        startClientY: number;
        startPos: Point;
        moved: boolean;
      }
  >(null);
  const rafRef = useRef<number | null>(null);
  const pendingUpdateRef = useRef<(() => void) | null>(null);

  const scheduleFrame = useCallback((fn: () => void) => {
    pendingUpdateRef.current = fn;
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const run = pendingUpdateRef.current;
      pendingUpdateRef.current = null;
      run?.();
    });
  }, []);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const probeByNodeId = useMemo(() => {
    const m = new Map<string, ProbeNode>();
    for (const n of nodes) {
      const p = matchProbe(n, probes);
      if (p) m.set(n.id, p);
    }
    return m;
  }, [nodes, probes]);

  const routingMap = useMemo(
    () => new Map(nodeRouting.map((v) => [v.nodeId, v])),
    [nodeRouting],
  );
  const outboundByExitId = useMemo(() => {
    const m = new Map<string, Outbound>();
    for (const o of outbounds) {
      if (o.managedExitId) m.set(o.managedExitId, o);
    }
    return m;
  }, [outbounds]);

  const activeMembersByEdge = useMemo(() => {
    const routeNode = new Map(routes.map((r) => [r.id, r.nodeId]));
    const sets = new Map<string, Set<string>>();
    for (const s of seats) {
      const rid = s.effectiveRouteId ?? s.current?.routeId;
      if (!rid) continue;
      const nid = routeNode.get(rid);
      if (!nid) continue;
      if (!sets.has(nid)) sets.set(nid, new Set());
      sets.get(nid)!.add(s.memberId);
    }
    const counts = new Map<string, number>();
    for (const [k, v] of sets) counts.set(k, v.size);
    return counts;
  }, [routes, seats]);

  const exitSideNodes = useMemo(() => {
    const hostedNodeIds = new Set(exits.map((e) => e.nodeId));
    return nodes.filter((n) => {
      const role = n.role || "edge";
      return role === "exit" || (role === "both" && hostedNodeIds.has(n.id));
    });
  }, [nodes, exits]);

  const links = useMemo<TopologyLink[]>(() => {
    const exitNodeIds = new Set(exitSideNodes.map((n) => n.id));
    const exitLinkCounts = new Map<string, number>();
    for (const ex of exits) {
      if (!exitNodeIds.has(ex.nodeId)) continue;
      const ob = outboundByExitId.get(ex.id);
      if (!ob) continue;
      for (const edgeId of ob.nodeIds) {
        if (edgeId === ex.nodeId || !nodeMap.has(edgeId)) continue;
        exitLinkCounts.set(ex.nodeId, (exitLinkCounts.get(ex.nodeId) ?? 0) + 1);
      }
    }

    const list: TopologyLink[] = [];
    for (const ex of exits) {
      if (!exitNodeIds.has(ex.nodeId)) continue;
      const ob = outboundByExitId.get(ex.id);
      if (!ob) continue;
      for (const edgeId of ob.nodeIds) {
        if (edgeId === ex.nodeId) continue;
        const edgeNode = nodeMap.get(edgeId);
        const exitNode = nodeMap.get(ex.nodeId);
        if (!edgeNode || !exitNode) continue;

        const rv = routingMap.get(edgeId);
        const agentProbe = rv?.liveOutbounds?.find((p) => p.tag === ob.tag);
        const edgeProbe = probeByNodeId.get(edgeId);
        const exitProbe = probeByNodeId.get(ex.nodeId);
        const monitorCross = findMonitorCrossPing(
          edgeNode,
          exitNode,
          edgeProbe,
          exitProbe,
        );

        const hasAgentProbe = Boolean(agentProbe && agentProbe.checkedAt > 0);
        const routingSyncState = rv?.syncState;
        const needsSync =
          !agentProbe &&
          (routingSyncState === "dirty" ||
            routingSyncState === "pending" ||
            routingSyncState === "failed");
        const hasMonitorProbe = Boolean(
          !needsSync &&
            monitorCross &&
            (monitorCross.latencyMs !== null || monitorCross.loss > 0),
        );

        let probed = false;
        let reachable = false;
        let latencyMs = 0;
        let loss: number | undefined;
        let samples: number | undefined;
        let checkedAt = 0;
        let telemetrySource: TopologyLink["telemetrySource"] = "none";

        if (hasAgentProbe && agentProbe) {
          probed = true;
          reachable = Boolean(agentProbe.reachable);
          latencyMs = agentProbe.latencyMs ?? 0;
          loss = agentProbe.loss ?? monitorCross?.loss;
          samples = agentProbe.samples;
          checkedAt = agentProbe.checkedAt;
          telemetrySource = "agent";
        } else if (hasMonitorProbe && monitorCross) {
          probed = true;
          reachable =
            monitorCross.latencyMs !== null &&
            monitorCross.latencyMs >= 0 &&
            monitorCross.loss < 100;
          latencyMs =
            monitorCross.latencyMs !== null
              ? Math.round(monitorCross.latencyMs)
              : 0;
          loss = monitorCross.loss;
          checkedAt = monitorCross.checkedAt;
          telemetrySource = "probe";
        }

        let txBps = agentProbe?.txBps;
        let rxBps = agentProbe?.rxBps;
        let rateSource: TopologyLink["rateSource"] =
          txBps !== undefined || rxBps !== undefined ? "outbound" : "none";

        if (
          !needsSync &&
          rateSource === "none" &&
          exitProbe?.online &&
          exitProbe.metrics &&
          (exitProbe.metrics.net_rx !== undefined ||
            exitProbe.metrics.net_tx !== undefined) &&
          (exitLinkCounts.get(ex.nodeId) ?? 0) === 1
        ) {
          txBps = exitProbe.metrics.net_rx ?? 0;
          rxBps = exitProbe.metrics.net_tx ?? 0;
          rateSource = "probe";
        }

        const matchingRules = rules
          .filter(
            (r) =>
              r.enabled &&
              r.outboundTag === ob.tag &&
              r.nodeIds.includes(edgeId),
          )
          .map((r) => r.name);

        list.push({
          id: `${edgeId}::${ex.id}`,
          edgeId,
          exitNodeId: ex.nodeId,
          exitId: ex.id,
          exitName: ex.name,
          exitTag: ex.tag,
          protocol: ex.protocol,
          listenPort: ex.listenPort,
          enabled: ex.enabled,
          probed,
          reachable,
          latencyMs,
          loss,
          samples,
          txBps,
          rxBps,
          telemetrySource,
          rateSource,
          routingSyncState,
          needsSync,
          monitorCross,
          checkedAt,
          error: agentProbe?.error,
          ruleNames: matchingRules,
          activeMemberCount: activeMembersByEdge.get(edgeId) ?? 0,
        });
      }
    }
    return list;
  }, [
    exitSideNodes,
    exits,
    outboundByExitId,
    nodeMap,
    routingMap,
    probeByNodeId,
    rules,
    activeMembersByEdge,
  ]);

  const frontEdgeNodes = useMemo(() => {
    const linkedEdgeIds = new Set(links.map((l) => l.edgeId));
    const allFronts = nodes.filter((n) => (n.role || "edge") !== "exit");
    const linked = allFronts.filter((n) => linkedEdgeIds.has(n.id));
    if (linked.length > 0) return linked;
    return allFronts.filter((n) => n.status !== "waiting").slice(0, 4);
  }, [nodes, links]);

  // Node-level live ↑/↓ speed (reusing monitor net_tx/net_rx, falling back to summed outbound rates)
  const nodeRates = useMemo(() => {
    const map = new Map<string, { up: number; down: number; source: "probe" | "outbound" }>();
    for (const n of [...frontEdgeNodes, ...exitSideNodes]) {
      const p = probeByNodeId.get(n.id);
      if (
        p?.online &&
        p.metrics &&
        (p.metrics.net_tx !== undefined || p.metrics.net_rx !== undefined)
      ) {
        map.set(n.id, {
          up: p.metrics.net_tx ?? 0,
          down: p.metrics.net_rx ?? 0,
          source: "probe",
        });
      }
    }
    for (const n of frontEdgeNodes) {
      if (map.has(n.id)) continue;
      const outLinks = links.filter(
        (l) => l.edgeId === n.id && (l.txBps !== undefined || l.rxBps !== undefined),
      );
      if (outLinks.length > 0) {
        map.set(n.id, {
          up: outLinks.reduce((s, l) => s + (l.txBps ?? 0), 0),
          down: outLinks.reduce((s, l) => s + (l.rxBps ?? 0), 0),
          source: "outbound",
        });
      }
    }
    for (const n of exitSideNodes) {
      if (map.has(n.id)) continue;
      const inLinks = links.filter(
        (l) => l.exitNodeId === n.id && (l.txBps !== undefined || l.rxBps !== undefined),
      );
      if (inLinks.length > 0) {
        map.set(n.id, {
          up: inLinks.reduce((s, l) => s + (l.rxBps ?? 0), 0),
          down: inLinks.reduce((s, l) => s + (l.txBps ?? 0), 0),
          source: "outbound",
        });
      }
    }
    return map;
  }, [frontEdgeNodes, exitSideNodes, probeByNodeId, links]);

  // Clear focus if focused node no longer exists in topology
  useEffect(() => {
    if (!focusedNodeId) return;
    const exists =
      frontEdgeNodes.some((n) => n.id === focusedNodeId) ||
      exitSideNodes.some((n) => n.id === focusedNodeId);
    if (!exists) setFocusedNodeId(null);
  }, [focusedNodeId, frontEdgeNodes, exitSideNodes]);

  // Measure actual card heights once after mount / node changes (never during drag)
  useLayoutEffect(() => {
    if (draggingKey) return;
    const next: Record<string, BoxSize> = {};
    let changed = false;
    for (const [key, el] of cardElMap.current.entries()) {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (w > 0 && h > 0) {
        next[key] = { w, h };
        const prev = nodeSizes[key];
        if (!prev || Math.abs(prev.w - w) > 1 || Math.abs(prev.h - h) > 1) {
          changed = true;
        }
      }
    }
    if (changed) {
      setNodeSizes((prev) => ({ ...prev, ...next }));
    }
  }, [frontEdgeNodes, exitSideNodes, exits, probes, draggingKey]);

  // Compute default world positions for all edge & exit cards
  const defaultPositions = useMemo(() => {
    const pos: Record<string, Point> = {};
    const edgeHeights = frontEdgeNodes.map(
      (n) => nodeSizes[`edge:${n.id}`]?.h ?? DEFAULT_EDGE_H,
    );
    const exitHeights = exitSideNodes.map(
      (n) => nodeSizes[`exit:${n.id}`]?.h ?? DEFAULT_EXIT_H,
    );
    const totalEdgeH =
      edgeHeights.reduce((s, h) => s + h, 0) +
      Math.max(0, edgeHeights.length - 1) * ROW_GAP;
    const totalExitH =
      exitHeights.reduce((s, h) => s + h, 0) +
      Math.max(0, exitHeights.length - 1) * ROW_GAP;
    const maxH = Math.max(totalEdgeH, totalExitH, 280);

    let y = PAD_Y + (maxH - totalEdgeH) / 2;
    frontEdgeNodes.forEach((n, idx) => {
      pos[`edge:${n.id}`] = { x: PAD_X, y: Math.round(y) };
      y += edgeHeights[idx] + ROW_GAP;
    });

    y = PAD_Y + (maxH - totalExitH) / 2;
    const exitX = PAD_X + EDGE_CARD_W + COL_GAP;
    exitSideNodes.forEach((n, idx) => {
      pos[`exit:${n.id}`] = { x: exitX, y: Math.round(y) };
      y += exitHeights[idx] + ROW_GAP;
    });

    return pos;
  }, [frontEdgeNodes, exitSideNodes, nodeSizes]);

  const getNodePos = useCallback(
    (key: string): Point =>
      customPos[key] ?? defaultPositions[key] ?? { x: PAD_X, y: PAD_Y },
    [customPos, defaultPositions],
  );

  const getNodeSize = useCallback(
    (key: string, kind: "edge" | "exit"): BoxSize =>
      nodeSizes[key] ?? {
        w: kind === "edge" ? EDGE_CARD_W : EXIT_CARD_W,
        h: kind === "edge" ? DEFAULT_EDGE_H : DEFAULT_EXIT_H,
      },
    [nodeSizes],
  );

  // Compute visible focus sets (clicking a server isolates it + connected peers & links)
  const selectedLink = useMemo(
    () => links.find((l) => l.id === selectedLinkId) ?? null,
    [links, selectedLinkId],
  );

  const focusInfo = useMemo(() => {
    if (focusedNodeId) {
      const relatedLinks = links.filter(
        (l) => l.edgeId === focusedNodeId || l.exitNodeId === focusedNodeId,
      );
      const visibleEdgeKeys = new Set<string>();
      const visibleExitKeys = new Set<string>();
      if (frontEdgeNodes.some((n) => n.id === focusedNodeId)) {
        visibleEdgeKeys.add(`edge:${focusedNodeId}`);
      }
      if (exitSideNodes.some((n) => n.id === focusedNodeId)) {
        visibleExitKeys.add(`exit:${focusedNodeId}`);
      }
      for (const l of relatedLinks) {
        visibleEdgeKeys.add(`edge:${l.edgeId}`);
        visibleExitKeys.add(`exit:${l.exitNodeId}`);
      }
      const totalCards = frontEdgeNodes.length + exitSideNodes.length;
      const shownCards = visibleEdgeKeys.size + visibleExitKeys.size;
      return {
        active: true,
        label: focusedNodeId,
        relatedLinkIds: new Set(relatedLinks.map((l) => l.id)),
        visibleEdgeKeys,
        visibleExitKeys,
        hiddenCount: Math.max(0, totalCards - shownCards),
        relatedLinkCount: relatedLinks.length,
      };
    }
    if (selectedLink) {
      const visibleEdgeKeys = new Set([`edge:${selectedLink.edgeId}`]);
      const visibleExitKeys = new Set([`exit:${selectedLink.exitNodeId}`]);
      const totalCards = frontEdgeNodes.length + exitSideNodes.length;
      return {
        active: true,
        label: `${selectedLink.edgeId} → ${selectedLink.exitNodeId}`,
        relatedLinkIds: new Set([selectedLink.id]),
        visibleEdgeKeys,
        visibleExitKeys,
        hiddenCount: Math.max(0, totalCards - 2),
        relatedLinkCount: 1,
      };
    }
    return {
      active: false,
      label: "",
      relatedLinkIds: new Set(links.map((l) => l.id)),
      visibleEdgeKeys: new Set(frontEdgeNodes.map((n) => `edge:${n.id}`)),
      visibleExitKeys: new Set(exitSideNodes.map((n) => `exit:${n.id}`)),
      hiddenCount: 0,
      relatedLinkCount: links.length,
    };
  }, [focusedNodeId, selectedLink, links, frontEdgeNodes, exitSideNodes]);

  // Fit all visible nodes cleanly into viewport
  const fitView = useCallback(
    (animate = true, overridePos?: Record<string, Point>) => {
      const vp = viewportRef.current;
      if (!vp) return;
      const vw = vp.clientWidth;
      const vh = vp.clientHeight;
      if (vw < 40 || vh < 40) return;

      const lookup = overridePos ?? customPos;
      const boxes: { x: number; y: number; w: number; h: number }[] = [];
      for (const n of frontEdgeNodes) {
        const key = `edge:${n.id}`;
        if (focusInfo.active && !focusInfo.visibleEdgeKeys.has(key)) continue;
        const p = lookup[key] ?? defaultPositions[key];
        const s = getNodeSize(key, "edge");
        if (p) boxes.push({ x: p.x, y: p.y, w: s.w, h: s.h });
      }
      for (const n of exitSideNodes) {
        const key = `exit:${n.id}`;
        if (focusInfo.active && !focusInfo.visibleExitKeys.has(key)) continue;
        const p = lookup[key] ?? defaultPositions[key];
        const s = getNodeSize(key, "exit");
        if (p) boxes.push({ x: p.x, y: p.y, w: s.w, h: s.h });
      }
      if (boxes.length === 0) return;

      const minX = Math.min(...boxes.map((b) => b.x)) - 28;
      const minY = Math.min(...boxes.map((b) => b.y)) - 28;
      const maxX = Math.max(...boxes.map((b) => b.x + b.w)) + 28;
      const maxY = Math.max(...boxes.map((b) => b.y + b.h)) + 28;
      const bw = Math.max(120, maxX - minX);
      const bh = Math.max(120, maxY - minY);

      const zoom = clamp(Math.min(vw / bw, vh / bh, 1.04), MIN_ZOOM, 1.08);
      const x = (vw - bw * zoom) / 2 - minX * zoom;
      const y = (vh - bh * zoom) / 2 - minY * zoom;

      setSmoothView(animate);
      setView({ x, y, zoom });
    },
    [frontEdgeNodes, exitSideNodes, customPos, defaultPositions, getNodeSize, focusInfo],
  );

  // Initial auto-fit once viewport & node layout are ready
  const hasCanvas = exitSideNodes.length > 0;
  const didInitialFitRef = useRef(false);
  useEffect(() => {
    if (!hasCanvas) {
      didInitialFitRef.current = false;
      return;
    }
    if (didInitialFitRef.current) return;
    const id = requestAnimationFrame(() => {
      fitView(false);
      didInitialFitRef.current = true;
    });
    return () => cancelAnimationFrame(id);
  }, [hasCanvas, defaultPositions, fitView]);

  // Track viewport size for crisp full-resolution SVG viewBox mapping and refit on resize
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || typeof ResizeObserver === "undefined") return;
    const syncVp = () => {
      const w = vp.clientWidth;
      const h = vp.clientHeight;
      if (w > 0 && h > 0) {
        setVpSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
      }
    };
    syncVp();
    let first = true;
    const ro = new ResizeObserver(() => {
      syncVp();
      if (first) {
        first = false;
        return;
      }
      if (!gestureRef.current) fitView(false);
    });
    ro.observe(vp);
    return () => ro.disconnect();
  }, [fitView]);

  // Attach non-passive wheel listener so mouse-wheel zoom inside canvas doesn't hijack page scroll
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = vp.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      const factor = Math.exp(-e.deltaY * 0.0014);
      setSmoothView(false);
      setView((prev) => {
        const nextZoom = clamp(prev.zoom * factor, MIN_ZOOM, MAX_ZOOM);
        const ratio = nextZoom / prev.zoom;
        return {
          zoom: nextZoom,
          x: px - (px - prev.x) * ratio,
          y: py - (py - prev.y) * ratio,
        };
      });
    };
    vp.addEventListener("wheel", onWheel, { passive: false });
    return () => vp.removeEventListener("wheel", onWheel);
  }, [hasCanvas]);

  // Compute all link curves, left/right rate anchor coordinates & midpoint badges in world space
  const geometries = useMemo(() => {
    const pairTotals = new Map<string, number>();
    const pairSeen = new Map<string, number>();
    for (const l of links) {
      const key = `${l.edgeId}->${l.exitNodeId}`;
      pairTotals.set(key, (pairTotals.get(key) ?? 0) + 1);
    }

    const geos: LinkGeometry[] = [];
    for (const l of links) {
      const eKey = `edge:${l.edgeId}`;
      const xKey = `exit:${l.exitNodeId}`;
      const p1 = getNodePos(eKey);
      const s1 = getNodeSize(eKey, "edge");
      const p2 = getNodePos(xKey);
      const s2 = getNodeSize(xKey, "exit");

      const key = `${l.edgeId}->${l.exitNodeId}`;
      const total = pairTotals.get(key) ?? 1;
      const idx = pairSeen.get(key) ?? 0;
      pairSeen.set(key, idx + 1);
      const offset = (idx - (total - 1) / 2) * 24;

      const fromCx = p1.x + s1.w / 2;
      const toCx = p2.x + s2.w / 2;
      const forward = fromCx <= toCx;

      const x1 = forward ? p1.x + s1.w : p1.x;
      const y1 = p1.y + s1.h / 2 + offset * 0.35;
      const x2 = forward ? p2.x : p2.x + s2.w;
      const y2 = p2.y + s2.h / 2 + offset * 0.35;

      const span = Math.max(64, Math.abs(x2 - x1) * 0.42);
      const dir = forward ? 1 : -1;
      const c1x = x1 + dir * span;
      const c1y = y1 + offset * 0.55;
      const c2x = x2 - dir * span;
      const c2y = y2 + offset * 0.55;

      const tMid =
        total === 1
          ? 0.5 + (((geos.length % 3) - 1) * 0.04)
          : 0.43 + (idx / Math.max(1, total - 1)) * 0.14;
      const mid = cubicPoint(tMid, x1, y1, c1x, c1y, c2x, c2y, x2, y2);

      geos.push({
        id: l.id,
        x1,
        y1,
        c1x,
        c1y,
        c2x,
        c2y,
        x2,
        y2,
        midX: mid.x,
        midY: mid.y,
        path: `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`,
      });
    }

    const activeGeos = focusInfo.active
      ? geos.filter((g) => focusInfo.relatedLinkIds.has(g.id))
      : geos;

    const midPts = activeGeos.map((g) => ({ ref: g, x: g.midX, y: g.midY }));
    separatePoints(midPts, 96, 25, 5);
    for (const p of midPts) p.ref.midY = p.y;

    return geos;
  }, [links, getNodePos, getNodeSize, focusInfo]);

  // Aggregated per-jack rate badges: one summed ↑ badge at each edge jack, one summed ↓ badge at each exit jack
  const jackRateBadges = useMemo(() => {
    const badges: {
      key: string;
      dir: FlowDir;
      bps: number;
      idle: boolean;
      x: number;
      y: number;
      title: string;
    }[] = [];

    const activeVisibleLinks = links.filter((l) => {
      if (focusInfo.active && !focusInfo.relatedLinkIds.has(l.id)) return false;
      const edgeNode = nodeMap.get(l.edgeId);
      const exitNode = nodeMap.get(l.exitNodeId);
      return (
        edgeNode?.status === "online" &&
        exitNode?.status === "online" &&
        l.enabled &&
        l.probed &&
        l.reachable
      );
    });

    const jackOffset = 40;

    // Edge jacks: sum outgoing txBps per edge node
    for (const n of frontEdgeNodes) {
      const nodeKey = `edge:${n.id}`;
      if (focusInfo.active && !focusInfo.visibleEdgeKeys.has(nodeKey)) continue;
      const out = activeVisibleLinks.filter(
        (l) => l.edgeId === n.id && l.txBps !== undefined,
      );
      if (out.length === 0) continue;
      const totalTx = out.reduce((s, l) => s + (l.txBps ?? 0), 0);
      const p1 = getNodePos(nodeKey);
      const s1 = getNodeSize(nodeKey, "edge");
      const fromCx = p1.x + s1.w / 2;
      const avgPeerCx =
        out.reduce((s, l) => {
          const pk = `exit:${l.exitNodeId}`;
          const pp = getNodePos(pk);
          const ps = getNodeSize(pk, "exit");
          return s + pp.x + ps.w / 2;
        }, 0) / out.length;
      const forward = fromCx <= avgPeerCx;
      const jackX = forward ? p1.x + s1.w : p1.x;
      badges.push({
        key: `jack-up:${n.id}`,
        dir: "up",
        bps: totalTx,
        idle: totalTx < IDLE_BPS,
        x: jackX + (forward ? jackOffset : -jackOffset),
        y: p1.y + s1.h / 2,
        title: `${n.id} 出口汇总上传速率（${out.length} 条在线链路累加）`,
      });
    }

    // Exit jacks: sum incoming rxBps per exit node
    for (const n of exitSideNodes) {
      const nodeKey = `exit:${n.id}`;
      if (focusInfo.active && !focusInfo.visibleExitKeys.has(nodeKey)) continue;
      const inc = activeVisibleLinks.filter(
        (l) => l.exitNodeId === n.id && l.rxBps !== undefined,
      );
      if (inc.length === 0) continue;
      const totalRx = inc.reduce((s, l) => s + (l.rxBps ?? 0), 0);
      const p2 = getNodePos(nodeKey);
      const s2 = getNodeSize(nodeKey, "exit");
      const toCx = p2.x + s2.w / 2;
      const avgPeerCx =
        inc.reduce((s, l) => {
          const pk = `edge:${l.edgeId}`;
          const pp = getNodePos(pk);
          const ps = getNodeSize(pk, "edge");
          return s + pp.x + ps.w / 2;
        }, 0) / inc.length;
      const forward = avgPeerCx <= toCx;
      const jackX = forward ? p2.x : p2.x + s2.w;
      badges.push({
        key: `jack-down:${n.id}`,
        dir: "down",
        bps: totalRx,
        idle: totalRx < IDLE_BPS,
        x: jackX + (forward ? -jackOffset : jackOffset),
        y: p2.y + s2.h / 2,
        title: `${n.id} 落地汇总下载速率（${inc.length} 条在线链路累加）`,
      });
    }

    return badges;
  }, [links, frontEdgeNodes, exitSideNodes, nodeMap, focusInfo, getNodePos, getNodeSize]);

  // Keep latest snapshots in refs so the 60fps animation engine never resets on data polls
  const animContextRef = useRef({
    links,
    geometries,
    nodeMap,
    focusInfo,
  });
  animContextRef.current = { links, geometries, nodeMap, focusInfo };

  // 60fps single-packet round-trip + cell-membrane ripple engine (imperative DOM, zero React churn)
  useEffect(() => {
    if (!hasCanvas) return;
    let frameId = 0;
    let lastTime = performance.now();

    const hideDot = (dom: DotDomNodes | undefined) => {
      if (!dom) return;
      dom.group.style.opacity = "0";
    };

    const step = (now: number) => {
      frameId = requestAnimationFrame(step);
      if (document.hidden) {
        lastTime = now;
        return;
      }
      const dt = Math.min(50, Math.max(0, now - lastTime));
      lastTime = now;

      const {
        links: curLinks,
        geometries: curGeos,
        nodeMap: curNodeMap,
        focusInfo: curFocus,
      } = animContextRef.current;

      const linkById = new Map(curLinks.map((l) => [l.id, l]));
      const activeIds = new Set<string>();

      for (const g of curGeos) {
        activeIds.add(g.id);
        const link = linkById.get(g.id);
        const dotDom = dotDomMap.current.get(g.id);
        const ripDom = rippleDomMap.current.get(g.id);
        if (!link) continue;

        let st = animStateMap.current.get(g.id);
        if (!st) {
          st = {
            phase: "rest",
            firstDir: Math.random() < 0.5 ? "up" : "down",
            activeDir: "up",
            progress: 0,
            absorbElapsed: 0,
            restUntil: now + 220 + Math.random() * 1900,
            lastCheckedAt: link.checkedAt,
            rippleA: makeEmptyRipple(),
            rippleB: makeEmptyRipple(),
          };
          animStateMap.current.set(g.id, st);
        }

        const edgeNode = curNodeMap.get(link.edgeId);
        const exitNode = curNodeMap.get(link.exitNodeId);
        const bothOnline =
          edgeNode?.status === "online" &&
          exitNode?.status === "online" &&
          link.enabled;
        const linkActive = bothOnline && link.probed && link.reachable;
        const linkVisible = !curFocus.active || curFocus.relatedLinkIds.has(link.id);

        const txBps = link.txBps ?? 0;
        const rxBps = link.rxBps ?? 0;
        const hasUp = txBps >= IDLE_BPS;
        const hasDown = rxBps >= IDLE_BPS;

        if (link.checkedAt > st.lastCheckedAt) {
          st.lastCheckedAt = link.checkedAt;
          if (st.phase === "rest" && (hasUp || hasDown)) {
            st.restUntil = Math.min(st.restUntil, now + 180 + Math.random() * 1400);
          }
        }

        for (const [slot, dom] of [
          [st.rippleA, ripDom?.a],
          [st.rippleB, ripDom?.b],
        ] as const) {
          if (slot.active) {
            slot.elapsed += dt;
            if (slot.elapsed >= slot.dur || !linkVisible) {
              slot.active = false;
            }
          }
          renderRippleDom(dom, slot);
        }

        if (!linkActive || !linkVisible || (!hasUp && !hasDown)) {
          st.phase = "rest";
          st.progress = 0;
          hideDot(dotDom);
          continue;
        }

        if (st.phase === "rest") {
          hideDot(dotDom);
          if (now >= st.restUntil) {
            const startDir: FlowDir =
              hasUp && hasDown
                ? Math.random() < 0.5
                  ? "up"
                  : "down"
                : hasUp
                  ? "up"
                  : "down";
            st.firstDir = startDir;
            st.activeDir = startDir;
            st.progress = 0;
            st.phase = "leg1";
          }
          continue;
        }

        if (st.phase === "absorb") {
          st.absorbElapsed += dt;
          hideDot(dotDom);
          if (st.absorbElapsed >= ABSORB_MS) {
            const returnDir: FlowDir = st.firstDir === "up" ? "down" : "up";
            const returnHasTraffic = returnDir === "up" ? hasUp : hasDown;
            if (returnHasTraffic) {
              st.activeDir = returnDir;
              st.progress = 0;
              st.phase = "leg2";
            } else {
              st.phase = "rest";
              st.restUntil = now + 2800 + Math.random() * 3200;
            }
          }
          continue;
        }

        const dir = st.activeDir;
        const bps = dir === "up" ? txBps : rxBps;
        const phys = ratePhysics(bps);
        st.progress += dt / phys.durMs;

        if (st.progress >= 1) {
          const destX = dir === "up" ? g.x2 : g.x1;
          const destY = dir === "up" ? g.y2 : g.y1;
          const targetSlot = st.phase === "leg1" ? st.rippleA : st.rippleB;
          triggerRipple(targetSlot, destX, destY, dir);
          renderRippleDom(
            st.phase === "leg1" ? ripDom?.a : ripDom?.b,
            targetSlot,
          );
          hideDot(dotDom);

          if (st.phase === "leg1") {
            st.phase = "absorb";
            st.absorbElapsed = 0;
          } else {
            st.phase = "rest";
            st.progress = 0;
            const loadFactor = clamp(
              (Math.log10(Math.max(IDLE_BPS, txBps + rxBps)) - 2.7) / 4.3,
              0,
              1,
            );
            const restBase = 4600 - loadFactor * 2000;
            st.restUntil = now + restBase + Math.random() * 2600;
          }
          continue;
        }

        if (dotDom) {
          const eased = easeGlide(st.progress);
          const curveT = dir === "up" ? eased : 1 - eased;
          const pt = cubicPoint(
            curveT,
            g.x1,
            g.y1,
            g.c1x,
            g.c1y,
            g.c2x,
            g.c2y,
            g.x2,
            g.y2,
          );
          const edgeFade =
            st.progress < 0.08
              ? st.progress / 0.08
              : st.progress > 0.92
                ? (1 - st.progress) / 0.08
                : 1;
          const color = dir === "up" ? "var(--topo-dot-up)" : "var(--topo-dot-down)";
          dotDom.group.setAttribute(
            "transform",
            `translate(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`,
          );
          dotDom.group.style.opacity = clamp(edgeFade, 0, 1).toFixed(3);
          dotDom.halo.setAttribute("r", phys.haloR.toFixed(2));
          dotDom.halo.setAttribute("fill", color);
          dotDom.core.setAttribute("r", phys.coreR.toFixed(2));
          dotDom.core.setAttribute("fill", color);
        }
      }

      // Prune removed links from animation state map
      for (const key of animStateMap.current.keys()) {
        if (!activeIds.has(key)) animStateMap.current.delete(key);
      }
    };

    frameId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frameId);
  }, [hasCanvas]);

  const probeableEdgeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const l of links) {
      const n = nodeMap.get(l.edgeId);
      if (n && n.status === "online" && n.routingCapable) ids.add(n.id);
    }
    return [...ids];
  }, [links, nodeMap]);

  const unsyncedEdgeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const l of links) {
      if (!l.needsSync || l.routingSyncState === "pending") continue;
      const n = nodeMap.get(l.edgeId);
      if (n && n.status === "online" && n.routingCapable) ids.add(n.id);
    }
    return [...ids];
  }, [links, nodeMap]);

  const handleSyncEdge = async (nodeId: string) => {
    if (!onSyncRoutingNode || syncingNodeId) return;
    setSyncingNodeId(nodeId);
    try {
      await onSyncRoutingNode(nodeId);
    } finally {
      setSyncingNodeId(null);
    }
  };

  const handleSyncAllUnsynced = async () => {
    if (!onSyncRoutingNode || syncingNodeId || unsyncedEdgeIds.length === 0) return;
    setSyncingNodeId("__all__");
    try {
      for (const id of unsyncedEdgeIds) {
        await onSyncRoutingNode(id);
      }
    } finally {
      setSyncingNodeId(null);
    }
  };

  const reachableLinks = links.filter((l) => l.probed && l.reachable && l.latencyMs > 0);
  const avgLatency =
    reachableLinks.length > 0
      ? Math.round(
          reachableLinks.reduce((sum, l) => sum + l.latencyMs, 0) /
            reachableLinks.length,
        )
      : null;

  const totalLinkTx = links.reduce((sum, l) => sum + (l.txBps ?? 0), 0);
  const totalLinkRx = links.reduce((sum, l) => sum + (l.rxBps ?? 0), 0);
  const hasAnyLinkRate = links.some(
    (l) => l.txBps !== undefined || l.rxBps !== undefined,
  );

  const hasCustomLayout = Object.keys(customPos).length > 0;

  const zoomBy = (deltaFactor: number) => {
    const vp = viewportRef.current;
    if (!vp) return;
    const cx = vp.clientWidth / 2;
    const cy = vp.clientHeight / 2;
    setSmoothView(true);
    setView((prev) => {
      const nextZoom = clamp(prev.zoom * deltaFactor, MIN_ZOOM, MAX_ZOOM);
      const ratio = nextZoom / prev.zoom;
      return {
        zoom: nextZoom,
        x: cx - (cx - prev.x) * ratio,
        y: cy - (cy - prev.y) * ratio,
      };
    });
  };

  useEffect(() => {
    if (!smoothNodes) return;
    const timer = window.setTimeout(() => setSmoothNodes(false), 360);
    return () => clearTimeout(timer);
  }, [smoothNodes]);

  const handleResetLayout = () => {
    setFocusedNodeId(null);
    setSelectedLinkId(null);
    setSmoothNodes(true);
    setCustomPos({});
    scheduleFrame(() => fitView(true, {}));
  };

  const handleViewportPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (
      target.closest(".topo-node-card") ||
      target.closest(".topo-link-pill") ||
      target.closest(".topo-rate-chip") ||
      target.closest(".topo-controls") ||
      target.closest("button")
    ) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    setSmoothView(false);
    setIsPanning(true);
    gestureRef.current = {
      kind: "pan",
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startViewX: viewRef.current.x,
      startViewY: viewRef.current.y,
      moved: false,
    };
  };

  const handleNodePointerDown = (
    e: ReactPointerEvent<HTMLDivElement>,
    nodeKey: string,
    nodeId: string,
  ) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest("button")) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setSmoothNodes(false);
    setDraggingKey(nodeKey);
    gestureRef.current = {
      kind: "node",
      pointerId: e.pointerId,
      nodeKey,
      nodeId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startPos: getNodePos(nodeKey),
      moved: false,
    };
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    const dx = e.clientX - g.startClientX;
    const dy = e.clientY - g.startClientY;
    if (!g.moved && Math.hypot(dx, dy) > 4) {
      g.moved = true;
    }
    if (!g.moved) return;

    if (g.kind === "pan") {
      const nextX = g.startViewX + dx;
      const nextY = g.startViewY + dy;
      scheduleFrame(() => {
        setView((prev) => ({ ...prev, x: nextX, y: nextY }));
      });
    } else if (g.kind === "node") {
      const z = viewRef.current.zoom;
      const nextPos = {
        x: Math.round(g.startPos.x + dx / z),
        y: Math.round(g.startPos.y + dy / z),
      };
      const key = g.nodeKey;
      scheduleFrame(() => {
        setCustomPos((prev) => ({ ...prev, [key]: nextPos }));
      });
    }
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    gestureRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    if (g.kind === "pan") {
      setIsPanning(false);
      if (!g.moved && (focusedNodeId || selectedLinkId)) {
        setFocusedNodeId(null);
        setSelectedLinkId(null);
      }
    } else if (g.kind === "node") {
      setDraggingKey(null);
      if (!g.moved) {
        setSelectedLinkId(null);
        setFocusedNodeId((prev) => (prev === g.nodeId ? null : g.nodeId));
      }
    }
  };

  const handleProbeAll = async () => {
    if (probing || probeableEdgeIds.length === 0) return;
    setProbing(true);
    try {
      await onProbeEdges(probeableEdgeIds);
    } finally {
      setProbing(false);
    }
  };

  if (exitSideNodes.length === 0) {
    return (
      <section className="topo-section">
        <div className="topo-section-head">
          <div className="hw-plate-title">
            <Network size={16} /> 落地机与前置拓扑 (0)
          </div>
        </div>
        <div
          className="plate-card"
          style={{ alignItems: "center", padding: "24px 18px", textAlign: "center", gap: 6 }}
        >
          <div style={{ fontWeight: 700, fontSize: 13.5 }}>暂无落地机节点</div>
          <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
            将服务器角色切换为「落地机」或为双角色服务器配置托管落地后，此处将以交互拓扑呈现前置线路机与落地机之间的实时延迟、丢包与上下行传输。
          </div>
        </div>
      </section>
    );
  }

  const gridSize = 18 * view.zoom;

  return (
    <section className="topo-section">
      <div className="topo-section-head">
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div className="hw-plate-title">
            <Network size={16} /> 落地机与前置拓扑 ({exitSideNodes.length})
          </div>
          <div className="topo-summary-chips num">
            <span className="spec-tag">通信链路 {links.length}</span>
            {links.length > 0 && (
              <span className="spec-tag">
                可达 {reachableLinks.length}/{links.length}
              </span>
            )}
            {avgLatency !== null && (
              <span className="spec-tag mono" style={{ color: latencyTone(avgLatency) }}>
                均值 {avgLatency} ms
              </span>
            )}
            {hasAnyLinkRate && (
              <span className="spec-tag mono topo-rate-summary">
                <span className="topo-up-val">↑ {formatRate(totalLinkTx, true)}</span>
                <span style={{ opacity: 0.4 }}>·</span>
                <span className="topo-down-val">↓ {formatRate(totalLinkRx, true)}</span>
              </span>
            )}
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {focusInfo.active && (
            <button
              type="button"
              className="key key-sm key-dark"
              onClick={() => {
                setFocusedNodeId(null);
                setSelectedLinkId(null);
              }}
            >
              <Eye size={13} /> 显示全部服务器
            </button>
          )}
          {unsyncedEdgeIds.length > 0 && onSyncRoutingNode && (
            <button
              type="button"
              className="key key-sm key-signal"
              disabled={Boolean(syncingNodeId)}
              onClick={() => void handleSyncAllUnsynced()}
              title={`以下前置节点有待同步的新出口：${unsyncedEdgeIds.join("、")}`}
            >
              <RefreshCw size={13} className={syncingNodeId ? "hw-spin" : ""} /> 同步路由 ({unsyncedEdgeIds.length})
            </button>
          )}
          <button
            type="button"
            className="key key-sm"
            disabled={probing || probeableEdgeIds.length === 0}
            onClick={() => void handleProbeAll()}
            title={
              probeableEdgeIds.length === 0
                ? "暂无可探测的前置线路机"
                : unsyncedEdgeIds.length > 0
                  ? `${unsyncedEdgeIds.join("、")} 尚未同步路由，请先同步后再探测`
                  : "立即触发一次全链路出站探测（后台已持续每 30 秒自动探测）"
            }
          >
            <Activity size={13} className={probing ? "hw-spin" : ""} /> 立即探测
          </button>
        </div>
      </div>

      <div className="hw-plate topo-canvas-shell">
        <div className="topo-legend-bar">
          <div className="topo-legend-items">
            <span className="topo-legend-item">
              <span className="topo-legend-line is-live" /> 在线转发
            </span>
            <span className="topo-legend-item">
              <span className="topo-legend-line is-fault" /> 异常/丢包
            </span>
            <span className="topo-legend-item">
              <span className="topo-legend-dot is-up" /> 上行(前置→落地)
            </span>
            <span className="topo-legend-item">
              <span className="topo-legend-dot is-down" /> 下行(落地→前置)
            </span>
          </div>
          <div className="topo-gesture-hint">
            <Move size={12} /> 拖拽卡片或空白平移 · 滚轮缩放 · 点击卡片聚焦关联线路
          </div>
        </div>

        {/* Desktop Interactive Pan/Zoom/Drag Topology Canvas */}
        <div
          ref={viewportRef}
          className={`topo-viewport${isPanning ? " is-panning" : ""}`}
          style={{
            backgroundSize: `${gridSize}px ${gridSize}px`,
            backgroundPosition: `${view.x}px ${view.y}px`,
          }}
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        >
          {/* Floating Hardware Zoom & Layout Controls */}
          <div className="topo-controls" onPointerDown={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="topo-ctrl-btn"
              title="缩小"
              aria-label="缩小拓扑"
              onClick={() => zoomBy(0.84)}
            >
              <Minus size={13} />
            </button>
            <button
              type="button"
              className="topo-ctrl-zoom mono num"
              title="适配视口"
              onClick={() => fitView(true)}
            >
              {Math.round(view.zoom * 100)}%
            </button>
            <button
              type="button"
              className="topo-ctrl-btn"
              title="放大"
              aria-label="放大拓扑"
              onClick={() => zoomBy(1.18)}
            >
              <Plus size={13} />
            </button>
            <span className="topo-ctrl-sep" aria-hidden="true" />
            <button
              type="button"
              className="topo-ctrl-btn"
              title="居中适应画布"
              aria-label="居中适应画布"
              onClick={() => fitView(true)}
            >
              <Maximize2 size={13} />
            </button>
            <button
              type="button"
              className="topo-ctrl-btn"
              title="重置节点布局"
              aria-label="重置节点布局"
              disabled={!hasCustomLayout && !focusInfo.active}
              onClick={handleResetLayout}
            >
              <RotateCcw size={13} />
            </button>
          </div>

          {/* Crisp Vector SVG Connections + Single Round-Trip Packet + Cell-Wall Ripples */}
          {geometries.length > 0 && vpSize.w > 0 && vpSize.h > 0 && (
            <svg
              className="topo-viewport-svg"
              width={vpSize.w}
              height={vpSize.h}
              viewBox={`${(-view.x / view.zoom).toFixed(2)} ${(-view.y / view.zoom).toFixed(2)} ${(vpSize.w / view.zoom).toFixed(2)} ${(vpSize.h / view.zoom).toFixed(2)}`}
              aria-hidden="true"
            >
              <defs>
                <marker
                  id="topo-arrow-ok"
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="5.5"
                  markerHeight="5.5"
                  orient="auto"
                >
                  <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--power-led)" />
                </marker>
                <marker
                  id="topo-arrow-signal"
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="5.5"
                  markerHeight="5.5"
                  orient="auto"
                >
                  <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--signal)" />
                </marker>
                <marker
                  id="topo-arrow-fault"
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="5.5"
                  markerHeight="5.5"
                  orient="auto"
                >
                  <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--fault)" />
                </marker>
                <marker
                  id="topo-arrow-idle"
                  viewBox="0 0 8 8"
                  refX="6.5"
                  refY="4"
                  markerWidth="5.5"
                  markerHeight="5.5"
                  orient="auto"
                >
                  <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--seam-strong)" />
                </marker>
              </defs>
              {geometries.map((g) => {
                const link = links.find((l) => l.id === g.id);
                if (!link) return null;
                const edgeNode = nodeMap.get(link.edgeId);
                const exitNode = nodeMap.get(link.exitNodeId);
                const bothOnline =
                  edgeNode?.status === "online" &&
                  exitNode?.status === "online" &&
                  link.enabled;
                const active = bothOnline && link.probed && link.reachable;
                const highLoss = active && (link.loss ?? 0) >= 10;
                const fault = !bothOnline || (link.probed && !link.reachable);
                const visible = !focusInfo.active || focusInfo.relatedLinkIds.has(link.id);
                const strokeColor = fault
                  ? "var(--fault)"
                  : highLoss
                    ? "var(--signal)"
                    : active
                      ? latencyTone(link.latencyMs)
                      : "var(--seam-strong)";
                const markerEnd = fault
                  ? "url(#topo-arrow-fault)"
                  : active
                    ? highLoss || link.latencyMs > 140
                      ? "url(#topo-arrow-signal)"
                      : "url(#topo-arrow-ok)"
                    : "url(#topo-arrow-idle)";

                return (
                  <g
                    key={g.id}
                    className={`topo-wire-group${visible ? " is-hi" : " is-hidden"}`}
                  >
                    <path
                      d={g.path}
                      fill="none"
                      stroke={strokeColor}
                      strokeOpacity={active ? 0.52 : 0.78}
                      strokeWidth={focusInfo.active && visible ? 2.4 : 1.7}
                      strokeDasharray={active && !highLoss ? undefined : "5 4"}
                      strokeLinecap="round"
                      markerEnd={markerEnd}
                    />

                    {/* Cell-membrane entry ripple wave slots (A: leg1 arrival, B: leg2 arrival) */}
                    <g
                      className="topo-ripple-slot"
                      ref={(el) => {
                        if (!el) {
                          rippleDomMap.current.delete(g.id);
                          return;
                        }
                        const circles = el.querySelectorAll("circle");
                        if (circles.length === 4) {
                          rippleDomMap.current.set(g.id, {
                            a: { outer: circles[0], inner: circles[1] },
                            b: { outer: circles[2], inner: circles[3] },
                          });
                        }
                      }}
                    >
                      <circle cx={0} cy={0} r={0} fill="none" opacity={0} />
                      <circle cx={0} cy={0} r={0} fill="none" opacity={0} />
                      <circle cx={0} cy={0} r={0} fill="none" opacity={0} />
                      <circle cx={0} cy={0} r={0} fill="none" opacity={0} />
                    </g>

                    {/* Single luminous packet dot per wire (never two dots simultaneously) */}
                    <g
                      className="topo-packet-dot"
                      style={{ opacity: 0 }}
                      ref={(el) => {
                        if (!el) {
                          dotDomMap.current.delete(g.id);
                          return;
                        }
                        const halo = el.querySelector<SVGCircleElement>(".topo-pkt-halo");
                        const core = el.querySelector<SVGCircleElement>(".topo-pkt-core");
                        if (halo && core) {
                          dotDomMap.current.set(g.id, { group: el, halo, core });
                        }
                      }}
                    >
                      <circle className="topo-pkt-halo" r={7} opacity={0.28} />
                      <circle
                        className="topo-pkt-core"
                        r={3}
                        stroke="var(--plate)"
                        strokeWidth={1}
                      />
                    </g>
                  </g>
                );
              })}
            </svg>
          )}

          {/* Crisp Pan + Native Zoom HTML Layer (no bitmap transform:scale blur) */}
          <div
            className={`topo-pan-layer${smoothView ? " is-smooth" : ""}`}
            style={{
              left: Math.round(view.x),
              top: Math.round(view.y),
            }}
          >
            <div className="topo-zoom-layer" style={{ zoom: view.zoom }}>
              {links.length === 0 && (
                <div
                  className="topo-channel-hint"
                  style={{
                    position: "absolute",
                    left: PAD_X + EDGE_CARD_W + COL_GAP / 2,
                    top: PAD_Y + 110,
                    transform: "translate(-50%, -50%)",
                  }}
                >
                  <GitBranch size={14} />
                  <span>尚未部署前置转发链路</span>
                </div>
              )}

              {/* Aggregated Persistent Rate Badges right beside each Edge/Exit Jack */}
              {jackRateBadges.map((b) => (
                <span
                  key={b.key}
                  className={`topo-rate-chip is-${b.dir} mono num${b.idle ? " is-idle" : ""}`}
                  style={{
                    left: Math.round(b.x),
                    top: Math.round(b.y),
                  }}
                  title={b.title}
                >
                  {b.dir === "up" ? "↑" : "↓"} {formatRate(b.bps, true)}
                </span>
              ))}

              {/* Center Latency + Loss + Exit Tag Pills */}
              {geometries.map((g) => {
                const link = links.find((l) => l.id === g.id);
                if (!link) return null;
                const edgeNode = nodeMap.get(link.edgeId);
                const exitNode = nodeMap.get(link.exitNodeId);
                const bothOnline =
                  edgeNode?.status === "online" &&
                  exitNode?.status === "online" &&
                  link.enabled;
                const active = bothOnline && link.probed && link.reachable;
                const syncPending = link.needsSync;
                const syncFailed = syncPending && link.routingSyncState === "failed";
                const fault = !bothOnline || syncFailed || (link.probed && !link.reachable);
                const visible = !focusInfo.active || focusInfo.relatedLinkIds.has(link.id);
                const pillLabel = active
                  ? `${link.latencyMs}ms`
                  : syncPending
                    ? link.routingSyncState === "pending"
                      ? "同步中"
                      : syncFailed
                        ? "同步失败"
                        : "待同步"
                    : fault
                      ? "断连"
                      : "未测";

                return (
                  <button
                    key={g.id}
                    type="button"
                    className={`topo-link-pill mono num${selectedLinkId === link.id ? " is-selected" : ""}${fault ? " is-fault" : ""}${visible ? "" : " is-hidden"}`}
                    style={{
                      left: Math.round(g.midX),
                      top: Math.round(g.midY),
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      setFocusedNodeId(null);
                      setSelectedLinkId((prev) => (prev === link.id ? null : link.id));
                    }}
                    title={`${link.edgeId} → ${link.exitNodeId} (${link.exitTag})${syncPending ? " · 路由尚未同步至前置节点" : ""}${link.loss !== undefined ? ` · 丢包 ${formatLoss(link.loss)}` : ""}`}
                  >
                    <span
                      className={`led led-${active ? ((link.loss ?? 0) >= 10 ? "warn" : "on") : syncPending && !syncFailed ? "warn" : fault ? "fault" : "off"}`}
                      style={{ width: 6, height: 6 }}
                    />
                    <span
                      className="topo-link-ms"
                      style={{
                        color: active
                          ? latencyTone(link.latencyMs)
                          : syncPending && !syncFailed
                            ? "var(--signal)"
                            : fault
                              ? "var(--fault)"
                              : "var(--ink-2)",
                      }}
                    >
                      {pillLabel}
                    </span>
                    {link.loss !== undefined && (
                      <span
                        className="topo-link-loss"
                        style={{ color: lossTone(link.loss) }}
                      >
                        {formatLoss(link.loss)}
                      </span>
                    )}
                  </button>
                );
              })}

              {/* Front Edge Node Cards (Compact, Draggable) */}
              {frontEdgeNodes.map((n) => {
                const nodeKey = `edge:${n.id}`;
                const pos = getNodePos(nodeKey);
                const outLinks = links.filter((l) => l.edgeId === n.id);
                const rate = nodeRates.get(n.id);
                const ledTone =
                  n.status === "online"
                    ? "on"
                    : n.status === "waiting"
                      ? "warn"
                      : "fault";
                const activeMembers = activeMembersByEdge.get(n.id) ?? 0;
                const isFocused = focusedNodeId === n.id;
                const isHidden = focusInfo.active && !focusInfo.visibleEdgeKeys.has(nodeKey);
                const isDragging = draggingKey === nodeKey;

                return (
                  <div
                    key={nodeKey}
                    ref={(el) => {
                      if (el) cardElMap.current.set(nodeKey, el);
                      else cardElMap.current.delete(nodeKey);
                    }}
                    className={`topo-node-card topo-edge-card${isFocused ? " is-focused" : ""}${isHidden ? " is-hidden" : ""}${isDragging ? " is-dragging" : ""}${smoothNodes ? " is-smooth" : ""}`}
                    style={{
                      width: EDGE_CARD_W,
                      left: Math.round(pos.x),
                      top: Math.round(pos.y),
                    }}
                    onPointerDown={(e) => handleNodePointerDown(e, nodeKey, n.id)}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerCancel={handlePointerUp}
                  >
                    <div className="topo-node-head">
                      <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                        <span className={`led led-${ledTone}${n.status === "online" ? " led-live" : ""}`} />
                        <button
                          type="button"
                          className="key key-sm mono topo-id-btn"
                          onClick={() => onOpenDetail(n)}
                          title={`${n.id} · 查看服务器详情与设置`}
                        >
                          <span className="probe-ellipsis">{n.id}</span>
                        </button>
                      </div>
                      <span className="spec-tag" style={{ height: 19, fontSize: 10.5, padding: "0 5px" }}>
                        {n.region || ROLE_LABELS[n.role || "edge"]}
                      </span>
                    </div>

                    {rate && (
                      <div
                        className="topo-node-speed mono num"
                        title={rate.source === "probe" ? "实时网卡速率（复用极简探针）" : "实时出站汇总速率"}
                      >
                        <span className="topo-up-val">↑ {formatRate(rate.up, true)}</span>
                        <span className="topo-down-val">↓ {formatRate(rate.down, true)}</span>
                      </div>
                    )}

                    <div className="topo-edge-meta num">
                      <span>
                        <Server size={10} style={{ verticalAlign: "-1px", marginRight: 3 }} />
                        前置 · 出口 {outLinks.length}
                      </span>
                      <span>车友 {activeMembers}</span>
                    </div>

                    <span
                      className={`topo-jack topo-jack-right${outLinks.length > 0 ? " is-wired" : ""}`}
                      aria-hidden="true"
                    />
                  </div>
                );
              })}

              {/* Exit Node Cards (Compact, Draggable) */}
              {exitSideNodes.map((n) => {
                const nodeKey = `exit:${n.id}`;
                const pos = getNodePos(nodeKey);
                const role: NodeRole = n.role || "exit";
                const isPureExit = role === "exit";
                const inLinks = links.filter((l) => l.exitNodeId === n.id);
                const nodeExits = exits.filter((e) => e.nodeId === n.id);
                const probe = probeByNodeId.get(n.id);
                const metrics = probe?.metrics ?? null;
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
                const isFocused = focusedNodeId === n.id;
                const isHidden = focusInfo.active && !focusInfo.visibleExitKeys.has(nodeKey);
                const isDragging = draggingKey === nodeKey;
                const versionView = getAgentVersionView(n, controllerRevision);

                return (
                  <div
                    key={nodeKey}
                    ref={(el) => {
                      if (el) cardElMap.current.set(nodeKey, el);
                      else cardElMap.current.delete(nodeKey);
                    }}
                    className={`topo-node-card ${isPureExit ? "probe-card " : ""}plate-card topo-exit-card${isOffline ? " fault-card" : versionView.outdated ? " outdated-card" : ""}${isFocused ? " is-focused" : ""}${isHidden ? " is-hidden" : ""}${isDragging ? " is-dragging" : ""}${smoothNodes ? " is-smooth" : ""}`}
                    style={{
                      width: EXIT_CARD_W,
                      left: Math.round(pos.x),
                      top: Math.round(pos.y),
                    }}
                    onPointerDown={(e) => handleNodePointerDown(e, nodeKey, n.id)}
                    onPointerMove={handlePointerMove}
                    onPointerUp={handlePointerUp}
                    onPointerCancel={handlePointerUp}
                  >
                    <span
                      className={`topo-jack topo-jack-left${inLinks.length > 0 ? " is-wired" : ""}`}
                      aria-hidden="true"
                    />

                    <div className="topo-node-head">
                      <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                        <span className={`led led-${ledTone}${n.status === "online" ? " led-live" : ""}`} />
                        <button
                          type="button"
                          className="key key-sm mono topo-id-btn"
                          title={`${n.id} · 查看服务器详情、修改 ID 与地区`}
                          onClick={() => onOpenDetail(n)}
                        >
                          <span className="probe-ellipsis">{n.id}</span>
                        </button>
                      </div>
                      <span
                        className="num"
                        style={{
                          fontSize: 11.5,
                          fontWeight: 600,
                          flexShrink: 0,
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

                    <div className="topo-exit-tags">
                      <button
                        type="button"
                        className={`spec-tag${role === "exit" ? " spec-tag-signal" : ""}`}
                        style={{ height: 19, fontSize: 11, padding: "0 5px" }}
                        title="点击切换服务器角色（线路机 / 落地机 / 双角色）"
                        onClick={() => onCycleRole(n)}
                      >
                        {ROLE_LABELS[role]}
                      </button>
                      <button
                        type="button"
                        className="spec-tag"
                        style={{
                          height: 19,
                          fontSize: 11,
                          padding: "0 5px",
                          maxWidth: 115,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                        aria-label={isPureExit ? `修改地区 ${n.id}` : `查看地区 ${n.id}`}
                        title="查看服务器详情与地区"
                        onClick={() => onOpenDetail(n)}
                      >
                        {n.region || "+ 地区"}
                      </button>
                      {versionView.status !== "hidden" && (
                        versionView.canAutoUpgrade && onUpgradeAgent ? (
                          <button
                            type="button"
                            className={`spec-tag mono agent-ver-tag${versionView.status === "failed" ? " spec-tag-fault" : " spec-tag-signal"}`}
                            style={{ height: 19, fontSize: 10.5, padding: "0 5px", cursor: "pointer" }}
                            title={`${versionView.tooltip}（点击立即升级）`}
                            onClick={() => void onUpgradeAgent(n.id)}
                          >
                            <ArrowUpCircle size={10} /> {versionView.label}
                          </button>
                        ) : (
                          <span
                            className={`spec-tag mono agent-ver-tag${versionView.status === "failed" ? " spec-tag-fault" : versionView.outdated ? " spec-tag-signal" : ""}`}
                            style={{ height: 19, fontSize: 10.5, padding: "0 5px" }}
                            title={versionView.tooltip}
                          >
                            {versionView.label}
                          </span>
                        )
                      )}
                    </div>

                    <div className="topo-exit-services">
                      {nodeExits.length > 0 ? (
                        nodeExits.map((ex) => (
                          <span
                            key={ex.id}
                            className={`spec-tag mono${ex.enabled ? " spec-tag-signal" : ""}`}
                            style={{ height: 20, fontSize: 11, padding: "0 6px" }}
                            title={`${ex.name} · ${ex.address || n.id}:${ex.listenPort}`}
                          >
                            {ex.tag} · {ex.protocol.toUpperCase()}:{ex.listenPort}
                          </span>
                        ))
                      ) : (
                        <span style={{ fontSize: 11.5, color: "var(--ink-2)" }}>
                          未配置托管落地
                        </span>
                      )}
                    </div>

                    {rate && !isOffline && (
                      <div
                        className="topo-node-speed mono num"
                        title={rate.source === "probe" ? "落地实时网卡速率（复用极简探针）" : "落地实时转发汇总速率"}
                      >
                        <span className="topo-up-val">↑ {formatRate(rate.up, true)}</span>
                        <span className="topo-down-val">↓ {formatRate(rate.down, true)}</span>
                      </div>
                    )}

                    {n.status === "waiting" ? (
                      <div style={{ display: "flex", gap: 5 }}>
                        <button
                          type="button"
                          className="key key-sm key-dark"
                          style={{ flex: 1, height: 24, fontSize: 11.5 }}
                          onClick={() => onOpenInstall(n.id)}
                        >
                          <Terminal size={12} /> 安装命令
                        </button>
                        {isPureExit && (
                          <button
                            type="button"
                            className="key key-sm key-danger"
                            style={{ height: 24, fontSize: 11.5, padding: "0 7px" }}
                            onClick={() => onRemoveNode(n)}
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="probe-foot-meta num" style={{ fontSize: 11.5 }}>
                        {probe && probe.online && metrics ? (
                          <span>
                            CPU {Math.round(metrics.cpu)}% · {formatBytes(probe.month_rx + probe.month_tx, 0)}
                          </span>
                        ) : probe && !probe.online ? (
                          <span style={{ color: "var(--fault)" }}>
                            探针离线 · {formatRelative(probe.last_seen)}
                          </span>
                        ) : (
                          <span>心跳 {formatRelative(n.lastSeen)}</span>
                        )}
                        {isPureExit ? (
                          <button
                            type="button"
                            className="key key-sm key-danger"
                            style={{ height: 23, padding: "0 7px", fontSize: 11.5 }}
                            aria-label={`删除服务器 ${n.id}`}
                            onClick={() => onRemoveNode(n)}
                          >
                            <Trash2 size={11} /> 删除
                          </button>
                        ) : (
                          <span style={{ fontSize: 10.5, color: "var(--ink-3)" }}>
                            双角色
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Mobile Fallback Stack (rendered below 860px so 390px stays clean & zero-overflow) */}
        <TopologyMobileStack
          exitSideNodes={exitSideNodes}
          links={links}
          exits={exits}
          probeByNodeId={probeByNodeId}
          nodeRates={nodeRates}
          controllerRevision={controllerRevision}
          onOpenDetail={onOpenDetail}
          onCycleRole={onCycleRole}
          onRemoveNode={onRemoveNode}
          onUpgradeAgent={onUpgradeAgent}
        />

        {/* Bottom Focus / Link Telemetry Inspector */}
        <TopologyInspectorBar
          selectedLink={selectedLink}
          focusInfo={focusInfo}
          syncingNodeId={syncingNodeId}
          onSyncRoutingNode={onSyncRoutingNode ? handleSyncEdge : undefined}
          onClear={() => {
            setFocusedNodeId(null);
            setSelectedLinkId(null);
          }}
        />
      </div>
    </section>
  );
}
