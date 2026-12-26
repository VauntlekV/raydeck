import { useEffect, useState } from "react";
import { CloudDownload, ExternalLink, RefreshCw } from "lucide-react";
import {
  applyUpdate,
  checkUpdate,
  formatRelative,
  formatRevision,
  hasAvailableUpdate,
  Unauthorized,
} from "../api";
import { releaseRepo } from "../distribution";
import {
  mergeUpdateState,
  resolveReleaseUrl,
  summarizeReleaseNotes,
} from "../updateNotes";
import type { ToastItem, UpdateState } from "../types";
import { Modal } from "./Overlays";

const statusMessages: Record<string, string> = {
  failed: "更新失败，请检查更新服务日志。",
  rollback: "新版未通过启动检查，已恢复旧版。",
  stale: "发布版本已变化，请重新检查。",
  unavailable: "无法获取或验证更新清单，请稍后重试。",
};

export function UpdateModal({
  open,
  onClose,
  currentRevision,
  initialState,
  onStateChange,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  currentRevision: string;
  initialState: UpdateState | null;
  onStateChange: (next: UpdateState | null) => void;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const [state, setState] = useState<UpdateState | null>(initialState);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    setState(initialState);
  }, [initialState]);

  useEffect(() => {
    if (open && !busy) {
      void run();
    }
  }, [open]);

  async function run(target?: string) {
    setBusy(true);
    setMessage(target ? "正在下载发布包…" : "正在检查 GitHub Releases…");
    try {
      let data = target ? await applyUpdate(target) : await checkUpdate(true);
      let merged = target ? mergeUpdateState(state, data) : data;
      setState(merged);
      onStateChange(merged);

      for (let i = 0; merged.status === "running" && i < 160; i++) {
        setMessage("正在更新并重启主控，请稍候…");
        await new Promise((resolve) => setTimeout(resolve, 1500));
        try {
          const response = await fetch("/", {
            method: "HEAD",
            cache: "no-store",
            signal: AbortSignal.timeout(3000),
          });
          const seenTarget =
            response.ok &&
            response.headers.get("X-Raydeck-Revision") ===
              (target || merged.latest);
          data = await checkUpdate(false);
          merged = mergeUpdateState(merged, data);
          setState(merged);
          onStateChange(merged);
          if (seenTarget && merged.status === "ready") {
            location.reload();
            return;
          }
        } catch (error) {
          if (error instanceof Unauthorized) {
            location.reload();
            return;
          }
        }
      }

      const msg =
        statusMessages[merged.status] ??
        (merged.status === "running"
          ? "请刷新页面确认更新结果。"
          : merged.current === merged.latest
            ? "当前已是最新版本。"
            : "更新会短暂重启主控，完成后需重新登录。");
      setMessage(msg);
      if (!target && hasAvailableUpdate(merged)) {
        onToast(`检测到上游新版本 ${formatRevision(merged.latest)}`, "info");
      }
    } catch {
      setState(null);
      setMessage("无法连接更新服务，请检查服务状态后重试。");
    } finally {
      setBusy(false);
    }
  }

  const currentShort = formatRevision(state?.current || currentRevision || "dev");
  const latestShort = state?.latest ? formatRevision(state.latest) : "—";
  const ready = hasAvailableUpdate(state);
  const releaseUrl = ready ? resolveReleaseUrl(state, releaseRepo) : "";
  const releaseNotes = ready
    ? summarizeReleaseNotes(state?.releaseNotes)
    : { text: "", truncated: false };

  return (
    <Modal
      open={open}
      onClose={() => !busy && onClose()}
      title="版本与在线更新"
      footer={
        <>
          <button
            className="key key-sm"
            disabled={busy}
            onClick={() => void run()}
          >
            <RefreshCw size={14} className={busy ? "hw-spin" : ""} />
            {busy ? "检查中…" : "检查更新"}
          </button>
          {ready ? (
            <button
              className="key key-sm key-signal"
              disabled={busy}
              onClick={() => void run(state?.latest)}
            >
              <CloudDownload size={14} /> 立即更新
            </button>
          ) : (
            <button
              className="key key-sm key-dark"
              disabled={busy}
              onClick={onClose}
            >
              关闭
            </button>
          )}
        </>
      }
    >
      <div className="field-row">
        <div className="eq-cell">
          <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--ink-2)" }}>
            当前版本
          </span>
          <strong className="mono" style={{ fontSize: 17 }}>
            {currentShort}
          </strong>
        </div>
        <div className={`eq-cell${ready ? " eq-cell-result" : ""}`}>
          <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--ink-2)" }}>
            上游最新版本
          </span>
          <strong
            className="mono"
            style={{
              fontSize: 17,
              color: ready ? "var(--signal)" : "var(--power)",
            }}
          >
            {latestShort}
          </strong>
          <span className="mono" style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
            {ready
              ? "发现新版本"
              : state?.latest && state.latest === state.current
                ? "已是最新"
                : state?.status || "未检查"}
          </span>
        </div>
      </div>

      {ready && (releaseNotes.text || releaseUrl) && (
        <div className="update-release-box">
          <div className="update-release-head">
            <span className="mono">{latestShort} 更新内容</span>
            {releaseUrl && (
              <a
                className="update-release-link"
                href={releaseUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                查看完整 Release <ExternalLink size={12} />
              </a>
            )}
          </div>
          {releaseNotes.text ? (
            <>
              <div className="update-release-body">{releaseNotes.text}</div>
              {releaseNotes.truncated && releaseUrl && (
                <div className="update-release-hint">
                  更新内容较长，已截取部分预览；完整说明请查看 Release 页面。
                </div>
              )}
            </>
          ) : (
            <div className="update-release-hint">
              暂未获取到更新说明预览，可点击右上角链接前往 GitHub Release 查看。
            </div>
          )}
        </div>
      )}

      {message && (
        <div role="status" className="hw-info-box">
          {message}
        </div>
      )}

      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--ink-2)" }}>
        更新来源：GitHub Releases（{releaseRepo}），主控每 15 分钟自动检查上游版本
        {state?.checkedAt ? `（上次检查：${formatRelative(state.checkedAt)}）` : ""}
        ，自动校验 SHA-256 并平滑重启，失败自动回滚。
      </div>
    </Modal>
  );
}
