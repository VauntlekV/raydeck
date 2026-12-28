#!/usr/bin/env node
/**
 * Unified local development launcher for Raydeck.
 *
 * Starts in one terminal:
 * 1. Isolated local Go controller (local/fe-demo/) with auto hot-rebuild
 * 2. Lightweight mock monitor server (127.0.0.1:18082)
 * 3. Real mTLS virtual demo agents syncing latest revision, protocol & capabilities
 *    directly discovered from repo sources (internal/protocol, agent/src, git tags)
 * 4. Vite dev server for the admin console (0.0.0.0:5173, HMR + live lookup.html bridge)
 * 5. Standalone multi-scenario subscription portal preview (0.0.0.0:5174, live reload)
 */

import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { getLanUrls, startSubDevServer } from "./dev-sub.mjs";
import { RULE_PRESETS } from "./src/routingPresets.ts";

const frontendDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(frontendDir, "..");
const demoRoot = path.join(repoRoot, "local", "fe-demo");
const demoLocal = path.join(demoRoot, "local");
const demoDbPath = path.join(demoLocal, "controller.db");
const demoTokenPath = path.join(demoLocal, "admin.token");
const demoPkiDir = path.join(demoLocal, "pki");
const demoNodeCertDir = path.join(demoPkiDir, "nodes");
const controllerBin = path.join(demoRoot, "raydeck-controller");
const controllerBuildMetaPath = path.join(demoRoot, ".controller-build.json");

const FE_HOST = process.env.RAYDECK_FE_HOST || "0.0.0.0";
const FE_PORT = Number(process.env.RAYDECK_FE_PORT || 5173);
const SUB_HOST = process.env.RAYDECK_SUB_HOST || FE_HOST;
const SUB_PORT = Number(process.env.RAYDECK_SUB_PORT || 5174);
const API_ORIGIN = process.env.RAYDECK_API_TARGET || "http://127.0.0.1:18080";
const PUBLIC_ORIGIN = process.env.RAYDECK_PUBLIC_TARGET || "http://127.0.0.1:18081";
const AGENT_PORT = Number(process.env.RAYDECK_DEMO_AGENT_PORT || 18443);
const MONITOR_PORT = Number(process.env.RAYDECK_DEMO_MONITOR_PORT || 18082);
const MONITOR_ORIGIN = `http://127.0.0.1:${MONITOR_PORT}`;

const DEMO_USER = "demo";
const DEMO_PASS = "raydeck-demo-2026";
const DEMO_PLACEHOLDER_ORIGIN =
  process.env.RAYDECK_DEFAULT_PUBLIC_ORIGIN || "https://sub.demo.invalid";
const HEARTBEAT_MS = 2_500;
const RESET = process.argv.includes("--reset");
const NO_SUB_DEV =
  process.argv.includes("--no-sub") || process.env.RAYDECK_NO_SUB_DEV === "1";
const OUTDATED_NODE = (process.env.RAYDECK_DEV_OUTDATED_NODE || "").trim();
const GiB = 1024 ** 3;
const DAY = 86_400_000;

const DEMO_NODES = [
  {
    id: "hk-edge-01",
    region: "中国香港",
    role: "edge",
    online: true,
    publicIps: ["192.0.2.10", "2001:db8:1::10"],
    localIps: ["192.0.2.10", "2001:db8:1::10"],
    managedPorts: [
      { port: 443, protocol: "tcp" },
      { port: 8443, protocol: "tcp" },
      { port: 8443, protocol: "udp" },
    ],
  },
  {
    id: "jp-edge-02",
    region: "日本东京",
    role: "edge",
    online: true,
    publicIps: ["198.51.100.20", "2001:db8:2::20"],
    localIps: ["198.51.100.20", "2001:db8:2::20"],
    managedPorts: [{ port: 443, protocol: "tcp" }],
  },
  {
    id: "sg-dual-01",
    region: "新加坡",
    role: "both",
    online: true,
    publicIps: ["203.0.113.30", "2001:db8:3::30"],
    localIps: ["203.0.113.30", "2001:db8:3::30"],
    managedPorts: [
      { port: 443, protocol: "tcp" },
      { port: 28443, protocol: "tcp" },
      { port: 28443, protocol: "udp" },
    ],
  },
  {
    id: "us-att-exit",
    region: "美国洛杉矶",
    role: "exit",
    online: true,
    publicIps: ["203.0.113.40", "2001:db8:4::40"],
    localIps: ["203.0.113.40", "2001:db8:4::40"],
    managedPorts: [
      { port: 38443, protocol: "tcp" },
      { port: 38443, protocol: "udp" },
    ],
  },
  {
    id: "us-exit-01",
    region: "美国圣何塞",
    role: "exit",
    online: false,
    publicIps: ["198.51.100.50"],
    localIps: ["198.51.100.50"],
    managedPorts: [
      { port: 10808, protocol: "tcp" },
      { port: 10808, protocol: "udp" },
    ],
  },
];

