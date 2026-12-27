#!/usr/bin/env node
/**
 * Local frontend development launcher for Raydeck.
 *
 * Starts an isolated local controller (local/fe-demo/), a lightweight loopback
 * mock monitor server, seeds rich demo fixtures on first run (or --reset), and
 * launches Vite dev server bound to 0.0.0.0 for LAN observation + HMR.
 */

import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const frontendDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(frontendDir, "..");
const demoRoot = path.join(repoRoot, "local", "fe-demo");
const demoLocal = path.join(demoRoot, "local");
const demoDbPath = path.join(demoLocal, "controller.db");
const demoTokenPath = path.join(demoLocal, "admin.token");
const demoPkiDir = path.join(demoLocal, "pki");
const controllerBin = path.join(repoRoot, "bin", "raydeck-controller");

const FE_HOST = process.env.RAYDECK_FE_HOST || "0.0.0.0";
const FE_PORT = Number(process.env.RAYDECK_FE_PORT || 5173);
const API_ORIGIN = process.env.RAYDECK_API_TARGET || "http://127.0.0.1:18080";
const PUBLIC_ORIGIN = process.env.RAYDECK_PUBLIC_TARGET || "http://127.0.0.1:18081";
const MONITOR_PORT = Number(process.env.RAYDECK_DEMO_MONITOR_PORT || 18082);
const MONITOR_ORIGIN = `http://127.0.0.1:${MONITOR_PORT}`;

const DEMO_USER = "demo";
const DEMO_PASS = "raydeck-demo-2026";
const DEMO_PLACEHOLDER_ORIGIN =
  process.env.RAYDECK_DEFAULT_PUBLIC_ORIGIN || "https://sub.demo.invalid";
const HEARTBEAT_MS = 15_000;
const RESET = process.argv.includes("--reset");
const GiB = 1024 ** 3;
const DAY = 86_400_000;

function log(msg) {
  process.stdout.write(`[fe-demo] ${msg}\n`);
}

function totp(base32Key, offset = 0) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...base32Key.toUpperCase().replace(/[^A-Z2-7]/g, "")]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const bytes = bits.match(/.{8}/g).map((b) => parseInt(b, 2));
  const secret = Buffer.from(bytes);
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const hash = crypto.createHmac("sha1", secret).update(step).digest();
  const code = (hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, "0");
}

function newestMtimeMs(dir) {
  let max = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      max = Math.max(max, newestMtimeMs(full));
    } else if (/\.(go|html|sql|yaml|yml)$/.test(entry.name)) {
      max = Math.max(max, fs.statSync(full).mtimeMs);
    }
  }
  return max;
}

function controllerBinaryStale() {
  if (!fs.existsSync(controllerBin)) return true;
  const binMtime = fs.statSync(controllerBin).mtimeMs;
  const srcMtime = Math.max(
    newestMtimeMs(path.join(repoRoot, "cmd", "controller")),
    newestMtimeMs(path.join(repoRoot, "internal")),
    newestMtimeMs(path.join(repoRoot, "migrations")),
  );
  return srcMtime > binMtime;
}

