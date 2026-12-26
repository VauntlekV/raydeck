import { useEffect, useState } from "react";
import { Check, Copy, Eye, EyeOff, RefreshCw } from "lucide-react";
import { installerSHA256, releaseRepo, releaseTag } from "../distribution";
import { request } from "../api";
import type { ToastItem } from "../types";
import { Modal } from "./Overlays";

export function InstallModal({
  nodeId,
  onClose,
  onToast,
}: {
  nodeId: string | null;
  onClose: () => void;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const [ticket, setTicket] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [until, setUntil] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!nodeId) return;
    let live = true;
    const deadline = Date.now() + 600_000;
    setTicket("");
    setMessage("");
    setBusy(true);
    setRevealed(false);
    setCopied(false);

    request<string>(
      "admin/nodes/" + encodeURIComponent(nodeId) + "/invitation",
      "POST",
    )
      .then((code) => {
        if (!live) return;
        if (!/^[A-Za-z0-9_-]+$/.test(code)) throw Error("安装信息无效");
        setTicket(code);
        setUntil(deadline);
      })
      .catch((e) => {
        if (live) setMessage(e instanceof Error ? e.message : "生成命令失败");
      })
      .finally(() => {
        if (live) setBusy(false);
      });

    const timer = setTimeout(() => {
      if (!live) return;
      setTicket("");
      setMessage("命令已过期，请重新生成。");
    }, 600_000);

    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [nodeId, attempt]);

  const pinned = Boolean(releaseTag && installerSHA256);
  const scriptUrl = pinned
    ? `https://github.com/${releaseRepo}/releases/download/${releaseTag}/install.sh`
    : `https://github.com/${releaseRepo}/releases/latest/download/install.sh`;
  const verify = pinned
    ? `echo "${installerSHA256}  $f" | sha256sum -c -; `
    : "";
  const command = ticket
    ? `(set -eu; f=$(mktemp); trap 'rm -f "$f"' EXIT; curl -fsSL --proto '=https' --proto-redir '=https' ${scriptUrl} -o "$f"; ${verify}printf '%s\\n' '${ticket}' | sh "$f")`
    : "";

  const handleCopy = async () => {
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      onToast("命令已复制", "success");
      setTimeout(() => setCopied(false), 2200);
    } catch {
      window.prompt("复制完整安装命令", command);
    }
  };

  return (
    <Modal
      open={Boolean(nodeId)}
      onClose={onClose}
      wide
      title={nodeId ? `一次性接入命令 · ${nodeId}` : ""}
      subtitle="在目标 Linux systemd 服务器上以 root 执行一次（支持 x86_64 / ARM64）"
      footer={
        <>
          <button className="key key-sm" onClick={onClose}>
            关闭
          </button>
          <button
            className="key key-sm"
            disabled={busy}
            onClick={() => setAttempt((n) => n + 1)}
          >
            <RefreshCw size={13} className={busy ? "hw-spin" : ""} /> 重新生成
          </button>
          <button
            className="key key-sm key-signal"
            disabled={!ticket}
            onClick={() => void handleCopy()}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
            {copied ? "已复制" : "复制命令"}
          </button>
        </>
      }
    >
      {busy && !ticket && (
        <div className="hw-info-box">正在生成一次性接入凭据…</div>
      )}

      {message && <div className="hw-alert-box">{message}</div>}

      {ticket && (
        <>
          <div className="field">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <label>安装命令（10 分钟内单次有效）</label>
              <button
                type="button"
                className="key key-sm"
                onClick={() => setRevealed((v) => !v)}
              >
                {revealed ? <EyeOff size={13} /> : <Eye size={13} />}
                {revealed ? "隐藏命令" : "显示命令"}
              </button>
            </div>
            <input
              className="hw-input mono"
              type={revealed ? "text" : "password"}
              readOnly
              aria-label="安装命令"
              autoComplete="off"
              value={command}
              onFocus={(e) => e.currentTarget.select()}
            />
          </div>

          {!pinned && (
            <div className="hw-info-box">
              当前为源码构建（未绑定发行标签与安装脚本摘要），命令将拉取 GitHub 最新 Release 的安装脚本；生产部署建议使用官方 GitHub Release 主控二进制。
            </div>
          )}

          <div style={{ fontSize: 13, color: "var(--ink-2)" }}>
            有效至{" "}
            <strong className="mono">
              {new Date(until).toLocaleTimeString()}
            </strong>
            ，请勿转发；重新生成后原命令立即失效。自动安装隔离 Xray（不预设代理入站）、签发证书并开启托管，不会改动原有服务。
          </div>
        </>
      )}
    </Modal>
  );
}
