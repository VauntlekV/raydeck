/**
 * Local live-reloading dev server for the Raydeck member subscription portal
 * (internal/controller/subscriptions/lookup.html).
 *
 * Features:
 * - Reads internal/controller/subscriptions/lookup.html directly from disk on every request
 * - Evaluates Go html/template tags matching internal/controller/subscriptions/lookup.go
 * - Watches lookup.html (including atomic editor saves) and pushes SSE live-reload events
 * - Built-in scenario presets (normal + low quota + unlimited, warnings, empty, lookup-only)
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontendDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(frontendDir, "..");
const subDir = path.join(repoRoot, "internal", "controller", "subscriptions");
const templatePath = path.join(subDir, "lookup.html");

const HOST = process.env.RAYDECK_SUB_HOST || "0.0.0.0";
const PORT = Number(process.env.RAYDECK_SUB_PORT || 5174);
const GiB = 1024 ** 3;
const DAY = 86_400_000;

const REASONS = {
  expired: "已到期",
  paused: "已暂停",
  exhausted: "额度耗尽",
  ip_blocked: "IP 受限",
  unassigned: "待分配",
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatUtc8(ms) {
  const d = new Date(ms + 8 * 3600_000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

const TEMPLATE_FUNCS = {
  date(ms) {
    if (!ms) return "尚无快照";
    return formatUtc8(Number(ms));
  },
  expiry(ms) {
    if (!ms) return "长期有效";
    return formatUtc8(Number(ms));
  },
  size(n) {
    const val = (Number(n) / GiB).toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
    return `${val} GiB`;
  },
  low(left, total) {
    const t = Number(total);
    const l = Number(left);
    return t > 0 && l <= Math.floor(t / 10);
  },
  reason(r) {
    return REASONS[String(r)] || "";
  },
  eq(a, b) {
    return a === b;
  },
  ne(a, b) {
    return a !== b;
  },
  or(...args) {
    for (const a of args) {
      if (isTruthy(a)) return a;
    }
    return args[args.length - 1];
  },
  and(...args) {
    for (const a of args) {
      if (!isTruthy(a)) return a;
    }
    return args[args.length - 1];
  },
  not(a) {
    return !isTruthy(a);
  },
};

function isTruthy(val) {
  if (val === null || val === undefined || val === false || val === 0 || val === "") {
    return false;
  }
  if (Array.isArray(val)) return val.length > 0;
  return true;
}

function tokenizeExpr(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === '"') {
      let str = "";
      i++;
      while (i < expr.length && expr[i] !== '"') {
        if (expr[i] === "\\" && i + 1 < expr.length) {
          str += expr[i + 1];
          i += 2;
        } else {
          str += expr[i++];
        }
      }
      i++; // closing quote
      tokens.push({ type: "string", value: str });
      continue;
    }
    let word = "";
    while (i < expr.length && !/[\s()]/.test(expr[i])) {
      word += expr[i++];
    }
    if (/^-?\d+(\.\d+)?$/.test(word)) {
      tokens.push({ type: "number", value: Number(word) });
    } else if (word === "true" || word === "false") {
      tokens.push({ type: "boolean", value: word === "true" });
    } else {
      tokens.push({ type: "ident", value: word });
    }
  }
  return tokens;
}

function resolveIdent(name, ctx, root) {
  if (name === ".") return ctx;
  if (name === "$") return root;
  if (name.startsWith("$.")) {
    return name
      .slice(2)
      .split(".")
      .reduce((acc, k) => (acc == null ? undefined : acc[k]), root);
  }
  if (name.startsWith(".")) {
    return name
      .slice(1)
      .split(".")
      .reduce((acc, k) => (acc == null ? undefined : acc[k]), ctx);
  }
  if (Object.prototype.hasOwnProperty.call(TEMPLATE_FUNCS, name)) {
    return TEMPLATE_FUNCS[name];
  }
  return undefined;
}

function evalExpr(expr, ctx, root) {
  const tokens = tokenizeExpr(expr.trim());
  let pos = 0;

  function parseCall() {
    const items = [];
    while (pos < tokens.length && tokens[pos] !== ")") {
      const tok = tokens[pos++];
      if (tok === "(") {
        items.push(parseCall());
        if (tokens[pos] === ")") pos++;
      } else if (tok.type === "ident") {
        items.push(resolveIdent(tok.value, ctx, root));
      } else {
        items.push(tok.value);
      }
    }
    if (items.length === 0) return undefined;
    if (typeof items[0] === "function") {
      return items[0](...items.slice(1));
    }
    return items[0];
  }

  return parseCall();
}

function parseTemplate(src) {
  const tagRe = /\{\{-?\s*([\s\S]*?)\s*-?\}\}/g;
  const root = { type: "root", body: [] };
  const stack = [{ node: root, branch: "body" }];

  let lastIndex = 0;
  let match;
  while ((match = tagRe.exec(src)) !== null) {
    if (match.index > lastIndex) {
      const top = stack[stack.length - 1];
      top.node[top.branch].push({
        type: "text",
        value: src.slice(lastIndex, match.index),
      });
    }
    lastIndex = tagRe.lastIndex;
    const raw = match[1].trim();
    if (!raw || raw.startsWith("/*")) continue;

    if (raw.startsWith("if ")) {
      const node = { type: "if", expr: raw.slice(3).trim(), body: [], alt: [] };
      const top = stack[stack.length - 1];
      top.node[top.branch].push(node);
      stack.push({ node, branch: "body" });
    } else if (raw.startsWith("range ")) {
      const node = { type: "range", expr: raw.slice(6).trim(), body: [], alt: [] };
      const top = stack[stack.length - 1];
      top.node[top.branch].push(node);
      stack.push({ node, branch: "body" });
    } else if (raw === "else") {
      stack[stack.length - 1].branch = "alt";
    } else if (raw.startsWith("else if ")) {
      const parent = stack[stack.length - 1];
      parent.branch = "alt";
      const node = { type: "if", expr: raw.slice(8).trim(), body: [], alt: [] };
      parent.node.alt.push(node);
      stack.push({ node, branch: "body", chainedElseIf: true });
    } else if (raw === "end") {
      while (stack.length > 1) {
        const popped = stack.pop();
        if (!popped.chainedElseIf) break;
      }
    } else {
      const top = stack[stack.length - 1];
      top.node[top.branch].push({ type: "expr", expr: raw });
    }
  }

  if (lastIndex < src.length) {
    const top = stack[stack.length - 1];
    top.node[top.branch].push({ type: "text", value: src.slice(lastIndex) });
  }
  return root.body;
}

function renderNodes(nodes, ctx, root) {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") {
      out += node.value;
    } else if (node.type === "expr") {
      const val = evalExpr(node.expr, ctx, root);
      out += val == null ? "" : escapeHtml(val);
    } else if (node.type === "if") {
      const ok = isTruthy(evalExpr(node.expr, ctx, root));
      out += renderNodes(ok ? node.body : node.alt, ctx, root);
    } else if (node.type === "range") {
      const list = evalExpr(node.expr, ctx, root);
      if (Array.isArray(list) && list.length > 0) {
        for (const item of list) {
          out += renderNodes(node.body, item, root);
        }
      } else {
        out += renderNodes(node.alt, ctx, root);
      }
    }
  }
  return out;
}

export function renderLookupTemplate(templateSrc, data) {
  const ast = parseTemplate(templateSrc);
  return renderNodes(ast, data, data);
}

const PRESETS = [
  { id: "default", label: "常规多车位" },
  { id: "warning", label: "异常状态" },
  { id: "empty", label: "空车位" },
  { id: "lookup", label: "纯查询页" },
];

function makePingHistory(now, base, jitter, lossIdx) {
  const out = [];
  for (let i = 9; i >= 0; i--) {
    const ts = now - i * 60_000;
    if (lossIdx === i) {
      out.push({ ts, latencyMs: null });
    } else {
      const wave = Math.sin((now / 15000 + i) * 0.9) * jitter;
      out.push({ ts, latencyMs: Math.max(5, Math.round((base + wave) * 10) / 10) });
    }
  }
  return out;
}

const DEMO_NODE_EXPORTS = [
  {
    id: "demo-seat-hk-1",
    group: "HK-PRO",
    protocol: "vless",
    name: "🇭🇰 hk-reality-443",
    server: "hk.demo.invalid",
    port: 443,
    uri: "vless://11111111-1111-1111-1111-111111111111@hk.demo.invalid:443?encryption=none&flow=xtls-rprx-vision&fp=chrome&pbk=demoPublicKey1234567890&security=reality&sid=a1b2c3d4&sni=www.example.com&type=tcp#%F0%9F%87%AD%F0%9F%87%B0%20hk-reality-443",
  },
  {
    id: "demo-seat-jp-1",
    group: "JP-CN2",
    protocol: "trojan",
    name: "🇯🇵 jp-trojan-443",
    server: "jp.demo.invalid",
    port: 443,
    uri: "trojan://22222222-2222-2222-2222-222222222222@jp.demo.invalid:443?security=tls&sni=jp.demo.invalid&type=tcp#%F0%9F%87%AF%F0%9F%87%B5%20jp-trojan-443",
  },
  {
    id: "demo-seat-us-1",
    group: "US",
    protocol: "hysteria",
    name: "🇺🇸 us-la-hy2",
    server: "us-la.demo.invalid",
    port: 443,
    uri: "hysteria2://33333333-3333-3333-3333-333333333333@us-la.demo.invalid:443?sni=us-la.demo.invalid#%F0%9F%87%BA%F0%9F%87%B8%20us-la-hy2",
  },
  {
    id: "demo-seat-us-2",
    group: "US",
    protocol: "vless",
    name: "🇺🇸 us-sj-vless",
    server: "us-sj.demo.invalid",
    port: 8443,
    uri: "vless://44444444-4444-4444-4444-444444444444@us-sj.demo.invalid:8443?encryption=none&flow=xtls-rprx-vision&fp=chrome&pbk=demoPublicKeyUS2000000000&security=reality&sid=e5f60708&sni=www.apple.com&type=tcp#%F0%9F%87%BA%F0%9F%87%B8%20us-sj-vless",
  },
];

function selectDemoExports(reqUrl, onlyVless = false) {
  const hasGroup = reqUrl.searchParams.has("group");
  const hasSeat = reqUrl.searchParams.has("seat");
  let items = DEMO_NODE_EXPORTS;
  if (hasGroup || hasSeat) {
    const groups = hasGroup ? reqUrl.searchParams.getAll("group").filter((g) => g !== "") : [];
    const seats = hasSeat ? reqUrl.searchParams.getAll("seat").filter((s) => s !== "") : [];
    if ((hasGroup && groups.length === 0) || (hasSeat && seats.length === 0)) return null;
    const gSet = new Set(groups);
    const sSet = new Set(seats);
    items = DEMO_NODE_EXPORTS.filter((it) => gSet.has(it.group) || sSet.has(it.id));
  }
  return items.filter((item) => !onlyVless || item.protocol === "vless");
}

function buildNormalStatements(now, includeNodeExport) {
  const jitter = Math.sin(now / 8000);
  const attachExport = (seatId) => {
    if (!includeNodeExport) return {};
    const exp = DEMO_NODE_EXPORTS.find((it) => it.id === seatId);
    return exp
      ? {
          nodeExportable: true,
          nodeProtocol: exp.protocol,
          nodeTransport: exp.transport || "",
        }
      : {};
  };
  return [
    {
      id: "demo-seat-hk-1",
      group: "HK-PRO",
      ...attachExport("demo-seat-hk-1"),
      quotaBytes: 200 * GiB,
      uploadBytes: 14.35 * GiB,
      downloadBytes: 57.25 * GiB,
      remainingBytes: 128.4 * GiB,
      carriedBytes: 0,
      expiresAt: now + 35 * DAY,
      resetsAt: now + 11 * DAY,
      lastSampled: now - 3 * 60_000,
      reasons: [],
      node: {
        region: "中国香港",
        status: "online",
        metrics: {
          online: true,
          cpu: Math.round((24 + jitter * 6) * 10) / 10,
          memoryPct: 46.2,
          netRxBps: Math.round(6_450_000 + jitter * 1_100_000),
          netTxBps: Math.round(1_520_000 + jitter * 350_000),
          updatedAt: now - 8_000,
        },
        carriers: [
          { slot: "ct4", label: "电信", line: "CN2 GIA", tier: "premium", latencyMs: 24, loss: 0, checkedAt: now - 12_000, history: makePingHistory(now, 24, 2, -1) },
          { slot: "cu4", label: "联通", line: "AS9929", tier: "premium", latencyMs: 29, loss: 0, checkedAt: now - 12_000, history: makePingHistory(now, 29, 2.5, -1) },
          { slot: "cm4", label: "移动", line: "CMIN2", tier: "premium", latencyMs: 19, loss: 0, checkedAt: now - 12_000, history: makePingHistory(now, 19, 1.8, -1) },
          { slot: "ct6", label: "电信", ipv6: true, line: "CN2 GIA", tier: "premium", latencyMs: 31, loss: 0, checkedAt: now - 12_000, history: makePingHistory(now, 31, 3, -1) },
          { slot: "cu6", label: "联通", ipv6: true, line: "4837", tier: "standard", latencyMs: 36, loss: 1.5, checkedAt: now - 12_000, history: makePingHistory(now, 36, 4, 4) },
          { slot: "cm6", label: "移动", ipv6: true, line: "CMIN2", tier: "premium", latencyMs: 23, loss: 0, checkedAt: now - 12_000, history: makePingHistory(now, 23, 2, -1) },
        ],
      },
      exits: [
        {
          name: "美国住宅家宽",
          region: "美国 · 圣何塞",
          managed: true,
          online: true,
          probed: true,
          reachable: true,
          latencyMs: 138,
          loss: 0,
          txBps: Math.round(310_000 + jitter * 85_000),
          rxBps: Math.round(1_420_000 + jitter * 260_000),
          checkedAt: now - 18_000,
          rules: ["AI 服务", "OpenAI / Claude"],
          exitMetrics: { online: true, cpu: 14.5, memoryPct: 31.0, netRxBps: 980_000, netTxBps: 420_000 },
        },
        {
          name: "新加坡流媒体落地",
          region: "新加坡",
          managed: true,
          online: true,
          probed: true,
          reachable: true,
          latencyMs: 34,
          loss: 0.5,
          txBps: Math.round(620_000 + jitter * 140_000),
          rxBps: Math.round(2_850_000 + jitter * 480_000),
          checkedAt: now - 18_000,
          rules: ["Netflix / Disney+"],
          exitMetrics: { online: true, cpu: 19.2, memoryPct: 38.4, netRxBps: 2_310_000, netTxBps: 680_000 },
        },
      ],
    },
    {
      id: "demo-seat-jp-1",
      group: "JP-CN2",
      ...attachExport("demo-seat-jp-1"),
      quotaBytes: 100 * GiB,
      uploadBytes: 11.9 * GiB,
      downloadBytes: 83.9 * GiB,
      remainingBytes: 4.2 * GiB,
      carriedBytes: 1.85 * GiB,
      expiresAt: now + 6 * DAY,
      resetsAt: now + 4 * DAY,
      lastSampled: now - 8 * 60_000,
      reasons: [],
      node: {
        region: "日本 · 东京",
        status: "online",
        metrics: {
          online: true,
          cpu: Math.round((39 + jitter * 8) * 10) / 10,
          memoryPct: 62.5,
          netRxBps: Math.round(4_120_000 + jitter * 600_000),
          netTxBps: Math.round(980_000 + jitter * 210_000),
          updatedAt: now - 9_000,
        },
        carriers: [
          { slot: "ct4", label: "电信", line: "CN2 GIA", tier: "premium", latencyMs: 56, loss: 0, checkedAt: now - 12_000, history: makePingHistory(now, 56, 3.5, -1) },
          { slot: "cu4", label: "联通", line: "软银", tier: "optimized", latencyMs: 68, loss: 0, checkedAt: now - 12_000, history: makePingHistory(now, 68, 5, -1) },
          { slot: "cm4", label: "移动", line: "CMI", tier: "standard", latencyMs: 84, loss: 2.0, checkedAt: now - 12_000, history: makePingHistory(now, 84, 7, 3) },
        ],
      },
      exits: [
        {
          name: "日本原生出口",
          managed: false,
          online: true,
          probed: true,
          reachable: true,
          latencyMs: 9,
          loss: 0,
          txBps: Math.round(180_000 + jitter * 42_000),
          rxBps: Math.round(890_000 + jitter * 190_000),
          checkedAt: now - 20_000,
          rules: ["日区番剧 / 游戏"],
        },
      ],
    },
    {
      id: "demo-seat-us-1",
      group: "US",
      ...attachExport("demo-seat-us-1"),
      quotaBytes: 0,
      uploadBytes: 38.6 * GiB,
      downloadBytes: 246.2 * GiB,
      remainingBytes: 0,
      carriedBytes: 0,
      expiresAt: 0,
      resetsAt: now + 15 * DAY,
      lastSampled: now - 2 * 60_000,
      reasons: [],
      node: {
        region: "美国 · 洛杉矶",
        status: "online",
        metrics: {
          online: true,
          cpu: 18.4,
          memoryPct: 29.8,
          netRxBps: 12_300_000,
          netTxBps: 3_400_000,
          updatedAt: now - 11_000,
        },
        carriers: [
          { slot: "ct4", label: "电信", line: "CN2 GIA", tier: "premium", latencyMs: 146, loss: 0, checkedAt: now - 14_000, history: makePingHistory(now, 146, 4, -1) },
          { slot: "cu4", label: "联通", line: "AS9929", tier: "premium", latencyMs: 152, loss: 0, checkedAt: now - 14_000, history: makePingHistory(now, 152, 5, -1) },
          { slot: "cm4", label: "移动", line: "CMIN2", tier: "premium", latencyMs: 159, loss: 0, checkedAt: now - 14_000, history: makePingHistory(now, 159, 6, -1) },
        ],
      },
    },
    {
      id: "demo-seat-us-2",
      group: "US",
      ...attachExport("demo-seat-us-2"),
      quotaBytes: 200 * GiB,
      uploadBytes: 18.2 * GiB,
      downloadBytes: 64.5 * GiB,
      remainingBytes: 117.3 * GiB,
      carriedBytes: 0,
      expiresAt: now + 60 * DAY,
      resetsAt: now + 18 * DAY,
      lastSampled: now - 25_000,
      reasons: [],
      node: {
        region: "美国 · 圣何塞",
        status: "online",
        metrics: {
          online: true,
          cpu: 14.2,
          memoryPct: 24.5,
          netRxBps: 8_100_000,
          netTxBps: 2_100_000,
          updatedAt: now - 9_000,
        },
        carriers: [
          { slot: "ct4", label: "电信", line: "CN2 GIA", tier: "premium", latencyMs: 138, loss: 0, checkedAt: now - 12_000, history: makePingHistory(now, 138, 4, -1) },
          { slot: "cu4", label: "联通", line: "AS9929", tier: "premium", latencyMs: 145, loss: 0, checkedAt: now - 12_000, history: makePingHistory(now, 145, 5, -1) },
          { slot: "cm4", label: "移动", line: "CMIN2", tier: "premium", latencyMs: 151, loss: 0, checkedAt: now - 12_000, history: makePingHistory(now, 151, 5, -1) },
        ],
      },
    },
  ];
}

function buildDemoTelemetry(presetId, now) {
  if (presetId === "empty") {
    return { generatedAt: now, monitorAvailable: true, statements: [] };
  }

  if (presetId === "warning") {
    return {
      generatedAt: now,
      monitorAvailable: true,
      statements: [
        {
          group: "HK-BGP",
          quotaBytes: 100 * GiB,
          uploadBytes: 12.4 * GiB,
          downloadBytes: 87.6 * GiB,
          remainingBytes: 0,
          carriedBytes: 3.2 * GiB,
          expiresAt: now + 18 * DAY,
          resetsAt: now + 6 * DAY,
          lastSampled: now - 4 * 60_000,
          reasons: ["exhausted"],
          node: {
            region: "中国香港",
            status: "online",
            metrics: { online: true, cpu: 78.4, memoryPct: 82.1, netRxBps: 18_400_000, netTxBps: 11_200_000, updatedAt: now - 10_000 },
            carriers: [
              { slot: "ct4", label: "电信", line: "163", tier: "standard", latencyMs: 52, loss: 0, checkedAt: now - 15_000, history: makePingHistory(now, 52, 4, -1) },
              { slot: "cu4", label: "联通", line: "4837", tier: "standard", latencyMs: 49, loss: 0, checkedAt: now - 15_000, history: makePingHistory(now, 49, 3, -1) },
              { slot: "cm4", label: "移动", line: "CMI", tier: "standard", latencyMs: 38, loss: 0, checkedAt: now - 15_000, history: makePingHistory(now, 38, 2, -1) },
            ],
          },
          exits: [
            {
              name: "美国住宅家宽",
              region: "美国 · 洛杉矶",
              managed: true,
              online: false,
              probed: true,
              reachable: false,
              latencyMs: 0,
              loss: 100,
              checkedAt: now - 40_000,
              rules: ["AI 服务", "流媒体解锁"],
            },
          ],
        },
        {
          group: "JP-IIJ",
          quotaBytes: 150 * GiB,
          uploadBytes: 4.1 * GiB,
          downloadBytes: 32.8 * GiB,
          remainingBytes: 113.1 * GiB,
          carriedBytes: 0,
          expiresAt: now - 2 * DAY,
          resetsAt: now + 12 * DAY,
          lastSampled: now - 2 * 3600_000,
          reasons: ["expired"],
          node: {
            region: "日本 · 东京",
            status: "offline",
            carriers: [
              { slot: "ct4", label: "电信", line: "IIJ", tier: "optimized", latencyMs: null, loss: 100, checkedAt: now - 120_000, history: makePingHistory(now, 95, 10, 0) },
              { slot: "cu4", label: "联通", line: "绕路", tier: "detour", latencyMs: 242, loss: 12.5, checkedAt: now - 120_000, history: makePingHistory(now, 240, 18, 2) },
              { slot: "cm4", label: "移动", line: "CMI", tier: "standard", latencyMs: 88, loss: 0, checkedAt: now - 120_000, history: makePingHistory(now, 88, 6, -1) },
            ],
          },
        },
        {
          group: "SG-DIRECT",
          quotaBytes: 200 * GiB,
          uploadBytes: 2.5 * GiB,
          downloadBytes: 19.3 * GiB,
          remainingBytes: 178.2 * GiB,
          carriedBytes: 0,
          expiresAt: now + 45 * DAY,
          resetsAt: now + 19 * DAY,
          lastSampled: now - 25 * 60_000,
          reasons: ["paused", "ip_blocked"],
          node: {
            region: "新加坡",
            status: "online",
          },
        },
        {
          group: "US-EDGE",
          quotaBytes: 80 * GiB,
          uploadBytes: 0,
          downloadBytes: 0,
          remainingBytes: 80 * GiB,
          carriedBytes: 0,
          expiresAt: 0,
          resetsAt: now + 28 * DAY,
          lastSampled: 0,
          reasons: ["unassigned"],
        },
      ],
    };
  }

  return {
    generatedAt: now,
    monitorAvailable: true,
    statements: buildNormalStatements(now, presetId === "default"),
  };
}

function toTemplateStatements(stmts) {
  return stmts.map((s) => ({
    ID: s.id ?? "",
    Group: s.group ?? "",
    NodeExportable: Boolean(s.nodeExportable),
    NodeProtocol: s.nodeProtocol ?? "",
    NodeTransport: s.nodeTransport ?? "",
    Quota: Number(s.quotaBytes ?? 0),
    Upload: Number(s.uploadBytes ?? 0),
    Download: Number(s.downloadBytes ?? 0),
    Remaining: Number(s.remainingBytes ?? 0),
    Carried: Number(s.carriedBytes ?? 0),
    Expires: Number(s.expiresAt ?? 0),
    Reset: Number(s.resetsAt ?? 0),
    Sampled: Number(s.lastSampled ?? 0),
    Reasons: Array.isArray(s.reasons) ? s.reasons : [],
  }));
}

export function buildPresetData(presetId, origin) {
  const now = Date.now();
  const baseSub = `${origin}/sub/demo-preview-token`;
  const telemetry = buildDemoTelemetry(presetId, now);
  const Statements = toTemplateStatements(telemetry.statements);
  return {
    Unified: presetId !== "lookup",
    SubscriptionURL: baseSub,
    MihomoURL: `${origin}/mihomo/demo-preview-token`,
    RawURL: `${baseSub}?raw=1`,
    Base64URL: `${baseSub}?format=base64`,
    VlessURL: `${baseSub}?format=vless`,
    TelemetryURL: `/?preset=${presetId}&format=telemetry`,
    TelemetryJSON: JSON.stringify(telemetry),
    GeneratedAt: now,
    NodeCount: Statements.length,
    Statements,
  };
}

function buildDevOverlay(activePreset, clean) {
  const liveReloadScript = `<script>
(function(){
  try {
    var es = new EventSource("/__sub_dev_events");
    es.onmessage = function(ev){
      if (ev.data === "reload") location.reload();
    };
  } catch (e) {}
})();
</script>`;
  if (clean) return liveReloadScript;

  const links = PRESETS.map((p) => {
    const active = p.id === activePreset;
    return `<a href="/?preset=${p.id}" style="padding:4px 9px;border-radius:4px;font-size:12px;font-weight:700;text-decoration:none;white-space:nowrap;${
      active
        ? "background:var(--signal);color:#fff;"
        : "color:var(--ink-2);background:transparent;"
    }">${p.label}</a>`;
  }).join("");

  return `
<div id="__sub_dev_bar" style="position:fixed;right:14px;bottom:14px;z-index:9999;display:flex;align-items:center;gap:4px;flex-wrap:wrap;max-width:calc(100vw - 28px);padding:5px 7px;border-radius:6px;background:var(--plate);border:1.5px solid var(--seam-strong);box-shadow:0 2px 0 var(--bevel);font-family:inherit;">
  <span title="监听 lookup.html 热刷新中" style="display:inline-flex;align-items:center;gap:5px;padding:0 6px;font-size:11.5px;font-weight:700;color:var(--ink-3);">
    <span style="width:7px;height:7px;border-radius:50%;background:var(--power-led);display:inline-block;"></span>DEV
  </span>
  ${links}
  <button type="button" title="隐藏开发条（可加 ?clean=1）" onclick="document.getElementById('__sub_dev_bar').remove()" style="border:0;background:transparent;color:var(--ink-3);cursor:pointer;font-size:14px;line-height:1;padding:2px 6px;border-radius:4px;">×</button>
</div>
${liveReloadScript}`;
}

export function getLanUrls(port) {
  const urls = [`http://127.0.0.1:${port}`];
  const nets = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      if (addr.address.startsWith("198.18.") || addr.address.startsWith("198.19.")) continue;
      if (name.startsWith("docker") || name.startsWith("br-") || name.startsWith("veth")) continue;
      urls.push(`http://${addr.address}:${port}  (${name})`);
    }
  }
  return urls;
}

const PORTAL_HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; connect-src 'self'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
};

const MAX_DEV_PROXY_BODY_BYTES = 64 * 1024;

function createTemplateReloader(warnOnFailure = false) {
  const sseClients = new Set();
  let reloadTimer = null;
  let watcher = null;

  const broadcastReload = () => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      for (const res of sseClients) {
        try {
          res.write("data: reload\n\n");
        } catch {
          sseClients.delete(res);
        }
      }
    }, 80);
  };

  try {
    watcher = fs.watch(subDir, (_eventType, filename) => {
      if (!filename || filename === "lookup.html") {
        broadcastReload();
      }
    });
  } catch (err) {
    if (warnOnFailure) {
      console.warn("[sub-dev] 监听 lookup.html 失败，将仅支持手动刷新:", err?.message || err);
    }
  }

  return {
    broadcastReload,
    handleSSE(req, res) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
    },
    close() {
      clearTimeout(reloadTimer);
      watcher?.close();
      for (const res of sseClients) res.end();
      sseClients.clear();
    },
  };
}

export function startSubDevServer({
  host = HOST,
  port = PORT,
  quiet = false,
} = {}) {
  const reloader = createTemplateReloader(!quiet);

  const server = http.createServer((req, res) => {
    let reqUrl;
    try {
      reqUrl = new URL(req.url || "/", `http://${req.headers.host || `127.0.0.1:${port}`}`);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }

    if (reqUrl.pathname === "/__sub_dev_events") {
      reloader.handleSSE(req, res);
      return;
    }

    if (reqUrl.pathname.startsWith("/mihomo/") || reqUrl.searchParams.get("format") === "mihomo") {
      const items = selectDemoExports(reqUrl);
      if (items === null) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Not Found");
        return;
      }
      const proxies = items.map((item) => ({
        name: item.name,
        type: item.protocol === "hysteria" ? "hysteria2" : item.protocol,
        server: item.server,
        port: item.port,
      }));
      res.writeHead(200, {
        "Content-Type": "application/yaml; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`proxies: ${JSON.stringify(proxies)}\n`);
      return;
    }

    if (reqUrl.searchParams.get("format") === "base64") {
      const items = selectDemoExports(reqUrl);
      if (items === null) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Not Found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      const raw = items.map((item) => item.uri).join("\n");
      res.end(Buffer.from(raw, "utf8").toString("base64"));
      return;
    }

    if (reqUrl.searchParams.get("raw") === "1" || reqUrl.searchParams.get("format") === "vless") {
      const items = selectDemoExports(reqUrl, reqUrl.searchParams.get("format") === "vless");
      if (items === null) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("Not Found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(items.map((item) => item.uri).join("\n"));
      return;
    }

    if (reqUrl.searchParams.get("format") === "node") {
      const rawPreset = reqUrl.searchParams.get("preset") || (reqUrl.pathname.startsWith("/lookup/") ? "lookup" : "default");
      const presetId = PRESETS.some((p) => p.id === rawPreset) ? rawPreset : "default";
      const seatParams = reqUrl.searchParams.getAll("seat");
      const groupParams = reqUrl.searchParams.getAll("group");
      const hasSeat = seatParams.length > 0;
      const hasGroup = groupParams.length > 0;
      const validParams =
        (hasSeat && !hasGroup && seatParams.length === 1 && seatParams[0] !== "") ||
        (!hasSeat && hasGroup && groupParams.length === 1 && groupParams[0] !== "");
      const exp =
        presetId === "default" && validParams
          ? hasSeat
            ? DEMO_NODE_EXPORTS.find((it) => it.id === seatParams[0]) || null
            : DEMO_NODE_EXPORTS.find((it) => it.group === groupParams[0]) || null
          : null;
      if (!exp) {
        res.writeHead(404, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        });
        res.end("Not Found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify({ id: exp.id, group: exp.group, protocol: exp.protocol, uri: exp.uri }));
      return;
    }

    if (reqUrl.searchParams.get("format") === "telemetry") {
      const rawPreset = reqUrl.searchParams.get("preset") || "default";
      const presetId = PRESETS.some((p) => p.id === rawPreset) ? rawPreset : "default";
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify(buildDemoTelemetry(presetId, Date.now())));
      return;
    }

    const rawPreset = reqUrl.searchParams.get("preset") || (reqUrl.pathname.startsWith("/lookup/") ? "lookup" : "default");
    const presetId = PRESETS.some((p) => p.id === rawPreset) ? rawPreset : "default";
    const clean = reqUrl.searchParams.get("clean") === "1";

    try {
      const src = fs.readFileSync(templatePath, "utf8");
      const origin = `${reqUrl.protocol}//${reqUrl.host}`;
      const html = renderLookupTemplate(src, buildPresetData(presetId, origin));
      const overlay = buildDevOverlay(presetId, clean);
      const injected = html.includes("</body>")
        ? html.replace("</body>", `${overlay}\n</body>`)
        : `${html}\n${overlay}`;

      res.writeHead(200, PORTAL_HTML_HEADERS);
      res.end(injected);
    } catch (err) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`渲染 lookup.html 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  const close = () => {
    reloader.close();
    try {
      server.close();
    } catch {
      // already closed
    }
  };

  return new Promise((resolve, reject) => {
    server.once("error", (err) => {
      reloader.close();
      reject(err);
    });
    server.listen(port, host, () => {
      const urls = getLanUrls(port);
      if (!quiet) {
        console.log("");
        console.log("============================================================");
        console.log("  Raydeck 订阅面板本地开发预览已就绪（实时监听热刷新）");
        console.log("------------------------------------------------------------");
        console.log("  预览地址:");
        for (const u of urls) {
          console.log(`    • ${u}`);
        }
        console.log("------------------------------------------------------------");
        console.log(`  监听模板: ${path.relative(repoRoot, templatePath)}`);
        console.log("  场景预设: ?preset=default | warning | empty | lookup");
        console.log("  纯净模式: ?clean=1（隐藏右下角开发切换条）");
        console.log("============================================================");
        console.log("");
      }
      resolve({ server, host, port, urls, close });
    });
  });
}

function startServer() {
  startSubDevServer({ host: HOST, port: PORT, quiet: false })
    .then(({ server, close }) => {
      const shutdown = () => {
        close();
        server.close(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      console.error("[sub-dev] 启动失败:", err);
      process.exit(1);
    });
}

export function createDevDemoSubPlugin({
  apiTarget,
  publicTarget,
  placeholderOrigin,
}) {
  return {
    name: "raydeck-dev-demo-sub-bridge",
    configureServer(server) {
      const reloader = createTemplateReloader(false);

      server.httpServer?.once("close", () => {
        reloader.close();
      });

      const readReqBody = (req, limitBytes) =>
        new Promise((resolve, reject) => {
          const chunks = [];
          let total = 0;
          let exceeded = false;
          req.on("data", (chunk) => {
            if (exceeded) return;
            total += chunk.length;
            if (total > limitBytes) {
              exceeded = true;
              reject(Object.assign(new Error("payload too large"), { statusCode: 413 }));
              return;
            }
            chunks.push(chunk);
          });
          req.on("end", () => {
            if (!exceeded) resolve(Buffer.concat(chunks));
          });
          req.on("error", reject);
        });

      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url || "/";
        const host = req.headers.host || "127.0.0.1:5173";
        let reqUrl;
        try {
          reqUrl = new URL(rawUrl, `http://${host}`);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Bad Request");
          return;
        }

        if (reqUrl.pathname === "/__sub_dev_events") {
          reloader.handleSSE(req, res);
          return;
        }

        if (req.method === "POST" && reqUrl.pathname === "/__sub_dev_reload") {
          const remote = req.socket?.remoteAddress || "";
          const isLoopback =
            remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
          if (!isLoopback) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Forbidden");
            return;
          }
          reloader.broadcastReload();
          res.writeHead(204);
          res.end();
          return;
        }

        const isSystemGet =
          req.method === "GET" && reqUrl.pathname === "/api/admin/system";
        const isLinksPost =
          req.method === "POST" &&
          /^\/api\/admin\/members\/[^/]+\/links$/.test(reqUrl.pathname);

        if (placeholderOrigin && (isSystemGet || isLinksPost)) {
          try {
            const headers = new Headers();
            const hopByHop = new Set([
              "host",
              "connection",
              "content-length",
              "transfer-encoding",
              "accept-encoding",
              "keep-alive",
              "upgrade",
            ]);
            for (const [key, val] of Object.entries(req.headers)) {
              const lower = key.toLowerCase();
              if (hopByHop.has(lower) || val === undefined) continue;
              if (lower === "origin") {
                headers.set("origin", apiTarget);
              } else if (Array.isArray(val)) {
                headers.set(key, val.join(", "));
              } else {
                headers.set(key, val);
              }
            }
            const body =
              req.method === "POST"
                ? await readReqBody(req, MAX_DEV_PROXY_BODY_BYTES)
                : undefined;
            const upstream = await fetch(`${apiTarget}${rawUrl}`, {
              method: req.method,
              headers,
              body: body && body.length > 0 ? body : undefined,
            });
            const localOrigin = `http://${host}`;
            const text = (await upstream.text()).replaceAll(
              placeholderOrigin,
              localOrigin,
            );
            const outHeaders = {};
            upstream.headers.forEach((value, key) => {
              const lower = key.toLowerCase();
              if (
                lower === "content-length" ||
                lower === "content-encoding" ||
                lower === "transfer-encoding"
              ) {
                return;
              }
              outHeaders[key] = value;
            });
            res.writeHead(upstream.status, outHeaders);
            res.end(text);
            return;
          } catch (err) {
            if (err && typeof err === "object" && err.statusCode === 413) {
              res.writeHead(413, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Payload Too Large");
              return;
            }
            res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Bad Gateway");
            return;
          }
        }

        const portalMatch = /^\/(sub|lookup)\/([A-Za-z0-9_-]+)$/.exec(reqUrl.pathname);
        const accept = String(req.headers.accept || "").toLowerCase();
        const ua = String(req.headers["user-agent"] || "");
        const isProxyClient = /clash|mihomo|stash|flclash|meta|v2ray|shadowrocket|sing-box|surge|quantumult|nekobox|hiddify|loon|karing|curl|wget/i.test(ua);
        const isHtmlBrowser =
          req.method === "GET" &&
          portalMatch &&
          accept.includes("text/html") &&
          !isProxyClient &&
          reqUrl.searchParams.get("raw") !== "1" &&
          !reqUrl.searchParams.get("format");

        if (isHtmlBrowser) {
          const portalKind = portalMatch[1];
          const token = portalMatch[2];
          try {
            const teleRes = await fetch(
              `${publicTarget}/${portalKind}/${encodeURIComponent(token)}?format=telemetry`,
              { headers: { Accept: "application/json" } },
            );
            if (!teleRes.ok) {
              res.writeHead(teleRes.status, {
                "Content-Type": teleRes.headers.get("content-type") || "text/plain; charset=utf-8",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              });
              res.end(await teleRes.text());
              return;
            }
            const telemetry = await teleRes.json();
            if (!telemetry || !Array.isArray(telemetry.statements)) {
              res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("Invalid telemetry payload");
              return;
            }
            const statements = toTemplateStatements(telemetry.statements);
            const localOrigin = `http://${host}`;
            const isUnified = portalKind === "sub";
            const subUrl = isUnified ? `${localOrigin}/sub/${token}` : "";
            const src = fs.readFileSync(templatePath, "utf8");
            const html = renderLookupTemplate(src, {
              Statements: statements,
              Unified: isUnified,
              SubscriptionURL: subUrl,
              MihomoURL: isUnified ? `${localOrigin}/mihomo/${token}` : "",
              RawURL: isUnified ? `${subUrl}?raw=1` : "",
              Base64URL: isUnified ? `${subUrl}?format=base64` : "",
              VlessURL: isUnified ? `${subUrl}?format=vless` : "",
              TelemetryURL: `?format=telemetry`,
              TelemetryJSON: JSON.stringify(telemetry),
              NodeCount: statements.length,
              GeneratedAt: Number(telemetry.generatedAt || Date.now()),
            });
            const liveReload = buildDevOverlay("default", true);
            const injected = html.includes("</body>")
              ? html.replace("</body>", `${liveReload}\n</body>`)
              : `${html}\n${liveReload}`;
            res.writeHead(200, PORTAL_HTML_HEADERS);
            res.end(injected);
            return;
          } catch {
            res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Bad Gateway");
            return;
          }
        }

        next();
      });
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer();
}
