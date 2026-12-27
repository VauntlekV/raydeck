import type {
  Endpoint,
  Route,
  RouteProtocol,
  RouteSecurity,
  RouteTransport,
  SSMethod,
  TLSCertMode,
} from "./types.ts";

export const ROUTE_PROTOCOLS: ReadonlyArray<{
  id: RouteProtocol;
  label: string;
  short: string;
}> = [
  { id: "vless", label: "VLESS", short: "VLESS" },
  { id: "shadowsocks", label: "Shadowsocks", short: "SS" },
  { id: "hysteria", label: "Hysteria 2", short: "HY2" },
  { id: "trojan", label: "Trojan", short: "Trojan" },
  { id: "vmess", label: "VMess", short: "VMess" },
];

export const SS_METHODS_2022: ReadonlyArray<{
  value: SSMethod;
  label: string;
  keyBytes: 16 | 32;
}> = [
  {
    value: "2022-blake3-aes-128-gcm",
    label: "2022-blake3-aes-128-gcm（推荐 · 16B）",
    keyBytes: 16,
  },
  {
    value: "2022-blake3-aes-256-gcm",
    label: "2022-blake3-aes-256-gcm（32B）",
    keyBytes: 32,
  },
];

export const SS_METHODS_LEGACY: ReadonlyArray<{
  value: SSMethod;
  label: string;
}> = [
  { value: "aes-128-gcm", label: "aes-128-gcm" },
  { value: "aes-256-gcm", label: "aes-256-gcm" },
  { value: "chacha20-ietf-poly1305", label: "chacha20-ietf-poly1305" },
  { value: "xchacha20-ietf-poly1305", label: "xchacha20-ietf-poly1305" },
];

export const STREAM_TRANSPORTS: ReadonlyArray<{
  value: RouteTransport;
  label: string;
  v2Only?: boolean;
}> = [
  { value: "tcp", label: "TCP (RAW)" },
  { value: "xhttp", label: "XHTTP" },
  { value: "ws", label: "WebSocket", v2Only: true },
  { value: "grpc", label: "gRPC", v2Only: true },
  { value: "httpupgrade", label: "HTTPUpgrade", v2Only: true },
];

export function normalizeProtocol(raw?: string | null): RouteProtocol {
  switch ((raw || "").toLowerCase()) {
    case "shadowsocks":
      return "shadowsocks";
    case "hysteria":
      return "hysteria";
    case "trojan":
      return "trojan";
    case "vmess":
      return "vmess";
    default:
      return "vless";
  }
}

export function isSS2022Method(method?: string | null): boolean {
  return (
    method === "2022-blake3-aes-128-gcm" ||
    method === "2022-blake3-aes-256-gcm"
  );
}

export function ss2022KeyBytes(method?: string | null): 16 | 32 | 0 {
  if (method === "2022-blake3-aes-128-gcm") return 16;
  if (method === "2022-blake3-aes-256-gcm") return 32;
  return 0;
}

export function allowedTransports(
  protocol: RouteProtocol,
  v2Capable: boolean,
): RouteTransport[] {
  if (protocol === "shadowsocks") return ["tcp"];
  if (protocol === "hysteria") return ["hysteria"];
  if (protocol === "trojan" || protocol === "vmess") {
    return v2Capable ? ["tcp", "ws", "grpc", "httpupgrade"] : ["tcp"];
  }
  return v2Capable
    ? ["tcp", "xhttp", "ws", "grpc", "httpupgrade"]
    : ["tcp", "xhttp"];
}

export function supportsRealityTransport(transport?: string | null): boolean {
  const tr = (transport || "tcp").toLowerCase();
  return tr === "tcp" || tr === "xhttp" || tr === "grpc";
}

export function allowedSecurities(
  protocol: RouteProtocol,
  transport?: string | null,
): RouteSecurity[] {
  switch (protocol) {
    case "shadowsocks":
      return ["none"];
    case "hysteria":
      return ["tls"];
    case "vmess":
      return ["none", "tls"];
    case "trojan":
      return supportsRealityTransport(transport)
        ? ["tls", "reality", "none"]
        : ["tls", "none"];
    case "vless":
      return supportsRealityTransport(transport)
        ? ["none", "tls", "reality"]
        : ["none", "tls"];
  }
}

