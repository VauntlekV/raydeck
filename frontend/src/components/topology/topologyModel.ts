import type { NodeInfo, NodeRole, ProbeNode, ProbePing } from "../../types";

export type MonitorCrossMatch = {
  fromNode: string;
  taskName: string;
  latencyMs: number | null;
  loss: number;
  checkedAt: number;
};

export type TopologyLink = {
  id: string;
  edgeId: string;
  exitNodeId: string;
  exitId: string;
  exitName: string;
  exitTag: string;
  protocol: string;
  listenPort: number;
  enabled: boolean;
  probed: boolean;
  reachable: boolean;
  latencyMs: number;
  loss?: number;
  samples?: number;
  txBps?: number;
  rxBps?: number;
  telemetrySource: "agent" | "probe" | "none";
  rateSource: "outbound" | "probe" | "none";
  routingSyncState?: "applied" | "pending" | "failed" | "dirty" | "unsupported";
  needsSync: boolean;
  monitorCross?: MonitorCrossMatch;
  checkedAt: number;
  error?: string;
  ruleNames: string[];
  activeMemberCount: number;
};

export type Point = { x: number; y: number };
export type BoxSize = { w: number; h: number };

export type LinkGeometry = {
  id: string;
  x1: number;
  y1: number;
  c1x: number;
  c1y: number;
  c2x: number;
  c2y: number;
  x2: number;
  y2: number;
  midX: number;
  midY: number;
  path: string;
};

export type FlowDir = "up" | "down";

export type RippleSlot = {
  active: boolean;
  x: number;
  y: number;
  dir: FlowDir;
  elapsed: number;
  dur: number;
};

export type LinkAnimState = {
  phase: "rest" | "leg1" | "absorb" | "leg2";
  firstDir: FlowDir;
  activeDir: FlowDir;
  progress: number;
  absorbElapsed: number;
  restUntil: number;
  lastCheckedAt: number;
  rippleA: RippleSlot;
  rippleB: RippleSlot;
};

export type DotDomNodes = {
  group: SVGGElement;
  halo: SVGCircleElement;
  core: SVGCircleElement;
};

export type RippleDomNodes = {
  outer: SVGCircleElement;
  inner: SVGCircleElement;
};

export const EDGE_CARD_W = 216;
export const EXIT_CARD_W = 262;
export const DEFAULT_EDGE_H = 88;
export const DEFAULT_EXIT_H = 136;
export const COL_GAP = 370;
export const ROW_GAP = 22;
export const PAD_X = 48;
export const PAD_Y = 36;
export const MIN_ZOOM = 0.52;
export const MAX_ZOOM = 1.75;
export const IDLE_BPS = 512;
export const ABSORB_MS = 230;
export const RIPPLE_MS = 740;

export const ROLE_LABELS: Record<NodeRole, string> = {
  edge: "线路机",
  exit: "落地机",
  both: "双角色",
};

export const NODE_STATUS_LABELS: Record<NodeInfo["status"], string> = {
  online: "在线",
  offline: "离线",
  waiting: "待接入",
  incompatible: "协议不兼容",
};

const CARRIER_PING_RE = /^(电信|联通|移动|ct|cu|cm|cmcc)(v6|6)?$/i;

export function latencyTone(ms: number): string {
  if (ms <= 60) return "var(--ping-fast)";
  if (ms <= 140) return "var(--ping-good)";
  if (ms <= 220) return "var(--ping-mid)";
  return "var(--ping-slow)";
}

export function lossTone(loss: number): string {
  if (loss >= 10) return "var(--fault)";
  if (loss > 0) return "var(--signal)";
  return "var(--ink-2)";
}

