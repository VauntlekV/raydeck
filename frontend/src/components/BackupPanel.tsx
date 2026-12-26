import type { CSSProperties } from "react";
import { useEffect, useRef, useState } from "react";
import {
  Archive,
  Clock,
  Copy,
  Download,
  FolderOpen,
  HardDrive,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type {
  BackupInterval,
  BackupItem,
  BackupListResponse,
  BackupSettings,
  ToastItem,
} from "../types";
import {
  createBackup,
  deleteBackup,
  downloadBackup,
  formatBytes,
  formatDateTime,
  formatRelative,
  formatRevision,
  saveBackupSettings,
} from "../api";
import { Modal } from "./Overlays";

const INTERVAL_OPTIONS: { value: BackupInterval; label: string }[] = [
  { value: "6h", label: "每 6 小时" },
  { value: "12h", label: "每 12 小时" },
  { value: "daily", label: "每天" },
  { value: "weekly", label: "每周" },
];

const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

const KEEP_PRESETS = [5, 10, 20, 30];

const DEFAULT_BACKUP_SETTINGS: BackupSettings = {
  enabled: true,
  interval: "daily",
  hour: 3,
  minute: 30,
  weekday: 0,
  maxKeep: 10,
  includeAgentCA: true,
};

function settingsEqual(a: BackupSettings, b: BackupSettings): boolean {
  return (
    a.enabled === b.enabled &&
    a.interval === b.interval &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.weekday === b.weekday &&
    a.maxKeep === b.maxKeep &&
    a.includeAgentCA === b.includeAgentCA
  );
}

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, "0");
}

function triggerLabel(trigger: string): string {
  if (trigger === "manual") return "手动";
  if (trigger === "scheduled") return "自动";
  return "归档";
}