export function deriveSecurity(
  protocol: RouteProtocol,
  ep: Pick<Endpoint, "publicKey" | "sni" | "transport">,
): RouteSecurity {
  if (protocol === "shadowsocks") return "none";
  if (protocol === "hysteria") return "tls";
  if (
    ep.publicKey &&
    protocol !== "vmess" &&
    supportsRealityTransport(ep.transport)
  ) {
    return "reality";
  }
  if (ep.sni) return "tls";
  return "none";
}

export function routePortProtocols(
  protocol?: string | null,
): Array<"tcp" | "udp"> {
  const p = normalizeProtocol(protocol);
  if (p === "hysteria") return ["udp"];
  if (p === "shadowsocks") return ["tcp", "udp"];
  return ["tcp"];
}

export function routePortProtocolLabel(protocol?: string | null): string {
  const list = routePortProtocols(protocol);
  return list.map((p) => p.toUpperCase()).join("/");
}

export function protocolDisplayLabel(protocol?: string | null): string {
  switch (normalizeProtocol(protocol)) {
    case "shadowsocks":
      return "SS";
    case "hysteria":
      return "HY2";
    case "trojan":
      return "Trojan";
    case "vmess":
      return "VMess";
    default:
      return "VLESS";
  }
}

export function transportDisplayLabel(transport?: string | null): string {
  switch ((transport || "tcp").toLowerCase()) {
    case "xhttp":
      return "XHTTP";
    case "ws":
      return "WS";
    case "grpc":
      return "gRPC";
    case "httpupgrade":
      return "HTTPUpgrade";
    case "hysteria":
      return "QUIC";
    default:
      return "TCP";
  }
}

export function formatRouteSpecTag(
  r: Pick<
    Route,
    "protocol" | "transport" | "publicKey" | "sni" | "ssMethod" | "vlessEncryption"
  >,
): string {
  const proto = normalizeProtocol(r.protocol);
  if (proto === "shadowsocks") {
    const method = r.ssMethod || "";
    if (method === "2022-blake3-aes-128-gcm") return "SS-2022 · AES-128";
    if (method === "2022-blake3-aes-256-gcm") return "SS-2022 · AES-256";
    return method ? `SS · ${method}` : "SS";
  }
  if (proto === "hysteria") {
    return "HY2 · QUIC · TLS";
  }
  const tr = transportDisplayLabel(r.transport);
  const sec = r.publicKey ? "Reality" : r.sni ? "TLS" : "Plain";
  const encSuffix =
    proto === "vless" && r.vlessEncryption && r.vlessEncryption !== "none"
      ? " · Enc"
      : "";
  return `${protocolDisplayLabel(proto)} · ${tr} · ${sec}${encSuffix}`;
}

export function formatRouteFooterSummary(
  r: Pick<Route, "protocol" | "sni" | "ssMethod" | "hyObfsPassword">,
): { label: string; value: string } {
  const proto = normalizeProtocol(r.protocol);
  if (proto === "shadowsocks") {
    return { label: "加密", value: r.ssMethod || "未配置" };
  }
  if (proto === "hysteria") {
    const sni = r.sni || "未设置";
    return {
      label: "SNI",
      value: r.hyObfsPassword ? `${sni} · 混淆` : sni,
    };
  }
  return { label: "SNI", value: r.sni || "未设置" };
}

