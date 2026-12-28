import type {
  AuditEvent,
  BackupCreateResponse,
  BackupListResponse,
  BackupSettings,
  BackupSettingsResponse,
  CarrierTraceTargets,
  CarrierTraceTargetsSettings,
  CoreJobView,
  CoreNodeSummary,
  Endpoint,
  FirewallTakeoverItem,
  GroupRoutesResult,
  LinkSet,
  ManagedExit,
  Member,
  MemberLinkSummary,
  MonitorResponse,
  NodeCarrierRoutesView,
  NodeDetail,
  NodeInfo,
  NodeRole,
  NodeRoutingView,
  NodeSNIProbeView,
  Outbound,
  OwnerInfo,
  PublicOriginSource,
  Route,
  RouteRelocationStatus,
  RoutingRule,
  Seat,
  SeatHistoryPeriod,
  StatsTrendMonth,
  SubscriptionNodeNameTemplateResponse,
  SubscriptionTemplateResponse,
  SystemInfo,
  Transfer,
  UpdateState,
  UsageReviewItem,
  UsageSettlement,
  VlessEncPair,
  XrayReleaseInfo,
} from "./types";

export class Unauthorized extends Error {}

export class ApiError extends Error {
  status: number;
  code: string;
  errorCode?: string;
  detail?: string;
  portError?: string;
  constructor(
    message: string,
    status: number,
    code: string,
    extra?: { errorCode?: string; detail?: string; portError?: string },
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.errorCode = extra?.errorCode;
    this.detail = extra?.detail;
    this.portError = extra?.portError;
  }
}

const errorMessages: Record<string, string> = {
  inbound_unsupported:
    "服务器未启用入站同步。请升级 Agent 并启用本机配置发布。",
  inbound_v2_unsupported:
    "该服务器 Agent 版本过旧，暂不支持多协议线路或扩展传输方式，请先升级该节点 Agent。",
  unlimited_unsupported:
    "该服务器 Agent 版本过旧，暂不支持不限量流量或长期有效车位，请先升级该节点 Agent。",
  routing_unsupported:
    "服务器未启用出口路由同步。请升级 Agent 并启用本机配置发布。",
  routing_default_outbound_unsupported:
    "该服务器 Agent 版本过旧，暂不支持自定义默认出口，请先升级该节点 Agent。",
  core_unsupported:
    "服务器 Agent 暂未支持 Xray 核心管理（core-v1）。请升级该服务器 Agent。",
  telemetry_unsupported:
    "服务器 Agent 版本过旧，不支持三网回程探测。请先升级该服务器 Agent。",
  agent_update_unsupported:
    "该服务器运行旧版 Agent，暂不支持在线自动升级，请先手动更新一次至新版。",
  agent_update_unavailable:
    "当前主控运行非正式发布版本，无法下发 Agent 在线升级。",
  firewall_unsupported:
    "该服务器未启用 UFW 防火墙托管，请升级 Agent 或检查 RAYDECK_UFW_DISABLE 配置。",
  exit_unsupported:
    "该服务器 Agent 版本过旧或未启用配置发布，暂不支持落地配置同步，请先升级该节点 Agent。",
  sni_probe_unsupported:
    "该服务器 Agent 版本过旧，暂不支持 SNI 伪装域名自动筛选，请先升级该节点 Agent。",
  setup_expired: "设置已失效，请刷新后重新绑定",
  rate_limit: "验证次数过多，请一分钟后再试",
  enrollment_disabled:
    "主控暂未启用远程接入，请配置 RAYDECK_AGENT_ORIGIN 后重启主控。",
  monitor_disabled: "主控暂未配置探针地址（RAYDECK_MONITOR_ORIGIN）",
  monitor_unavailable: "无法连接极简探针或返回数据异常",
  invalid_input: "请检查输入内容和有效期限",
  public_origin_locked:
    "订阅域名已由环境变量 RAYDECK_PUBLIC_ORIGIN 锁定，请在服务器配置中修改",
  invalid_password: "当前密码不正确",
  invalid_code: "动态码无效，请检查后重试",
  stale: "数据已变更，请刷新后重试",
  node_busy: "发布或核心任务尚未结束，请稍后重试。关联配置已保留。",
  route_publishing: "入站配置正在发布，请在发布完成后重试。",
  route_already_assigned: "该车友已持有其中某条线路的活跃或待确认车位，请勿重复下放。",
  constraint: "记录已存在、仍被引用或关联对象不匹配",
  not_found: "记录不存在或当前没有有效周期",
  backup_busy: "已有备份任务正在执行，请稍后再试",
  backup_settings_corrupt:
    "备份策略配置异常，请先核对并保存有效策略后再执行备份",
  backup_unavailable:
    "备份服务不可用，请检查本地备份目录权限或 systemd ReadWritePaths 配置",
};