export function formatLoss(loss: number): string {
  const fixed = loss % 1 === 0 ? loss.toFixed(0) : loss.toFixed(1);
  return `${fixed}%`;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function matchProbe(node: NodeInfo, probes: ProbeNode[]): ProbeNode | undefined {
  const keys = [node.id.toLowerCase()];
  if (node.certificateId) keys.push(node.certificateId.toLowerCase());
  for (const key of keys) {
    const found =
      probes.find((p) => p.name.toLowerCase() === key) ??
      probes.find((p) => p.name.toLowerCase().startsWith(key + " ")) ??
      probes.find((p) => p.name.toLowerCase().includes(key));
    if (found) return found;
  }
  return undefined;
}

function nodeAliasTokens(node: NodeInfo | undefined, probe: ProbeNode | undefined): string[] {
  const set = new Set<string>();
  const addRaw = (raw?: string) => {
    if (!raw) return;
    const lower = raw.trim().toLowerCase();
    if (!lower) return;
    set.add(lower);
    const firstSeg = lower.split(/[\s._-]+/)[0];
    if (firstSeg && firstSeg.length >= 3) set.add(firstSeg);
    const alphaPrefix = lower.match(/^[a-z]{3,}/)?.[0];
    if (alphaPrefix && alphaPrefix.length >= 3) set.add(alphaPrefix);
  };
  addRaw(node?.id);
  addRaw(node?.certificateId);
  addRaw(probe?.name);
  return [...set];
}

function matchPingAgainstNode(
  pings: ProbePing[] | undefined,
  targetNode: NodeInfo | undefined,
  targetProbe: ProbeNode | undefined,
): ProbePing | undefined {
  if (!pings || pings.length === 0) return undefined;
  const tokens = nodeAliasTokens(targetNode, targetProbe);
  if (tokens.length === 0) return undefined;

  const candidates = pings.filter(
    (p) => p.name && !CARRIER_PING_RE.test(p.name.trim()),
  );
  if (candidates.length === 0) return undefined;

  for (const p of candidates) {
    const name = p.name.trim().toLowerCase();
    if (tokens.includes(name)) return p;
  }
  for (const p of candidates) {
    const name = p.name.trim().toLowerCase();
    if (name.length < 3) continue;
    if (tokens.some((tok) => tok.startsWith(name) || name.startsWith(tok))) {
      return p;
    }
  }
  return undefined;
}

export function findMonitorCrossPing(
  edgeNode: NodeInfo | undefined,
  exitNode: NodeInfo | undefined,
  edgeProbe: ProbeNode | undefined,
  exitProbe: ProbeNode | undefined,
): MonitorCrossMatch | undefined {
  const fromExit = matchPingAgainstNode(exitProbe?.pings, edgeNode, edgeProbe);
  if (fromExit) {
    return {
      fromNode: exitNode?.id || exitProbe?.name || "",
      taskName: fromExit.name,
      latencyMs: fromExit.latency_ms,
      loss: fromExit.loss,
      checkedAt: fromExit.checked_at,
    };
  }
  const fromEdge = matchPingAgainstNode(edgeProbe?.pings, exitNode, exitProbe);
  if (fromEdge) {
    return {
      fromNode: edgeNode?.id || edgeProbe?.name || "",
      taskName: fromEdge.name,
      latencyMs: fromEdge.latency_ms,
      loss: fromEdge.loss,
      checkedAt: fromEdge.checked_at,
    };
  }
  return undefined;
}

export function cubicPoint(
  t: number,
  x1: number,
  y1: number,
  c1x: number,
  c1y: number,
  c2x: number,
  c2y: number,
  x2: number,
  y2: number,
): Point {
  const mt = 1 - t;
  return {
    x:
      mt ** 3 * x1 +
      3 * mt ** 2 * t * c1x +
      3 * mt * t ** 2 * c2x +
      t ** 3 * x2,
    y:
      mt ** 3 * y1 +
      3 * mt ** 2 * t * c1y +
      3 * mt * t ** 2 * c2y +
      t ** 3 * y2,
  };
}

export function separatePoints(
  items: { x: number; y: number }[],
  minDx: number,
  minDy: number,
  passes = 4,
) {
  const sorted = [...items].sort((a, b) => a.y - b.y);
  for (let pass = 0; pass < passes; pass++) {
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const curr = sorted[i];
      if (Math.abs(curr.x - prev.x) < minDx) {
        const dy = curr.y - prev.y;
        if (dy < minDy) {
          const push = (minDy - dy) / 2;
          prev.y -= push;
          curr.y += push;
        }
      }
    }
  }
}

// Continuous logarithmic mapping: 512 B/s -> slow subtle bead, 10+ MB/s -> fast bright pulse
export function ratePhysics(bps: number): {
  durMs: number;
  coreR: number;
  haloR: number;
} {
  const u = clamp((Math.log10(Math.max(IDLE_BPS, bps)) - 2.7) / 4.3, 0, 1);
  const coreR = 2.6 + u * 1.9;
  return {
    durMs: 2650 - u * 1600,
    coreR,
    haloR: coreR * 2.4,
  };
}

export function easeGlide(t: number): number {
  const s = t * t * (3 - 2 * t);
  return s * 0.62 + t * 0.38;
}

export function makeEmptyRipple(): RippleSlot {
  return { active: false, x: 0, y: 0, dir: "up", elapsed: 0, dur: RIPPLE_MS };
}

export function triggerRipple(slot: RippleSlot, x: number, y: number, dir: FlowDir) {
  slot.active = true;
  slot.x = x;
  slot.y = y;
  slot.dir = dir;
  slot.elapsed = 0;
  slot.dur = RIPPLE_MS;
}

export function renderRippleDom(dom: RippleDomNodes | undefined, slot: RippleSlot) {
  if (!dom) return;
  if (!slot.active) {
    dom.outer.setAttribute("opacity", "0");
    dom.inner.setAttribute("opacity", "0");
    return;
  }
  const p = clamp(slot.elapsed / slot.dur, 0, 1);
  const easeOut = 1 - (1 - p) ** 3;
  const color = slot.dir === "up" ? "var(--topo-dot-up)" : "var(--topo-dot-down)";

  // Outer cell-membrane shockwave
  const outerR = 3.5 + easeOut * 21;
  const outerOp = (1 - p) ** 1.5 * 0.85;
  dom.outer.setAttribute("cx", slot.x.toFixed(1));
  dom.outer.setAttribute("cy", slot.y.toFixed(1));
  dom.outer.setAttribute("r", outerR.toFixed(2));
  dom.outer.setAttribute("stroke", color);
  dom.outer.setAttribute("stroke-width", (2.1 - easeOut * 1.2).toFixed(2));
  dom.outer.setAttribute("opacity", outerOp.toFixed(3));

  // Secondary inner echo wave (slightly delayed for organic wall oscillation)
  const p2 = clamp((slot.elapsed - 110) / (slot.dur - 110), 0, 1);
  if (p2 > 0 && p2 < 1) {
    const ease2 = 1 - (1 - p2) ** 2.6;
    const innerR = 2.5 + ease2 * 13.5;
    const innerOp = (1 - p2) ** 1.4 * 0.65;
    dom.inner.setAttribute("cx", slot.x.toFixed(1));
    dom.inner.setAttribute("cy", slot.y.toFixed(1));
    dom.inner.setAttribute("r", innerR.toFixed(2));
    dom.inner.setAttribute("stroke", color);
    dom.inner.setAttribute("stroke-width", (1.6 - ease2 * 0.8).toFixed(2));
    dom.inner.setAttribute("opacity", innerOp.toFixed(3));
  } else {
    dom.inner.setAttribute("opacity", "0");
  }
}