export function applyProtocolSwitch(
  draft: Endpoint,
  nextProtocol: RouteProtocol,
  currentSecurity: RouteSecurity,
): { draft: Endpoint; security: RouteSecurity } {
  const prev = normalizeProtocol(draft.protocol);
  if (prev === nextProtocol) {
    return { draft, security: currentSecurity };
  }
  const base: Endpoint = {
    ...draft,
    protocol: nextProtocol,
  };
  if (nextProtocol === "shadowsocks") {
    return {
      draft: {
        ...base,
        transport: "tcp",
        clientFlow: "none",
        xPath: "",
        xHost: "",
        xMode: "",
        grpcServiceName: "",
        grpcAuthority: "",
        grpcMultiMode: false,
        sni: "",
        publicKey: "",
        shortId: "",
        vlessEncryption: "",
        tlsCertMode: "",
        tlsCertFile: "",
        tlsKeyFile: "",
        tlsInsecure: false,
        ssMethod: draft.ssMethod || "2022-blake3-aes-128-gcm",
        ssServerKey: draft.ssServerKey || "",
        hyObfsPassword: "",
        hyUpMbps: 0,
        hyDownMbps: 0,
        hyMasqUrl: "",
      },
      security: "none",
    };
  }
  if (nextProtocol === "hysteria") {
    const nextCertMode: TLSCertMode = draft.tlsCertMode || "self_signed";
    return {
      draft: {
        ...base,
        transport: "hysteria",
        clientFlow: "none",
        xPath: "",
        xHost: "",
        xMode: "",
        grpcServiceName: "",
        grpcAuthority: "",
        grpcMultiMode: false,
        publicKey: "",
        shortId: "",
        vlessEncryption: "",
        tlsCertMode: nextCertMode,
        tlsInsecure: !draft.tlsCertMode ? true : Boolean(draft.tlsInsecure),
        ssMethod: "",
        ssServerKey: "",
      },
      security: "tls",
    };
  }
  // vless / trojan / vmess
  const allowedTr = allowedTransports(nextProtocol, true);
  const nextTransport = allowedTr.includes(draft.transport as RouteTransport)
    ? draft.transport
    : "tcp";
  const allowedSec = allowedSecurities(nextProtocol, nextTransport);
  const nextSecurity: RouteSecurity = allowedSec.includes(currentSecurity)
    ? currentSecurity
    : allowedSec[0];
  return {
    draft: {
      ...base,
      transport: nextTransport,
      xPath:
        nextTransport === "xhttp" ||
        nextTransport === "ws" ||
        nextTransport === "httpupgrade"
          ? draft.xPath || "/"
          : "",
      xHost:
        nextTransport === "xhttp" ||
        nextTransport === "ws" ||
        nextTransport === "httpupgrade"
          ? draft.xHost || ""
          : "",
      xMode: nextTransport === "xhttp" ? draft.xMode || "auto" : "",
      clientFlow:
        nextProtocol === "vless" && nextTransport === "tcp"
          ? draft.clientFlow || ""
          : "none",
      vlessEncryption: nextProtocol === "vless" ? draft.vlessEncryption || "" : "",
      publicKey: nextSecurity === "reality" ? draft.publicKey : "",
      shortId: nextSecurity === "reality" ? draft.shortId : "",
      ssMethod: "",
      ssServerKey: "",
      hyObfsPassword: "",
      hyUpMbps: 0,
      hyDownMbps: 0,
      hyMasqUrl: "",
    },
    security: nextSecurity,
  };
}

export function generateSS2022Key(method: SSMethod): string {
  const bytes = ss2022KeyBytes(method) || 16;
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let binary = "";
  for (let i = 0; i < buf.length; i++) binary += String.fromCharCode(buf[i]);
  return btoa(binary);
}

export function generateObfsPassword(length = 24): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += alphabet[buf[i] % alphabet.length];
  }
  return out;
}

const DOMAIN_RE = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/;
const STRICT_B64_16_RE = /^[A-Za-z0-9+/]{22}==$/;
const STRICT_B64_32_RE = /^[A-Za-z0-9+/]{43}=$/;
const RAW_URL_B64_RE = /^[A-Za-z0-9_-]+$/;
const VLESS_ENC_MODES = new Set(["native", "xorpub", "random"]);

function isValidIPv4Literal(s: string): boolean {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(s)) return false;
  return s.split(".").every((p) => Number(p) <= 255);
}

function isValidIPv6Literal(s: string): boolean {
  if (!s || !s.includes(":") || s.includes("%") || /\s/.test(s)) return false;
  const dbl = s.split("::");
  if (dbl.length > 2) return false;
  const countGroups = (part: string, allowV4Tail: boolean): number | null => {
    if (!part) return 0;
    const groups = part.split(":");
    let count = 0;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (allowV4Tail && i === groups.length - 1 && g.includes(".")) {
        if (!isValidIPv4Literal(g)) return null;
        count += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(g)) {
        count += 1;
      } else {
        return null;
      }
    }
    return count;
  };
  if (dbl.length === 1) return countGroups(dbl[0], true) === 8;
  const left = countGroups(dbl[0], false);
  const right = countGroups(dbl[1], true);
  return left !== null && right !== null && left + right < 8;
}

