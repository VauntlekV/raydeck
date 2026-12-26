import { useState } from "react";
import { Copy, Trash2 } from "lucide-react";
import type { NodeRemoval, ToastItem } from "../types";
import { Modal } from "./Overlays";

function uninstallCommand(id: string) {
  const subject = ("subject=CN=" + id).replaceAll("'", "'\\''");
  return `(set -eu
[ "$(id -u)" = 0 ] || { echo '请使用 root 执行'; exit 1; }
exec 9>/run/raydeck-install.lock
flock -n 9 || { echo '安装或卸载正在进行'; exit 1; }
base=/opt/raydeck-agent
[ ! -L "$base" ] && [ "$(openssl x509 -in "$base/local/pki/agent.crt" -noout -subject -nameopt RFC2253)" = '${subject}' ] || { echo '无法核对服务器 ID，已停止'; exit 1; }
systemctl disable --now raydeck-agent.service raydeck-xray.service
rm -f /etc/systemd/system/raydeck-agent.service /etc/systemd/system/raydeck-xray.service
systemctl daemon-reload
find "$base" -xdev -depth -delete
echo '卸载完成，已清除 Raydeck Agent 和专用 Xray 的全部本地数据。')`;
}

export function RemoveNodeModal({
  id, certificateId, links, onRemove, onClose, onToast,
}: {
  id: string;
  certificateId?: string;
  links: NodeRemoval;
  onRemove: () => Promise<boolean>;
  onClose: () => void;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [removed, setRemoved] = useState(false);
  const [error, setError] = useState("");
  const command = uninstallCommand(certificateId ?? id);
  const count = (role: string) => links.bindings.filter((b) => b.startsWith(role + ":")).length;

  const remove = async () => {
    setError("");
    setBusy(true);
    try {
      if (await onRemove()) setRemoved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "移除失败，请刷新后重试");
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      onToast("卸载命令已复制", "success");
    } catch {
      const field = document.querySelector<HTMLTextAreaElement>("#uninstall-command");
      field?.select();
      if (!document.execCommand("copy")) {
        onToast("请按 Ctrl+C 复制已选中的命令", "warning");
        return;
      }
      onToast("卸载命令已复制", "success");
    }
  };

  return (
    <Modal
      open
      wide
      onClose={() => !busy && onClose()}
      title={`${removed ? "等待手动卸载" : "移除并卸载"} · ${id}`}
      subtitle={removed ? "已从面板移除，服务器上的服务仍在运行。" : "面板不会向 Agent 发送卸载指令。"}
      footer={
        <>
          <button className="key key-sm" disabled={busy} onClick={onClose}>
            {removed ? "关闭" : "取消"}
          </button>
          {removed ? (
            <button className="key key-sm key-signal" onClick={copy}>
              <Copy size={14} /> 复制卸载命令
            </button>
          ) : (
            <button className="key key-sm key-danger" disabled={busy} onClick={remove}>
              <Trash2 size={14} /> {busy ? "正在移除…" : "移除并卸载"}
            </button>
          )}
        </>
      }
    >
      {removed ? (
        <>
          <div>请以 root 登录 <strong>{id}</strong>，手动执行以下命令。关闭前请先复制。</div>
          <textarea
            id="uninstall-command"
            className="hw-input mono"
            aria-label="卸载命令"
            readOnly
            rows={9}
            style={{ height: "auto", fontSize: 12, lineHeight: 1.5 }}
            value={command}
            onFocus={(e) => e.currentTarget.select()}
          />
        </>
      ) : (
        <>
          {links.routes.length + links.exits.length > 0 && (
            <div className="hw-alert-box" style={{ overflowWrap: "anywhere" }}>
              确认后将一并移除以下配置
              {links.routes.map((r) => <div key={r.id}>线路 · {r.inboundTag}</div>)}
              {links.exits.length > 0 && <div>引用这些出口的规则将改为 BLOCK，重新发布分流后生效。</div>}
              {links.exits.map((e) => <div key={e.id}>落地及对应出口 · {e.name}</div>)}
            </div>
          )}
          {links.bindings.length > 0 && (
            <div className="hw-alert-box">
              将解除 {count("main")} 个主线路绑定、{count("backup")} 个备用绑定，取消 {count("pending")} 个待生效分配。主线路解绑后车位将停用，需手动重新分配。
            </div>
          )}
          {links.routes.length > 0 && (
            <div>保留车位、额度和历史用量。未完成的迁移将取消，已切换但待撤权的原机按最后上报用量结算。请先卸载旧机服务，再重新分配。</div>
          )}
          <div>移除后将阻止自动报到。请复制卸载命令并登录 {id} 手动执行。</div>
          {error && <div className="hw-alert-box" role="alert">{error}</div>}
        </>
      )}
      <div className="hw-info-box">
        执行命令将卸载面板安装的 Agent 和专用 Xray，永久删除 /opt/raydeck-agent 下的数据库、证书、配置和其他文件，不留备份。
      </div>
    </Modal>
  );
}