export async function request<T = void>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
  timeoutMs = 10000,
): Promise<T> {
  const headers: Record<string, string> = { "X-Raydeck": "console" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch("/api/" + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  if (res.status === 401) {
    const errBody = await res.json().catch(() => ({}));
    const code = String(errBody.error || "");
    if (code === "invalid_password" || code === "invalid_code") {
      throw new ApiError(errorMessages[code] || "验证失败", 401, code);
    }
    throw new Unauthorized();
  }
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const code = String(errBody.error || "");
    const errorCode =
      typeof errBody.errorCode === "string" && errBody.errorCode
        ? errBody.errorCode
        : undefined;
    const detail =
      typeof errBody.detail === "string" && errBody.detail
        ? errBody.detail
        : undefined;
    const portError =
      typeof errBody.portError === "string" && errBody.portError
        ? errBody.portError
        : undefined;
    const extra = { errorCode, detail, portError };
    if (path.endsWith("/invitation") && res.status === 404) {
      throw new ApiError(
        "该服务器已领证或登记已取消。请检查安装进度，勿重复安装。",
        res.status,
        code,
        extra,
      );
    }
    if (method === "PATCH" && code === "constraint") {
      if (path.startsWith("admin/seats/")) throw new ApiError("目标车友不存在或已删除，无法迁移车位归属。", res.status, code, extra);
      if (path.startsWith("admin/routes/")) throw new ApiError("该服务器已使用这个入站标识，请换一个。", res.status, code, extra);
      if (path.startsWith("admin/nodes/")) throw new ApiError("服务器 ID 或证书身份已被占用。", res.status, code, extra);
    }
    if (path === "admin/nodes" && res.status === 409) {
      throw new ApiError("服务器名已存在，请检查服务器列表", res.status, code, extra);
    }
    if (errorCode) {
      throw new ApiError(
        relocateErrorMessage(errorCode, portError, detail),
        res.status,
        code,
        extra,
      );
    }
    const invalidExitMatch = code.match(
      /^invalid exit protocol or credential for "(.+)"$/,
    );
    if (invalidExitMatch) {
      throw new ApiError(
        `落地「${invalidExitMatch[1]}」的协议或凭据无效，请编辑补全后再同步`,
        res.status,
        code,
        extra,
      );
    }
    throw new ApiError(
      errorMessages[code] || "操作失败，请刷新后核对结果",
      res.status,
      code,
      extra,
    );
  }
  return res.status === 204 ? (undefined as T) : res.json();
}

export async function loadInitialData() {
  const [
    members,
    routes,
    seats,
    nodes,
    transfers,
    outbounds,
    rules,
    exits,
    links,
    trend,
    system,
    owner,
    nodeRouting,
    carrierRoutes,
    updateState,
  ] = await Promise.all([
    request<Member[]>("admin/members"),
    request<Route[]>("admin/routes"),
    request<Seat[]>("admin/seats"),
    request<NodeInfo[]>("nodes"),
    request<Transfer[]>("admin/transfers").catch(() => []),
    request<Outbound[]>("admin/outbounds").catch(() => []),
    request<RoutingRule[]>("admin/routing-rules").catch(() => []),
    request<ManagedExit[]>("admin/exits").catch(() => []),
    request<MemberLinkSummary[]>("admin/links").catch(() => []),
    request<StatsTrendMonth[]>("admin/stats/trend?months=6").catch(() => []),
    request<SystemInfo>("admin/system").catch(() => null),
    request<OwnerInfo>("admin/owner").catch(() => null),
    request<NodeRoutingView[]>("admin/routing/nodes").catch(() => null),
    loadCarrierRoutes().catch(() => null),
    loadCachedUpdate().catch(() => null),
  ]);
  return {
    members,
    routes,
    seats,
    nodes,
    transfers,
    outbounds,
    rules,
    exits,
    links,
    trend,
    system,
    owner,
    nodeRouting,
    carrierRoutes,
    updateState,
  };
}

export function loadMonitor() {
  return request<MonitorResponse>("admin/monitor");
}

export function loadAudit(params?: {
  action?: string;
  target?: string;
  before?: number;
}) {
  const q = new URLSearchParams();
  if (params?.action) q.set("action", params.action);
  if (params?.target) q.set("target", params.target);
  if (params?.before) q.set("before", String(params.before));
  const qs = q.toString();
  return request<AuditEvent[]>("admin/audit" + (qs ? "?" + qs : ""));
}

export function loadSeatHistory(seatId: string) {
  return request<SeatHistoryPeriod[]>(
    "admin/seats/" + encodeURIComponent(seatId) + "/history",
  );
}

export function loadUsageReviews(seatId?: string) {
  const qs = seatId ? "?seatId=" + encodeURIComponent(seatId) : "";
  return request<UsageReviewItem[]>("admin/reviews" + qs);
}

export function loadUsageSettlements(seatId?: string) {
  const qs = seatId ? "?seatId=" + encodeURIComponent(seatId) : "";
  return request<UsageSettlement[]>("admin/settlements" + qs);
}

export function submitUsageSettlement(payload: {
  assignment: string;
  period: number;
  sequence: number;
  anomalies: number;
  addUploadBytes: number;
  addDownloadBytes: number;
}) {
  return request("admin/settlements", "POST", payload);
}

export function loadMemberLinks(
  memberId: string,
  reset: "" | "subscription" | "lookup" = "",
) {
  return request<LinkSet>(
    "admin/members/" + encodeURIComponent(memberId) + "/links",
    "POST",
    { reset },
  );
}

export function loadMemberPreview(memberId: string) {
  return request<string>(
    "admin/members/" + encodeURIComponent(memberId) + "/preview",
  );
}

export function loadSubscriptionTemplate() {
  return request<SubscriptionTemplateResponse>("admin/subscriptions/template");
}

export function saveSubscriptionTemplate(yaml: string) {
  return request("admin/subscriptions/template", "PUT", { yaml });
}

export function resetSubscriptionTemplate() {
  return request("admin/subscriptions/template", "DELETE");
}

export function loadSubscriptionNodeNameTemplate() {
  return request<SubscriptionNodeNameTemplateResponse>(
    "admin/subscriptions/node-name-template",
  );
}

export function saveSubscriptionNodeNameTemplate(template: string) {
  return request<SubscriptionNodeNameTemplateResponse>(
    "admin/subscriptions/node-name-template",
    "PUT",
    { template },
  );
}

export function resetSubscriptionNodeNameTemplate() {
  return request("admin/subscriptions/node-name-template", "DELETE");
}

export function loadRouteEndpoint(routeId: string) {
  return request<Endpoint>(
    "admin/routes/" + encodeURIComponent(routeId) + "/endpoint",
  );
}

export function saveRouteEndpoint(
  routeId: string,
  payload: Record<string, unknown>,
) {
  return request(
    "admin/routes/" + encodeURIComponent(routeId) + "/endpoint",
    "PUT",
    payload,
  );
}

export function startRouteRelocation(
  routeId: string,
  payload: {
    groupId: string;
    nodeId: string;
    inboundTag: string;
    endpoint?: Record<string, unknown>;
  },
) {
  return request<RouteRelocationStatus>(
    "admin/routes/" + encodeURIComponent(routeId) + "/relocate",
    "POST",
    payload,
    undefined,
    20_000,
  );
}

export function loadRouteRelocation(opId: string) {
  return request<RouteRelocationStatus>(
    "admin/routes/relocations/" + encodeURIComponent(opId),
  );
}

export function retryRouteRelocationSync(opId: string) {
  return request<RouteRelocationStatus>(
    "admin/routes/relocations/" + encodeURIComponent(opId) + "/retry-sync",
    "POST",
    {},
    undefined,
    20_000,
  );
}

export function applyMemberGroupRoutes(
  memberId: string,
  payload: {
    groupId: string;
    addRouteIds: string[];
    removeSeatIds: string[];
    quotaBytes?: number;
    expiresAt?: number;
    ipLimit?: number | null;
    backupRouteId?: string | null;
    exitPolicy?: string;
  },
) {
  return request<GroupRoutesResult>(
    "admin/members/" + encodeURIComponent(memberId) + "/group-routes",
    "POST",
    payload,
  );
}

export function generateVlessEncryption(mode: "mlkem768" | "x25519" = "mlkem768") {
  return request<VlessEncPair>("admin/crypto/vlessenc", "POST", { mode });
}

export function loadNodeDetail(nodeId: string, signal: AbortSignal) {
  return request<NodeDetail>(
    "admin/nodes/" + encodeURIComponent(nodeId) + "/detail", "GET", undefined, signal,
  );
}

export function updateNodeMeta(
  nodeId: string,
  patch: { id?: string; region?: string; role?: NodeRole },
) {
  return request(
    "admin/nodes/" + encodeURIComponent(nodeId),
    "PATCH",
    patch,
  );
}

export function loadRoutingNodes() {
  return request<NodeRoutingView[]>("admin/routing/nodes");
}

export function loadCarrierRoutes() {
  return request<NodeCarrierRoutesView[]>("admin/carrier-routes");
}

export function probeNodeCarrierRoutes(nodeId: string) {
  return request(
    "admin/nodes/" + encodeURIComponent(nodeId) + "/carrier-routes/probe",
    "POST",
  );
}

export function loadNodeSNICandidates(nodeId: string, signal?: AbortSignal) {
  return request<NodeSNIProbeView>(
    "admin/nodes/" + encodeURIComponent(nodeId) + "/sni-candidates",
    "GET", undefined, signal,
  );
}

export function probeNodeSNICandidates(nodeId: string, signal?: AbortSignal) {
  return request(
    "admin/nodes/" + encodeURIComponent(nodeId) + "/sni-candidates/probe",
    "POST", undefined, signal,
  );
}

export function triggerNodeAgentUpdate(nodeId: string) {
  return request(
    "admin/nodes/" + encodeURIComponent(nodeId) + "/agent-update",
    "POST",
    {},
  );
}

export function takeoverNodeFirewall(
  nodeId: string,
  ports: FirewallTakeoverItem[],
) {
  return request(
    "admin/nodes/" + encodeURIComponent(nodeId) + "/firewall/takeover",
    "POST",
    { ports },
  );
}

export function triggerBatchAgentUpdate() {
  return request<{ queued: string[]; skipped: string[] }>(
    "admin/nodes/agent-update",
    "POST",
    {},
  );
}

export function setAgentAutoUpdate(enabled: boolean) {
  return request("admin/settings/agent-auto-update", "PUT", { enabled });
}

export function loadCarrierTraceTargets() {
  return request<CarrierTraceTargetsSettings>(
    "admin/settings/carrier-trace-targets",
  );
}

export function saveCarrierTraceTargets(
  targets: CarrierTraceTargets,
  reprobe = true,
) {
  return request<CarrierTraceTargetsSettings>(
    "admin/settings/carrier-trace-targets",
    "PUT",
    { targets, reprobe },
  );
}

export function syncAllRouting() {
  return request<{ synced: string[]; skipped: string[] }>(
    "admin/routing/sync-all",
    "POST",
    {},
  );
}

export function syncNodeRouting(nodeId: string) {
  return request<{ version: number; hash: string }>(
    "admin/nodes/" + encodeURIComponent(nodeId) + "/routing/sync",
    "POST",
    {},
  );
}

export function syncNodeExits(nodeId: string) {
  return request<{ version: number; hash: string }>(
    "admin/nodes/" + encodeURIComponent(nodeId) + "/exits/sync",
    "POST",
    {},
  );
}

export function probeNodeRouting(nodeId: string) {
  return request(
    "admin/nodes/" + encodeURIComponent(nodeId) + "/routing/probe",
    "POST",
    {},
  );
}

export function reorderOutbounds(outboundIds: string[]) {
  return request("admin/outbounds/reorder", "POST", { outboundIds });
}

export function updateOutboundNodes(outboundId: string, nodeIds: string[]) {
  return request(
    "admin/outbounds/" + encodeURIComponent(outboundId) + "/nodes",
    "PUT",
    { nodeIds },
  );
}

export function reorderRoutingRules(ruleIds: string[]) {
  return request("admin/routing-rules/reorder", "POST", { ruleIds });
}

export function setNodeDefaultOutbound(
  nodeId: string,
  outboundTag: string,
  autoAttachOutbound = true,
) {
  return request(
    "admin/nodes/" + encodeURIComponent(nodeId) + "/routing/default-outbound",
    "PUT",
    { outboundTag, autoAttachOutbound },
  );
}

export function loadCoreNodes() {
  return request<CoreNodeSummary[]>("admin/core/nodes");
}

export function loadXrayReleases() {
  return request<{ releases: XrayReleaseInfo[]; error: string }>(
    "admin/core/releases",
  );
}

export function createCoreJob(
  nodeId: string,
  payload: {
    action: CoreJobView["action"];
    version?: string;
    service?: "xray" | "agent";
    lines?: number;
  },
) {
  return request<{ id: string }>(
    "admin/nodes/" + encodeURIComponent(nodeId) + "/core/jobs",
    "POST",
    payload,
  );
}

export function loadCoreJob(jobId: string) {
  return request<CoreJobView>(
    "admin/core/jobs/" + encodeURIComponent(jobId),
  );
}

export function loadCachedUpdate() {
  return request<UpdateState>("admin/update?cached");
}

export function checkUpdate(check = true) {
  return request<UpdateState>(check ? "admin/update?check" : "admin/update");
}

export function applyUpdate(target: string) {
  return request<UpdateState>("admin/update", "POST", { target });
}

export function loadOwnerInfo() {
  return request<OwnerInfo>("admin/owner");
}

export function updateOwnerUsername(username: string) {
  return request("admin/owner/username", "PUT", { username });
}

export function updateOwnerPassword(
  currentPassword: string,
  newPassword: string,
) {
  return request("admin/owner/password", "PUT", {
    currentPassword,
    newPassword,
  });
}

export function beginOwnerTotp() {
  return request<{ secret: string }>("admin/owner/totp/begin", "POST", {});
}

export function confirmOwnerTotp(code: string) {
  return request("admin/owner/totp/confirm", "POST", { code });
}

export function disableOwnerTotp() {
  return request("admin/owner/totp", "DELETE");
}

export function savePublicOrigin(payload: {
  origin: string;
  currentPassword: string;
  code?: string;
}) {
  return request<{
    publicOrigin: string;
    publicOriginSource: PublicOriginSource;
    publicOriginEditable: boolean;
  }>("admin/settings/public-origin", "PUT", payload);
}

export function loadBackups() {
  return request<BackupListResponse>("admin/backups");
}

export function createBackup() {
  return request<BackupCreateResponse>(
    "admin/backups",
    "POST",
    undefined,
    undefined,
    60_000,
  );
}

export function saveBackupSettings(settings: BackupSettings) {
  return request<BackupSettingsResponse>(
    "admin/backups/settings",
    "PUT",
    settings,
  );
}

export function deleteBackup(name: string) {
  return request("admin/backups/" + encodeURIComponent(name), "DELETE");
}

export async function downloadBackup(name: string) {
  const res = await fetch(
    "/api/admin/backups/" + encodeURIComponent(name) + "/download",
    {
      method: "GET",
      headers: { "X-Raydeck": "console" },
      signal: AbortSignal.timeout(60_000),
      redirect: "error",
    },
  );
  if (res.status === 401) {
    throw new Unauthorized();
  }
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const code = String(errBody.error || "");
    throw new ApiError(
      errorMessages[code] || "下载备份失败，请刷新后重试",
      res.status,
      code,
    );
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ========= Constants & Formatting Helpers (UTC+8) ========= */

export const GiB = 1024 ** 3;

export function isValidIPv4(value: string): boolean {
  const s = value.trim();
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(s)) return false;
  return s.split(".").every((part) => Number(part) <= 255);
}

export function isValidIPv6(value: string): boolean {
  let s = value.trim();
  if (s.startsWith("[") && s.endsWith("]")) {
    s = s.slice(1, -1);
  }
  if (!s || !s.includes(":") || s.includes("%") || /\s/.test(s)) return false;
  const dbl = s.split("::");
  if (dbl.length > 2) return false;
  const parsePart = (part: string, allowV4Tail: boolean): number | null => {
    if (!part) return 0;
    const groups = part.split(":");
    let count = 0;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (allowV4Tail && i === groups.length - 1 && g.includes(".")) {
        if (!isValidIPv4(g)) return null;
        count += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(g)) {
        count += 1;
      } else {
        return null;
      }
    }
    return count;
  };
  if (dbl.length === 1) {
    return parsePart(dbl[0], true) === 8;
  }
  const left = parsePart(dbl[0], false);
  const right = parsePart(dbl[1], true);
  if (left === null || right === null) return false;
  return left + right < 8;
}