function scheduleSummary(s: BackupSettings): string {
  const clock = `${pad2(s.hour)}:${pad2(s.minute)}`;
  if (!s.enabled) return "自动定时备份已关闭，仅保留手动备份";
  if (s.interval === "6h") {
    return `以 UTC+8 ${clock} 为锚点，每 6 小时自动执行一次`;
  }
  if (s.interval === "12h") {
    return `以 UTC+8 ${clock} 为锚点，每 12 小时自动执行一次`;
  }
  if (s.interval === "weekly") {
    return `每${WEEKDAY_LABELS[s.weekday] || "周日"} ${clock}（UTC+8）自动执行`;
  }
  return `每天 ${clock}（UTC+8）自动执行`;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildPullSnippet(
  kind: "rsync" | "latest" | "restore",
  dir: string,
  latestName?: string,
): string {
  const cleanDir = (dir || "/var/lib/raydeck/local/backups").replace(/\/+$/, "");
  const archiveName = latestName || "latest.tar.gz";
  const remoteAll = shellQuote(`root@<主控服务器>:${cleanDir}/`);
  const remoteLatest = shellQuote(`root@<主控服务器>:${cleanDir}/latest.tar.gz`);
  if (kind === "rsync") {
    return [
      "# 在异地备份机定时同步全部归档与 SHA256SUMS 校验清单",
      `rsync -avz --delete --protect-args --exclude='.tmp-*' ${remoteAll} ./raydeck-backups/`,
      "",
      "# 同步完成后校验归档完整性",
      "cd ./raydeck-backups && sha256sum -c SHA256SUMS",
    ].join("\n");
  }
  if (kind === "latest") {
    return [
      "# 仅拉取最新一份备份归档（自动跟随 latest.tar.gz 软链）",
      `rsync -avzL --protect-args ${remoteLatest} ./raydeck-latest.tar.gz`,
    ].join("\n");
  }
  return [
    "# 离线恢复标准步骤（先校验解压，再停服留备并原子替换，严禁热覆盖）",
    "set -euo pipefail",
    `BACKUP_DIR=${shellQuote(cleanDir)}`,
    `ARCHIVE=${shellQuote(archiveName)}`,
    'ARCHIVE_PATH="$BACKUP_DIR/$ARCHIVE"',
    '[ -f "$ARCHIVE_PATH" ] || { echo "归档不存在: $ARCHIVE_PATH" >&2; exit 1; }',
    'if [ -f "$BACKUP_DIR/SHA256SUMS" ] && grep -Fq "  $ARCHIVE" "$BACKUP_DIR/SHA256SUMS"; then',
    '  (cd "$BACKUP_DIR" && grep -F "  $ARCHIVE" SHA256SUMS | sha256sum -c -)',
    "fi",
    'tmp=$(mktemp -d)',
    "trap 'rm -rf \"$tmp\"' EXIT",
    'chmod 700 "$tmp"',
    'tar -xzf "$ARCHIVE_PATH" -C "$tmp"',
    '[ -s "$tmp/controller.db" ] || { echo "归档缺少有效 controller.db" >&2; exit 1; }',
    "systemctl stop raydeck",
    "! systemctl is-active --quiet raydeck",
    'bak="/var/lib/raydeck/local/pre-restore-$(date -u +%Y%m%d-%H%M%SZ)"',
    'install -d -o raydeck -g raydeck -m 700 "$bak"',
    "for f in controller.db controller.db-wal controller.db-shm agent-ca; do",
    '  [ ! -f "/var/lib/raydeck/local/$f" ] || cp -a "/var/lib/raydeck/local/$f" "$bak/"',
    "done",
    'install -o raydeck -g raydeck -m 600 "$tmp/controller.db" /var/lib/raydeck/local/.controller.db.restore',
    "mv -f /var/lib/raydeck/local/.controller.db.restore /var/lib/raydeck/local/controller.db",
    "rm -f /var/lib/raydeck/local/controller.db-wal /var/lib/raydeck/local/controller.db-shm",
    'if [ -f "$tmp/agent-ca" ]; then',
    '  install -o raydeck -g raydeck -m 600 "$tmp/agent-ca" /var/lib/raydeck/local/.agent-ca.restore',
    "  mv -f /var/lib/raydeck/local/.agent-ca.restore /var/lib/raydeck/local/agent-ca",
    "fi",
    "systemctl start raydeck",
  ].join("\n");
}

export function BackupPanel({
  data,
  loading,
  error,
  onRefresh,
  onToast,
}: {
  data: BackupListResponse | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => Promise<boolean>;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const ready = data !== null;
  const corrupt = Boolean(data?.settingsCorrupt);
  const savedSettings = data?.settings ?? DEFAULT_BACKUP_SETTINGS;
  const previousSettings = useRef(savedSettings);
  const hadDataRef = useRef(ready);
  const [draft, setDraft] = useState<BackupSettings>(savedSettings);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const [downloads, setDownloads] = useState<string[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<BackupItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [snippetTab, setSnippetTab] = useState<"rsync" | "latest" | "restore">(
    "rsync",
  );

  useEffect(() => {
    const previous = previousSettings.current;
    const justLoaded = !hadDataRef.current && ready;
    previousSettings.current = savedSettings;
    hadDataRef.current = ready;
    setDraft((d) =>
      justLoaded || settingsEqual(d, previous) ? savedSettings : d,
    );
  }, [ready, savedSettings]);

  const copyText = async (text: string, label: string) => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard_unavailable");
      }
      await navigator.clipboard.writeText(text);
      onToast(`已复制${label}`, "success");
    } catch {
      onToast(`复制${label}失败，请手动选中复制`, "warning");
    }
  };

  const handleCreate = async () => {
    if (!ready || corrupt) return;
    setCreating(true);
    try {
      const res = await createBackup();
      const refreshed = await onRefresh();
      const prunedNote =
        res.pruned > 0 ? `，并自动清理了 ${res.pruned} 份最旧归档` : "";
      const refreshNote = refreshed ? "" : "（列表刷新失败，请稍后手动刷新）";
      onToast(
        `备份完成：${res.item.name}（${formatBytes(res.item.size)}）${prunedNote}${refreshNote}`,
        refreshed ? "success" : "warning",
      );
    } catch (e) {
      onToast(e instanceof Error ? e.message : "创建备份失败", "error");
    } finally {
      setCreating(false);
    }
  };

  const handleSaveSettings = async () => {
    if (!ready) {
      onToast("当前尚未获取服务器备份策略，请先刷新成功后再保存", "warning");
      return;
    }
    const keep = Math.round(draft.maxKeep);
    if (!Number.isFinite(keep) || keep < 1 || keep > 50) {
      onToast("最大保留份数需在 1 ~ 50 之间", "warning");
      return;
    }
    const next: BackupSettings = {
      ...draft,
      maxKeep: keep,
      hour: Math.min(23, Math.max(0, Math.floor(draft.hour))),
      minute: Math.min(59, Math.max(0, Math.floor(draft.minute))),
      weekday: Math.min(6, Math.max(0, Math.floor(draft.weekday))),
    };
    setSaving(true);
    try {
      await saveBackupSettings(next);
      setDraft((d) => (d === draft ? next : d));
      const refreshed = await onRefresh();
      onToast(
        refreshed
          ? "备份策略已保存"
          : "备份策略已保存，但刷新列表失败，请稍后点刷新核对",
        refreshed ? "success" : "warning",
      );
    } catch (e) {
      onToast(e instanceof Error ? e.message : "保存备份策略失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleDownload = async (name: string) => {
    setDownloads((names) => [...names, name]);
    try {
      await downloadBackup(name);
      onToast(`已开始下载 ${name}`, "info");
    } catch (e) {
      onToast(e instanceof Error ? e.message : "下载备份失败", "error");
    } finally {
      setDownloads((names) => names.filter((n) => n !== name));
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await deleteBackup(deleteTarget.name);
      const removed = deleteTarget.name;
      setDeleteTarget(null);
      const refreshed = await onRefresh();
      onToast(
        refreshed
          ? `已删除备份 ${removed}`
          : `已删除备份 ${removed}，但刷新列表失败`,
        refreshed ? "info" : "warning",
      );
    } catch (e) {
      onToast(e instanceof Error ? e.message : "删除备份失败", "error");
    } finally {
      setDeleting(false);
    }
  };

  const items = data?.items ?? [];
  const dir = data?.dir || "/var/lib/raydeck/local/backups";
  const isRunning = creating || Boolean(data?.running);
  const dirty = ready && !settingsEqual(draft, savedSettings);
  const canSave = ready && !saving && (dirty || corrupt);
  const latestItem = items[0];

  const statusLed: "on" | "warn" | "fault" = !ready
    ? error
      ? "fault"
      : "warn"
    : isRunning
      ? "warn"
      : corrupt || data?.lastError
        ? "fault"
        : "on";
  const statusText = !ready
    ? error
      ? "备份服务不可用"
      : "正在加载"
    : isRunning
      ? "正在备份"
      : corrupt
        ? "配置已损坏（已暂停）"
        : data?.lastError
          ? "最近定时失败"
          : savedSettings.enabled
            ? "自动备份运行中"
            : "仅手动备份";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Top Action Bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <div className="hw-plate-title">
            <Archive size={16} /> 数据备份
          </div>
          <span className="led-status" style={{ fontSize: 12.5 }}>
            <span className={`led led-${statusLed}`} />
            {statusText}
          </span>
          {data && (
            <span className="spec-tag mono">
              {items.length} / {savedSettings.maxKeep} 份 ·{" "}
              {formatBytes(data.totalBytes)}
            </span>
          )}
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <button
            type="button"
            className="key key-sm"
            disabled={loading}
            onClick={() => void onRefresh()}
          >
            <RefreshCw size={13} /> 刷新
          </button>
          <button
            type="button"
            className="key key-sm key-signal"
            disabled={!ready || corrupt || isRunning}
            onClick={() => void handleCreate()}
          >
            <HardDrive size={13} /> {isRunning ? "正在备份…" : "立即备份"}
          </button>
        </div>
      </div>

      {error && (
        <div className="core-job-box fault">
          <span className="led led-fault" style={{ marginTop: 4 }} />
          <div>
            <strong>{ready ? "刷新备份状态失败" : "无法获取备份服务状态"}</strong>：
            {error}
            {!ready && (
              <div style={{ marginTop: 4, fontSize: 12, color: "var(--ink-2)" }}>
                若已自定义 <code className="mono">RAYDECK_BACKUP_DIR</code>，请确认目录权限正确且已在 systemd 配置中放行{" "}
                <code className="mono">ReadWritePaths</code>。加载成功前已禁用策略保存，避免误覆盖配置。
              </div>
            )}
          </div>
        </div>
      )}

      {corrupt && (
        <div className="core-job-box fault">
          <span className="led led-fault" style={{ marginTop: 4 }} />
          <div>
            <strong>备份策略配置异常</strong>：已暂停自动定时备份与手动创建，避免按默认值打包证书或误清理旧归档。请确认下方参数后点击「保存策略」覆盖修复。
          </div>
        </div>
      )}

      {data?.lastError && !corrupt && (
        <div className="core-job-box fault">
          <span className="led led-fault" style={{ marginTop: 4 }} />
          <div>
            <strong>最近一次自动备份失败</strong>：{data.lastError}
          </div>
        </div>
      )}

      {/* Two-column settings & local path / offsite pull */}
      <div className="admin-grid">
        {/* Left: Backup Policy & Retention */}
        <section className="hw-plate">
          <div className="hw-plate-head" style={{ flexWrap: "wrap" }}>
            <div className="hw-plate-title">
              <Clock size={15} /> 定时策略与保留轮转
            </div>
            <span className={`spec-tag${savedSettings.enabled ? " spec-tag-signal" : ""}`}>
              最多留 {savedSettings.maxKeep} 份
            </span>
          </div>

          <div
            style={{
              padding: 16,
              display: "flex",
              flexDirection: "column",
              gap: 14,
            }}
          >
            <div className="field">
              <label>自动定时备份</label>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div className="seg-switch" role="group" aria-label="自动定时备份开关">
                  <button
                    type="button"
                    className={`seg-switch-btn${draft.enabled ? " active" : ""}`}
                    onClick={() => setDraft((d) => ({ ...d, enabled: true }))}
                  >
                    开启
                  </button>
                  <button
                    type="button"
                    className={`seg-switch-btn${!draft.enabled ? " active" : ""}`}
                    onClick={() => setDraft((d) => ({ ...d, enabled: false }))}
                  >
                    关闭
                  </button>
                </div>
                <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                  {scheduleSummary(draft)}
                </span>
              </div>
            </div>

            {draft.enabled && (
              <>
                <div className="field">
                  <label>执行频率</label>
                  <div className="seg-switch" role="group" aria-label="备份执行频率">
                    {INTERVAL_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className={`seg-switch-btn${draft.interval === opt.value ? " active" : ""}`}
                        onClick={() =>
                          setDraft((d) => ({ ...d, interval: opt.value }))
                        }
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="field">
                  <label>
                    {draft.interval === "6h" || draft.interval === "12h"
                      ? "锚点时间（UTC+8）"
                      : "执行时间（UTC+8）"}
                  </label>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    {draft.interval === "weekly" && (
                      <select
                        aria-label="每周备份星期"
                        className="hw-select"
                        style={{ width: "auto", minWidth: 92 }}
                        value={draft.weekday}
                        onChange={(e) =>
                          setDraft((d) => ({
                            ...d,
                            weekday: Number(e.target.value),
                          }))
                        }
                      >
                        {WEEKDAY_LABELS.map((label, idx) => (
                          <option key={label} value={idx}>
                            每{label}
                          </option>
                        ))}
                      </select>
                    )}
                    <select
                      aria-label="备份小时"
                      className="hw-select mono"
                      style={{ width: "auto", minWidth: 78 }}
                      value={draft.hour}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          hour: Number(e.target.value),
                        }))
                      }
                    >
                      {Array.from({ length: 24 }, (_, h) => (
                        <option key={h} value={h}>
                          {pad2(h)} 时
                        </option>
                      ))}
                    </select>
                    <span className="mono" style={{ color: "var(--ink-2)" }}>
                      :
                    </span>
                    <select
                      aria-label="备份分钟"
                      className="hw-select mono"
                      style={{ width: "auto", minWidth: 78 }}
                      value={draft.minute}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          minute: Number(e.target.value),
                        }))
                      }
                    >
                      {Array.from({ length: 12 }, (_, idx) => idx * 5).map(
                        (m) => (
                          <option key={m} value={m}>
                            {pad2(m)} 分
                          </option>
                        ),
                      )}
                      {draft.minute % 5 !== 0 && (
                        <option value={draft.minute}>
                          {pad2(draft.minute)} 分
                        </option>
                      )}
                    </select>
                  </div>
                </div>
              </>
            )}

            <div className="field">
              <label htmlFor="backup-max-keep">最大保留份数（1 ~ 50）</label>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <div className="seg-switch" role="group" aria-label="快捷保留份数">
                  {KEEP_PRESETS.map((n) => (
                    <button
                      key={n}
                      type="button"
                      className={`seg-switch-btn mono${draft.maxKeep === n ? " active" : ""}`}
                      onClick={() => setDraft((d) => ({ ...d, maxKeep: n }))}
                    >
                      {n} 份
                    </button>
                  ))}
                </div>
                <input
                  id="backup-max-keep"
                  name="backupMaxKeep"
                  type="number"
                  min={1}
                  max={50}
                  className="hw-input mono num"
                  style={{ width: 76 }}
                  value={draft.maxKeep}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    setDraft((d) => ({
                      ...d,
                      maxKeep: Number.isFinite(val) ? val : 10,
                    }));
                  }}
                />
              </div>
              <div style={{ fontSize: 12, color: "var(--ink-2)" }}>
                每次新归档完成一致性校验后，自动按时间轮转清理超出上限的最旧备份。
              </div>
            </div>

            <div className="field">
              <label>节点信任证书（Agent CA）</label>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div className="seg-switch" role="group" aria-label="是否包含节点证书">
                  <button
                    type="button"
                    className={`seg-switch-btn${draft.includeAgentCA ? " active" : ""}`}
                    onClick={() =>
                      setDraft((d) => ({ ...d, includeAgentCA: true }))
                    }
                  >
                    一并打包
                  </button>
                  <button
                    type="button"
                    className={`seg-switch-btn${!draft.includeAgentCA ? " active" : ""}`}
                    onClick={() =>
                      setDraft((d) => ({ ...d, includeAgentCA: false }))
                    }
                  >
                    仅数据库
                  </button>
                </div>
                <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                  {data?.hasAgentCA
                    ? "已检测到 local/agent-ca，推荐一并打包以便换机直接恢复节点连接"
                    : "当前未启用远程接入 CA，开启后会在生成时自动纳入"}
                </span>
              </div>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
                paddingTop: 8,
                borderTop: "1px solid var(--seam)",
              }}
            >
              <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
                {savedSettings.enabled && data?.nextRunAt ? (
                  <>
                    下次自动备份：
                    <span className="mono" style={{ color: "var(--ink)" }}>
                      {formatDateTime(data.nextRunAt)}
                    </span>
                    （{formatRelative(data.nextRunAt)}）
                  </>
                ) : (
                  "未启用定时任务"
                )}
              </div>
              <button
                type="button"
                className="key key-sm key-signal"
                disabled={!canSave}
                onClick={() => void handleSaveSettings()}
              >
                {saving ? "保存中…" : corrupt ? "保存并修复策略" : "保存策略"}
              </button>
            </div>
          </div>
        </section>

        {/* Right: Local Path & Offsite Pull */}
        <section className="hw-plate">
          <div className="hw-plate-head" style={{ flexWrap: "wrap" }}>
            <div className="hw-plate-title">
              <FolderOpen size={15} /> 本地路径与异地拉取
            </div>
            <span className="spec-tag">
              {data?.dirSource === "env" ? "环境变量指定" : "默认路径"}
            </span>
          </div>

          <div className="spec-row" style={{ flexWrap: "wrap", gap: 8 }}>
            <div style={{ minWidth: 0, flex: "1 1 200px" }}>
              <strong>本地备份目录</strong>
              <div
                className="mono"
                style={{
                  fontSize: 12.5,
                  color: "var(--ink)",
                  marginTop: 4,
                  wordBreak: "break-all",
                }}
              >
                {dir}
              </div>
              <div style={{ fontSize: 12, color: "var(--ink-2)", marginTop: 2 }}>
                目录 <code className="mono">0700</code> · 归档{" "}
                <code className="mono">0600</code> · 同步维护{" "}
                <code className="mono">SHA256SUMS</code> 与{" "}
                <code className="mono">latest.tar.gz</code>
              </div>
            </div>
            <button
              type="button"
              className="key key-sm"
              onClick={() => void copyText(dir, "本地备份路径")}
            >
              <Copy size={12} /> 复制路径
            </button>
          </div>

          <div className="spec-row" style={{ flexWrap: "wrap", gap: 8 }}>
            <div>
              <strong>最近备份</strong>
              <div style={{ fontSize: 12, color: "var(--ink-2)" }}>
                原子写入临时文件后再改名，异地拉取不会读到半成品
              </div>
            </div>
            <div style={{ textAlign: "right" }}>
              <div className="mono" style={{ fontSize: 12.5 }}>
                {latestItem
                  ? formatDateTime(latestItem.createdAt)
                  : data?.lastRunAt
                    ? formatDateTime(data.lastRunAt)
                    : "暂无备份"}
              </div>
              {latestItem && (
                <div style={{ fontSize: 12, color: "var(--ink-2)" }}>
                  {formatRelative(latestItem.createdAt)} ·{" "}
                  {formatBytes(latestItem.size)}
                </div>
              )}
            </div>
          </div>

          <div
            style={{
              padding: "12px 16px 16px",
              display: "flex",
              flexDirection: "column",
              gap: 10,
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
              <div className="seg-switch" role="group" aria-label="运维命令示例">
                <button
                  type="button"
                  className={`seg-switch-btn${snippetTab === "rsync" ? " active" : ""}`}
                  onClick={() => setSnippetTab("rsync")}
                >
                  rsync 同步目录
                </button>
                <button
                  type="button"
                  className={`seg-switch-btn${snippetTab === "latest" ? " active" : ""}`}
                  onClick={() => setSnippetTab("latest")}
                >
                  仅拉最新
                </button>
                <button
                  type="button"
                  className={`seg-switch-btn${snippetTab === "restore" ? " active" : ""}`}
                  onClick={() => setSnippetTab("restore")}
                >
                  离线恢复
                </button>
              </div>
              <button
                type="button"
                className="key key-sm"
                onClick={() =>
                  void copyText(
                    buildPullSnippet(snippetTab, dir, latestItem?.name),
                    snippetTab === "restore" ? "恢复步骤" : "拉取命令",
                  )
                }
              >
                <Copy size={12} /> 复制命令
              </button>
            </div>
            <pre
              className="code-box mono"
              style={{
                margin: 0,
                fontSize: 12,
                maxHeight: 220,
                overflow: "auto",
                whiteSpace: "pre",
              }}
            >
              {buildPullSnippet(snippetTab, dir, latestItem?.name)}
            </pre>
            <div style={{ fontSize: 12, color: "var(--ink-2)" }}>
              备份归档含机主密码哈希、订阅令牌与节点私钥，请务必通过受限 SSH 密钥加密传输并妥善保管。
            </div>
          </div>
        </section>
      </div>

      {/* Backup Archives List */}
      <section className="hw-plate">
        <div className="hw-plate-head" style={{ flexWrap: "wrap" }}>
          <div className="hw-plate-title">
            <ShieldCheck size={15} /> 本地备份归档 ({items.length})
          </div>
          <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
            SQLite <code className="mono">VACUUM INTO</code> 在线一致性快照 ·{" "}
            <code className="mono">.tar.gz</code> 压缩并校验完整性
          </span>
        </div>

        {loading && !data ? (
          <div
            style={{
              padding: 28,
              textAlign: "center",
              color: "var(--ink-2)",
              fontSize: 13.5,
            }}
          >
            正在读取本地备份目录…
          </div>
        ) : items.length === 0 ? (
          <div
            style={{
              padding: 32,
              textAlign: "center",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 12,
            }}
          >
            <div style={{ fontSize: 13.5, color: "var(--ink-2)" }}>
              当前还没有本地备份归档。点击下方按钮立即生成首份完整快照。
            </div>
            <button
              type="button"
              className="key key-sm key-signal"
              disabled={isRunning}
              onClick={() => void handleCreate()}
            >
              <HardDrive size={13} /> {isRunning ? "正在备份…" : "立即创建首份备份"}
            </button>
          </div>
        ) : (
          <div>
            {items.map((item, idx) => {
              const hasCA = item.includes.includes("agent-ca");
              const isDownloading = downloads.includes(item.name);
              return (
                <div
                  className="spec-row hw-stagger-row"
                  key={item.name}
                  style={{ "--stagger": idx, flexWrap: "wrap", gap: 10 } as CSSProperties}
                >
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 4,
                      minWidth: 0,
                      flex: "1 1 320px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        flexWrap: "wrap",
                      }}
                    >
                      <strong
                        className="mono"
                        style={{ fontSize: 13.5, wordBreak: "break-all" }}
                      >
                        {item.name}
                      </strong>
                      {idx === 0 && (
                        <span className="spec-tag spec-tag-signal">最新</span>
                      )}
                      <span className="spec-tag">{triggerLabel(item.trigger)}</span>
                      <span className="spec-tag mono">
                        {formatBytes(item.size)}
                      </span>
                      {hasCA && <span className="spec-tag">含 Agent CA</span>}
                      {item.schemaVersion > 0 && (
                        <span className="spec-tag mono">
                          库 v{item.schemaVersion}
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        fontSize: 12,
                        color: "var(--ink-2)",
                        display: "flex",
                        gap: 10,
                        flexWrap: "wrap",
                        alignItems: "center",
                      }}
                    >
                      <span className="mono">
                        {formatDateTime(item.createdAt)}（
                        {formatRelative(item.createdAt)}）
                      </span>
                      <span>
                        {item.stats.members} 车友 · {item.stats.seats} 车位 ·{" "}
                        {item.stats.nodes} 节点 · {item.stats.routes} 线路
                      </span>
                      {item.revision && (
                        <span className="mono">
                          版本 {formatRevision(item.revision)}
                        </span>
                      )}
                      {item.sha256 && (
                        <button
                          type="button"
                          className="mono"
                          title="点击复制完整 SHA-256"
                          style={{
                            background: "none",
                            border: "none",
                            padding: 0,
                            color: "var(--ink-2)",
                            cursor: "pointer",
                            textDecoration: "underline dotted",
                            fontSize: 12,
                          }}
                          onClick={() =>
                            void copyText(item.sha256, "SHA-256 校验值")
                          }
                        >
                          sha256:{item.sha256.slice(0, 12)}
                        </button>
                      )}
                    </div>
                  </div>

                  <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="key key-sm"
                      disabled={isDownloading}
                      onClick={() => void handleDownload(item.name)}
                    >
                      <Download size={12} />{" "}
                      {isDownloading ? "下载中…" : "下载"}
                    </button>
                    <button
                      type="button"
                      className="key key-sm key-danger"
                      disabled={isRunning || deleting}
                      onClick={() => setDeleteTarget(item)}
                    >
                      <Trash2 size={12} /> 删除
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Delete confirmation modal */}
      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => !deleting && setDeleteTarget(null)}
        title="确认删除备份归档"
        footer={
          <>
            <button
              type="button"
              className="key key-sm"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="key key-sm key-danger"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              {deleting ? "删除中…" : "确认删除"}
            </button>
          </>
        }
      >
        <div style={{ fontSize: 13.5, color: "var(--ink-2)", lineHeight: 1.6 }}>
          将永久删除服务器本地归档{" "}
          <strong className="mono" style={{ color: "var(--ink)", wordBreak: "break-all" }}>
            {deleteTarget?.name}
          </strong>
          ，并同步刷新 <code className="mono">SHA256SUMS</code> 与{" "}
          <code className="mono">latest.tar.gz</code>。此操作不可撤销。
        </div>
      </Modal>
    </div>
  );
}