function isValidIpLiteral(s: string): boolean {
  return isValidIPv4Literal(s) || isValidIPv6Literal(s);
}

export function normalizeEndpointHost(raw: string): string {
  const s = raw.trim();
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (isValidIPv6Literal(inner)) return inner;
  }
  return s;
}

function isValidDomain(s: string): boolean {
  if (!DOMAIN_RE.test(s)) return false;
  return s
    .split(".")
    .every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        !label.startsWith("-") &&
        !label.endsWith("-"),
    );
}

function decodeRawUrlBase64Length(s: string): number | null {
  if (!s || !RAW_URL_B64_RE.test(s) || s.length % 4 === 1) return null;
  const std = s.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (std.length % 4)) % 4;
  const padded = std + "=".repeat(padLen);
  try {
    const bin = atob(padded);
    // Strict canonical check: re-encoding must match unpadded input
    if (btoa(bin).replace(/=+$/, "") !== std) return null;
    return bin.length;
  } catch {
    return null;
  }
}

function isValidVlessEncryptionString(s: string, server: boolean): boolean {
  if (!s || s.length > 4096 || hasControlOrSpace(s)) return false;
  const parts = s.split(".");
  if (parts.length < 4 || parts[0] !== "mlkem768x25519plus") return false;
  if (!VLESS_ENC_MODES.has(parts[1])) return false;
  if (server) {
    const m = /^(\d+)(?:-(\d+))?s$/.exec(parts[2]);
    if (!m) return false;
    const minSec = Number(m[1]);
    const maxSec = m[2] !== undefined ? Number(m[2]) : minSec;
    if (!Number.isSafeInteger(minSec) || !Number.isSafeInteger(maxSec) || minSec > maxSec) {
      return false;
    }
  } else if (parts[2] !== "0rtt" && parts[2] !== "1rtt") {
    return false;
  }
  for (const seg of parts.slice(3)) {
    const len = decodeRawUrlBase64Length(seg);
    if (len === null) return false;
    if (server) {
      if (len !== 32 && len !== 64) return false;
    } else if (len !== 32 && len !== 1184) {
      return false;
    }
  }
  return true;
}

function hasControlOrSpace(s: string): boolean {
  return /[\s\x00-\x1f\x7f]/.test(s);
}

function isValidCertPath(s: string): boolean {
  return (
    s.startsWith("/") &&
    !s.split("/").includes("..") &&
    !/[\x00\r\n]/.test(s)
  );
}

