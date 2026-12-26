import type { CSSProperties } from "react";
import { useEffect, useRef, useState } from "react";
import {
  ArrowUpCircle,
  Check,
  CloudDownload,
  Compass,
  Copy,
  Cpu,
  Database,
  Globe,
  KeyRound,
  Lock,
  LogOut,
  RefreshCw,
  RotateCw,
  SearchCheck,
  ShieldCheck,
  Terminal,
  UserCog,
} from "lucide-react";
import type {
  AuditEvent,
  BackupListResponse,
  CarrierTraceTargets,
  CoreJobView,
  CoreNodeSummary,
  OwnerInfo,
  SystemInfo,
  ToastItem,
  UpdateState,
  XrayReleaseInfo,
} from "../types";
import {
  auditActionLabels,
  beginOwnerTotp,
  confirmOwnerTotp,
  createCoreJob,
  disableOwnerTotp,
  formatDate,
  formatDateTime,
  formatRelative,
  formatRevision,
  formatUptime,
  hasAvailableUpdate,
  loadAudit,
  loadBackups,
  loadCarrierTraceTargets,
  loadCoreJob,
  loadCoreNodes,
  loadXrayReleases,
  saveCarrierTraceTargets,
  savePublicOrigin,
  updateOwnerPassword,
  updateOwnerUsername,
} from "../api";
import {
  buildReverseProxySnippet,
  buildSshTunnelCommand,
  normalizePublicOrigin,
  validatePublicOrigin,
} from "../publicOrigin";
import {
  CARRIER_PROVINCE_GROUPS,
  CARRIER_PROVINCE_PRESETS,
  CARRIER_QUICK_PRESETS,
  DEFAULT_CARRIER_TARGETS,
  findMatchingProvincePreset,
  targetsEqual,
} from "../carrierPresets";
import { Drawer, Modal } from "../components/Overlays";
import { NavStrip } from "../components/Motion";
import { BackupPanel } from "../components/BackupPanel";
import { formatXrayVersion, isXrayOutdated } from "../xrayVersion";

const CORE_ACTION_LABELS: Record<string, string> = {
  inspect: "状态检查",
  restart_xray: "重启核心",
  upgrade_xray: "升级核心",
  update_geodata: "更新 Geo",
  fetch_logs: "读取日志",
  fetch_config: "读取配置",
};

const CARRIER_TARGET_ROWS: {
  carrier: string;
  v4Key: keyof CarrierTraceTargets;
  v6Key: keyof CarrierTraceTargets;
}[] = [
  { carrier: "电信", v4Key: "ct4", v6Key: "ct6" },
  { carrier: "联通", v4Key: "cu4", v6Key: "cu6" },
  { carrier: "移动", v4Key: "cm4", v6Key: "cm6" },
];

function coreHealthView(n: CoreNodeSummary): {
  led: "on" | "warn" | "fault" | "off";
  label: string;
} {
  if (!n.coreCapable) return { led: "off", label: "未支持" };
  if (n.nodeStatus !== "online") return { led: "fault", label: "离线" };
  const s = n.status;
  if (!s) return { led: "warn", label: "待检查" };
  if (s.xrayState === "stopped") return { led: "fault", label: "已停止" };
  if (!s.xrayHealthy) return { led: "fault", label: "运行异常" };
  return { led: "on", label: "运行正常" };
}

const AGENT_MODE_LABELS: Record<string, string> = {
  disabled: "未启用",
  local: "本地开发",
  direct: "直连 mTLS",
  websocket: "HTTPS /agent",
};