function ensureArtifacts() {
  fs.mkdirSync(demoLocal, { recursive: true });
  if (controllerBinaryStale()) {
    log("bin/raydeck-controller 缺失或落后于源码，正在编译主控二进制…");
    execFileSync("go", ["build", "-o", controllerBin, "./cmd/controller"], {
      cwd: repoRoot,
      env: { ...process.env, CGO_ENABLED: "0" },
      stdio: "inherit",
    });
  }
  if (!fs.existsSync(path.join(demoPkiDir, "ready"))) {
    log("正在生成隔离演示 PKI 证书 (local/fe-demo/local/pki)…");
    execFileSync("sh", [path.join(repoRoot, "tests", "certs.sh"), demoPkiDir], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  }
  if (RESET) {
    log("检测到 --reset，重建演示数据库…");
    for (const suffix of ["", "-wal", "-shm"]) {
      const f = demoDbPath + suffix;
      if (fs.existsSync(f)) fs.rmSync(f);
    }
  }
}

function startMockMonitor() {
  const startedAt = Date.now();
  const baseNodes = [
    {
      id: 1,
      name: "hk-edge-01",
      online: true,
      cpuBase: 24,
      memUsed: Math.round(0.92 * GiB),
      memTotal: 2 * GiB,
      diskUsed: Math.round(9.4 * GiB),
      diskTotal: 40 * GiB,
      netRxBase: 6_450_000,
      netTxBase: 1_520_000,
      monthRx: Math.round(312.4 * GiB),
      monthTx: Math.round(326.8 * GiB),
      totalRx: Math.round(1420 * GiB),
      totalTx: Math.round(1495 * GiB),
      pings: [
        { id: 1, name: "电信", base: 24, loss: 0 },
        { id: 2, name: "联通", base: 28, loss: 0 },
        { id: 3, name: "移动", base: 19, loss: 0 },
        { id: 7, name: "电信v6", base: 31, loss: 0 },
        { id: 6, name: "联通v6", base: 36, loss: 1.5 },
        { id: 5, name: "移动v6", base: 23, loss: 0 },
      ],
    },
    {
      id: 2,
      name: "jp-edge-02",
      online: true,
      cpuBase: 38,
      memUsed: Math.round(1.38 * GiB),
      memTotal: 4 * GiB,
      diskUsed: Math.round(14.1 * GiB),
      diskTotal: 60 * GiB,
      netRxBase: 4_120_000,
      netTxBase: 860_000,
      monthRx: Math.round(486.2 * GiB),
      monthTx: Math.round(502.5 * GiB),
      totalRx: Math.round(2180 * GiB),
      totalTx: Math.round(2290 * GiB),
      // Only IPv6 probes to exercise pure-v6 3-row card alignment
      pings: [
        { id: 7, name: "电信v6", base: 74, loss: 0 },
        { id: 6, name: "联通v6", base: 62, loss: 0 },
        { id: 5, name: "移动v6", base: 88, loss: 2.0 },
      ],
    },
    {
      id: 3,
      name: "sg-dual-01",
      online: true,
      cpuBase: 17,
      memUsed: Math.round(0.76 * GiB),
      memTotal: 2 * GiB,
      diskUsed: Math.round(8.2 * GiB),
      diskTotal: 40 * GiB,
      netRxBase: 2_890_000,
      netTxBase: 745_000,
      monthRx: Math.round(164.0 * GiB),
      monthTx: Math.round(171.3 * GiB),
      totalRx: Math.round(845 * GiB),
      totalTx: Math.round(880 * GiB),
      pings: [
        { id: 1, name: "电信", base: 58, loss: 0 },
        { id: 2, name: "联通", base: 71, loss: 0 },
        { id: 3, name: "移动", base: 52, loss: 0 },
      ],
    },
    {
      id: 4,
      name: "us-exit-01",
      online: false,
      cpuBase: 0,
      memUsed: 0,
      memTotal: 2 * GiB,
      diskUsed: Math.round(6.8 * GiB),
      diskTotal: 40 * GiB,
      monthRx: Math.round(92.1 * GiB),
      monthTx: Math.round(94.6 * GiB),
      totalRx: Math.round(610 * GiB),
      totalTx: Math.round(625 * GiB),
      pings: [],
    },
    {
      id: 5,
      name: "us-att-exit",
      online: true,
      cpuBase: 12,
      memUsed: Math.round(0.54 * GiB),
      memTotal: 2 * GiB,
      diskUsed: Math.round(7.1 * GiB),
      diskTotal: 40 * GiB,
      netRxBase: 1_280_000,
      netTxBase: 6_750_000,
      monthRx: Math.round(218.5 * GiB),
      monthTx: Math.round(224.0 * GiB),
      totalRx: Math.round(980 * GiB),
      totalTx: Math.round(1012 * GiB),
      pings: [
        { id: 4, name: "hk-edge-01", base: 146, loss: 0 },
        { id: 8, name: "sg-dual-01", base: 184, loss: 0 },
      ],
    },
  ];

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${MONITOR_PORT}`);
    if (reqUrl.pathname === "/api/nodes") {
      const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
      const nowSec = Math.floor(Date.now() / 1000);
      const nodes = baseNodes.map((n, idx) => {
        const wave = Math.sin(elapsedSec / 6 + idx * 1.4) * 6;
        const deltaBytes = n.online ? elapsedSec * (120_000 + idx * 45_000) : 0;
        return {
          id: n.id,
          name: n.name,
          online: n.online,
          last_seen: n.online ? nowSec - 2 : nowSec - 1800,
          month_rx: n.monthRx + deltaBytes,
          month_tx: n.monthTx + Math.round(deltaBytes * 1.03),
          total_rx: n.totalRx + deltaBytes,
          total_tx: n.totalTx + Math.round(deltaBytes * 1.03),
          metrics: n.online
            ? {
                cpu: Number(Math.max(3, Math.min(95, n.cpuBase + wave)).toFixed(1)),
                mem_used: n.memUsed + Math.round(wave * 8 * 1024 * 1024),
                mem_total: n.memTotal,
                disk_used: n.diskUsed,
                disk_total: n.diskTotal,
                net_rx: Math.max(
                  1024,
                  Math.round((n.netRxBase || 48_000) * (1 + Math.sin(elapsedSec / 5 + idx) * 0.24)),
                ),
                net_tx: Math.max(
                  1024,
                  Math.round((n.netTxBase || 46_000) * (1 + Math.cos(elapsedSec / 6 + idx * 1.3) * 0.22)),
                ),
              }
            : null,
        };
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ nodes }));
      return;
    }
    const metricMatch = reqUrl.pathname.match(/^\/api\/nodes\/(\d+)\/metrics$/);
    if (metricMatch) {
      const id = Number(metricMatch[1]);
      const node = baseNodes.find((n) => n.id === id);
      if (!node) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
      const nowSec = Math.floor(Date.now() / 1000);
      const probes = {};
      const loss = {};
      const ping = [];
      for (const p of node.pings || []) {
        probes[String(p.id)] = p.name;
        if (p.loss > 0) loss[String(p.id)] = p.loss;
        // Exercise partial history (left empty dark cells -> right lit cells) on jp-edge-02 (6 pts) & sg-dual-01 (8 pts)
        const count = node.id === 2 ? 6 : node.id === 3 ? 8 : 10;
        for (let k = count - 1; k >= 0; k--) {
          const ts = nowSec - (k + 1) * 60;
          const jitter = Math.sin((elapsedSec - k * 60) / 14 + p.id * 1.7 + k * 0.9) * 5.2;
          const isDrop = p.loss > 0 && k === 2;
          const val = isDrop
            ? -1
            : Math.max(5, Number((p.base + jitter + (k === 1 && node.id === 3 ? 42 : 0)).toFixed(1)));
          ping.push({ task_id: p.id, ts, latency: val });
        }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ metrics: [], ping, probes, loss, step: 60 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(MONITOR_PORT, "127.0.0.1", () => resolve(server));
  });
}

async function waitForController(controller, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (controller.exitCode !== null) {
      throw new Error(`主控提前退出 (code=${controller.exitCode})，请检查 18080/18081/18443 端口是否被占用`);
    }
    try {
      const res = await fetch(`${API_ORIGIN}/api/session/setup`, {
        headers: { "X-Raydeck": "console" },
      });
      if (res.ok) return res.json();
    } catch {
      // controller still booting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`主控未能在 ${timeoutMs}ms 内就绪 (${API_ORIGIN})`);
}

async function adminApi(token, apiPath, method = "GET", body) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "X-Raydeck": "console",
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${API_ORIGIN}/api/${apiPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`API ${method} /api/${apiPath} -> ${res.status}: ${text}`);
  }
  return res.status === 204 ? undefined : res.json();
}

async function readSetupToken() {
  const tokenPath = path.join(demoLocal, "setup.token");
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(tokenPath)) {
      const value = fs.readFileSync(tokenPath, "utf8").trim();
      if (value) return value;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return process.env.RAYDECK_SETUP_TOKEN || "raydeck";
}

async function setupDemoOwner(token) {
  const setupToken = await readSetupToken();
  const step1 = await fetch(`${API_ORIGIN}/api/session/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Raydeck": "console" },
    body: JSON.stringify({ token: setupToken }),
  });
  if (!step1.ok) {
    throw new Error(`初始化设置失败: ${step1.status} ${await step1.text()}`);
  }
  const setupCookie = (step1.headers.get("set-cookie") || "").split(";")[0];
  const { secret } = await step1.json();

  const step2 = await fetch(`${API_ORIGIN}/api/session/setup/bind`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Raydeck": "console",
      Cookie: setupCookie,
    },
    body: JSON.stringify({
      username: DEMO_USER,
      password: DEMO_PASS,
      code: totp(secret, 0),
    }),
  });
  if (!step2.ok) {
    throw new Error(`绑定演示账号失败: ${step2.status} ${await step2.text()}`);
  }
  // Disable TOTP so local frontend demo can sign in with username + password directly.
  await adminApi(token, "admin/owner/totp", "DELETE");
}