export function validateEndpointDraft(args: {
  draft: Endpoint;
  security: RouteSecurity;
  vlessEncEnabled: boolean;
  vlessDecryption: string;
  initialVlessEncryption: string;
  secureContext: boolean;
}): string | null {
  const {
    draft,
    security,
    vlessEncEnabled,
    vlessDecryption,
    initialVlessEncryption,
    secureContext,
  } = args;
  const protocol = normalizeProtocol(draft.protocol);
  const tr = (draft.transport || "tcp").toLowerCase();
  const cleanHost = normalizeEndpointHost(draft.host || "");
  if (!cleanHost) {
    return "请填写订阅主机和对外端口";
  }
  if (!isValidDomain(cleanHost) && !isValidIpLiteral(cleanHost)) {
    return "订阅主机必须是合法域名或 IPv4/IPv6 地址";
  }
  const port = Number(draft.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return "对外端口必须为 1–65535 的整数";
  }
  const serverPort = Number(draft.serverPort || 0);
  if (!Number.isInteger(serverPort) || serverPort < 0 || serverPort > 65535) {
    return "服务端监听端口必须为 0–65535 的整数";
  }
  const listen = (draft.listen || "").trim();
  if (listen && !isValidIpLiteral(listen)) {
    return "服务端监听 IP 必须留空或填写合法 IPv4/IPv6 地址";
  }
  if (security === "reality" && !supportsRealityTransport(tr)) {
    return "Reality 仅支持 TCP (RAW)、XHTTP 或 gRPC 传输，请切换传输或安全模式";
  }
  if (security === "reality" && !secureContext) {
    return "请使用 HTTPS 或 localhost 同步 Reality 密钥。";
  }
  if (security !== "none") {
    const sni = (draft.sni || "").trim();
    if (!sni) {
      return protocol === "hysteria"
        ? "Hysteria 2 必须填写 SNI 域名"
        : "TLS / Reality 必须填写 SNI 伪装域名";
    }
    if (!isValidDomain(sni)) {
      return "SNI 必须是合法域名";
    }
  }
  if (security === "reality" && !draft.publicKey.trim()) {
    return "Reality 模式请先生成或填写公钥";
  }
  if (security === "tls" && draft.tlsCertMode === "files") {
    const cert = (draft.tlsCertFile || "").trim();
    const key = (draft.tlsKeyFile || "").trim();
    if (!cert || !key) {
      return "手填证书模式需同时填写证书文件与私钥文件路径";
    }
    if (!isValidCertPath(cert) || !isValidCertPath(key)) {
      return "证书与私钥路径必须是以 / 开头的合法绝对路径，且不能包含 .. 或换行";
    }
  }
  if (protocol === "shadowsocks") {
    if (!draft.ssMethod) return "请选择 Shadowsocks 加密方式";
    if (isSS2022Method(draft.ssMethod)) {
      const key = (draft.ssServerKey || "").trim();
      if (!key) return "Shadowsocks 2022 必须填写或生成服务端主密钥";
      const want = ss2022KeyBytes(draft.ssMethod);
      const strictOk =
        want === 16 ? STRICT_B64_16_RE.test(key) : STRICT_B64_32_RE.test(key);
      if (!strictOk) {
        return `${draft.ssMethod} 服务端主密钥必须为标准填充的 ${want} 字节 Base64`;
      }
      try {
        const decoded = atob(key);
        if (decoded.length !== want || btoa(decoded) !== key) {
          return `${draft.ssMethod} 服务端主密钥必须为标准填充的 ${want} 字节 Base64`;
        }
      } catch {
        return "Shadowsocks 2022 服务端主密钥不是合法的 Base64";
      }
    }
  }
  if (protocol === "hysteria") {
    const obfs = draft.hyObfsPassword || "";
    if ([...obfs].length > 256 || /[\x00-\x1f\x7f]/.test(obfs)) {
      return "Salamander 混淆密码最长 256 字符且不能含控制字符";
    }
    const up = Number(draft.hyUpMbps || 0);
    const down = Number(draft.hyDownMbps || 0);
    if (
      !Number.isInteger(up) ||
      !Number.isInteger(down) ||
      up < 0 ||
      up > 10000 ||
      down < 0 ||
      down > 10000
    ) {
      return "Hysteria 2 上下行速率提示范围应为 0–10000 的整数 Mbps";
    }
    const masq = (draft.hyMasqUrl || "").trim();
    if (masq) {
      if (
        masq.length > 512 ||
        hasControlOrSpace(masq) ||
        !/^https?:\/\//.test(masq) ||
        /^https?:\/\/[^/?#]*:(?=[/?#]|$)/.test(masq)
      ) {
        return "伪装回源地址格式无效，请填写合法的 http:// 或 https:// 地址";
      }
      try {
        const parsed = new URL(masq);
        const portNum = parsed.port ? Number(parsed.port) : 0;
        if (
          (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
          !parsed.hostname ||
          parsed.host.endsWith(":") ||
          (parsed.port && (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535))
        ) {
          return "伪装回源地址格式无效，请填写合法的 http:// 或 https:// 地址";
        }
      } catch {
        return "伪装回源地址格式无效，请填写合法的 http:// 或 https:// 地址";
      }
    }
  }
  if (tr === "xhttp" || tr === "ws" || tr === "httpupgrade") {
    const p = (draft.xPath || "").trim();
    if (
      !p.startsWith("/") ||
      p.length > 2048 ||
      p.includes("#") ||
      hasControlOrSpace(p)
    ) {
      return `${transportDisplayLabel(tr)} 路径必须以 / 开头，且不能包含空格、# 或控制字符`;
    }
    const host = (draft.xHost || "").trim();
    if (host && !isValidDomain(host)) {
      return `${transportDisplayLabel(tr)} Host 必须是合法域名`;
    }
  }
  if (tr === "grpc") {
    const svc = (draft.grpcServiceName || "").trim();
    if (svc.length > 256 || hasControlOrSpace(svc)) {
      return "gRPC ServiceName 最长 256 字符且不能含空白或控制字符";
    }
    const auth = (draft.grpcAuthority || "").trim();
    if (auth && !isValidDomain(auth)) {
      return "gRPC Authority 必须是合法域名";
    }
  }
  if (protocol === "vless" && vlessEncEnabled) {
    const enc = (draft.vlessEncryption || "").trim();
    const dec = vlessDecryption.trim();
    if (!enc || enc === "none") {
      return "已开启 VLESS 原生加密，请点击一键生成或填写客户端 encryption";
    }
    if (!isValidVlessEncryptionString(enc, false)) {
      return "VLESS 客户端 encryption 格式无效，请使用一键生成或合法 vlessenc 字符串";
    }
    const unchangedExisting =
      Boolean(initialVlessEncryption) && enc === initialVlessEncryption;
    if (!unchangedExisting && !dec) {
      return initialVlessEncryption
        ? "修改客户端 encryption 后必须同时提供匹配的服务端 decryption 密钥"
        : "首次开启 VLESS 原生加密时必须提供服务端 decryption 密钥";
    }
    if (dec && !isValidVlessEncryptionString(dec, true)) {
      return "VLESS 服务端 decryption 格式无效，请使用一键生成或合法 vlessenc 字符串";
    }
    if (dec && enc.split(".")[1] !== dec.split(".")[1]) {
      return "VLESS encryption 与 decryption 的加密模式不一致";
    }
  }
  return null;
}

export interface RouteDraftCarryover {
  draft: Endpoint;
  security: RouteSecurity;
  realitySecret: string;
  vlessEncEnabled: boolean;
  vlessDecryption: string;
}

export interface MergedRouteCarryover {
  draft: Endpoint;
  security: RouteSecurity;
  realitySecret: string;
  vlessEncEnabled: boolean;
  vlessDecryption: string;
  autoGeneratedReality: boolean;
  needsRealityRegen: boolean;
  needsVlessEncRegen: boolean;
}

export function mergeRouteDraftCarryover(args: {
  fresh: Endpoint;
  carryover: RouteDraftCarryover;
  freshRealityPair?: {
    publicKey: string;
    privateKey: string;
    shortId: string;
  } | null;
}): MergedRouteCarryover {
  const { fresh, carryover, freshRealityPair } = args;
  const protocol = normalizeProtocol(carryover.draft.protocol);
  const nextDraft: Endpoint = {
    ...carryover.draft,
    protocol,
    listen: carryover.draft.listen || (!carryover.draft.host ? "0.0.0.0" : ""),
    version: fresh.version,
    state: fresh.state,
    nodeBusy: fresh.nodeBusy,
    portError: fresh.portError,
    inboundV2Capable: fresh.inboundV2Capable,
  };

  let realitySecret = "";
  let autoGeneratedReality = false;
  let needsRealityRegen = false;
  if (carryover.security === "reality") {
    if (carryover.realitySecret) {
      realitySecret = carryover.realitySecret;
    } else if (freshRealityPair) {
      nextDraft.publicKey = freshRealityPair.publicKey;
      nextDraft.shortId = carryover.draft.shortId || freshRealityPair.shortId;
      realitySecret = freshRealityPair.privateKey;
      autoGeneratedReality = true;
    } else {
      nextDraft.publicKey = "";
      needsRealityRegen = true;
    }
  }

  let vlessEncEnabled = false;
  let vlessDecryption = "";
  let needsVlessEncRegen = false;
  if (protocol === "vless" && carryover.vlessEncEnabled) {
    vlessEncEnabled = true;
    if (carryover.vlessDecryption.trim()) {
      vlessDecryption = carryover.vlessDecryption;
    } else {
      nextDraft.vlessEncryption = "";
      needsVlessEncRegen = true;
    }
  }

  return {
    draft: nextDraft,
    security: carryover.security,
    realitySecret,
    vlessEncEnabled,
    vlessDecryption,
    autoGeneratedReality,
    needsRealityRegen,
    needsVlessEncRegen,
  };
}

export function buildEndpointPayload(args: {
  draft: Endpoint;
  security: RouteSecurity;
  realitySecret: string;
  vlessEncEnabled: boolean;
  vlessDecryption: string;
}): Record<string, unknown> {
  const { draft, security, realitySecret, vlessEncEnabled, vlessDecryption } =
    args;
  const protocol = normalizeProtocol(draft.protocol);
  const isReality = security === "reality";
  const isTls = security === "tls";
  const transport =
    protocol === "shadowsocks"
      ? "tcp"
      : protocol === "hysteria"
        ? "hysteria"
        : draft.transport || "tcp";

  const hasPathTransport =
    transport === "xhttp" || transport === "ws" || transport === "httpupgrade";
  const isXhttp = transport === "xhttp";
  const isGrpc = transport === "grpc";

  const payload: Record<string, unknown> = {
    version: draft.version,
    protocol,
    listen: (draft.listen || "").trim(),
    serverPort: draft.serverPort || 0,
    host: normalizeEndpointHost(draft.host || ""),
    port: Number(draft.port),
    transport,
    clientFlow:
      protocol === "vless" && transport === "tcp"
        ? draft.clientFlow || ""
        : "none",
    xPath: hasPathTransport ? (draft.xPath || "/").trim() : "",
    xHost: hasPathTransport ? (draft.xHost || "").trim() : "",
    xMode: isXhttp ? draft.xMode || "auto" : "",
    sni: security === "none" ? "" : draft.sni.trim(),
    publicKey: isReality ? draft.publicKey.trim() : "",
    shortId: isReality ? draft.shortId.trim() : "",
  };

  if (isReality && realitySecret) {
    payload.privateKey = realitySecret;
  }

  if (protocol === "vless" && vlessEncEnabled) {
    const enc = (draft.vlessEncryption || "").trim();
    if (enc && enc !== "none") {
      payload.vlessEncryption = enc;
      if (vlessDecryption.trim()) {
        payload.vlessDecryption = vlessDecryption.trim();
      }
    }
  }

  if (isTls) {
    if (draft.tlsCertMode) payload.tlsCertMode = draft.tlsCertMode;
    if (draft.tlsCertMode === "files") {
      payload.tlsCertFile = (draft.tlsCertFile || "").trim();
      payload.tlsKeyFile = (draft.tlsKeyFile || "").trim();
    }
    if (draft.tlsInsecure) payload.tlsInsecure = true;
  }

  if (isGrpc) {
    if ((draft.grpcServiceName || "").trim()) {
      payload.grpcServiceName = (draft.grpcServiceName || "").trim();
    }
    if ((draft.grpcAuthority || "").trim()) {
      payload.grpcAuthority = (draft.grpcAuthority || "").trim();
    }
    if (draft.grpcMultiMode) {
      payload.grpcMultiMode = true;
    }
  }

  if (protocol === "shadowsocks") {
    payload.ssMethod = draft.ssMethod || "2022-blake3-aes-128-gcm";
    if (isSS2022Method(String(payload.ssMethod))) {
      payload.ssServerKey = (draft.ssServerKey || "").trim();
    }
  }

  if (protocol === "hysteria") {
    const obfs = draft.hyObfsPassword || "";
    if (obfs !== "") payload.hyObfsPassword = obfs;
    const up = Math.trunc(Number(draft.hyUpMbps || 0));
    const down = Math.trunc(Number(draft.hyDownMbps || 0));
    if (up > 0) payload.hyUpMbps = up;
    if (down > 0) payload.hyDownMbps = down;
    const masq = (draft.hyMasqUrl || "").trim();
    if (masq) payload.hyMasqUrl = masq;
  }

  return payload;
}
