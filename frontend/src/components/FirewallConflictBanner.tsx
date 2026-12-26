import { useState } from "react";
import { RefreshCw, ShieldAlert } from "lucide-react";
import type {
  FirewallConflict,
  FirewallState,
  FirewallTakeoverItem,
} from "../types";

export const FIREWALL_STATE_LABELS: Record<FirewallState, string> = {
  "": "待上报",
  active: "UFW 已启用",
  inactive: "UFW 未启用",
  absent: "未安装 UFW",
  error: "UFW 同步异常",
};

const MAX_TAKEOVER_BATCH = 64;

export type FirewallConflictEntry = {
  nodeId: string;
  capable?: boolean;
  conflict: FirewallConflict;
};

function entryKey(nodeId: string, port: number, protocol: string): string {
  return `${nodeId}:${port}/${protocol}`;
}

function toTakeoverItem(c: FirewallConflict): FirewallTakeoverItem {
  return {
    port: c.port,
    protocol: c.protocol,
    rule: c.rule,
    comment: c.comment,
  };
}

export function FirewallConflictBanner({
  entries,
  showNode = true,
  compact = false,
  onTakeover,
}: {
  entries: FirewallConflictEntry[];
  showNode?: boolean;
  compact?: boolean;
  onTakeover: (nodeId: string, ports: FirewallTakeoverItem[]) => Promise<boolean>;
}) {
  const [busyKey, setBusyKey] = useState<string | null>(null);

  if (entries.length === 0) return null;

  const actionable = entries.filter(
    (e) => e.capable !== false && !e.conflict.takeoverPending,
  );

  const handleOne = async (nodeId: string, c: FirewallConflict) => {
    const k = entryKey(nodeId, c.port, c.protocol);
    setBusyKey(k);
    try {
      await onTakeover(nodeId, [toTakeoverItem(c)]);
    } finally {
      setBusyKey((prev) => (prev === k ? null : prev));
    }
  };

  const handleAll = async () => {
    if (actionable.length === 0) return;
    setBusyKey("__all__");
    try {
      const grouped = new Map<string, FirewallTakeoverItem[]>();
      for (const { nodeId, conflict } of actionable) {
        const list = grouped.get(nodeId) ?? [];
        list.push(toTakeoverItem(conflict));
        grouped.set(nodeId, list);
      }
      for (const [nodeId, items] of grouped) {
        for (let i = 0; i < items.length; i += MAX_TAKEOVER_BATCH) {
          await onTakeover(nodeId, items.slice(i, i + MAX_TAKEOVER_BATCH));
        }
      }
    } finally {
      setBusyKey((prev) => (prev === "__all__" ? null : prev));
    }
  };

  return (
    <div
      className={`firewall-banner${compact ? " is-compact" : ""}`}
      role="status"
      aria-label="已有 UFW 防火墙规则待确认接管"
    >
      <div className="firewall-banner-head">
        <div className="firewall-banner-title">
          <ShieldAlert size={14} style={{ color: "var(--signal)", flexShrink: 0 }} />
          <strong>
            检测到 {entries.length} 条服务器已有 UFW 规则待确认接管
          </strong>
          <span className="firewall-banner-hint">
            未擅自覆盖原规则；同意后将转为 raydeck-managed 托管并随线路增删自动对账
          </span>
        </div>
        {actionable.length > 1 && (
          <button
            type="button"
            className="key key-sm key-signal"
            disabled={busyKey !== null}
            onClick={() => void handleAll()}
          >
            {busyKey === "__all__" ? (
              <>
                <RefreshCw size={12} className="hw-spin" /> 下发中…
              </>
            ) : (
              `全部同意接管 (${actionable.length})`
            )}
          </button>
        )}
      </div>

      <div className="firewall-conflict-list">
        {entries.map(({ nodeId, capable, conflict: c }) => {
          const k = entryKey(nodeId, c.port, c.protocol);
          const pending = Boolean(c.takeoverPending);
          const disabledByCap = capable === false;
          const submitting = busyKey === k || busyKey === "__all__";
          return (
            <div className="firewall-conflict-row" key={k}>
              <div className="firewall-conflict-meta">
                {showNode && <span className="spec-tag mono">{nodeId}</span>}
                <span className="spec-tag spec-tag-signal mono num">
                  {c.port}/{c.protocol}
                </span>
                <span className="firewall-conflict-comment">
                  备注：
                  {c.comment ? (
                    <strong className="mono">{c.comment}</strong>
                  ) : (
                    <span style={{ color: "var(--ink-2)" }}>无备注</span>
                  )}
                </span>
                <span className="spec-tag mono firewall-conflict-rule" title="服务器上已有规则">
                  {c.rule}
                </span>
              </div>
              {disabledByCap ? (
                <span className="spec-tag" style={{ flexShrink: 0 }} title="该节点当前未声明 UFW 托管能力">
                  未启用托管
                </span>
              ) : pending ? (
                <span className="spec-tag spec-tag-signal" style={{ flexShrink: 0 }}>
                  <RefreshCw size={11} className="hw-spin" /> 接管中…
                </span>
              ) : (
                <button
                  type="button"
                  className="key key-sm key-signal"
                  style={{ flexShrink: 0 }}
                  aria-label={`同意接管 ${nodeId} ${c.port}/${c.protocol}`}
                  disabled={busyKey !== null}
                  onClick={() => void handleOne(nodeId, c)}
                >
                  {submitting ? (
                    <>
                      <RefreshCw size={12} className="hw-spin" /> 下发中…
                    </>
                  ) : (
                    "同意接管"
                  )}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