function log(msg) {
  process.stdout.write(`[dev] ${msg}\n`);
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

function stableDemoUuid(seed) {
  const hex = crypto.createHash("sha256").update(`raydeck-demo:${seed}`).digest("hex");
  const ver = `4${hex.slice(13, 16)}`;
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${ver}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

// --- Live repository introspection (tracks latest revision, protocol & agent capabilities) ---

function resolveDevRevision() {
  const override = (process.env.RAYDECK_DEV_REVISION || "").trim();
  if (override) return override;
  try {
    const out = execFileSync("git", ["tag", "--list", "v*.*.*", "--sort=-v:refname"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split(/\r?\n/)) {
      const tag = line.trim();
      if (/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(tag)) return tag;
    }
  } catch {
    // fallback to dev when git tags are unavailable
  }
  return "dev";
}

function olderSemver(tag) {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  if (!m) return "v0.0.1";
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (patch > 0) return `v${major}.${minor}.${patch - 1}`;
  if (minor > 0) return `v${major}.${minor - 1}.0`;
  if (major > 0) return `v${major - 1}.0.0`;
  return "v0.0.0";
}

function resolveNodeAgentVersion(nodeId, currentRevision) {
  if (OUTDATED_NODE && OUTDATED_NODE === nodeId) {
    return olderSemver(currentRevision);
  }
  return currentRevision;
}

function discoverProtocolVersion() {
  const helloPath = path.join(repoRoot, "internal", "protocol", "hello.go");
  let major = 1;
  let minor = 4;
  try {
    const src = fs.readFileSync(helloPath, "utf8");
    const mj = /\bMajor\s*=\s*(\d+)/.exec(src);
    const mn = /\bMinor\s*=\s*(\d+)/.exec(src);
    if (mj) major = Number(mj[1]);
    if (mn) minor = Number(mn[1]);
  } catch {
    // keep defaults
  }
  return { major, minor };
}

function discoverAgentCapabilities() {
  const caps = new Set(["heartbeat"]);
  const capLiteralRe = /"([a-z0-9]+(?:-[a-z0-9]+)*-v\d+)"/g;

  const protoDir = path.join(repoRoot, "internal", "protocol");
  if (fs.existsSync(protoDir)) {
    for (const entry of fs.readdirSync(protoDir)) {
      if (!entry.endsWith(".go") || entry.endsWith("_test.go")) continue;
      const src = fs.readFileSync(path.join(protoDir, entry), "utf8");
      let match;
      while ((match = capLiteralRe.exec(src)) !== null) {
        caps.add(match[1]);
      }
    }
  }

  for (const rel of ["agent/src/main.rs", "agent/src/sni.rs"]) {
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full)) continue;
    const src = fs.readFileSync(full, "utf8");
    let match;
    while ((match = capLiteralRe.exec(src)) !== null) {
      caps.add(match[1]);
    }
  }

  return [...caps];
}

function discoverProjectSpec() {
  const revision = resolveDevRevision();
  const { major, minor } = discoverProtocolVersion();
  const capabilities = discoverAgentCapabilities();
  return { revision, major, minor, capabilities };
}

// --- Backend source watching & safe controller hot-rebuild ---

function isBackendSourceFile(filename) {
  if (!filename) return false;
  const base = path.basename(filename);
  if (base === "lookup.html" || base.endsWith("_test.go")) return false;
  return /\.(go|sql|yaml|yml)$/.test(base);
}

function isAgentCapabilitySource(filename) {
  if (!filename) return false;
  const base = path.basename(filename);
  return base === "main.rs" || base === "sni.rs";
}

function newestMtimeMs(dir) {
  let max = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      max = Math.max(max, newestMtimeMs(full));
    } else if (isBackendSourceFile(entry.name)) {
      max = Math.max(max, fs.statSync(full).mtimeMs);
    }
  }
  return max;
}

function readBuildMeta() {
  try {
    return JSON.parse(fs.readFileSync(controllerBuildMetaPath, "utf8"));
  } catch {
    return null;
  }
}

function writeBuildMeta(revision) {
  fs.writeFileSync(
    controllerBuildMetaPath,
    JSON.stringify({ revision, builtAt: Date.now() }, null, 2) + "\n",
  );
}

function controllerBinaryStale(revision) {
  if (!fs.existsSync(controllerBin)) return true;
  const meta = readBuildMeta();
  if (!meta || meta.revision !== revision) return true;
  const binMtime = fs.statSync(controllerBin).mtimeMs;
  const srcMtime = Math.max(
    newestMtimeMs(path.join(repoRoot, "cmd", "controller")),
    newestMtimeMs(path.join(repoRoot, "internal")),
    newestMtimeMs(path.join(repoRoot, "migrations")),
  );
  return srcMtime > binMtime;
}

function controllerBuildArgs(outPath, revision) {
  return [
    "build",
    "-ldflags",
    `-X main.revision=${revision}`,
    "-o",
    outPath,
    "./cmd/controller",
  ];
}

function buildControllerAsync(outPath, revision) {
  return new Promise((resolve, reject) => {
    const child = spawn("go", controllerBuildArgs(outPath, revision), {
      cwd: repoRoot,
      env: { ...process.env, CGO_ENABLED: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stdout.on("data", (d) => process.stdout.write(`[dev:go] ${d}`));
    child.stderr.on("data", (d) => {
      stderr += d.toString();
      process.stderr.write(`[dev:go] ${d}`);
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `go build 退出 (${code ?? signal})`));
    });
  });
}

function isChildExited(child) {
  return !child || child.exitCode !== null || child.signalCode !== null;
}

function stopChildGracefully(child, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (isChildExited(child)) {
      resolve();
      return;
    }
    let done = false;
    let termTimer = null;
    let killTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve();
    };
    child.once("exit", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    termTimer = setTimeout(() => {
      if (isChildExited(child)) {
        finish();
        return;
      }
      try {
        child.kill("SIGKILL");
      } catch {
        finish();
        return;
      }
      // Wait for the OS to reap the process and release listening sockets.
      killTimer = setTimeout(finish, 1500);
    }, timeoutMs);
  });
}

