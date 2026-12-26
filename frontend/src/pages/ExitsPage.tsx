import type { CSSProperties } from "react";
import { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, KeyRound, Plus, Server, Shield, Trash2 } from "lucide-react";
import type {
  ManagedExit,
  ManagedExitIPStrategy,
  ManagedExitProtocol,
  NodeInfo,
  Outbound,
  RoutingRule,
  ToastItem,
} from "../types";
import { Modal } from "../components/Overlays";
import { NavStrip } from "../components/Motion";
import {
  ExitChip,
  ExitTargetChain,
  ServerChip,
} from "../components/NodeTargetChips";

export type ManagedExitDraft = Omit<ManagedExit, "id" | "updatedAt">;

const PROTOCOL_LABELS: Record<ManagedExitProtocol, string> = {
  ss2022: "SS-2022",
  vless: "VLESS",
  socks: "SOCKS5",
};

const IP_STRATEGY_LABELS: Record<ManagedExitIPStrategy, string> = {
  auto: "自动",
  ipv4_only: "仅 IPv4",
  ipv6_only: "仅 IPv6",
  ipv4_first: "IPv4 优先",
  ipv6_first: "IPv6 优先",
  warp: "WARP",
};

function genCredential(protocol: ManagedExitProtocol): string {
  if (protocol === "vless") {
    if (typeof crypto !== "undefined" && crypto.randomUUID)
      return crypto.randomUUID();
  }
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  if (protocol === "socks") {
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const pass = Array.from(bytes.slice(0, 14), (b) => alphabet[b % alphabet.length]).join("");
    return `exit:${pass}`;
  }
  return btoa(String.fromCharCode(...bytes));
}