export function isIPv6Address(value: string): boolean {
  const s = value.trim();
  return !s.startsWith("[") && isValidIPv6(s);
}

export function formatHostPort(host: string, port: number): string {
  const clean = host.trim();
  if (!clean) return `:${port}`;
  if (isIPv6Address(clean)) return `[${clean}]:${port}`;
  return `${clean}:${port}`;
}

export function formatRevision(rev?: string): string {
  if (!rev) return "dev";
  return /^[0-9a-f]{40}$/.test(rev) ? rev.slice(0, 8) : rev;
}

export function hasAvailableUpdate(state: UpdateState | null | undefined): boolean {
  return Boolean(
    state?.latest &&
      state.latest !== state.current &&
      state.status === "ready",
  );
}
export const DAY = 24 * 3600 * 1000;

export function formatBytes(bytes: number, digits = 1): string {
  const abs = Math.abs(bytes);
  if (abs === 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let idx = 0;
  let val = abs;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  const fixed =
    idx <= 1
      ? Math.round(val).toString()
      : val >= 100
        ? val.toFixed(0)
        : val.toFixed(digits);
  return `${bytes < 0 ? "-" : ""}${fixed.replace(/\.0$/, "")} ${units[idx]}`;
}

export function formatRate(
  bps: number | null | undefined,
  compact = false,
): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps) || bps < 0) {
    return "—";
  }
  if (bps < 1) return compact ? "0B/s" : "0 B/s";
  const units = compact
    ? ["B/s", "K/s", "M/s", "G/s"]
    : ["B/s", "KB/s", "MB/s", "GB/s"];
  let idx = 0;
  let val = bps;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  const fixed =
    idx === 0
      ? Math.round(val).toString()
      : val >= 100
        ? val.toFixed(0)
        : val.toFixed(1).replace(/\.0$/, "");
  return compact ? `${fixed}${units[idx]}` : `${fixed} ${units[idx]}`;
}