function watchTree(dir, onChange) {
  const watchers = [];
  const register = (target) => {
    if (!fs.existsSync(target)) return;
    try {
      watchers.push(
        fs.watch(target, { recursive: true }, (_ev, filename) => {
          onChange(filename ? path.join(target, String(filename)) : target);
        }),
      );
      return;
    } catch {
      // Fall back to per-directory watchers if recursive watch is unsupported.
    }
    const walk = (cur) => {
      try {
        watchers.push(
          fs.watch(cur, (_ev, filename) => {
            onChange(filename ? path.join(cur, String(filename)) : cur);
          }),
        );
      } catch {
        return;
      }
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(path.join(cur, entry.name));
      }
    };
    walk(target);
  };
  register(dir);
  return () => {
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
  };
}

function ensureNodeCert(nodeId) {
  fs.mkdirSync(demoNodeCertDir, { recursive: true });
  const keyPath = path.join(demoNodeCertDir, `${nodeId}.key`);
  const crtPath = path.join(demoNodeCertDir, `${nodeId}.crt`);
  const caCrt = path.join(demoPkiDir, "ca.crt");
  const caKey = path.join(demoPkiDir, "ca.key");

  let needsIssue = !fs.existsSync(keyPath) || !fs.existsSync(crtPath);
  if (!needsIssue) {
    try {
      const caMtime = fs.statSync(caCrt).mtimeMs;
      const crtStat = fs.statSync(crtPath);
      if (crtStat.mtimeMs < caMtime || Date.now() - crtStat.mtimeMs > 20 * DAY) {
        needsIssue = true;
      }
    } catch {
      needsIssue = true;
    }
  }
  if (needsIssue) {
    const csrPath = path.join(demoNodeCertDir, `${nodeId}.csr`);
    const extPath = path.join(demoNodeCertDir, `${nodeId}.ext`);
    execFileSync(
      "openssl",
      [
        "req",
        "-new",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-keyout",
        keyPath,
        "-subj",
        `/CN=${nodeId}`,
        "-out",
        csrPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    fs.writeFileSync(
      extPath,
      `extendedKeyUsage=clientAuth\nsubjectAltName=DNS:${nodeId}\n`,
    );
    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-in",
        csrPath,
        "-CA",
        caCrt,
        "-CAkey",
        caKey,
        "-CAcreateserial",
        "-days",
        "30",
        "-extfile",
        extPath,
        "-out",
        crtPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    for (const tmp of [csrPath, extPath]) {
      if (fs.existsSync(tmp)) fs.rmSync(tmp);
    }
  }
  return {
    ca: fs.readFileSync(caCrt),
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(crtPath),
  };
}

const nodeTlsCache = new Map();
function getNodeTls(nodeId) {
  let entry = nodeTlsCache.get(nodeId);
  if (!entry) {
    entry = ensureNodeCert(nodeId);
    nodeTlsCache.set(nodeId, entry);
  }
  return entry;
}

function agentRequest(nodeId, method, apiPath, body, extraHeaders = {}) {
  const tls = getNodeTls(nodeId);
  const payload = body !== undefined ? JSON.stringify(body) : null;
  const headers = { ...extraHeaders };
  if (payload !== null) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = Buffer.byteLength(payload);
  }
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "127.0.0.1",
        port: AGENT_PORT,
        path: apiPath,
        method,
        ca: tls.ca,
        cert: tls.cert,
        key: tls.key,
        rejectUnauthorized: true,
        headers,
        timeout: 5000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          if (text) {
            try {
              json = JSON.parse(text);
            } catch {
              // non-JSON response
            }
          }
          resolve({ status: res.statusCode || 0, text, json });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`agent mTLS ${method} ${apiPath} timeout`));
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function ensureArtifacts(spec) {
  fs.mkdirSync(demoLocal, { recursive: true });
  if (controllerBinaryStale(spec.revision)) {
    log(`正在编译隔离演示主控 (revision=${spec.revision})…`);
    execFileSync("go", controllerBuildArgs(controllerBin, spec.revision), {
      cwd: repoRoot,
      env: { ...process.env, CGO_ENABLED: "0" },
      stdio: "inherit",
    });
    writeBuildMeta(spec.revision);
  }
  if (!fs.existsSync(path.join(demoPkiDir, "ready"))) {
    log("正在生成隔离演示 PKI 证书 (local/fe-demo/local/pki)…");
    execFileSync("sh", [path.join(repoRoot, "tests", "certs.sh"), demoPkiDir], {
      cwd: repoRoot,
      stdio: "inherit",
    });
  }
  for (const n of DEMO_NODES) {
    ensureNodeCert(n.id);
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
    if (isChildExited(controller)) {
      throw new Error(
        `主控提前退出 (code=${controller.exitCode}, signal=${controller.signalCode})，请检查 18080/18081/18443 端口是否被占用`,
      );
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

function buildCarrierFixtures(probedAt) {
  return {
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
}

function buildSniFixtures(probedAt, requestedAt = 0) {
  return {
    "hk-edge-01": {
      requestedAt,
      probedAt,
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
      error: "",
    },
    "jp-edge-02": {
      requestedAt,
      probedAt,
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
      error: "",
    },
    "sg-dual-01": {
      requestedAt,
      probedAt,
      region: "sg",
      tested: 36,
      candidates: [
        { domain: "lg.sgp.hosthatch.com", group: "speed", latencyMs: 3 },
        { domain: "www.tll.org.sg", group: "near", latencyMs: 5 },
        { domain: "www.stengg.com", group: "near", latencyMs: 7 },
        { domain: "lg.hkg.hosthatch.com", group: "speed", latencyMs: 33 },
      ],
      error: "",
    },
  };
}

// Track per-node applied routing spec & firewall whitelist across ticks.
const appliedHashByNode = new Map();
const appliedRoutingByNode = new Map();
const whitelistByNode = new Map();

function buildAppliedLiveRules(specRules) {
  if (!Array.isArray(specRules)) return [];
  const ordered = [...specRules].sort((a, b) => {
    const rank = (r) => {
      if (r.ruleId === "default-outbound") return 2;
      if (String(r.ruleId || "").startsWith("default-block-")) return 0;
      return 1;
    };
    return rank(a) - rank(b);
  });
  return ordered.map((r, index) => ({
    index,
    ruleTag: `raydeck:${r.ruleId || index}`,
    outboundTag: r.outboundTag || "direct",
    ...(Array.isArray(r.domain) && r.domain.length > 0 ? { domain: r.domain } : {}),
    ...(Array.isArray(r.ip) && r.ip.length > 0 ? { ip: r.ip } : {}),
    ...(r.port ? { port: String(r.port) } : {}),
    ...(r.network ? { network: String(r.network) } : {}),
    ...(Array.isArray(r.protocol) && r.protocol.length > 0 ? { protocol: r.protocol } : {}),
    ...(Array.isArray(r.inboundTag) && r.inboundTag.length > 0 ? { inboundTag: r.inboundTag } : {}),
    ...(Array.isArray(r.user) && r.user.length > 0 ? { user: r.user } : {}),
  }));
}

function buildAppliedLiveOutbounds(nodeId, now, specOutbounds) {
  const fixtures = buildDemoLiveOutbounds(now, now / 12_000)[nodeId] || [];
  if (!Array.isArray(specOutbounds)) return fixtures;
  const fixtureByTag = new Map(fixtures.map((item) => [item.tag, item]));
  return specOutbounds.map((o, idx) => {
    const existing = fixtureByTag.get(o.tag);
    if (existing) {
      return {
        ...existing,
        protocol: o.protocol || existing.protocol,
        address: o.address || existing.address,
        port: o.port || existing.port,
      };
    }
    return {
      tag: o.tag,
      protocol: o.protocol || "freedom",
      address: o.address || "",
      port: o.port || 0,
      reachable: true,
      latencyMs: 42 + ((idx * 17) % 90),
      loss: 0,
      samples: 20,
      txBps: 0,
      rxBps: 0,
      checkedAt: now - 5_000,
    };
  });
}

function readDesiredRoutingHashes() {
  const map = new Map();
  if (!fs.existsSync(demoDbPath)) return map;
  const db = new DatabaseSync(demoDbPath, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT node_id, applied_hash FROM node_routing_status")
      .all();
    for (const r of rows) {
      if (r.applied_hash) map.set(r.node_id, r.applied_hash);
    }
  } catch {
    // table may not exist yet
  } finally {
    db.close();
  }
  return map;
}

function backdateOfflineNodes(now) {
  if (!fs.existsSync(demoDbPath)) return;
  const db = new DatabaseSync(demoDbPath);
  try {
    const offlineIds = DEMO_NODES.filter((n) => !n.online).map((n) => n.id);
    const stmt = db.prepare("UPDATE nodes SET last_seen = ? WHERE id = ?");
    for (const id of offlineIds) {
      stmt.run(now - 35 * 60_000, id);
    }
  } finally {
    db.close();
  }
}

function ensureInitialNodeRoles() {
  if (!fs.existsSync(demoDbPath)) return;
  const db = new DatabaseSync(demoDbPath);
  try {
    const stmt = db.prepare(
      `INSERT INTO node_meta(node_id, region, role, region_manual) VALUES (?, ?, ?, 0)
       ON CONFLICT(node_id) DO UPDATE SET role = excluded.role WHERE role = 'edge' AND excluded.role != 'edge'`,
    );
    for (const n of DEMO_NODES) {
      stmt.run(n.id, n.region, n.role);
    }
  } finally {
    db.close();
  }
}

async function registerVirtualNode(node, spec, now) {
  const agentVersion = resolveNodeAgentVersion(node.id, spec.revision);
  const hello = await agentRequest(node.id, "POST", "/v1/hello", {
    major: spec.major,
    minor: spec.minor,
    agentVersion,
    capabilities: spec.capabilities,
    region: node.region,
    publicIps: node.publicIps,
    localIps: node.localIps,
    configVersion: 0,
  });
  if (hello.status < 200 || hello.status >= 300) {
    throw new Error(`hello ${node.id} -> ${hello.status} ${hello.text}`);
  }

  await agentRequest(node.id, "POST", "/v1/core/status", {
    reportedAt: now,
    xrayVersion: "25.3.6",
    xrayBinary: "/usr/local/bin/xray",
    xrayState: node.online ? "active" : "inactive",
    xrayHealthy: node.online,
    xrayStartedAt: now - 3 * DAY,
    agentVersion,
    arch: "amd64",
    geoipUpdatedAt: now - 3 * DAY,
    geoipSize: 12_450_000,
    geositeUpdatedAt: now - 3 * DAY,
    geositeSize: 6_820_000,
    capabilities: spec.capabilities,
  });

  const whitelistedPorts = whitelistByNode.get(node.id) || [];
  await agentRequest(node.id, "POST", "/v1/firewall-status", {
    reportedAt: now,
    state: "active",
    managedPorts: node.managedPorts,
    whitelistedPorts,
    conflicts: [],
  });
}

async function syncSingleOnlineNode(node, spec, now, { includeInitialTelemetry = false, desiredHashes } = {}) {
  await registerVirtualNode(node, spec, now);

  // 1. Poll & ACK pending policies via real mTLS /v1/policies -> /v1/results (atomic & version-safe)
  const pulled = await agentRequest(
    node.id,
    "POST",
    "/v1/policies",
    {},
    { "X-Raydeck-Wake-Seq": "poll" },
  );
  if (pulled.status === 200 && Array.isArray(pulled.json) && pulled.json.length > 0) {
    const results = pulled.json.map((p) =>
      p.revoked
        ? { assignment: p.assignment, version: p.version, applied: true }
        : {
            assignment: p.assignment,
            version: p.version,
            applied: true,
            uuid: stableDemoUuid(p.assignment),
            flow: "xtls-rprx-vision",
          },
    );
    await agentRequest(node.id, "POST", "/v1/results", results);
  }

  // 2. Poll & ACK pending config/inbound/routing/exit releases + honor probe requests via /v1/config
  const cfg = await agentRequest(node.id, "GET", "/v1/config");
  const release = cfg.status === 200 && cfg.json ? cfg.json : null;
  if (release) {
    if (Array.isArray(release.firewallPolicies) && release.firewallPolicies.length > 0) {
      const wl = release.firewallPolicies
        .filter((p) => p.restricted && Array.isArray(p.sources) && p.sources.length > 0)
        .map((p) => ({
          port: p.port,
          protocol: p.protocol,
          ...(p.listenIp ? { listenIp: p.listenIp } : {}),
          sources: p.sources,
        }));
      whitelistByNode.set(node.id, wl);
      await agentRequest(node.id, "POST", "/v1/firewall-status", {
        reportedAt: now,
        state: "active",
        managedPorts: node.managedPorts,
        whitelistedPorts: wl,
        conflicts: [],
      });
    }
    if (release.version > 0) {
      if (release.routing?.hash) {
        appliedHashByNode.set(node.id, release.routing.hash);
        appliedRoutingByNode.set(node.id, {
          hash: release.routing.hash,
          outbounds: Array.isArray(release.routing.outbounds)
            ? release.routing.outbounds
            : [],
          rules: Array.isArray(release.routing.rules)
            ? release.routing.rules
            : [],
        });
      }
      await agentRequest(node.id, "POST", "/v1/config", {
        version: release.version,
        applied: true,
      });
    }
    if (release.carrierTraceRequested || includeInitialTelemetry) {
      const routes = buildCarrierFixtures(now - 2 * 3600_000)[node.id];
      if (routes) {
        await agentRequest(node.id, "POST", "/v1/carrier-routes", {
          probedAt: release.carrierTraceRequested ? now : now - 2 * 3600_000,
          routes: release.carrierTraceRequested
            ? routes.map((r) => ({ ...r, probedAt: now }))
            : routes,
        });
      }
    }
    if (release.sniProbeRequested || includeInitialTelemetry) {
      const sni = buildSniFixtures(
        release.sniProbeRequested ? now : now - 12 * 60_000,
        release.sniProbeRequestedAt || 0,
      )[node.id];
      if (sni) {
        await agentRequest(node.id, "POST", "/v1/sni-candidates", sni);
      }
    }
  }

  // 3. Report live outbound routing telemetry via real mTLS /v1/routing-status
  const appliedRouting = appliedRoutingByNode.get(node.id);
  const liveOutbounds = buildAppliedLiveOutbounds(
    node.id,
    now,
    appliedRouting?.outbounds,
  );
  if (appliedRouting || liveOutbounds.length > 0) {
    const hash =
      appliedRouting?.hash ||
      appliedHashByNode.get(node.id) ||
      desiredHashes?.get(node.id) ||
      "";
    await agentRequest(node.id, "POST", "/v1/routing-status", {
      reportedAt: now,
      appliedHash: hash,
      outbounds: liveOutbounds,
      rules: buildAppliedLiveRules(appliedRouting?.rules),
    });
  }
}

async function syncVirtualAgents({
  includeOffline = false,
  includeInitialTelemetry = false,
  syncRoles = false,
} = {}) {
  const spec = discoverProjectSpec();
  const now = Date.now();
  const desiredHashes = readDesiredRoutingHashes();

  if (includeOffline) {
    for (const n of DEMO_NODES.filter((x) => !x.online)) {
      await registerVirtualNode(n, spec, now);
    }
    backdateOfflineNodes(now);
  }
  for (const n of DEMO_NODES.filter((x) => x.online)) {
    await syncSingleOnlineNode(n, spec, now, {
      includeInitialTelemetry,
      desiredHashes,
    });
  }
  if (syncRoles) {
    ensureInitialNodeRoles();
  }
  return spec;
}

function monthStartUtc8(monthsAgo) {
  const nowUtc8 = new Date(Date.now() + 8 * 3600_000);
  const y = nowUtc8.getUTCFullYear();
  const m = nowUtc8.getUTCMonth() - monthsAgo;
  return Date.UTC(y, m, 1, 0, 0, 0, 0) - 8 * 3600_000;
}

async function seedDemoData(token) {
  log("首次启动，正在注入本地开发演示数据…");
  await setupDemoOwner(token);

  // 1. Register all 5 demo nodes through the REAL mTLS /v1/hello protocol
  //    so every current capability table, IP list & agent version is populated natively.
  await syncVirtualAgents({
    includeOffline: true,
    includeInitialTelemetry: true,
    syncRoles: true,
  });

  const now = Date.now();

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

  const dbEp = new DatabaseSync(demoDbPath);
  try {
    for (const r of routeMap.values()) {
      const e = r.endpoint;
      dbEp
        .prepare(
          `INSERT INTO endpoints(route, host, port, sni, public_key, short_id, transport, client_flow, x_path, x_host, x_mode)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          r.id,
          e.host,
          e.port,
          e.sni,
          e.publicKey,
          e.shortId,
          e.transport,
          e.clientFlow,
          e.xPath,
          e.xHost,
          e.xMode,
        );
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
      groupId: "HK",
      routeTag: "hk-xhttp-8443",
      backupTag: "hk-vless-443",
      quotaGiB: 150,
      ipLimit: 4,
      expiresDays: 26,
      usedUpGiB: 12.1,
      usedDownGiB: 45.6,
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
    createdSeats.push({ seatId, assignmentId: proposalId, routeId: route.id, ...sp });
  }

  // Promote newly created pending_assignments through REAL mTLS /v1/policies -> /v1/results!
  await syncVirtualAgents();

  for (const sp of createdSeats) {
    if (sp.paused) {
      await adminApi(token, `admin/seats/${sp.seatId}/pause`, "PUT", { paused: true });
    }
  }
  await syncVirtualAgents();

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

  const seededOutbounds = await adminApi(token, "admin/outbounds");
  const attachExit = async (tag, targetNodes) => {
    const ob = seededOutbounds.find((o) => o.tag === tag);
    if (!ob) return;
    await adminApi(token, `admin/outbounds/${encodeURIComponent(ob.id)}/nodes`, "PUT", {
      nodeIds: targetNodes,
    });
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

  const directBypassPreset = RULE_PRESETS.find((p) => p.id === "direct-bypass");
  const landingCorePreset = RULE_PRESETS.find((p) => p.id === "landing-core");

  await adminApi(token, "admin/routing-rules", "POST", {
    name: directBypassPreset?.name ?? "直连省流",
    enabled: true,
    priority: 10,
    outboundTag: "direct",
    domains: directBypassPreset?.domains ?? ["geosite:cn"],
    ips: [],
    ports: "",
    network: "",
    protocols: [],
    inboundTags: [],
    remark: directBypassPreset?.description ?? "国内、测速、连通检测与广告/遥测直连",
    nodeIds: ["hk-edge-01", "jp-edge-02", "sg-dual-01"],
    memberIds: [],
    autoAttachOutbound: false,
  });

  await adminApi(token, "admin/routing-rules", "POST", {
    name: landingCorePreset?.name ?? "常用落地",
    enabled: true,
    priority: 15,
    outboundTag: "exit-us-att",
    domains: landingCorePreset?.domains ?? ["geosite:category-ai-!cn"],
    ips: [],
    ports: "",
    network: "",
    protocols: [],
    inboundTags: [],
    remark: landingCorePreset?.description ?? "AI、海外社媒、Google、Cloudflare 与 IP 检测走落地出口",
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

  // 6. Populate 6-month historical usage periods & watermarks for trend charts
  const dbUsage = new DatabaseSync(demoDbPath);
  try {
    dbUsage.exec("PRAGMA foreign_keys = OFF;");
    const curStart = monthStartUtc8(0);
    const openedAt = monthStartUtc8(5);

    for (const s of createdSeats) {
      const expiresAt = s.expired ? now - 3 * DAY : now + s.expiresDays * DAY;
      dbUsage
        .prepare("UPDATE assignments SET started_at = ? WHERE id = ?")
        .run(openedAt, s.assignmentId);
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

      dbUsage
        .prepare(
          `INSERT OR REPLACE INTO usage_watermarks(assignment, period, seq, upload, download, sampled, review)
           VALUES (?, ?, 12, ?, ?, ?, 0)`,
        )
        .run(
          s.assignmentId,
          curStart,
          Math.round(s.usedUpGiB * GiB),
          Math.round(s.usedDownGiB * GiB),
          now - 5 * 60_000,
        );
    }

    dbUsage
      .prepare("UPDATE access_links SET fetched = ? WHERE member = ?")
      .run(now - 18 * 60_000, memberIds.lin);

    dbUsage.exec("PRAGMA foreign_keys = ON;");
  } finally {
    dbUsage.close();
  }

  // 7. Sync routing & managed-exit desired state through real admin API + virtual agent ACK
  await adminApi(token, "admin/routing/sync-all", "POST").catch(() => {});
  for (const exitNode of ["sg-dual-01", "us-att-exit"]) {
    await adminApi(token, `admin/nodes/${exitNode}/exits/sync`, "POST").catch(() => {});
  }
  // Two quick sync passes so queued routing/exit releases + firewall whitelists are ACKed cleanly.
  await syncVirtualAgents({ includeInitialTelemetry: true });
  await syncVirtualAgents();

  log("演示数据注入完成！");
}

async function main() {
  let activeSpec = discoverProjectSpec();
  ensureArtifacts(activeSpec);

  const monitorServer = await startMockMonitor();
  log(`模拟探针已启动 -> ${MONITOR_ORIGIN}`);

  let subDev = null;
  if (!NO_SUB_DEV) {
    subDev = await startSubDevServer({
      host: SUB_HOST,
      port: SUB_PORT,
      quiet: true,
    });
    log(`独立订阅面板预览已启动 -> http://127.0.0.1:${SUB_PORT}`);
  }

  let controller = null;
  let vite = null;
  let heartbeatTimer = null;
  let heartbeatInFlight = false;
  let shuttingDown = false;
  let restartingController = false;
  let stopWatchers = [];
  let rebuildTimer = null;
  let agentResyncTimer = null;
  let rebuildInFlight = false;
  let rebuildPending = false;

  const spawnController = () => {
    const child = spawn(controllerBin, [], {
      cwd: demoRoot,
      env: {
        ...process.env,
        RAYDECK_MONITOR_ORIGIN: MONITOR_ORIGIN,
        RAYDECK_DEFAULT_PUBLIC_ORIGIN: DEMO_PLACEHOLDER_ORIGIN,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => process.stdout.write(`[controller] ${d}`));
    child.stderr.on("data", (d) => process.stderr.write(`[controller] ${d}`));
    child.on("exit", (code, signal) => {
      if (child !== controller || shuttingDown || restartingController) return;
      log(`主控进程意外退出 (code=${code}, signal=${signal})`);
      shutdown(code ?? 1);
    });
    controller = child;
    return child;
  };

  const viteBin = path.join(frontendDir, "node_modules", ".bin", "vite");
  const spawnVite = () => {
    const child = spawn(
      viteBin,
      ["--host", FE_HOST, "--port", String(FE_PORT), "--strictPort"],
      {
        cwd: frontendDir,
        env: {
          ...process.env,
          RAYDECK_FE_HOST: FE_HOST,
          RAYDECK_FE_PORT: String(FE_PORT),
          RAYDECK_API_TARGET: API_ORIGIN,
          RAYDECK_PUBLIC_TARGET: PUBLIC_ORIGIN,
          RAYDECK_DEV_DEMO_PLACEHOLDER_ORIGIN: DEMO_PLACEHOLDER_ORIGIN,
        },
        stdio: "inherit",
      },
    );
    child.on("exit", (code) => {
      if (child !== vite || shuttingDown) return;
      shutdown(code ?? 0);
    });
    vite = child;
    return child;
  };

  const notifySubPortalReload = async () => {
    try {
      await fetch(`http://127.0.0.1:${FE_PORT}/__sub_dev_reload`, { method: "POST" });
    } catch {
      // vite not ready or restarting
    }
  };

  const runHeartbeatTick = async () => {
    if (shuttingDown || restartingController || heartbeatInFlight) return;
    heartbeatInFlight = true;
    try {
      await syncVirtualAgents();
    } catch (err) {
      if (!shuttingDown && !restartingController) {
        log(`虚拟 Agent 心跳同步告警: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      heartbeatInFlight = false;
    }
  };

  const runControllerHotReload = async () => {
    if (shuttingDown) return;
    if (rebuildInFlight) {
      rebuildPending = true;
      return;
    }
    rebuildInFlight = true;
    const nextSpec = discoverProjectSpec();
    const nextBin = `${controllerBin}.next`;
    const prevBin = `${controllerBin}.prev`;
    const t0 = Date.now();
    let swapped = false;

    try {
      log(`检测到 Go 后端源码变更，正在后台增量编译主控 (revision=${nextSpec.revision})…`);
      await buildControllerAsync(nextBin, nextSpec.revision);
      if (shuttingDown) return;

      restartingController = true;
      const oldController = controller;
      controller = null;
      await stopChildGracefully(oldController);

      if (fs.existsSync(prevBin)) fs.rmSync(prevBin);
      if (fs.existsSync(controllerBin)) fs.renameSync(controllerBin, prevBin);
      fs.renameSync(nextBin, controllerBin);
      swapped = true;

      const nextController = spawnController();
      await waitForController(nextController);
      writeBuildMeta(nextSpec.revision);
      if (fs.existsSync(prevBin)) fs.rmSync(prevBin);
      restartingController = false;

      activeSpec = await syncVirtualAgents({ includeOffline: true });
      log(
        `主控热重启完成 (${Date.now() - t0}ms · revision=${activeSpec.revision} · ${activeSpec.capabilities.length} 项能力)，Vite :${FE_PORT} 保持在线！`,
      );
      await notifySubPortalReload();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!swapped) {
        log(`主控增量编译失败，旧主控保持运行: ${msg}`);
        if (fs.existsSync(nextBin)) fs.rmSync(nextBin);
      } else {
        log(`新主控启动或就绪失败 (${msg})，正在停止并回滚至旧主控…`);
        const failedController = controller;
        controller = null;
        await stopChildGracefully(failedController);
        if (fs.existsSync(nextBin)) fs.rmSync(nextBin);
        if (fs.existsSync(prevBin)) {
          fs.renameSync(prevBin, controllerBin);
        }
        if (!shuttingDown && fs.existsSync(controllerBin)) {
          try {
            const recovered = spawnController();
            await waitForController(recovered);
            restartingController = false;
            await syncVirtualAgents({ includeOffline: true });
            log("已成功回滚并恢复旧主控运行。");
          } catch (recErr) {
            restartingController = false;
            log(
              `回滚旧主控失败（可能由不可逆数据库迁移引起，请修复源码或运行 make dev-reset）: ${recErr instanceof Error ? recErr.message : String(recErr)}`,
            );
          }
        } else {
          restartingController = false;
        }
      }
    } finally {
      restartingController = false;
      rebuildInFlight = false;
      if (rebuildPending && !shuttingDown) {
        rebuildPending = false;
        void runControllerHotReload();
      }
    }
  };

  const scheduleControllerReload = (changedPath) => {
    if (shuttingDown || !isBackendSourceFile(changedPath)) return;
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
      void runControllerHotReload();
    }, 450);
  };

  const scheduleAgentCapabilityResync = (changedPath) => {
    if (shuttingDown || !isAgentCapabilitySource(changedPath)) return;
    clearTimeout(agentResyncTimer);
    agentResyncTimer = setTimeout(async () => {
      if (shuttingDown || restartingController) return;
      try {
        activeSpec = await syncVirtualAgents({ includeOffline: true });
        log(`检测到 Agent 源码变更，已重新同步虚拟节点能力 (${activeSpec.capabilities.length} 项)。`);
      } catch (err) {
        log(`重新同步 Agent 能力失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, 450);
  };

  const cleanupChildren = () => {
    clearTimeout(rebuildTimer);
    clearTimeout(agentResyncTimer);
    for (const stop of stopWatchers) stop();
    stopWatchers = [];
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (!isChildExited(vite)) {
      try {
        vite.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    if (!isChildExited(controller)) {
      try {
        controller.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    try {
      subDev?.close();
    } catch {
      // already closed
    }
    try {
      monitorServer.close();
    } catch {
      // already closed
    }
  };

  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("正在关闭本地开发环境…");
    cleanupChildren();
    setTimeout(() => process.exit(code), 250);
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("exit", cleanupChildren);

  spawnController();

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
      log("复用已有演示库 (local/fe-demo/local/controller.db)，正在通过真实 mTLS 握手同步最新版本与全量能力…");
      activeSpec = await syncVirtualAgents({
        includeOffline: true,
        includeInitialTelemetry: true,
        syncRoles: true,
      });
    }

    if (shuttingDown) return;
    heartbeatTimer = setInterval(() => {
      void runHeartbeatTick();
    }, HEARTBEAT_MS);

    spawnVite();

    for (const rel of ["cmd/controller", "internal", "migrations"]) {
      stopWatchers.push(watchTree(path.join(repoRoot, rel), scheduleControllerReload));
    }
    stopWatchers.push(watchTree(path.join(repoRoot, "agent", "src"), scheduleAgentCapabilityResync));

    setTimeout(() => {
      if (shuttingDown) return;
      console.log("");
      console.log("============================================================");
      console.log("  Raydeck 本地一体开发环境已就绪（主控 + 订阅面板双端热刷）");
      console.log("------------------------------------------------------------");
      console.log("  主控管理台 Dev (Vite HMR + 后端热重启 + 真实数据 /sub/):");
      for (const u of getLanUrls(FE_PORT)) {
        console.log(`    • ${u}`);
      }
      if (subDev) {
        console.log("  独立订阅面板多场景预览 Dev (?preset=default|warning|empty|lookup):");
        for (const u of subDev.urls) {
          console.log(`    • ${u}`);
        }
      }
      console.log("------------------------------------------------------------");
      console.log(`  实时同步: revision=${activeSpec.revision} · protocol=v${activeSpec.major}.${activeSpec.minor} · ${activeSpec.capabilities.length} 项 Agent 能力`);
      console.log(`  演示账号: ${DEMO_USER} / ${DEMO_PASS}  (已关闭 2FA，直接登录)`);
      console.log("  热刷新能力: 前端 HMR · lookup.html 毫秒级直刷 · Go 后端自动增量重编重启");
      console.log("  常用命令: make dev (一体启动) · make dev-reset (重置演示库) · make sub-dev (仅订阅预览)");
      console.log("============================================================");
      console.log("");
    }, 1200);
  } catch (err) {
    cleanupChildren();
    throw err;
  }
}

main().catch((err) => {
  console.error("[dev] 启动失败:", err);
  process.exit(1);
});