export function ExitsPage({
  nodes,
  exits,
  outbounds,
  rules,
  focusExitId,
  onClearFocus,
  onAddExit,
  onUpdateExit,
  onDeleteExit,
  onGoRouting,
  onToast,
}: {
  nodes: NodeInfo[];
  exits: ManagedExit[];
  outbounds: Outbound[];
  rules: RoutingRule[];
  focusExitId: string | null;
  onClearFocus: () => void;
  onAddExit: (draft: ManagedExitDraft) => Promise<boolean>;
  onUpdateExit: (id: string, draft: ManagedExitDraft) => Promise<boolean>;
  onDeleteExit: (id: string) => Promise<boolean>;
  onGoRouting: () => void;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const [nodeFilter, setNodeFilter] = useState<string>("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<ManagedExitDraft | null>(null);
  const [saving, setSaving] = useState(false);

  const exitNodes = useMemo(
    () =>
      nodes.filter((n) => n.status !== "waiting").sort((a, b) =>
        Number((a.role ?? "edge") === "edge") - Number((b.role ?? "edge") === "edge"),
      ),
    [nodes],
  );
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const outboundByExitId = useMemo(() => {
    const m = new Map<string, Outbound>();
    for (const o of outbounds) {
      if (o.managedExitId) m.set(o.managedExitId, o);
    }
    return m;
  }, [outbounds]);

  useEffect(() => {
    if (!focusExitId) return;
    const found = exits.find((e) => e.id === focusExitId);
    if (found) openEdit(found);
    onClearFocus();
  }, [focusExitId, exits]);

  const filteredExits = useMemo(
    () =>
      nodeFilter === "all"
        ? exits
        : exits.filter((e) => e.nodeId === nodeFilter),
    [exits, nodeFilter],
  );

  const openCreate = () => {
    const firstNode = exitNodes[0];
    setCreating(true);
    setEditingId(null);
    setDraft({
      nodeId: firstNode?.id ?? "",
      name: "",
      tag: "",
      protocol: "ss2022",
      listenPort: 40000 + Math.floor(Math.random() * 900),
      address: "",
      credential: genCredential("ss2022"),
      ipStrategy: "auto",
      allowOnlyDeployedEdges: true,
      enabled: true,
    });
  };

  const openEdit = (item: ManagedExit) => {
    setCreating(false);
    setEditingId(item.id);
    setDraft({
      nodeId: item.nodeId,
      name: item.name,
      tag: item.tag,
      protocol: item.protocol,
      listenPort: item.listenPort,
      address: item.address,
      credential: item.credential,
      ipStrategy: item.ipStrategy,
      allowOnlyDeployedEdges: item.allowOnlyDeployedEdges,
      enabled: item.enabled,
    });
  };

  const closeModal = () => {
    if (saving) return;
    setCreating(false);
    setEditingId(null);
    setDraft(null);
  };

  const handleSave = async () => {
    if (!draft) return;
    const cleanTag = draft.tag.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-");
    const cleanName = draft.name.trim() || cleanTag;
    if (!draft.nodeId) {
      onToast("请选择落地服务器", "warning");
      return;
    }
    if (!cleanTag) {
      onToast("请填写标签", "warning");
      return;
    }
    const conflict = outbounds.find(
      (o) => o.tag === cleanTag && o.managedExitId !== editingId,
    );
    if (conflict) {
      onToast(`标签 ${cleanTag} 已被占用`, "warning");
      return;
    }
    const nextDraft: ManagedExitDraft = {
      ...draft,
      tag: cleanTag,
      name: cleanName,
      address: draft.address.trim(),
      listenPort: Number(draft.listenPort) || 40001,
    };
    setSaving(true);
    try {
      const ok = creating
        ? await onAddExit(nextDraft)
        : editingId
          ? await onUpdateExit(editingId, nextDraft)
          : false;
      if (ok) {
        setCreating(false);
        setEditingId(null);
        setDraft(null);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (item: ManagedExit) => {
    const usedBy = rules.filter((r) => r.outboundTag === item.tag);
    if (usedBy.length && !confirm(`删除落地「${item.name}」及对应出口？关联的 ${usedBy.length} 条规则将改为 BLOCK，重新发布分流后生效。`)) return;
    setSaving(true);
    try {
      const ok = await onDeleteExit(item.id);
      if (ok) {
        setCreating(false);
        setEditingId(null);
        setDraft(null);
      }
    } finally {
      setSaving(false);
    }
  };

  const editingExit = editingId
    ? exits.find((e) => e.id === editingId) ?? null
    : null;

  return (
    <div className="hw-scroll">
      <div className="hw-container">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <div className="hw-plate-title">
              <Server size={16} /> 落地节点 ({filteredExits.length})
            </div>
            <NavStrip activeKey={nodeFilter}>
              <button
                className={`hw-nav-key${nodeFilter === "all" ? " active" : ""}`}
                onClick={() => setNodeFilter("all")}
              >
                {nodeFilter === "all" && <span className="nav-dot" />}
                全部
              </button>
              {exitNodes.map((n) => (
                <button
                  key={n.id}
                  className={`hw-nav-key${nodeFilter === n.id ? " active" : ""}`}
                  onClick={() => setNodeFilter(n.id)}
                >
                  {nodeFilter === n.id && <span className="nav-dot" />}
                  {n.id}
                </button>
              ))}
            </NavStrip>
          </div>

          <div style={{ display: "flex", gap: 8 }}>
            <button className="key key-sm" onClick={onGoRouting}>
              去分配到线路机 <ArrowUpRight size={14} />
            </button>
            <button
              className="key key-sm key-signal"
              disabled={exitNodes.length === 0}
              onClick={openCreate}
            >
              <Plus size={14} /> 添加落地
            </button>
          </div>
        </div>

        {exitNodes.length === 0 ? (
          <div
            className="plate-card"
            style={{ alignItems: "center", padding: "32px 20px", textAlign: "center" }}
          >
            <div style={{ fontWeight: 600 }}>暂无已接入服务器</div>
            <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
              请在「服务器」中接入一台服务器。
            </div>
          </div>
        ) : filteredExits.length === 0 ? (
          <div
            className="plate-card"
            style={{ alignItems: "center", padding: "32px 20px", textAlign: "center" }}
          >
            <div style={{ fontWeight: 600 }}>暂无落地配置</div>
            <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
              点击右上角「添加落地」创建并自动同步为出口。
            </div>
          </div>
        ) : (
          <div key={nodeFilter} className="plate-grid-3 subview-stage">
            {filteredExits.map((item, idx) => {
              const node = nodeMap.get(item.nodeId);
              const linkedOb = outboundByExitId.get(item.id);
              const deployedCount = linkedOb?.nodeIds.length ?? 0;

              return (
                <div
                  className="plate-card clickable hw-stagger-card"
                  key={item.id}
                  style={{ "--stagger": idx, opacity: item.enabled ? 1 : 0.55 } as CSSProperties}
                  onClick={() => openEdit(item)}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <strong style={{ fontSize: 15, minWidth: 0 }}>{item.name}</strong>
                    <span className="spec-tag mono">
                      {PROTOCOL_LABELS[item.protocol]}
                    </span>
                  </div>

                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "flex-start",
                      gap: 6,
                    }}
                  >
                    <ServerChip
                      nodeId={item.nodeId}
                      status={node?.status ?? "offline"}
                      compact
                    />
                    <ExitChip tag={item.tag} compact />
                  </div>

                  <div className="mono" style={{ fontSize: 13.5, fontWeight: 600 }}>
                    {item.address || item.nodeId}:{item.listenPort}
                  </div>

                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <span className="spec-tag">
                      {IP_STRATEGY_LABELS[item.ipStrategy]}
                    </span>
                    {item.allowOnlyDeployedEdges && (
                      <span className="spec-tag">
                        <Shield size={11} /> 仅放行已部署线路机
                      </span>
                    )}
                  </div>

                  <div
                    className="num"
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      fontSize: 12.5,
                      color: "var(--ink-2)",
                      paddingTop: 8,
                      borderTop: "1px solid var(--seam)",
                    }}
                  >
                    <span>已同步为出口</span>
                    <span>已部署 {deployedCount} 台线路机</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Modal
        open={Boolean(draft)}
        onClose={closeModal}
        wide
        title={
          creating ? (
            "添加落地"
          ) : editingExit ? (
            <div className="route-modal-title">
              <span>编辑落地</span>
              <ExitTargetChain
                nodeId={editingExit.nodeId}
                tag={editingExit.tag}
                status={nodeMap.get(editingExit.nodeId)?.status}
              />
            </div>
          ) : (
            "编辑落地"
          )
        }
        subtitle={
          editingExit
            ? `${editingExit.name} · 保存后自动同步为「出口与分流」的可选出口`
            : "保存后自动同步为「出口与分流」的可选出口"
        }
        footer={
          <>
            {editingExit && (
              <button
                className="key key-sm key-danger"
                style={{ marginRight: "auto" }}
                disabled={saving}
                onClick={() => void handleDelete(editingExit)}
              >
                <Trash2 size={14} /> 删除
              </button>
            )}
            <button
              className="key key-sm"
              disabled={saving}
              onClick={closeModal}
            >
              取消
            </button>
            <button
              className="key key-sm key-signal"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving ? "保存中…" : "保存并同步"}
            </button>
          </>
        }
      >
        {draft && (
          <>
            <div className="field-row">
              <div className="field">
                <label>落地服务器</label>
                <select
                  className="hw-select"
                  value={draft.nodeId}
                  onChange={(e) =>
                    setDraft({ ...draft, nodeId: e.target.value })
                  }
                >
                  {exitNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id}
                      {n.region ? ` (${n.region})` : ""}{(n.role ?? "edge") === "edge" ? " · 线路机" : ""}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>协议</label>
                <select
                  className="hw-select"
                  value={draft.protocol}
                  onChange={(e) => {
                    const protocol = e.target.value as ManagedExitProtocol;
                    setDraft({
                      ...draft,
                      protocol,
                      credential: genCredential(protocol),
                    });
                  }}
                >
                  <option value="ss2022">SS-2022</option>
                  <option value="vless">VLESS</option>
                  <option value="socks">SOCKS5</option>
                </select>
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label>名称</label>
                <input
                  className="hw-input"
                  placeholder="例如：美国 AT&T"
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </div>
              <div className="field">
                <label>标签</label>
                <input
                  className="hw-input mono"
                  placeholder="例如：us-att"
                  value={draft.tag}
                  onChange={(e) => setDraft({ ...draft, tag: e.target.value })}
                />
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label>连接地址</label>
                <input
                  className="hw-input mono"
                  placeholder="域名或 IP"
                  value={draft.address}
                  onChange={(e) =>
                    setDraft({ ...draft, address: e.target.value })
                  }
                />
              </div>
              <div className="field">
                <label>监听端口</label>
                <input
                  className="hw-input num"
                  type="number"
                  min={1}
                  max={65535}
                  value={draft.listenPort}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      listenPort: Number(e.target.value) || 40001,
                    })
                  }
                />
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label>出站策略</label>
                <select
                  className="hw-select"
                  value={draft.ipStrategy}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      ipStrategy: e.target.value as ManagedExitIPStrategy,
                    })
                  }
                >
                  <option value="auto">自动</option>
                  <option value="ipv4_only">仅 IPv4</option>
                  <option value="ipv6_only">仅 IPv6</option>
                  <option value="ipv4_first">IPv4 优先</option>
                  <option value="ipv6_first">IPv6 优先</option>
                  <option value="warp">WARP</option>
                </select>
              </div>
              <div className="field">
                <label>状态</label>
                <select
                  className="hw-select"
                  value={draft.enabled ? "on" : "off"}
                  onChange={(e) =>
                    setDraft({ ...draft, enabled: e.target.value === "on" })
                  }
                >
                  <option value="on">启用</option>
                  <option value="off">停用</option>
                </select>
              </div>
            </div>

            <div className="field">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <label>密钥 / 凭据</label>
                <button
                  type="button"
                  className="key key-sm"
                  onClick={() => {
                    setDraft({
                      ...draft,
                      credential: genCredential(draft.protocol),
                    });
                    onToast("已生成新密钥，保存后同步", "info");
                  }}
                >
                  <KeyRound size={13} /> 换密钥
                </button>
              </div>
              <input
                className="hw-input mono"
                value={draft.credential}
                onChange={(e) =>
                  setDraft({ ...draft, credential: e.target.value })
                }
              />
            </div>

            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 13,
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={draft.allowOnlyDeployedEdges}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    allowOnlyDeployedEdges: e.target.checked,
                  })
                }
              />
              仅允许已部署该出口的线路机连接
            </label>
          </>
        )}
      </Modal>
    </div>
  );
}