function buildDemoLiveOutbounds(now, phase = 0) {
  const jitter = (base, amp, k) =>
    Math.max(1, Math.round(base + Math.sin(phase + k * 1.3) * amp));
  const rate = (base, k) =>
    Math.max(1024, Math.round(base * (1 + Math.sin(phase * 0.8 + k * 1.7) * 0.24)));
  return {
    "hk-edge-01": [
      { tag: "exit-sg-ai", protocol: "shadowsocks", address: "sg-exit.demo.invalid", port: 28443, reachable: true, latencyMs: jitter(34, 3, 1), loss: 0, samples: 20, txBps: rate(428_000, 1), rxBps: rate(1_850_000, 2), checkedAt: now - 12_000 },
      { tag: "exit-us-att", protocol: "shadowsocks", address: "us-att.demo.invalid", port: 38443, reachable: true, latencyMs: jitter(148, 6, 2), loss: 0.5, samples: 20, txBps: rate(615_000, 3), rxBps: rate(3_420_000, 4), checkedAt: now - 12_000 },
      { tag: "exit-us-sj", protocol: "socks", address: "us-sj.demo.invalid", port: 10808, reachable: false, latencyMs: -1, loss: 100, samples: 20, txBps: 0, rxBps: 0, error: "dial tcp: i/o timeout", checkedAt: now - 12_000 },
      { tag: "exit-us-stream", protocol: "vless", address: "us-stream.demo.invalid", port: 443, reachable: true, latencyMs: jitter(162, 5, 3), loss: 0, samples: 20, txBps: rate(210_000, 5), rxBps: rate(940_000, 6), checkedAt: now - 12_000 },
    ],
    "jp-edge-02": [
      { tag: "exit-sg-ai", protocol: "shadowsocks", address: "sg-exit.demo.invalid", port: 28443, reachable: true, latencyMs: jitter(68, 4, 4), loss: 0, samples: 20, txBps: 0, rxBps: 0, checkedAt: now - 9_000 },
      { tag: "exit-us-att", protocol: "shadowsocks", address: "us-att.demo.invalid", port: 38443, reachable: true, latencyMs: jitter(104, 5, 5), loss: 0, samples: 20, txBps: rate(520_000, 9), rxBps: rate(2_640_000, 10), checkedAt: now - 9_000 },
      { tag: "exit-us-stream", protocol: "vless", address: "us-stream.demo.invalid", port: 443, reachable: true, latencyMs: jitter(118, 6, 6), loss: 1.5, samples: 20, txBps: rate(88_000, 11), rxBps: rate(410_000, 12), checkedAt: now - 9_000 },
    ],
    "sg-dual-01": [
      { tag: "exit-us-att", protocol: "shadowsocks", address: "us-att.demo.invalid", port: 38443, reachable: true, latencyMs: jitter(186, 6, 7), loss: 0, samples: 20, txBps: rate(142_000, 13), rxBps: rate(690_000, 14), checkedAt: now - 7_000 },
    ],
  };
}

function refreshNodeHeartbeats() {
  if (!fs.existsSync(demoDbPath)) return;
  const db = new DatabaseSync(demoDbPath);
  try {
    const now = Date.now();
    db.prepare(
      "UPDATE nodes SET last_seen = ? WHERE id IN ('hk-edge-01', 'jp-edge-02', 'sg-dual-01', 'us-att-exit')",
    ).run(now);
    const live = buildDemoLiveOutbounds(now, now / 12_000);
    const stmt = db.prepare(
      "UPDATE node_routing_status SET reported_at = ?, payload_json = ? WHERE node_id = ?",
    );
    for (const [nodeId, outbounds] of Object.entries(live)) {
      stmt.run(now, JSON.stringify({ reportedAt: now, outbounds, rules: [] }), nodeId);
    }
  } finally {
    db.close();
  }
}

function monthStartUtc8(monthsAgo) {
  // Align to 1st 00:00:00 UTC+8
  const nowUtc8 = new Date(Date.now() + 8 * 3600_000);
  const y = nowUtc8.getUTCFullYear();
  const m = nowUtc8.getUTCMonth() - monthsAgo;
  return Date.UTC(y, m, 1, 0, 0, 0, 0) - 8 * 3600_000;
}