export function OpsSettingsPage({
  owner,
  system,
  updateState,
  initialTab = "xray",
  onOpenUpdateModal,
  onOwnerChanged,
  onLogout,
  onToast,
}: {
  owner: OwnerInfo | null;
  system: SystemInfo | null;
  updateState: UpdateState | null;
  initialTab?: "xray" | "backup" | "admin" | "audit" | "system";
  onOpenUpdateModal: () => void;
  onOwnerChanged: () => Promise<void>;
  onLogout: () => Promise<void>;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const [tab, setTab] = useState<"xray" | "backup" | "admin" | "audit" | "system">(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  // Xray Core state
  const [coreNodes, setCoreNodes] = useState<CoreNodeSummary[]>([]);
  const [releases, setReleases] = useState<XrayReleaseInfo[]>([]);
  const [busyNode, setBusyNode] = useState<string | null>(null);
  const [drawerNodeId, setDrawerNodeId] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<"logs" | "config">("logs");
  const [drawerContent, setDrawerContent] = useState<string>("");
  const [drawerLoading, setDrawerLoading] = useState(false);

  // Audit state
  const [audit, setAudit] = useState<AuditEvent[]>([]);
  const [auditAction, setAuditAction] = useState("");
  const [auditLoading, setAuditLoading] = useState(false);

  // Backup state
  const [backupData, setBackupData] = useState<BackupListResponse | null>(null);
  const [backupLoading, setBackupLoading] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const backupReqRef = useRef(0);

  // Admin account form state
  const [nextUser, setNextUser] = useState(
    owner?.username || system?.ownerUsername || "",
  );
  const [curPass, setCurPass] = useState("");
  const [newPass, setNewPass] = useState("");
  const [confirmPass, setConfirmPass] = useState("");
  const [savingAdmin, setSavingAdmin] = useState(false);

  // 2FA bind modal state
  const [totpModalOpen, setTotpModalOpen] = useState(false);
  const [pendingSecret, setPendingSecret] = useState("");
  const [verifyCode, setVerifyCode] = useState("");
  const [copiedSecret, setCopiedSecret] = useState(false);

  // Carrier route probe target settings
  const [traceDefaults, setTraceDefaults] = useState<CarrierTraceTargets>(
    DEFAULT_CARRIER_TARGETS,
  );
  const [traceSaved, setTraceSaved] = useState<CarrierTraceTargets>(
    DEFAULT_CARRIER_TARGETS,
  );
  const [traceDraft, setTraceDraft] = useState<CarrierTraceTargets>(
    DEFAULT_CARRIER_TARGETS,
  );
  const [traceCustom, setTraceCustom] = useState(false);
  const [savingTraceTargets, setSavingTraceTargets] = useState(false);

  // Network & public subscription origin state
  const [publicOriginDraft, setPublicOriginDraft] = useState(
    system?.publicOrigin || "",
  );
  const [originModalOpen, setOriginModalOpen] = useState(false);
  const [pendingOrigin, setPendingOrigin] = useState("");
  const [originAuthPass, setOriginAuthPass] = useState("");
  const [originAuthCode, setOriginAuthCode] = useState("");
  const [savingPublicOrigin, setSavingPublicOrigin] = useState(false);
  const [proxySnippetKind, setProxySnippetKind] = useState<"none" | "caddy" | "nginx">("none");

  useEffect(() => {
    setPublicOriginDraft(system?.publicOrigin || "");
  }, [system?.publicOrigin]);

  const copyText = async (text: string, label: string) => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard_unavailable");
      }
      await navigator.clipboard.writeText(text);
      onToast(`已复制 ${label}`, "success");
    } catch {
      onToast(`复制 ${label} 失败，请手动选中复制`, "warning");
    }
  };

  useEffect(() => {
    setNextUser(owner?.username || system?.ownerUsername || "");
  }, [owner?.username, system?.ownerUsername]);

  const refreshCore = async () => {
    try {
      const list = await loadCoreNodes();
      setCoreNodes(list);
    } catch {
      // ignore
    }
  };

  const refreshAudit = async (action = auditAction) => {
    setAuditLoading(true);
    try {
      const list = await loadAudit(action ? { action } : undefined);
      setAudit(list);
    } catch {
      // ignore
    } finally {
      setAuditLoading(false);
    }
  };

  const refreshBackups = async (): Promise<boolean> => {
    const reqId = ++backupReqRef.current;
    setBackupLoading(true);
    try {
      const res = await loadBackups();
      if (reqId !== backupReqRef.current) return true;
      setBackupData(res);
      setBackupError(null);
      return true;
    } catch (e) {
      if (reqId !== backupReqRef.current) return false;
      setBackupError(
        e instanceof Error ? e.message : "备份列表加载失败，服务可能暂不可用",
      );
      return false;
    } finally {
      if (reqId === backupReqRef.current) {
        setBackupLoading(false);
      }
    }
  };

  useEffect(() => {
    void refreshCore();
    void refreshBackups();
    loadXrayReleases()
      .then((res) => setReleases(res.releases || []))
      .catch(() => {});
    void refreshAudit("");
    loadCarrierTraceTargets()
      .then((res) => {
        setTraceDefaults(res.defaults);
        setTraceSaved(res.targets);
        setTraceDraft(res.targets);
        setTraceCustom(res.custom);
      })
      .catch(() => {});
  }, []);

  const handleSaveTraceTargets = async (
    next: CarrierTraceTargets,
    reprobe: boolean,
  ) => {
    setSavingTraceTargets(true);
    try {
      const res = await saveCarrierTraceTargets(
        {
          ct4: next.ct4.trim(),
          cu4: next.cu4.trim(),
          cm4: next.cm4.trim(),
          ct6: next.ct6.trim(),
          cu6: next.cu6.trim(),
          cm6: next.cm6.trim(),
        },
        reprobe,
      );
      setTraceDefaults(res.defaults);
      setTraceSaved(res.targets);
      setTraceDraft(res.targets);
      setTraceCustom(res.custom);
      onToast(
        reprobe
          ? "已保存三网探测目标，并向在线节点下发重新探测"
          : "已保存三网探测目标",
        "success",
      );
    } catch (e) {
      onToast(
        e instanceof Error ? e.message : "保存失败，请检查公网域名[:端口]或 IPv4 / IPv6 地址格式",
        "error",
      );
    } finally {
      setSavingTraceTargets(false);
    }
  };

  const latestXrayTag =
    releases.find((r) => !r.prerelease)?.tag || releases[0]?.tag || "";

  const pollJob = async (jobId: string): Promise<CoreJobView | null> => {
    for (let i = 0; i < 40; i++) {
      const job = await loadCoreJob(jobId);
      if (job.state === "succeeded" || job.state === "failed") {
        return job;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    return null;
  };

  const handleCoreAction = async (
    nodeId: string,
    action: "inspect" | "restart_xray" | "upgrade_xray" | "update_geodata",
  ) => {
    setBusyNode(nodeId);
    try {
      const { id } = await createCoreJob(nodeId, {
        action,
        version: action === "upgrade_xray" ? latestXrayTag || "latest" : undefined,
      });
      onToast(`${nodeId} 已下发「${CORE_ACTION_LABELS[action]}」任务`, "info");
      await refreshCore();
      const finished = await pollJob(id);
      await refreshCore();
      if (finished?.state === "succeeded") {
        onToast(
          `${nodeId} ${CORE_ACTION_LABELS[action]}完成${finished.message ? `：${finished.message}` : ""}`,
          "success",
        );
      } else if (finished?.state === "failed") {
        onToast(
          `${nodeId} ${CORE_ACTION_LABELS[action]}失败：${finished.error || finished.message || "未知错误"}`,
          "error",
        );
      }
    } catch (e) {
      onToast(e instanceof Error ? e.message : "任务下发失败", "error");
    } finally {
      setBusyNode(null);
    }
  };

  const openCoreDrawer = async (nodeId: string, targetTab: "logs" | "config") => {
    setDrawerNodeId(nodeId);
    setDrawerTab(targetTab);
    setDrawerLoading(true);
    setDrawerContent("");
    try {
      const { id } = await createCoreJob(
        nodeId,
        targetTab === "logs"
          ? { action: "fetch_logs", service: "xray", lines: 100 }
          : { action: "fetch_config" },
      );
      const finished = await pollJob(id);
      if (!finished) {
        setDrawerContent("等待节点返回超时，请稍后重试。");
      } else if (finished.state === "failed") {
        setDrawerContent(`读取失败：${finished.error || finished.message || ""}`);
      } else {
        setDrawerContent(
          targetTab === "logs"
            ? finished.logs || "（暂无日志输出）"
            : finished.configBody || "（配置为空）",
        );
      }
    } catch (e) {
      setDrawerContent(e instanceof Error ? e.message : "无法读取节点信息");
    } finally {
      setDrawerLoading(false);
    }
  };

  const handleSaveUsername = async () => {
    const clean = nextUser.trim();
    if (!clean) {
      onToast("账号不能为空", "warning");
      return;
    }
    if (clean === owner?.username) {
      onToast("账号未变更", "info");
      return;
    }
    setSavingAdmin(true);
    try {
      await updateOwnerUsername(clean);
      await onOwnerChanged();
      onToast("管理员账号已更新", "success");
    } catch (e) {
      onToast(e instanceof Error ? e.message : "更新账号失败", "error");
    } finally {
      setSavingAdmin(false);
    }
  };

  const handleSavePassword = async () => {
    if (!curPass) {
      onToast("请输入当前密码", "warning");
      return;
    }
    if (newPass.length < 12) {
      onToast("新密码至少 12 位", "warning");
      return;
    }
    if (newPass !== confirmPass) {
      onToast("两次输入的新密码不一致", "warning");
      return;
    }
    setSavingAdmin(true);
    try {
      await updateOwnerPassword(curPass, newPass);
      setCurPass("");
      setNewPass("");
      setConfirmPass("");
      onToast("密码已更新", "success");
    } catch (e) {
      onToast(e instanceof Error ? e.message : "更新密码失败", "error");
    } finally {
      setSavingAdmin(false);
    }
  };

  const openTotpModal = async () => {
    setSavingAdmin(true);
    try {
      const res = await beginOwnerTotp();
      setPendingSecret(res.secret);
      setVerifyCode("");
      setCopiedSecret(false);
      setTotpModalOpen(true);
    } catch (e) {
      onToast(e instanceof Error ? e.message : "无法初始化 2FA 密钥", "error");
    } finally {
      setSavingAdmin(false);
    }
  };

  const handleConfirmTotp = async () => {
    if (!/^\d{6}$/.test(verifyCode.trim())) {
      onToast("请输入 6 位动态码", "warning");
      return;
    }
    setSavingAdmin(true);
    try {
      await confirmOwnerTotp(verifyCode.trim());
      await onOwnerChanged();
      setTotpModalOpen(false);
      onToast("两步验证已生效", "success");
    } catch (e) {
      onToast(e instanceof Error ? e.message : "动态码验证失败", "error");
    } finally {
      setSavingAdmin(false);
    }
  };

  const handleDisableTotp = async () => {
    if (!confirm("关闭两步验证后登录将仅校验账号和密码，确定关闭？")) return;
    setSavingAdmin(true);
    try {
      await disableOwnerTotp();
      await onOwnerChanged();
      onToast("两步验证已关闭", "info");
    } catch (e) {
      onToast(e instanceof Error ? e.message : "关闭失败", "error");
    } finally {
      setSavingAdmin(false);
    }
  };

  const currentRev = formatRevision(system?.revision);
  const hasUpdate = hasAvailableUpdate(updateState);
  const latestRev = updateState?.latest ? formatRevision(updateState.latest) : currentRev;
  const totpEnabled = owner ? owner.totpEnabled : true;
  const displayUsername = owner?.username || system?.ownerUsername || "owner";

  return (
    <div className="hw-scroll">
      <div className="hw-container">
        <NavStrip activeKey={tab} style={{ width: "fit-content" }}>
          <button
            className={`hw-nav-key${tab === "xray" ? " active" : ""}`}
            onClick={() => setTab("xray")}
          >
            {tab === "xray" && <span className="nav-dot" />} Xray 核心 (
            {coreNodes.length})
          </button>
          <button
            className={`hw-nav-key${tab === "backup" ? " active" : ""}`}
            onClick={() => {
              setTab("backup");
              void refreshBackups();
            }}
          >
            {tab === "backup" && <span className="nav-dot" />} 数据备份
            {backupData ? ` (${backupData.items.length})` : ""}
          </button>
          <button
            className={`hw-nav-key${tab === "admin" ? " active" : ""}`}
            onClick={() => setTab("admin")}
          >
            {tab === "admin" && <span className="nav-dot" />} 管理员
          </button>
          <button
            className={`hw-nav-key${tab === "audit" ? " active" : ""}`}
            onClick={() => {
              setTab("audit");
              void refreshAudit(auditAction);
            }}
          >
            {tab === "audit" && <span className="nav-dot" />} 操作记录 (
            {audit.length})
          </button>
          <button
            className={`hw-nav-key${tab === "system" ? " active" : ""}`}
            onClick={() => setTab("system")}
          >
            {tab === "system" && <span className="nav-dot" />} 系统信息
          </button>
        </NavStrip>

        <div key={tab} className="subview-stage" style={{ display: "flex", flexDirection: "column", gap: 18 }}>
        {tab === "xray" && (
          <>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 10,
              }}
            >
              <div className="hw-plate-title">
                <Cpu size={16} /> Xray 核心 ({coreNodes.length})
              </div>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                {latestXrayTag && (
                  <span className="spec-tag mono">最新 {latestXrayTag}</span>
                )}
                <button
                  className="key key-sm"
                  onClick={() => void refreshCore()}
                >
                  <RefreshCw size={13} /> 刷新
                </button>
              </div>
            </div>

            {coreNodes.length === 0 ? (
              <div className="plate-card" style={{ padding: 28, textAlign: "center" }}>
                暂无已注册服务器
              </div>
            ) : (
              <div className="plate-grid-3">
                {coreNodes.map((n, idx) => {
                  const st = n.status;
                  const xrayVer = formatXrayVersion(st?.xrayVersion);
                  const outdated = isXrayOutdated(st?.xrayVersion, latestXrayTag);
                  const health = coreHealthView(n);
                  const isBusy = busyNode === n.nodeId;
                  return (
                    <div
                      className="plate-card hw-stagger-card"
                      style={{ "--stagger": idx } as CSSProperties}
                      key={n.nodeId}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <span className="led-status">
                          <span className={`led led-${health.led}`} />
                          <strong className="mono" style={{ fontSize: 14.5 }}>
                            {n.nodeId}
                          </strong>
                          <span
                            style={{
                              fontSize: 12.5,
                              fontWeight: 600,
                              color:
                                health.led === "on"
                                  ? "var(--power)"
                                  : health.led === "fault"
                                    ? "var(--fault)"
                                    : "var(--signal)",
                            }}
                          >
                            {health.label}
                          </span>
                        </span>
                        <span
                          className={`spec-tag mono${outdated ? " spec-tag-signal" : ""}`}
                        >
                          {outdated ? `${xrayVer} 可升级` : xrayVer}
                        </span>
                      </div>

                      <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
                        {st
                          ? `${st.arch} · ${formatUptime(st.xrayStartedAt)} · Geo ${formatDate(st.geoipUpdatedAt)}`
                          : n.coreCapable
                            ? "等待上报状态，可点击「检查状态」"
                            : "当前节点未开启 core-v1 核心管理"}
                      </div>

                      {n.latestJob && (
                        <div
                          className={`core-job-box ${n.latestJob.state === "failed" ? "fault" : "ok"}`}
                        >
                          <span
                            className={`led led-${n.latestJob.state === "failed" ? "fault" : n.latestJob.state === "running" || n.latestJob.state === "pending" ? "warn" : "on"}`}
                            style={{ marginTop: 4 }}
                          />
                          <div>
                            <strong>
                              {CORE_ACTION_LABELS[n.latestJob.action] ??
                                n.latestJob.action}
                            </strong>
                            ：{n.latestJob.error || n.latestJob.message || n.latestJob.state}
                            <span
                              style={{ color: "var(--ink-2)", marginLeft: 4 }}
                            >
                              （{formatRelative(n.latestJob.updatedAt)}）
                            </span>
                          </div>
                        </div>
                      )}

                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button
                          className="key key-sm"
                          disabled={!n.coreCapable || isBusy}
                          onClick={() => void handleCoreAction(n.nodeId, "inspect")}
                        >
                          <SearchCheck size={13} /> 检查状态
                        </button>
                        <button
                          className="key key-sm"
                          disabled={!n.coreCapable || isBusy}
                          onClick={() =>
                            void handleCoreAction(n.nodeId, "restart_xray")
                          }
                        >
                          <RotateCw size={13} /> 重启核心
                        </button>
                        <button
                          className="key key-sm"
                          disabled={!n.coreCapable || isBusy}
                          onClick={() =>
                            void handleCoreAction(n.nodeId, "update_geodata")
                          }
                        >
                          <Database size={13} /> 更新 Geo
                        </button>
                        {outdated && (
                          <button
                            className="key key-sm key-signal"
                            disabled={!n.coreCapable || isBusy}
                            onClick={() =>
                              void handleCoreAction(n.nodeId, "upgrade_xray")
                            }
                          >
                            <ArrowUpCircle size={13} /> 升级核心
                          </button>
                        )}
                        <button
                          className="key key-sm key-dark"
                          disabled={!n.coreCapable}
                          onClick={() => void openCoreDrawer(n.nodeId, "logs")}
                        >
                          <Terminal size={13} /> 查看日志
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {tab === "backup" && (
          <BackupPanel
            data={backupData}
            loading={backupLoading}
            error={backupError}
            onRefresh={refreshBackups}
            onToast={onToast}
          />
        )}

        {tab === "admin" && (
          <div className="admin-grid">
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <section className="hw-plate">
                <div className="hw-plate-head">
                  <div className="hw-plate-title">
                    <UserCog size={15} /> 管理员账号
                  </div>
                  <button
                    className="key key-sm key-danger"
                    onClick={() => void onLogout()}
                  >
                    <LogOut size={13} /> 退出登录
                  </button>
                </div>
                <div
                  style={{
                    padding: 16,
                    display: "flex",
                    flexDirection: "column",
                    gap: 12,
                  }}
                >
                  <div className="field">
                    <label>登录账号</label>
                    <div style={{ display: "flex", gap: 8 }}>
                      <input
                        className="hw-input"
                        value={nextUser}
                        onChange={(e) => setNextUser(e.target.value)}
                      />
                      <button
                        className="key key-sm key-dark"
                        disabled={savingAdmin}
                        onClick={() => void handleSaveUsername()}
                      >
                        保存
                      </button>
                    </div>
                  </div>
                </div>
              </section>

              <section className="hw-plate">
                <div className="hw-plate-head">
                  <div className="hw-plate-title">
                    <Lock size={15} /> 修改密码
                  </div>
                  <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                    12 ~ 128 位
                  </span>
                </div>
                <div
                  style={{
                    padding: 16,
                    display: "flex",
                    flexDirection: "column",
                    gap: 12,
                  }}
                >
                  <div className="field">
                    <label>当前密码</label>
                    <input
                      className="hw-input"
                      type="password"
                      value={curPass}
                      onChange={(e) => setCurPass(e.target.value)}
                    />
                  </div>
                  <div className="field-row">
                    <div className="field">
                      <label>新密码</label>
                      <input
                        className="hw-input"
                        type="password"
                        value={newPass}
                        onChange={(e) => setNewPass(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label>确认新密码</label>
                      <input
                        className="hw-input"
                        type="password"
                        value={confirmPass}
                        onChange={(e) => setConfirmPass(e.target.value)}
                      />
                    </div>
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <button
                      className="key key-sm key-signal"
                      disabled={savingAdmin}
                      onClick={() => void handleSavePassword()}
                    >
                      更新密码
                    </button>
                  </div>
                </div>
              </section>
            </div>

            <section className="hw-plate" style={{ alignSelf: "start" }}>
              <div className="hw-plate-head">
                <div className="hw-plate-title">
                  <KeyRound size={15} /> 两步验证（2FA）
                </div>
                <span className="led-status" style={{ fontSize: 12.5 }}>
                  <span
                    className={`led led-${totpEnabled ? "on" : "warn"}`}
                  />
                  {totpEnabled ? "已开启" : "未开启"}
                </span>
              </div>
              <div
                style={{
                  padding: 16,
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div style={{ fontSize: 13, color: "var(--ink-2)" }}>
                  使用验证器 App（Bitwarden / 1Password / Google
                  Authenticator）生成 6 位动态码登录。
                </div>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    className="key key-sm key-dark"
                    disabled={savingAdmin}
                    onClick={() => void openTotpModal()}
                  >
                    <KeyRound size={13} />{" "}
                    {totpEnabled ? "重新绑定 2FA" : "开启 2FA"}
                  </button>
                  {totpEnabled && (
                    <button
                      className="key key-sm key-danger"
                      disabled={savingAdmin}
                      onClick={() => void handleDisableTotp()}
                    >
                      关闭 2FA
                    </button>
                  )}
                </div>
              </div>
            </section>
          </div>
        )}

        {tab === "audit" && (
          <section className="hw-plate">
            <div className="hw-plate-head" style={{ flexWrap: "wrap" }}>
              <div className="hw-plate-title">操作记录</div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <select
                  className="hw-select"
                  aria-label="筛选操作类型"
                  style={{ height: 30, fontSize: 12.5, width: 140 }}
                  value={auditAction}
                  onChange={(e) => {
                    const next = e.target.value;
                    setAuditAction(next);
                    void refreshAudit(next);
                  }}
                >
                  <option value="">全部操作</option>
                  {Object.entries(auditActionLabels).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                <button
                  className="key key-sm"
                  disabled={auditLoading}
                  onClick={() => void refreshAudit(auditAction)}
                >
                  <RefreshCw size={12} /> 刷新
                </button>
              </div>
            </div>
            {audit.length === 0 ? (
              <div
                style={{
                  padding: 28,
                  textAlign: "center",
                  color: "var(--ink-2)",
                  fontSize: 13.5,
                }}
              >
                暂无操作记录
              </div>
            ) : (
              <div className="audit-log-scroll">
                {audit.map((ev, idx) => (
                  <div
                    className="spec-row hw-stagger-row"
                    key={ev.id}
                    style={{ "--stagger": idx, flexWrap: "wrap" } as CSSProperties}
                  >
                    <div
                      style={{ display: "flex", alignItems: "center", gap: 10 }}
                    >
                      <span className="spec-tag mono">#{ev.id}</span>
                      <div>
                        <div style={{ fontSize: 13.5, fontWeight: 600 }}>
                          {auditActionLabels[ev.action] || ev.action} · {ev.target}
                        </div>
                        <div
                          style={{ fontSize: 12, color: "var(--ink-2)" }}
                          className="mono"
                        >
                          {ev.action} · v{ev.version} · {formatDateTime(ev.at)}
                        </div>
                      </div>
                    </div>
                    <span className="led-status" style={{ fontSize: 12.5 }}>
                      <span
                        className={`led led-${ev.result === "ok" || ev.result === "applied" || ev.result.endsWith(":succeeded") ? "on" : ev.result.includes("fail") ? "fault" : "warn"}`}
                      />
                      {ev.result}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {tab === "system" && (
          <div
            style={{
              maxWidth: 720,
              display: "flex",
              flexDirection: "column",
              gap: 16,
            }}
          >
            <section className="hw-plate">
              <div className="hw-plate-head">
                <div className="hw-plate-title">
                  <ShieldCheck size={15} /> 系统信息
                </div>
              </div>
              <div className="spec-row">
                <strong>管理员</strong>
                <span className="mono">
                  {displayUsername}（{totpEnabled ? "已开 2FA" : "未开 2FA"}）
                </span>
              </div>
              <div className="spec-row">
                <strong>当前版本</strong>
                <span className="mono">{currentRev}</span>
              </div>
              <div className="spec-row">
                <strong>探针对接</strong>
                <span className="mono">
                  {system?.monitorConfigured ? "已配置" : "未配置"}
                </span>
              </div>
              <div className="spec-row">
                <strong>远程接入</strong>
                <span className="mono">
                  {system?.enrollmentEnabled ? "已启用" : "未启用"}
                </span>
              </div>
              <div className="spec-row" style={{ flexWrap: "wrap", gap: 8 }}>
                <div>
                  <strong>本地备份</strong>
                  <div className="mono" style={{ fontSize: 12, color: "var(--ink-2)" }}>
                    {backupData?.dir || system?.backupDir || "/var/lib/raydeck/local/backups"}
                  </div>
                </div>
                <button
                  type="button"
                  className="key key-sm"
                  onClick={() => {
                    setTab("backup");
                    void refreshBackups();
                  }}
                >
                  管理备份
                </button>
              </div>
            </section>

            <section className="hw-plate">
              <div className="hw-plate-head" style={{ flexWrap: "wrap" }}>
                <div className="hw-plate-title">
                  <Globe size={15} /> 网络与访问
                </div>
                <span
                  className={`spec-tag${
                    system?.publicOriginSource === "env"
                      ? ""
                      : system?.publicOrigin
                        ? " spec-tag-signal"
                        : ""
                  }`}
                >
                  {system?.publicOriginSource === "env"
                    ? "环境变量锁定"
                    : system?.publicOrigin
                      ? "面板配置"
                      : "未配置域名"}
                </span>
              </div>

              <div className="spec-row" style={{ flexWrap: "wrap", gap: 8 }}>
                <div>
                  <strong>管理入口</strong>
                  <div style={{ fontSize: 12, color: "var(--ink-2)" }}>
                    监听端口仅由服务器安装脚本配置（<code className="mono">install-controller.sh configure</code>）
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <span className="mono">{system?.adminListen || "127.0.0.1:18080"}</span>
                  <button
                    type="button"
                    className="key key-sm"
                    onClick={() => {
                      const cmd = buildSshTunnelCommand(system?.adminListen);
                      void copyText(cmd, "SSH 隧道命令");
                    }}
                  >
                    <Copy size={12} /> SSH 隧道
                  </button>
                </div>
              </div>

              <div className="spec-row" style={{ flexWrap: "wrap", gap: 8 }}>
                <div>
                  <strong>订阅监听</strong>
                  <div style={{ fontSize: 12, color: "var(--ink-2)" }}>
                    建议仅回环监听并通过 HTTPS 反向代理对外暴露
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <span className="mono">{system?.publicListen || "127.0.0.1:18081"}</span>
                  <button
                    type="button"
                    className={`key key-sm${proxySnippetKind === "caddy" ? " key-dark" : ""}`}
                    onClick={() =>
                      setProxySnippetKind((k) => (k === "caddy" ? "none" : "caddy"))
                    }
                  >
                    Caddy 模板
                  </button>
                  <button
                    type="button"
                    className={`key key-sm${proxySnippetKind === "nginx" ? " key-dark" : ""}`}
                    onClick={() =>
                      setProxySnippetKind((k) => (k === "nginx" ? "none" : "nginx"))
                    }
                  >
                    Nginx 模板
                  </button>
                </div>
              </div>

              {proxySnippetKind !== "none" && (
                <div
                  style={{
                    padding: "10px 16px",
                    borderBottom: "1px solid var(--line)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                      {proxySnippetKind === "caddy" ? "Caddyfile" : "Nginx"} 反代配置示例（自动关敏感路径日志与缓存）
                    </span>
                    <button
                      type="button"
                      className="key key-sm"
                      onClick={() => {
                        const snippet = buildReverseProxySnippet(proxySnippetKind, {
                          publicOrigin: system?.publicOrigin,
                          publicListen: system?.publicListen,
                          agentMode: system?.agentMode,
                          agentOrigin: system?.agentOrigin,
                        });
                        void copyText(
                          snippet,
                          `${proxySnippetKind === "caddy" ? "Caddy" : "Nginx"} 反代模板`,
                        );
                      }}
                    >
                      <Copy size={12} /> 复制配置
                    </button>
                  </div>
                  <pre
                    className="code-box mono"
                    style={{
                      margin: 0,
                      fontSize: 12,
                      maxHeight: 260,
                      overflow: "auto",
                      whiteSpace: "pre",
                    }}
                  >
                    {buildReverseProxySnippet(proxySnippetKind, {
                      publicOrigin: system?.publicOrigin,
                      publicListen: system?.publicListen,
                      agentMode: system?.agentMode,
                      agentOrigin: system?.agentOrigin,
                    })}
                  </pre>
                </div>
              )}

              <div className="spec-row" style={{ flexWrap: "wrap", gap: 8 }}>
                <div>
                  <strong>Agent 接入</strong>
                  <div style={{ fontSize: 12, color: "var(--ink-2)" }}>
                    修改订阅域名不会影响已接入节点的 Agent 连接
                  </div>
                </div>
                <div style={{ textAlign: "right", minWidth: 0 }}>
                  <div className="mono">
                    {AGENT_MODE_LABELS[system?.agentMode || ""] ||
                      (system?.enrollmentEnabled ? "已启用" : "未启用")}
                  </div>
                  {(system?.agentOrigin || system?.agentListen) && (
                    <div
                      className="mono"
                      style={{
                        fontSize: 12,
                        color: "var(--ink-2)",
                        wordBreak: "break-all",
                      }}
                    >
                      {system?.agentOrigin || system?.agentListen}
                    </div>
                  )}
                </div>
              </div>

              <div
                style={{
                  padding: "12px 16px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div className="field">
                  <label htmlFor="public-origin-input">订阅公开域名（HTTPS）</label>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <input
                      id="public-origin-input"
                      name="publicOrigin"
                      className="hw-input mono"
                      style={{ flex: "1 1 240px", minWidth: 0 }}
                      placeholder="https://sub.example.com"
                      disabled={system?.publicOriginEditable === false || savingPublicOrigin}
                      value={publicOriginDraft}
                      onChange={(e) => setPublicOriginDraft(e.target.value)}
                    />
                    {system?.publicOriginEditable !== false && (
                      <>
                        <button
                          type="button"
                          className="key key-sm key-signal"
                          disabled={
                            savingPublicOrigin ||
                            normalizePublicOrigin(publicOriginDraft) ===
                              normalizePublicOrigin(system?.publicOrigin)
                          }
                          onClick={() => {
                            const validated = validatePublicOrigin(publicOriginDraft);
                            if (validated === null) {
                              onToast(
                                "请输入合法的 HTTPS 源地址（如 https://sub.example.com，不含路径或查询参数）",
                                "warning",
                              );
                              return;
                            }
                            setPendingOrigin(validated);
                            setOriginAuthPass("");
                            setOriginAuthCode("");
                            setOriginModalOpen(true);
                          }}
                        >
                          保存域名
                        </button>
                        {Boolean(system?.publicOrigin) && (
                          <button
                            type="button"
                            className="key key-sm"
                            disabled={savingPublicOrigin}
                            onClick={() => {
                              setPendingOrigin("");
                              setOriginAuthPass("");
                              setOriginAuthCode("");
                              setOriginModalOpen(true);
                            }}
                          >
                            清空
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
                <div style={{ fontSize: 12, color: "var(--ink-2)" }}>
                  {system?.publicOriginEditable === false
                    ? "当前已由环境变量 RAYDECK_PUBLIC_ORIGIN 强制锁定；如需改由面板管理，请从 /etc/raydeck/env 移除该变量并重启主控。"
                    : "仅接受 HTTPS 源地址（支持自定义端口，不含路径）；保存后立即同步订阅页、车友页与订阅响应头。"}
                </div>
              </div>
            </section>

            <div
              className="plate-card"
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
              }}
            >
              <div>
                <div style={{ fontSize: 14, fontWeight: 700 }}>主控更新</div>
                <div
                  style={{
                    fontSize: 12.5,
                    color: hasUpdate ? "var(--signal)" : "var(--ink-2)",
                    marginTop: 2,
                  }}
                >
                  {hasUpdate
                    ? `有新版本 ${latestRev} 可用`
                    : `当前版本 ${currentRev}`}
                  {" · 每 15 分钟自动检查"}
                  {updateState?.checkedAt
                    ? `（上次 ${formatRelative(updateState.checkedAt)}）`
                    : ""}
                </div>
              </div>
              <button
                className={`key key-sm${hasUpdate ? " key-signal" : ""}`}
                onClick={onOpenUpdateModal}
              >
                <CloudDownload size={14} />{" "}
                {hasUpdate ? `更新到 ${latestRev}` : "检查更新"}
              </button>
            </div>

            <section className="hw-plate">
              <div className="hw-plate-head">
                <div className="hw-plate-title">
                  <Compass size={15} /> 三网回程探测目标
                </div>
                <span className={`spec-tag${traceCustom ? " spec-tag-signal" : ""}`}>
                  {(() => {
                    if (!traceCustom) return "默认（广东）";
                    const savedPreset = findMatchingProvincePreset(traceSaved);
                    return savedPreset ? `已自定义 · ${savedPreset.name}` : "已自定义";
                  })()}
                </span>
              </div>

              <div style={{ padding: "12px 16px", display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12, color: "var(--ink-2)", marginRight: 2 }}>
                    地区预设：
                  </span>
                  {CARRIER_QUICK_PRESETS.map((preset) => {
                    const active = targetsEqual(traceDraft, preset.targets);
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`key key-sm${active ? " key-dark" : ""}`}
                        disabled={savingTraceTargets}
                        onClick={() => setTraceDraft({ ...preset.targets })}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                  <select
                    aria-label="选择全国省份预设"
                    className="hw-select"
                    style={{
                      width: "auto",
                      minWidth: 156,
                      height: 30,
                      padding: "0 10px",
                      fontSize: 12.5,
                    }}
                    disabled={savingTraceTargets}
                    value={findMatchingProvincePreset(traceDraft)?.code ?? ""}
                    onChange={(e) => {
                      const preset = CARRIER_PROVINCE_PRESETS.find(
                        (p) => p.code === e.target.value,
                      );
                      if (preset) setTraceDraft({ ...preset.targets });
                    }}
                  >
                    <option value="">其他省份（共 31 省）…</option>
                    {CARRIER_PROVINCE_GROUPS.map((group) => (
                      <optgroup key={group.region} label={group.region}>
                        {group.provinces.map((p) => (
                          <option key={p.code} value={p.code}>
                            {p.name} ({p.code})
                            {p.code === "gd" ? " · 默认" : ""}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {CARRIER_TARGET_ROWS.map((row) => (
                    <div className="field-row" key={row.carrier}>
                      <div className="field">
                        <label htmlFor={`trace-${row.v4Key}`}>
                          {row.carrier} IPv4 ({row.v4Key})
                        </label>
                        <input
                          id={`trace-${row.v4Key}`}
                          className="hw-input mono"
                          placeholder={traceDefaults[row.v4Key]}
                          value={traceDraft[row.v4Key]}
                          onChange={(e) =>
                            setTraceDraft((prev) => ({
                              ...prev,
                              [row.v4Key]: e.target.value,
                            }))
                          }
                        />
                      </div>
                      <div className="field">
                        <label htmlFor={`trace-${row.v6Key}`}>
                          {row.carrier} IPv6 ({row.v6Key})
                        </label>
                        <input
                          id={`trace-${row.v6Key}`}
                          className="hw-input mono"
                          placeholder={traceDefaults[row.v6Key]}
                          value={traceDraft[row.v6Key]}
                          onChange={(e) =>
                            setTraceDraft((prev) => ({
                              ...prev,
                              [row.v6Key]: e.target.value,
                            }))
                          }
                        />
                      </div>
                    </div>
                  ))}
                </div>

                <div style={{ fontSize: 12, color: "var(--ink-2)" }}>
                  支持公网域名[:端口]（默认 Zstatic CDN）或公网单播 IPv4 / IPv6 靶点，留空自动使用该槽位默认值；拒绝私网、回环及内网保留后缀。
                </div>

                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <button
                    type="button"
                    className="key key-sm"
                    disabled={savingTraceTargets || (!traceCustom && targetsEqual(traceDraft, traceDefaults))}
                    onClick={() => void handleSaveTraceTargets(traceDefaults, true)}
                  >
                    恢复默认
                  </button>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="key key-sm"
                      disabled={savingTraceTargets || targetsEqual(traceDraft, traceSaved)}
                      onClick={() => void handleSaveTraceTargets(traceDraft, false)}
                    >
                      仅保存
                    </button>
                    <button
                      type="button"
                      className="key key-sm key-signal"
                      disabled={savingTraceTargets}
                      onClick={() => void handleSaveTraceTargets(traceDraft, true)}
                    >
                      {savingTraceTargets ? "保存中…" : "保存并重新探测"}
                    </button>
                  </div>
                </div>
              </div>
            </section>
          </div>
        )}
        </div>
      </div>

      {/* Public Origin Re-Auth Modal */}
      <Modal
        open={originModalOpen}
        onClose={() => !savingPublicOrigin && setOriginModalOpen(false)}
        title={pendingOrigin ? "确认修改订阅公开域名" : "确认清空订阅公开域名"}
        footer={
          <>
            <button
              className="key key-sm"
              disabled={savingPublicOrigin}
              onClick={() => setOriginModalOpen(false)}
            >
              取消
            </button>
            <button
              className="key key-sm key-signal"
              disabled={savingPublicOrigin}
              onClick={async () => {
                if (!originAuthPass) {
                  onToast("请输入当前机主密码", "warning");
                  return;
                }
                if (totpEnabled && originAuthCode.trim().length !== 6) {
                  onToast("请输入 6 位两步验证码", "warning");
                  return;
                }
                setSavingPublicOrigin(true);
                try {
                  await savePublicOrigin({
                    origin: pendingOrigin,
                    currentPassword: originAuthPass,
                    code: totpEnabled ? originAuthCode.trim() : "",
                  });
                  setOriginModalOpen(false);
                  await onOwnerChanged();
                  onToast(
                    pendingOrigin
                      ? "订阅公开域名已保存并生效"
                      : "已清空订阅公开域名",
                    "success",
                  );
                } catch (e) {
                  onToast(
                    e instanceof Error ? e.message : "保存订阅域名失败",
                    "error",
                  );
                } finally {
                  setSavingPublicOrigin(false);
                }
              }}
            >
              {savingPublicOrigin ? "保存中…" : "确认保存"}
            </button>
          </>
        }
      >
        <div style={{ fontSize: 13, color: "var(--ink-2)" }}>
          {pendingOrigin ? (
            <>
              将订阅公开地址设为{" "}
              <strong className="mono" style={{ color: "var(--ink)", wordBreak: "break-all" }}>
                {pendingOrigin}
              </strong>
              。此变更仅影响订阅与自助查询链接，不会改动节点 Agent 接入地址。
            </>
          ) : (
            "清空后将暂停复制公网订阅链接，直到重新填写 HTTPS 订阅域名。此变更不影响已有节点 Agent。"
          )}
        </div>
        <div className="field">
          <label htmlFor="origin-auth-pass">当前机主密码</label>
          <input
            id="origin-auth-pass"
            name="originAuthPassword"
            className="hw-input"
            type="password"
            autoComplete="current-password"
            placeholder="输入当前机主密码"
            value={originAuthPass}
            onChange={(e) => setOriginAuthPass(e.target.value)}
          />
        </div>
        {totpEnabled && (
          <div className="field">
            <label htmlFor="origin-auth-code">两步验证码（6 位数字）</label>
            <input
              id="origin-auth-code"
              name="originAuthCode"
              className="hw-input mono num"
              inputMode="numeric"
              maxLength={6}
              autoComplete="one-time-code"
              placeholder="000000"
              value={originAuthCode}
              onChange={(e) => setOriginAuthCode(e.target.value.replace(/\D/g, ""))}
            />
          </div>
        )}
      </Modal>

      {/* 2FA Bind Modal */}
      <Modal
        open={totpModalOpen}
        onClose={() => !savingAdmin && setTotpModalOpen(false)}
        title={totpEnabled ? "重新绑定两步验证" : "开启两步验证"}
        footer={
          <>
            <button
              className="key key-sm"
              disabled={savingAdmin}
              onClick={() => setTotpModalOpen(false)}
            >
              取消
            </button>
            <button
              className="key key-sm key-signal"
              disabled={savingAdmin}
              onClick={() => void handleConfirmTotp()}
            >
              确认绑定
            </button>
          </>
        }
      >
        <div className="field">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <label>密钥（手动添加到验证器）</label>
            <button
              type="button"
              className="key key-sm"
              onClick={() => {
                navigator.clipboard?.writeText(pendingSecret).catch(() => {});
                setCopiedSecret(true);
                setTimeout(() => setCopiedSecret(false), 1800);
              }}
            >
              {copiedSecret ? <Check size={12} /> : <Copy size={12} />}
              {copiedSecret ? "已复制" : "复制"}
            </button>
          </div>
          <div className="totp-secret-box mono">{pendingSecret}</div>
        </div>

        <div className="field">
          <label>输入 6 位动态码验证</label>
          <input
            className="hw-input mono num"
            inputMode="numeric"
            maxLength={6}
            placeholder="000000"
            value={verifyCode}
            onChange={(e) => setVerifyCode(e.target.value.replace(/\D/g, ""))}
          />
        </div>
      </Modal>

      {/* Core Logs & Config Drawer */}
      <Drawer
        open={Boolean(drawerNodeId)}
        onClose={() => setDrawerNodeId(null)}
        wide
        title={drawerNodeId ? `${drawerNodeId} · Xray 日志与配置` : ""}
        tabs={[
          { id: "logs", label: "实时日志" },
          { id: "config", label: "生效配置" },
        ]}
        activeTab={drawerTab}
        onTabChange={(id) => {
          const next = id as "logs" | "config";
          if (drawerNodeId) void openCoreDrawer(drawerNodeId, next);
        }}
      >
        {drawerLoading ? (
          <div className="hw-info-box">正在向节点请求实时数据…</div>
        ) : (
          <div className="code-box">{drawerContent}</div>
        )}
      </Drawer>
    </div>
  );
}