export function formatDateTime(ms: number, compact = false): string {
  if (!ms) return "—";
  const d = new Date(ms + 8 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  if (compact) return `${m}-${day} ${hh}:${mm}`;
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

export function formatDate(ms: number): string {
  if (!ms) return "—";
  const d = new Date(ms + 8 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatRelative(ms: number, now = Date.now()): string {
  if (!ms) return "从未";
  const diff = now - ms;
  const abs = Math.abs(diff);
  if (abs < 5_000) return "刚刚";
  const suffix = diff >= 0 ? "前" : "后";
  if (abs < 60_000) return `${Math.max(1, Math.round(abs / 1000))} 秒${suffix}`;
  if (abs < 3600_000) return `${Math.round(abs / 60_000)} 分钟${suffix}`;
  if (abs < DAY) return `${Math.round(abs / 3600_000)} 小时${suffix}`;
  return `${Math.round(abs / DAY)} 天${suffix}`;
}

export function formatUptime(startedAt: number, now = Date.now()): string {
  if (!startedAt) return "未运行";
  const diff = Math.max(0, now - startedAt);
  if (diff < 60_000) return "刚启动";
  if (diff < 3600_000) return `已运行 ${Math.max(1, Math.floor(diff / 60_000))} 分钟`;
  if (diff < DAY) return `已运行 ${Math.floor(diff / 3600_000)} 小时`;
  return `已运行 ${Math.floor(diff / DAY)} 天`;
}

export function getResetDay(resetsAt: number, explicitDay?: number | null): number {
  if (explicitDay && explicitDay >= 1 && explicitDay <= 31) return explicitDay;
  if (!resetsAt) return 1;
  const d = new Date(resetsAt + 8 * 3600 * 1000);
  return d.getUTCDate();
}

export function daysUntil(ms: number, now = Date.now()): number {
  return Math.ceil((ms - now) / DAY);
}

export function isUnlimitedQuota(quotaBytes: number): boolean {
  return quotaBytes === 0;
}

export function isUnlimitedExpiry(expiresAt: number): boolean {
  return expiresAt === 0;
}

export function isLowQuotaSeat(
  seat: Pick<Seat, "quotaBytes" | "remainingBytes">,
): boolean {
  return seat.quotaBytes > 0 && seat.remainingBytes / seat.quotaBytes <= 0.1;
}

export function isExpiringSeat(
  seat: Pick<Seat, "expiresAt" | "reasons">,
  now = Date.now(),
): boolean {
  return (
    !seat.reasons.includes("expired") &&
    seat.expiresAt > 0 &&
    daysUntil(seat.expiresAt, now) <= 7
  );
}

export function formatQuota(bytes: number, digits = 1): string {
  return bytes === 0 ? "无限" : formatBytes(bytes, digits);
}

export function formatExpiry(ms: number): string {
  return ms === 0 ? "长期有效" : formatDate(ms);
}

export function portMessage(reason: string): string {
  if (reason === "invalid")
    return "无法解析监听地址或端口，请使用 IP 和单个数字端口。";
  if (reason === "unavailable")
    return "无法读取服务器监听端口，请检查 ss 命令。";
  const [network, port, owner] = reason.split("/");
  const detail =
    owner === "duplicate"
      ? "在配置中重复监听"
      : owner === "xui"
        ? "已被 3x-ui 占用"
        : "已被其他服务占用";
  return `${(network || "").toUpperCase()} ${port} ${detail}，请更换端口。`;
}

const RELOCATE_ERROR_MESSAGES: Record<string, string> = {
  "RD-RM-101": "提交的线路归属或入站配置参数有误，请核对后重试。",
  "RD-RM-102": "原线路不存在或已被删除，请刷新列表后确认。",
  "RD-RM-103": "目标服务器不存在或尚未完成首次接入。",
  "RD-RM-104": "目标服务器已存在同名入站标识，或该标识正处于清理队列中，请更换入站标识。",
  "RD-RM-105": "原线路当前有正在发布中的入站配置，请待发布完成后重试。",
  "RD-RM-106": "原服务器正在执行其他配置发布或核心任务，请稍后重试。",
  "RD-RM-107": "目标服务器正在执行其他配置发布或核心任务，请稍后重试。",
  "RD-RM-108": "原服务器当前离线，无法确认删除原有入站配置，请待其上线后重试。",
  "RD-RM-109": "目标服务器当前离线，无法同步最新线路配置，请待其上线后重试。",
  "RD-RM-110": "原服务器 Agent 版本过旧，暂不支持自动删除入站（inbound-remove-v1），请先升级原服务器 Agent。",
  "RD-RM-111": "目标服务器未启用入站配置同步（inbound-v1），请先升级并启用配置发布。",
  "RD-RM-112": "目标服务器 Agent 版本过旧，不支持当前线路的多协议或扩展参数（inbound-v2），请先升级目标服务器 Agent。",
  "RD-RM-113": "同步任务状态已变化或当前不允许重试，请刷新线路列表后核对最新状态。",
  "RD-RM-114": "浏览器自动生成 Reality 或 VLESS 原生加密密钥对失败，请通过 HTTPS 或 localhost 访问管理台。",
  "RD-RM-201": "原服务器删除旧入站配置失败（Xray 校验或重载异常，已自动回滚），请查看原服务器 Agent 与 Xray 日志。",
  "RD-RM-202": "原服务器清理旧入站时发生端口预检异常，请检查原服务器端口占用。",
  "RD-RM-203": "等待原服务器确认删除旧入站超时，请检查原服务器网络连通性与 Agent 运行状态，恢复后可点击「重试同步」继续确认。",
  "RD-RM-204": "清理旧入站过程中原服务器断开离线，请待原服务器恢复在线后点击「重试同步」继续确认。",
  "RD-RM-301": "原入站已删除，但向目标服务器排入最新配置失败（目标服务器繁忙或状态冲突），可点击「重试同步」。",
  "RD-RM-302": "原入站已删除，但目标服务器同步最新配置时发生端口冲突，请调整端口后重试。",
  "RD-RM-303": "原入站已删除，但目标服务器同步最新配置失败（Xray 校验或重载未通过），请检查端口、证书或 Agent 版本。",
  "RD-RM-304": "原入站已删除，但等待目标服务器确认最新配置超时，请检查目标服务器网络与 Agent 日志。",
  "RD-RM-305": "原入站已删除，但同步过程中目标服务器断开离线，恢复在线后可点击「重试同步」。",
  "RD-RM-306": "原入站已删除，但目标服务器重连后能力降级，不再支持当前入站所需的协议能力。",
  "RD-RM-500": "主控处理同步请求时发生内部异常，请刷新页面核对线路状态。",
};

export function relocateErrorMessage(
  errorCode?: string,
  portError?: string,
  detail?: string,
): string {
  const base =
    (errorCode && RELOCATE_ERROR_MESSAGES[errorCode]) ||
    "线路归属同步失败，请结合错误代码排查。";
  if (portError) {
    return `${base} ${portMessage(portError)}`;
  }
  if (detail && detail !== "unchanged" && !errorCode) {
    return `${base}（${detail}）`;
  }
  return base;
}

export const auditActionLabels: Record<string, string> = {
  node: "服务器",
  enroll: "自动接入",
  enrollment: "自动接入",
  member: "车友",
  route: "线路",
  term: "期限续费",
  pause: "启停控制",
  quota: "额度调整",
  proposal: "分配申请",
  assignment: "授权变更",
  policy: "策略同步",
  release: "配置发布",
  transfer: "线路迁移",
  import: "离线导入",
  settle: "异常结算",
  links: "订阅链接",
  outbound: "出口",
  routing: "分流规则",
  exit: "落地",
  core: "Xray 核心",
  owner: "管理员",
  template: "订阅模板",
  settings: "系统设置",
  "agent-update": "Agent 升级",
  backup: "数据备份",
};

function flattenOutboundSettings(
  proto: string,
  raw: unknown,
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const settings = raw as Record<string, unknown>;
  const key = proto === "vless" ? "vnext" : "servers";
  const list = settings[key];
  if (Array.isArray(list)) {
    if (list.length !== 1 || !list[0] || typeof list[0] !== "object" || Array.isArray(list[0])) {
      return null;
    }
    const peer = { ...(list[0] as Record<string, unknown>) };
    if ("users" in peer) {
      const users = peer.users;
      if (Array.isArray(users)) {
        if (users.length > 1) return null;
        const user = users[0];
        if (user && typeof user === "object" && !Array.isArray(user)) {
          delete peer.users;
          return { ...peer, ...(user as Record<string, unknown>) };
        }
      }
      delete peer.users;
    }
    return peer;
  }
  return { ...settings };
}

export function buildOutboundConfigJson(input: {
  tag: string;
  protocol: string;
  address: string;
  port: number;
  credential?: string;
}, previous?: string): string {
  const { tag, address, port, credential } = input;
  const proto = input.protocol === "ss2022" ? "shadowsocks" : input.protocol;
  if (previous) {
    try {
      const config = JSON.parse(previous);
      if (config && typeof config === "object" && config.protocol === proto) {
        const next = flattenOutboundSettings(proto, config.settings);
        if (next) {
          if (proto === "vless") {
            next.address = address;
            next.port = port;
            next.id = credential || "";
            if (!next.encryption) next.encryption = "none";
            return JSON.stringify({ ...config, tag, settings: next });
          }
          if (proto === "shadowsocks" || proto === "trojan") {
            next.address = address;
            next.port = port;
            next.password = credential || "";
            if (proto === "shadowsocks" && !next.method) {
              next.method = "2022-blake3-aes-256-gcm";
            }
            return JSON.stringify({ ...config, tag, settings: next });
          }
          if (proto === "socks" || proto === "http") {
            next.address = address;
            next.port = port;
            if (credential && credential.includes(":")) {
              const idx = credential.indexOf(":");
              next.user = credential.slice(0, idx);
              next.pass = credential.slice(idx + 1);
            } else {
              delete next.user;
              delete next.pass;
            }
            return JSON.stringify({ ...config, tag, settings: next });
          }
        }
      }
    } catch {
      // Fall back to fresh flat config when previous JSON is malformed.
    }
  }
  if (proto === "socks" || proto === "http") {
    const settings: Record<string, unknown> = { address, port };
    if (credential && credential.includes(":")) {
      const idx = credential.indexOf(":");
      settings.user = credential.slice(0, idx);
      settings.pass = credential.slice(idx + 1);
    }
    return JSON.stringify({ tag, protocol: proto, settings });
  }
  if (proto === "shadowsocks") {
    return JSON.stringify({
      tag,
      protocol: "shadowsocks",
      settings: {
        address,
        port,
        method: "2022-blake3-aes-256-gcm",
        password: credential || "",
      },
    });
  }
  if (proto === "vless") {
    return JSON.stringify({
      tag,
      protocol: "vless",
      settings: {
        address,
        port,
        id: credential || "",
        encryption: "none",
      },
    });
  }
  if (proto === "trojan") {
    return JSON.stringify({
      tag,
      protocol: "trojan",
      settings: { address, port, password: credential || "" },
    });
  }
  return JSON.stringify({
    tag,
    protocol: proto,
    settings: { address, port },
  });
}