async function seedDemoData(token) {
  log("首次启动，正在注入本地前端演示数据…");
  await setupDemoOwner(token);

  const now = Date.now();
  const db = new DatabaseSync(demoDbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON;");

    // 1. Nodes (5 nodes covering edge / dual / online exit / offline exit + managed capabilities)
    const demoNodes = [
      { id: "hk-edge-01", region: "中国香港", role: "edge", lastSeen: now, ready: 1, online: true, agentVersion: "v0.4.0", telemetry: true, autoUpdate: true },
      { id: "jp-edge-02", region: "日本东京", role: "edge", lastSeen: now, ready: 1, online: true, agentVersion: "v0.3.0", telemetry: true, autoUpdate: true },
      { id: "sg-dual-01", region: "新加坡", role: "both", lastSeen: now, ready: 1, online: true, agentVersion: "", telemetry: false, autoUpdate: false },
      { id: "us-att-exit", region: "美国洛杉矶", role: "exit", lastSeen: now, ready: 1, online: true, agentVersion: "v0.4.0", telemetry: true, autoUpdate: true },
      { id: "us-exit-01", region: "美国圣何塞", role: "exit", lastSeen: now - 35 * 60_000, ready: 0, online: false, agentVersion: "v0.3.0", telemetry: true, autoUpdate: true },
    ];
    for (const n of demoNodes) {
      db.prepare("INSERT INTO nodes(id, major, minor, last_seen, agent_version) VALUES (?, 1, 4, ?, ?)").run(
        n.id,
        n.lastSeen,
        n.agentVersion,
      );
      db.prepare("INSERT INTO node_meta(node_id, region, role) VALUES (?, ?, ?)").run(
        n.id,
        n.region,
        n.role,
      );
      db.prepare("INSERT INTO managed_nodes(node_id, ready) VALUES (?, ?)").run(n.id, n.ready);
      db.prepare("INSERT INTO publishers(node) VALUES (?)").run(n.id);
      db.prepare("INSERT INTO inbound_publishers(node) VALUES (?)").run(n.id);
      db.prepare("INSERT INTO inbound_v2_publishers(node) VALUES (?)").run(n.id);
      db.prepare("INSERT INTO unlimited_publishers(node) VALUES (?)").run(n.id);
      db.prepare("INSERT INTO routing_publishers(node) VALUES (?)").run(n.id);
      db.prepare("INSERT INTO core_publishers(node) VALUES (?)").run(n.id);
      if (n.telemetry) db.prepare("INSERT INTO telemetry_publishers(node) VALUES (?)").run(n.id);
      if (n.autoUpdate) db.prepare("INSERT INTO agent_update_publishers(node) VALUES (?)").run(n.id);
      db.prepare("INSERT INTO node_core_status(node_id, reported_at, payload_json) VALUES (?, ?, ?)").run(
        n.id,
        n.lastSeen,
        JSON.stringify({
          xrayVersion: "25.3.6",
          serviceState: n.online ? "active" : "inactive",
          geodataUpdatedAt: now - 3 * DAY,
          configValid: true,
        }),
      );
    }
  } finally {
    db.close();
  }

  // 2. Routes via real admin API
  const routeDefs = [
    {
      groupId: "HK",
      nodeId: "hk-edge-01",
      inboundTag: "hk-vless-443",
      endpoint: {
        host: "hk1.demo.invalid",
        port: 443,
        sni: "www.microsoft.com",
        publicKey: "m4k3D3m0Publ1cK3yHK000000000000000000000001",
        shortId: "a1b2c3d4e5f60708",
        transport: "tcp",
        clientFlow: "xtls-rprx-vision",
        xPath: "",
        xHost: "",
        xMode: "",
      },
    },
    {
      groupId: "HK",
      nodeId: "hk-edge-01",
      inboundTag: "hk-xhttp-8443",
      endpoint: {
        host: "hk2.demo.invalid",
        port: 8443,
        sni: "cdn.jsdelivr.net",
        publicKey: "m4k3D3m0Publ1cK3yHK000000000000000000000002",
        shortId: "1122334455667788",
        transport: "xhttp",
        clientFlow: "none",
        xPath: "/raydeck-demo",
        xHost: "hk2.demo.invalid",
        xMode: "auto",
      },
    },
    {
      groupId: "JP",
      nodeId: "jp-edge-02",
      inboundTag: "jp-vless-443",
      endpoint: {
        host: "jp1.demo.invalid",
        port: 443,
        sni: "www.apple.com",
        publicKey: "m4k3D3m0Publ1cK3yJP000000000000000000000001",
        shortId: "2233445566778899",
        transport: "tcp",
        clientFlow: "xtls-rprx-vision",
        xPath: "",
        xHost: "",
        xMode: "",
      },
    },
    {
      groupId: "SG",
      nodeId: "sg-dual-01",
      inboundTag: "sg-vless-443",
      endpoint: {
        host: "sg1.demo.invalid",
        port: 443,
        sni: "www.cloudflare.com",
        publicKey: "m4k3D3m0Publ1cK3ySG000000000000000000000001",
        shortId: "33445566778899aa",
        transport: "tcp",
        clientFlow: "xtls-rprx-vision",
        xPath: "",
        xHost: "",
        xMode: "",
      },
    },
  ];

  const routeMap = new Map();
  for (const r of routeDefs) {
    const { id } = await adminApi(token, "admin/routes", "POST", {
      groupId: r.groupId,
      nodeId: r.nodeId,
      inboundTag: r.inboundTag,
    });
    routeMap.set(r.inboundTag, { id, ...r });
  }

  // Insert applied endpoints directly so demo routes immediately show full config & previews
  const dbEp = new DatabaseSync(demoDbPath);
  try {
    for (const r of routeMap.values()) {
      const e = r.endpoint;
      dbEp
        .prepare(
          `INSERT INTO endpoints(route, host, port, sni, public_key, short_id, transport, client_flow, x_path, x_host, x_mode)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(r.id, e.host, e.port, e.sni, e.publicKey, e.shortId, e.transport, e.clientFlow, e.xPath, e.xHost, e.xMode);
    }
  } finally {
    dbEp.close();
  }

  // 3. Members & Seats via real admin API
  const memberDefs = [
    { key: "lin", nickname: "林晓", note: "主节点高频用户 · 双线" },
    { key: "chen", nickname: "陈默", note: "即将到期 & 低余量示例" },
    { key: "zhou", nickname: "周远", note: "手动暂停状态示例" },
    { key: "su", nickname: "苏禾", note: "大流量包 · 工作室" },
    { key: "lu", nickname: "陆野", note: "已到期车位示例" },
  ];
  const memberIds = {};
  for (const m of memberDefs) {
    const { id } = await adminApi(token, "admin/members", "POST", {
      nickname: m.nickname,
      note: m.note,
    });
    memberIds[m.key] = id;
  }

  const seatPlans = [
    {
      member: "lin",
      groupId: "HK",
      routeTag: "hk-vless-443",
      backupTag: "hk-xhttp-8443",
      quotaGiB: 200,
      ipLimit: 4,
      expiresDays: 26,
      usedUpGiB: 31.4,
      usedDownGiB: 104.8,
      paused: false,
      expired: false,
    },
    {
      member: "lin",
      groupId: "SG",
      routeTag: "sg-vless-443",
      backupTag: null,
      quotaGiB: 100,
      ipLimit: 3,
      expiresDays: 42,
      usedUpGiB: 9.2,
      usedDownGiB: 28.6,
      paused: false,
      expired: false,
    },
    {
      member: "chen",
      groupId: "JP",
      routeTag: "jp-vless-443",
      backupTag: null,
      quotaGiB: 150,
      ipLimit: 3,
      expiresDays: 4,
      usedUpGiB: 24.5,
      usedDownGiB: 115.2,
      paused: false,
      expired: false,
    },
    {
      member: "zhou",
      groupId: "HK",
      routeTag: "hk-xhttp-8443",
      backupTag: "hk-vless-443",
      quotaGiB: 120,
      ipLimit: 2,
      expiresDays: 19,
      usedUpGiB: 11.8,
      usedDownGiB: 41.3,
      paused: true,
      expired: false,
    },
    {
      member: "zhou",
      groupId: "SG",
      routeTag: "sg-vless-443",
      backupTag: null,
      quotaGiB: 80,
      ipLimit: 2,
      expiresDays: 35,
      usedUpGiB: 6.4,
      usedDownGiB: 22.1,
      paused: false,
      expired: false,
    },
    {
      member: "su",
      groupId: "JP",
      routeTag: "jp-vless-443",
      backupTag: null,
      quotaGiB: 500,
      ipLimit: 6,
      expiresDays: 88,
      usedUpGiB: 54.0,
      usedDownGiB: 186.5,
      paused: false,
      expired: false,
    },
    {
      member: "lu",
      groupId: "HK",
      routeTag: "hk-vless-443",
      backupTag: null,
      quotaGiB: 100,
      ipLimit: 2,
      expiresDays: 10,
      usedUpGiB: 14.0,
      usedDownGiB: 58.2,
      paused: false,
      expired: true,
    },
  ];

  const createdSeats = [];
  for (const sp of seatPlans) {
    const { id: seatId } = await adminApi(token, "admin/seats", "POST", {
      memberId: memberIds[sp.member],
      groupId: sp.groupId,
      quotaBytes: sp.quotaGiB * GiB,
      ipLimit: sp.ipLimit,
      expiresAt: now + sp.expiresDays * DAY,
    });
    const route = routeMap.get(sp.routeTag);
    const backup = sp.backupTag ? routeMap.get(sp.backupTag) : null;
    const { id: proposalId } = await adminApi(
      token,
      `admin/seats/${seatId}/assignments`,
      "POST",
      {
        routeId: route.id,
        backupRouteId: backup ? backup.id : null,
        exitPolicy: "direct",
      },
    );
    // Simulate managed-node policy ACK (promote pending_assignments -> assignments & mark applied)
    const dbAck = new DatabaseSync(demoDbPath);
    try {
      dbAck.exec("BEGIN");
      dbAck
        .prepare(
          `INSERT INTO assignments(id, seat_id, group_id, route_id, backup_route_id, exit_policy, started_at)
           SELECT id, seat_id, group_id, route_id, backup_route_id, exit_policy, ? FROM pending_assignments WHERE id = ?`,
        )
        .run(monthStartUtc8(5), proposalId);
      dbAck.prepare("DELETE FROM pending_assignments WHERE id = ?").run(proposalId);
      dbAck
        .prepare("UPDATE policies SET state = 'applied', last_sent = ? WHERE assignment = ?")
        .run(now, proposalId);
      dbAck.exec("COMMIT");
    } catch (e) {
      dbAck.exec("ROLLBACK");
      throw e;
    } finally {
      dbAck.close();
    }
    if (sp.paused) {
      await adminApi(token, `admin/seats/${seatId}/pause`, "PUT", { paused: true });
    }
    createdSeats.push({ seatId, assignmentId: proposalId, routeId: route.id, ...sp });
  }

  // 4. Managed exits, external outbound & routing rules via real admin API
  await adminApi(token, "admin/exits", "POST", {
    nodeId: "sg-dual-01",
    name: "新加坡 AI 专用落地",
    tag: "exit-sg-ai",
    protocol: "ss2022",
    listenPort: 28443,
    address: "sg-exit.demo.invalid",
    credential: "demo-ss2022-key-placeholder-00000000000000=",
    ipStrategy: "ipv4_first",
    allowOnlyDeployedEdges: true,
    enabled: true,
  });

  await adminApi(token, "admin/exits", "POST", {
    nodeId: "us-att-exit",
    name: "美国 AT&T 家宽落地",
    tag: "exit-us-att",
    protocol: "ss2022",
    listenPort: 38443,
    address: "us-att.demo.invalid",
    credential: "demo-ss2022-att-placeholder-000000000000=",
    ipStrategy: "ipv6_first",
    allowOnlyDeployedEdges: true,
    enabled: true,
  });

  await adminApi(token, "admin/exits", "POST", {
    nodeId: "us-exit-01",
    name: "美西圣何塞备用落地",
    tag: "exit-us-sj",
    protocol: "socks",
    listenPort: 10808,
    address: "us-sj.demo.invalid",
    credential: "exit:demo-pass-2026",
    ipStrategy: "auto",
    allowOnlyDeployedEdges: true,
    enabled: true,
  });

  // Attach managed exits to front edge nodes for rich topology demonstration
  const seededOutbounds = await adminApi(token, "admin/outbounds");
  const attachExit = async (tag, targetNodes) => {
    const ob = seededOutbounds.find((o) => o.tag === tag);
    if (!ob) return;
    const dbOb = new DatabaseSync(demoDbPath);
    try {
      for (const nid of targetNodes) {
        dbOb
          .prepare("INSERT OR IGNORE INTO outbound_nodes(outbound_id, node_id) VALUES (?, ?)")
          .run(ob.id, nid);
      }
    } finally {
      dbOb.close();
    }
  };
  await attachExit("exit-us-att", ["hk-edge-01", "jp-edge-02", "sg-dual-01"]);
  await attachExit("exit-us-sj", ["hk-edge-01"]);

  await adminApi(token, "admin/outbounds", "POST", {
    tag: "exit-us-stream",
    name: "美西流媒体外部出口",
    protocol: "vless",
    address: "us-stream.demo.invalid",
    port: 443,
    configJson: JSON.stringify({
      tag: "exit-us-stream",
      protocol: "vless",
      settings: {
        vnext: [
          {
            address: "us-stream.demo.invalid",
            port: 443,
            users: [{ id: "11111111-2222-3333-4444-555555555555", encryption: "none" }],
          },
        ],
      },
    }),
    remark: "外部住宅落地示例",
    nodeIds: ["hk-edge-01", "jp-edge-02"],
  });

  await adminApi(token, "admin/routing-rules", "POST", {
    name: "AI 服务分流",
    enabled: true,
    priority: 10,
    outboundTag: "exit-sg-ai",
    domains: ["geosite:openai", "geosite:anthropic", "geosite:google-gemini"],
    ips: [],
    ports: "443",
    network: "tcp,udp",
    protocols: [],
    inboundTags: [],
    remark: "全员 AI 域名走新加坡落地",
    nodeIds: ["hk-edge-01", "jp-edge-02"],
    memberIds: [],
    autoAttachOutbound: true,
  });

  await adminApi(token, "admin/routing-rules", "POST", {
    name: "美区家宽精准分流",
    enabled: true,
    priority: 15,
    outboundTag: "exit-us-att",
    domains: ["geosite:openai", "geosite:claude", "geosite:spotify"],
    ips: [],
    ports: "443",
    network: "tcp",
    protocols: [],
    inboundTags: [],
    remark: "美区业务走 AT&T 家宽落地",
    nodeIds: ["hk-edge-01", "jp-edge-02", "sg-dual-01"],
    memberIds: [],
    autoAttachOutbound: true,
  });

  await adminApi(token, "admin/routing-rules", "POST", {
    name: "流媒体解锁",
    enabled: true,
    priority: 20,
    outboundTag: "exit-us-stream",
    domains: ["geosite:netflix", "geosite:disney", "geosite:hulu"],
    ips: [],
    ports: "",
    network: "",
    protocols: [],
    inboundTags: [],
    remark: "指定车友走美西流媒体出口",
    nodeIds: ["hk-edge-01", "jp-edge-02"],
    memberIds: [memberIds.lin, memberIds.su],
    autoAttachOutbound: false,
  });

  await adminApi(token, "admin/routing-rules", "POST", {
    name: "屏蔽广告与 BT",
    enabled: true,
    priority: 90,
    outboundTag: "block",
    domains: ["geosite:category-ads-all"],
    ips: [],
    ports: "",
    network: "",
    protocols: ["bittorrent"],
    inboundTags: [],
    remark: "全局屏蔽广告与 BT 协议",
    nodeIds: ["hk-edge-01", "jp-edge-02", "sg-dual-01"],
    memberIds: [],
    autoAttachOutbound: false,
  });

  // 5. Initialize access links for several members
  for (const key of ["lin", "chen", "su"]) {
    await adminApi(token, `admin/members/${memberIds[key]}/links`, "POST", { reset: "" });
  }

  // 6. Populate usage periods (current + past 5 months for overview trend chart & history),
  //    applied policy states, and expired term sample.
  const dbUsage = new DatabaseSync(demoDbPath);
  try {
    dbUsage.exec("PRAGMA foreign_keys = OFF;");
    const curStart = monthStartUtc8(0);
    const curReset = monthStartUtc8(-1);

    for (const s of createdSeats) {
      const openedAt = monthStartUtc8(5);
      const expiresAt = s.expired ? now - 3 * DAY : now + s.expiresDays * DAY;

      // Replace term window so opened_at starts 5 months ago (avoids term_update trigger)
      dbUsage.prepare("DELETE FROM usage_periods WHERE seat_id = ?").run(s.seatId);
      dbUsage.prepare("DELETE FROM terms WHERE seat_id = ?").run(s.seatId);
      dbUsage
        .prepare("INSERT INTO terms(seat_id, opened_at, expires_at) VALUES (?, ?, ?)")
        .run(s.seatId, openedAt, expiresAt);
      const quotaBytes = s.quotaGiB * GiB;
      for (let ago = 5; ago >= 0; ago--) {
        const pStart = monthStartUtc8(ago);
        const pReset = monthStartUtc8(ago - 1);
        if (s.expired && ago === 0) {
          // Expired seat holds usage in current/final window before expiry
          dbUsage
            .prepare(
              `INSERT INTO usage_periods(seat_id, opened_at, starts_at, resets_at, quota_bytes, upload_bytes, download_bytes, carried)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
            )
            .run(
              s.seatId,
              openedAt,
              pStart,
              pReset,
              quotaBytes,
              Math.round(s.usedUpGiB * GiB),
              Math.round(s.usedDownGiB * GiB),
            );
          continue;
        }
        const factor = ago === 0 ? 1 : 0.45 + ((ago * 17 + s.quotaGiB) % 45) / 100;
        const up = Math.round((ago === 0 ? s.usedUpGiB : s.quotaGiB * 0.16 * factor) * GiB);
        const down = Math.round((ago === 0 ? s.usedDownGiB : s.quotaGiB * 0.52 * factor) * GiB);
        dbUsage
          .prepare(
            `INSERT INTO usage_periods(seat_id, opened_at, starts_at, resets_at, quota_bytes, upload_bytes, download_bytes, carried)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
          )
          .run(s.seatId, openedAt, pStart, pReset, quotaBytes, up, down);
      }

      // Mark policies applied + seed identities so subscription previews render VLESS links
      dbUsage
        .prepare("UPDATE policies SET state = 'applied', last_sent = ? WHERE seat_id = ?")
        .run(now, s.seatId);
      const policyRow = dbUsage
        .prepare("SELECT assignment FROM policies WHERE seat_id = ? AND revoked = 0 LIMIT 1")
        .get(s.seatId);
      if (policyRow) {
        dbUsage
          .prepare("INSERT OR IGNORE INTO identities(assignment, uuid, flow) VALUES (?, ?, ?)")
          .run(policyRow.assignment, crypto.randomUUID(), "xtls-rprx-vision");
        dbUsage
          .prepare(
            `INSERT OR REPLACE INTO usage_watermarks(assignment, period, seq, upload, download, sampled, review)
             VALUES (?, ?, 12, ?, ?, ?, 0)`,
          )
          .run(
            policyRow.assignment,
            curStart,
            Math.round(s.usedUpGiB * GiB),
            Math.round(s.usedDownGiB * GiB),
            now - 5 * 60_000,
          );
      }
    }

    // Mark lin's link as recently fetched
    dbUsage
      .prepare("UPDATE access_links SET fetched = ? WHERE member = ?")
      .run(now - 18 * 60_000, memberIds.lin);

    dbUsage.exec("PRAGMA foreign_keys = ON;");
  } finally {
    dbUsage.close();
  }

  // 7. Mark online nodes' routing status as applied with realistic outbound probes for topology
  const routingViews = await adminApi(token, "admin/routing/nodes");
  const mockLiveOutbounds = buildDemoLiveOutbounds(now, 0);
  const dbRoute = new DatabaseSync(demoDbPath);
  try {
    for (const view of routingViews) {
      if (view.nodeId === "us-exit-01") continue;
      const payload = JSON.stringify({
        reportedAt: now,
        appliedHash: view.desiredHash || "",
        outbounds: mockLiveOutbounds[view.nodeId] || [],
        rules: [],
      });
      dbRoute
        .prepare(
          `INSERT INTO node_routing_status(node_id, reported_at, probe_requested_at, applied_hash, payload_json)
           VALUES (?, ?, 0, ?, ?)
           ON CONFLICT(node_id) DO UPDATE SET reported_at = excluded.reported_at, applied_hash = excluded.applied_hash, payload_json = excluded.payload_json`,
        )
        .run(view.nodeId, now, view.desiredHash || "", payload);
    }
    // 8. Seed carrier return-route telemetry across demo edge servers (when migration 023 exists)
    const hasCarrierTable = dbRoute
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='node_carrier_routes'")
      .get();
    if (hasCarrierTable) {
      const probedAt = now - 2 * 3600_000;
      const carrierFixtures = {
        "hk-edge-01": [
          { slot: "ct4", line: "CN2 GIA", tier: "premium", asn: "AS4809", detail: "59.43.* 精品回程", probedAt },
          { slot: "cu4", line: "9929", tier: "premium", asn: "AS9929", detail: "218.105.* 联通精品网", probedAt },
          { slot: "cm4", line: "CMIN2", tier: "premium", asn: "AS58807", detail: "223.120.19.* 移动精品", probedAt },
          { slot: "ct6", line: "CN2 GIA", tier: "premium", asn: "AS4809", detail: "240e:0:a:: CN2 v6", probedAt },
          { slot: "cu6", line: "4837", tier: "standard", asn: "AS4837", detail: "2408:: 联通直连 v6", probedAt },
          { slot: "cm6", line: "CMI", tier: "standard", asn: "AS58453", detail: "2409:: 移动直连 v6", probedAt },
        ],
        "jp-edge-02": [
          { slot: "ct6", line: "CN2 GT", tier: "optimized", asn: "AS4809", detail: "202.97.* -> 59.43.*", probedAt },
          { slot: "cu6", line: "9929", tier: "premium", asn: "AS9929", detail: "2408:8000:2:: 精品 v6", probedAt },
          { slot: "cm6", line: "CMI", tier: "standard", asn: "AS58453", detail: "2409:: 移动直连 v6", probedAt },
        ],
        "sg-dual-01": [
          { slot: "ct4", line: "163", tier: "standard", asn: "AS4134", detail: "202.97.* 电信骨干", probedAt },
          { slot: "cu4", line: "4837", tier: "standard", asn: "AS4837", detail: "219.158.* 联通骨干", probedAt },
          { slot: "cm4", line: "CMI", tier: "standard", asn: "AS58453", detail: "223.120.* 移动骨干", probedAt },
        ],
      };
      const stmt = dbRoute.prepare(
        `INSERT INTO node_carrier_routes(node_id, probed_at, probe_requested_at, payload_json)
         VALUES (?, ?, 0, ?)
         ON CONFLICT(node_id) DO UPDATE SET probed_at = excluded.probed_at, payload_json = excluded.payload_json`,
      );
      for (const [nodeId, routes] of Object.entries(carrierFixtures)) {
        stmt.run(nodeId, probedAt, JSON.stringify({ probedAt, routes }));
      }
    }
    // 9. Seed SNI probe capability and sample candidates for demo edge nodes (when migration 026 exists)
    const hasSniTable = dbRoute
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='node_sni_probes'")
      .get();
    if (hasSniTable) {
      const probedAt = now - 12 * 60_000;
      const sniFixtures = {
        "hk-edge-01": {
          region: "hk",
          tested: 39,
          candidates: [
            { domain: "lg.hkg.hosthatch.com", group: "speed", latencyMs: 2 },
            { domain: "hkust.edu.hk", group: "near", latencyMs: 3 },
            { domain: "lib.hku.hk", group: "near", latencyMs: 5 },
            { domain: "www.hkapa.edu", group: "near", latencyMs: 7 },
            { domain: "lg.sgp.hosthatch.com", group: "speed", latencyMs: 34 },
            { domain: "lg.tok.hosthatch.com", group: "speed", latencyMs: 48 },
          ],
        },
        "jp-edge-02": {
          region: "jp",
          tested: 46,
          candidates: [
            { domain: "lg.tok.hosthatch.com", group: "speed", latencyMs: 2 },
            { domain: "www.tmu.ac.jp", group: "near", latencyMs: 4 },
            { domain: "www.toyo.ac.jp", group: "near", latencyMs: 6 },
            { domain: "www.hit-u.ac.jp", group: "near", latencyMs: 8 },
            { domain: "lg.sel.hosthatch.com", group: "speed", latencyMs: 29 },
            { domain: "lg.hkg.hosthatch.com", group: "speed", latencyMs: 46 },
          ],
        },
        "sg-dual-01": {
          region: "sg",
          tested: 36,
          candidates: [
            { domain: "lg.sgp.hosthatch.com", group: "speed", latencyMs: 3 },
            { domain: "www.tll.org.sg", group: "near", latencyMs: 5 },
            { domain: "www.stengg.com", group: "near", latencyMs: 7 },
            { domain: "lg.hkg.hosthatch.com", group: "speed", latencyMs: 33 },
          ],
        },
      };
      const capStmt = dbRoute.prepare(
        `INSERT OR IGNORE INTO sni_probe_publishers(node) VALUES (?)`,
      );
      const probeStmt = dbRoute.prepare(
        `INSERT INTO node_sni_probes(node_id, probed_at, probe_requested_at, payload_json)
         VALUES (?, ?, 0, ?)
         ON CONFLICT(node_id) DO UPDATE SET probed_at = excluded.probed_at, payload_json = excluded.payload_json`,
      );
      for (const [nodeId, fixture] of Object.entries(sniFixtures)) {
        capStmt.run(nodeId);
        probeStmt.run(
          nodeId,
          probedAt,
          JSON.stringify({ probedAt, ...fixture, error: "" }),
        );
      }
    }
  } finally {
    dbRoute.close();
  }

  log("演示数据注入完成！");
}

function getLanUrls(port) {
  const urls = [`http://127.0.0.1:${port}`];
  const nets = os.networkInterfaces();
  for (const [iface, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      // Skip fake-ip / proxy TUN ranges (198.18.0.0/15)
      if (addr.address.startsWith("198.18.") || addr.address.startsWith("198.19.")) continue;
      urls.push(`http://${addr.address}:${port}  (${iface})`);
    }
  }
  return urls;
}

async function main() {
  ensureArtifacts();

  const monitorServer = await startMockMonitor();
  log(`模拟探针已启动 -> ${MONITOR_ORIGIN}`);

  const controller = spawn(controllerBin, [], {
    cwd: demoRoot,
    env: {
      ...process.env,
      RAYDECK_MONITOR_ORIGIN: MONITOR_ORIGIN,
      RAYDECK_DEFAULT_PUBLIC_ORIGIN: DEMO_PLACEHOLDER_ORIGIN,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  controller.stdout.on("data", (d) => process.stdout.write(`[controller] ${d}`));
  controller.stderr.on("data", (d) => process.stderr.write(`[controller] ${d}`));

  let vite = null;
  let heartbeatTimer = null;
  let shuttingDown = false;
  const cleanupChildren = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (vite && vite.exitCode === null) vite.kill("SIGTERM");
    if (controller.exitCode === null) controller.kill("SIGTERM");
    try {
      monitorServer.close();
    } catch {
      // already closed
    }
  };
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("正在关闭前端开发演示环境…");
    cleanupChildren();
    setTimeout(() => process.exit(code), 250);
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("exit", cleanupChildren);
  controller.on("exit", (code) => {
    if (!shuttingDown) {
      log(`主控进程意外退出 (code=${code})`);
      shutdown(code ?? 1);
    }
  });

  try {
    const status = await waitForController(controller);
    if (shuttingDown) return;
    const token = fs.readFileSync(demoTokenPath, "utf8").trim();
    if (!status.initialized) {
      try {
        await seedDemoData(token);
      } catch (err) {
        cleanupChildren();
        for (const suffix of ["", "-wal", "-shm"]) {
          const f = demoDbPath + suffix;
          if (fs.existsSync(f)) fs.rmSync(f);
        }
        throw err;
      }
    } else {
      log("复用已有演示库 (local/fe-demo/local/controller.db)，即将刷新在线节点心跳。");
    }

    if (shuttingDown) return;
    // Keep online demo nodes alive so they never drop to offline during frontend sessions.
    refreshNodeHeartbeats();
    heartbeatTimer = setInterval(() => {
      try {
        refreshNodeHeartbeats();
      } catch (err) {
        const msg = String(err?.message || err);
        if (err?.errcode === 5 || /busy|locked/i.test(msg)) return;
        console.error("[dev-demo] 心跳刷新异常，已停止定时刷新:", msg);
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }, HEARTBEAT_MS);

    const viteBin = path.join(frontendDir, "node_modules", ".bin", "vite");
    vite = spawn(viteBin, ["--host", FE_HOST, "--port", String(FE_PORT), "--strictPort"], {
      cwd: frontendDir,
      env: {
        ...process.env,
        RAYDECK_FE_HOST: FE_HOST,
        RAYDECK_FE_PORT: String(FE_PORT),
        RAYDECK_API_TARGET: API_ORIGIN,
        RAYDECK_PUBLIC_TARGET: PUBLIC_ORIGIN,
        RAYDECK_DEV_DEMO_PLACEHOLDER_ORIGIN: DEMO_PLACEHOLDER_ORIGIN,
        RAYDECK_DEV_DEMO_DB: demoDbPath,
      },
      stdio: "inherit",
    });

    vite.on("exit", (code) => {
      if (!shuttingDown) shutdown(code ?? 0);
    });

function readDemoSubscriptionLinks() {
  if (!fs.existsSync(demoDbPath)) return [];
  const db = new DatabaseSync(demoDbPath, { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT m.nickname, a.subscription
         FROM members m
         JOIN access_links a ON a.member = m.id
         ORDER BY m.rowid ASC
         LIMIT 3`,
      )
      .all();
  } catch {
    return [];
  } finally {
    db.close();
  }
}

    setTimeout(() => {
      if (shuttingDown) return;
      const demoSubs = readDemoSubscriptionLinks();
      console.log("");
      console.log("============================================================");
      console.log("  Raydeck 本地前端开发 Demo 已就绪（支持 HMR 热更新）");
      console.log("------------------------------------------------------------");
      console.log("  局域网访问地址:");
      for (const u of getLanUrls(FE_PORT)) {
        console.log(`    • ${u}`);
      }
      if (demoSubs.length > 0) {
        console.log("------------------------------------------------------------");
        console.log("  本地订阅面板预览（直连演示主控数据）:");
        for (const row of demoSubs) {
          console.log(`    • ${row.nickname}: http://127.0.0.1:${FE_PORT}/sub/${row.subscription}`);
        }
      }
      console.log("------------------------------------------------------------");
      console.log(`  演示账号: ${DEMO_USER}`);
      console.log(`  演示密码: ${DEMO_PASS}  (已关闭 2FA，直接登录)`);
      console.log("  独立订阅模板热刷新预览: make sub-dev (http://127.0.0.1:5174)");
      console.log("  重置演示数据: make frontend-dev-reset");
      console.log("============================================================");
      console.log("");
    }, 1200);
  } catch (err) {
    cleanupChildren();
    throw err;
  }
}

main().catch((err) => {
  console.error("[fe-demo] 启动失败:", err);
  process.exit(1);
});
