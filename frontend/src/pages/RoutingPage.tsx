import type { CSSProperties } from "react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Ban,
  Check,
  GitBranch,
  Globe,
  GripVertical,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
} from "lucide-react";
import type {
  Member,
  NodeInfo,
  NodeRoutingView,
  Outbound,
  OutboundProbe,
  RoutingRule,
  ToastItem,
} from "../types";
import { parseOutboundLink } from "../outboundLink";
import { Modal } from "../components/Overlays";
import { NavStrip } from "../components/Motion";

export type OutboundDraft = {
  tag: string;
  name: string;
  protocol: string;
  address: string;
  port: number;
  credential: string;
  configJson: string;
  nodeIds: string[];
};

export type RuleDraft = {
  name: string;
  outboundTag: string;
  domains: string[];
  ips: string[];
  ports: string;
  protocols: string[];
  memberIds: string[];
};

const BUILTIN_OUTBOUNDS: Outbound[] = [
  {
    id: "__builtin_direct",
    tag: "direct",
    name: "直连",
    protocol: "freedom",
    address: "",
    port: 0,
    configJson: "",
    remark: "",
    nodeIds: [],
    updatedAt: 0,
    ruleCount: 0,
    source: "builtin",
  },
  {
    id: "__builtin_block",
    tag: "block",
    name: "阻断",
    protocol: "blackhole",
    address: "",
    port: 0,
    configJson: "",
    remark: "",
    nodeIds: [],
    updatedAt: 0,
    ruleCount: 0,
    source: "builtin",
  },
];

const RULE_PRESETS: {
  label: string;
  name: string;
  outboundTag: string;
  domains: string[];
  ips: string[];
  ports: string;
  protocols: string[];
}[] = [
  {
    label: "BT",
    name: "BT",
    outboundTag: "block",
    domains: [],
    ips: [],
    ports: "",
    protocols: ["bittorrent"],
  },
  {
    label: "AI",
    name: "AI",
    outboundTag: "direct",
    domains: ["geosite:openai", "geosite:anthropic", "geosite:google-gemini"],
    ips: [],
    ports: "",
    protocols: [],
  },
  {
    label: "流媒体",
    name: "流媒体",
    outboundTag: "direct",
    domains: ["geosite:netflix", "geosite:disney", "geosite:youtube"],
    ips: [],
    ports: "",
    protocols: [],
  },
  {
    label: "邮件端口",
    name: "邮件端口",
    outboundTag: "block",
    domains: [],
    ips: [],
    ports: "25,465,587,2525",
    protocols: [],
  },
  {
    label: "国内直连",
    name: "国内直连",
    outboundTag: "direct",
    domains: ["geosite:cn"],
    ips: ["geoip:cn"],
    ports: "",
    protocols: [],
  },
];

function parseTokens(raw: string): string[] {
  return raw
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function latencyColor(ms: number): string {
  if (ms <= 60) return "var(--ping-fast)";
  if (ms <= 140) return "var(--ping-good)";
  if (ms <= 220) return "var(--ping-mid)";
  return "var(--ping-slow)";
}

type RuleToken = {
  key: string;
  label: string;
  kind: "mono" | "member";
};

const MAX_RULE_MEASURE = 20;
function ruleChip(token: RuleToken) {
  const className = token.kind === "member" ? "rule-member-chip" : "spec-tag mono rule-cond-tag";
  return <span key={token.key} className={className}>{token.label}</span>;
}

function RuleConditionStrip({
  rule,
  memberMap,
}: {
  rule: RoutingRule;
  memberMap: Map<string, Member>;
}) {
  const tokens = useMemo<RuleToken[]>(() => {
    const list: RuleToken[] = [];
    for (const d of rule.domains) {
      list.push({ key: `d:${d}`, label: d, kind: "mono" });
    }
    for (const ip of rule.ips) {
      list.push({ key: `i:${ip}`, label: ip, kind: "mono" });
    }
    if (rule.ports) {
      list.push({ key: `p:${rule.ports}`, label: `port:${rule.ports}`, kind: "mono" });
    }
    for (const p of rule.protocols) {
      list.push({ key: `pr:${p}`, label: p, kind: "mono" });
    }
    if (rule.memberIds.length > 0) {
      const names = rule.memberIds
        .map((id) => memberMap.get(id)?.nickname ?? id)
        .join("、");
      list.push({ key: `m:${names}`, label: `仅 ${names}`, kind: "member" });
    }
    return list;
  }, [rule.domains, rule.ips, rule.ports, rule.protocols, rule.memberIds, memberMap]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const measureRef = useRef<HTMLDivElement | null>(null);
  const [visibleCount, setVisibleCount] = useState<number>(() =>
    Math.min(tokens.length, MAX_RULE_MEASURE),
  );

  const measureTokens = useMemo(
    () => tokens.slice(0, MAX_RULE_MEASURE),
    [tokens],
  );

  useLayoutEffect(() => {
    const container = containerRef.current;
    const measure = measureRef.current;
    if (!container || !measure) return;
    const recompute = () => {
      const available = container.clientWidth;
      if (!available) return;
      const chips = measure.children;
      const more = measure.lastElementChild as HTMLElement;
      let count = measureTokens.length;
      const last = chips[count - 1] as HTMLElement | undefined;
      if (last && (count < tokens.length || last.offsetLeft + last.offsetWidth > available)) {
        // Each next chip starts where the +N badge would go.
        while (count > 1 && (chips[count] as HTMLElement).offsetLeft + more.offsetWidth > available) {
          count--;
        }
      }
      setVisibleCount(count);
    };
    recompute();
    const observer = new ResizeObserver(recompute);
    observer.observe(container);
    observer.observe(measure);
    return () => observer.disconnect();
  }, [measureTokens, tokens.length]);

  const hiddenCount = Math.max(0, tokens.length - visibleCount);
  const fullSummary = useMemo(() => {
    if (tokens.length === 0) return "";
    const preview = tokens
      .slice(0, 24)
      .map((t) => t.label)
      .join(", ");
    return tokens.length > 24
      ? `${preview} …（共 ${tokens.length} 项，点击查看全部）`
      : preview;
  }, [tokens]);

  return (
    <div
      ref={containerRef}
      className="rule-conditions-wrap"
      title={fullSummary}
    >
      <div className="rule-conditions-line">
        {tokens.slice(0, visibleCount).map(ruleChip)}
        {hiddenCount > 0 && (
          <span className="spec-tag mono rule-more-tag">
            +{hiddenCount}
          </span>
        )}
      </div>

      {/* Offscreen single-line measurement mirror */}
      <div ref={measureRef} className="rule-conditions-measure" aria-hidden="true">
        {measureTokens.map(ruleChip)}
        <span className="spec-tag mono rule-more-tag">
          +{Math.max(99, tokens.length)}
        </span>
      </div>
    </div>
  );
}

function isPointerStillInside(
  el: HTMLElement,
  relatedTarget: EventTarget | null,
  clientX: number,
  clientY: number,
): boolean {
  if (relatedTarget instanceof Node && el.contains(relatedTarget)) {
    return true;
  }
  if (relatedTarget === null && (clientX !== 0 || clientY !== 0)) {
    const rect = el.getBoundingClientRect();
    if (
      clientX > rect.left &&
      clientX < rect.right &&
      clientY > rect.top &&
      clientY < rect.bottom
    ) {
      return true;
    }
  }
  return false;
}

export function RoutingPage({
  outbounds: customOutbounds,
  rules,
  nodes,
  nodeRouting,
  members,
  onAddOutbound,
  onUpdateOutbound,
  onDeleteOutbound,
  onReorderOutbounds,
  onUpdateOutboundNodes,
  onProbeOutboundNodes,
  onJumpToManagedExit,
  onAssignRuleOutbound,
  onAddRule,
  onUpdateRule,
  onDeleteRule,
  onToggleRule,
  onMoveRule,
  onSyncAllDirty,
  onToast,
}: {
  outbounds: Outbound[];
  rules: RoutingRule[];
  nodes: NodeInfo[];
  nodeRouting: NodeRoutingView[];
  members: Member[];
  onAddOutbound: (draft: OutboundDraft) => Promise<boolean>;
  onUpdateOutbound: (
    ob: Outbound,
    draft: Omit<OutboundDraft, "nodeIds" | "configJson">,
  ) => Promise<boolean>;
  onDeleteOutbound: (id: string) => Promise<boolean>;
  onReorderOutbounds: (orderedCustomIds: string[]) => Promise<void>;
  onUpdateOutboundNodes: (ob: Outbound, nodeIds: string[]) => Promise<boolean>;
  onProbeOutboundNodes: (nodeIds: string[]) => Promise<void>;
  onJumpToManagedExit: (exitId: string) => void;
  onAssignRuleOutbound: (rule: RoutingRule, outboundTag: string) => Promise<void>;
  onAddRule: (draft: RuleDraft) => Promise<boolean>;
  onUpdateRule: (rule: RoutingRule, draft: RuleDraft) => Promise<boolean>;
  onDeleteRule: (id: string) => Promise<boolean>;
  onToggleRule: (rule: RoutingRule) => Promise<void>;
  onMoveRule: (ruleId: string, dir: -1 | 1) => Promise<void>;
  onSyncAllDirty: () => Promise<void>;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const outbounds = useMemo(
    () => [...BUILTIN_OUTBOUNDS, ...customOutbounds],
    [customOutbounds],
  );

  // Build map: tag -> nodeId -> OutboundProbe
  const probeMap = useMemo(() => {
    const map = new Map<string, Record<string, OutboundProbe>>();
    for (const view of nodeRouting) {
      for (const p of view.liveOutbounds || []) {
        const rec = map.get(p.tag) ?? {};
        rec[view.nodeId] = p;
        map.set(p.tag, rec);
      }
    }
    return map;
  }, [nodeRouting]);

  const [draggingOutboundId, setDraggingOutboundId] = useState<string | null>(
    null,
  );
  const [dragOverOutboundId, setDragOverOutboundId] = useState<string | null>(
    null,
  );
  const [dragOverRuleId, setDragOverRuleId] = useState<string | null>(null);
  function endDrag() {
    setDraggingOutboundId(null);
    setDragOverOutboundId(null);
    setDragOverRuleId(null);
  }

  const [activeOutboundId, setActiveOutboundId] = useState<string | null>(null);
  const [outboundModalTab, setOutboundModalTab] = useState<"deploy" | "edit">(
    "deploy",
  );
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);

  const [editObName, setEditObName] = useState("");
  const [editObTag, setEditObTag] = useState("");
  const [editObProtocol, setEditObProtocol] = useState("socks");
  const [editObAddress, setEditObAddress] = useState("");
  const [editObPort, setEditObPort] = useState("10808");
  const [editObCredential, setEditObCredential] = useState("");

  const [addOutboundOpen, setAddOutboundOpen] = useState(false);
  const [link, setLink] = useState("");
  const imported = useMemo(
    () => parseOutboundLink(link, outbounds.map((o) => o.tag)),
    [link, outbounds],
  );
  const closeAddOutbound = () => {
    setLink("");
    setAddOutboundOpen(false);
  };
  const [obNodeIds, setObNodeIds] = useState<string[]>([]);

  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [ruleName, setRuleName] = useState("");
  const [ruleOutboundTag, setRuleOutboundTag] = useState("block");
  const [ruleDomains, setRuleDomains] = useState("");
  const [ruleIps, setRuleIps] = useState("");
  const [rulePorts, setRulePorts] = useState("");
  const [ruleProtocols, setRuleProtocols] = useState("");
  const [ruleMemberIds, setRuleMemberIds] = useState<string[]>([]);

  const memberMap = useMemo(
    () => new Map(members.map((m) => [m.id, m])),
    [members],
  );
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const edgeNodes = useMemo(
    () =>
      nodes.filter((n) => n.status !== "waiting").sort((a, b) =>
        Number(a.role === "exit") - Number(b.role === "exit"),
      ),
    [nodes],
  );
  const dirtyCount = nodeRouting.filter((n) => n.syncState === "dirty").length;
  const sortedRules = useMemo(
    () => [...rules].sort((a, b) => a.priority - b.priority),
    [rules],
  );

  const draggingOutbound = draggingOutboundId
    ? outbounds.find((o) => o.id === draggingOutboundId) ?? null
    : null;

  const activeOutbound = activeOutboundId
    ? outbounds.find((o) => o.id === activeOutboundId) ?? null
    : null;

  const openOutboundModal = (
    ob: Outbound,
    initialTab: "deploy" | "edit" = "deploy",
  ) => {
    if (ob.source === "builtin") {
      onToast(`「${ob.name}」所有线路机默认可用，直接拖到右侧规则即可`, "info");
      return;
    }
    setActiveOutboundId(ob.id);
    setOutboundModalTab(ob.source === "managed" ? "deploy" : initialTab);
    setSelectedNodeIds([...ob.nodeIds]);
    setEditObName(ob.name);
    setEditObTag(ob.tag);
    setEditObProtocol(ob.protocol);
    setEditObAddress(ob.address);
    setEditObPort(String(ob.port || 443));
    setEditObCredential(ob.credential ?? "");
    setProbing(false);
  };

  const toggleSelectedNode = (nid: string) => {
    setSelectedNodeIds((prev) =>
      prev.includes(nid) ? prev.filter((x) => x !== nid) : [...prev, nid],
    );
  };

  const selectionDirty = useMemo(() => {
    if (!activeOutbound) return false;
    const a = [...activeOutbound.nodeIds].sort().join(",");
    const b = [...selectedNodeIds].sort().join(",");
    return a !== b;
  }, [activeOutbound, selectedNodeIds]);

  const handleSaveDeployNodes = async () => {
    if (!activeOutbound) return;
    setSaving(true);
    try {
      await onUpdateOutboundNodes(activeOutbound, selectedNodeIds);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveOutboundEdit = async () => {
    if (!activeOutbound || activeOutbound.source === "managed") return;
    const cleanTag = editObTag
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-");
    const cleanName = editObName.trim() || cleanTag;
    if (!cleanTag) {
      onToast("请填写标签", "warning");
      return;
    }
    if (
      outbounds.some((o) => o.tag === cleanTag && o.id !== activeOutbound.id)
    ) {
      onToast(`标签 ${cleanTag} 已存在`, "warning");
      return;
    }
    setSaving(true);
    try {
      const ok = await onUpdateOutbound(activeOutbound, {
        tag: cleanTag,
        name: cleanName,
        protocol: editObProtocol,
        address: editObAddress.trim(),
        port: Number(editObPort) || 443,
        credential: editObCredential.trim(),
      });
      if (ok) setActiveOutboundId(null);
    } finally {
      setSaving(false);
    }
  };

  const handleTriggerProbe = async () => {
    if (!activeOutbound || probing) return;
    if (activeOutbound.nodeIds.length === 0) {
      onToast("请先部署到线路机后再测速", "warning");
      return;
    }
    setProbing(true);
    try {
      await onProbeOutboundNodes(activeOutbound.nodeIds);
    } finally {
      setProbing(false);
    }
  };

  const handleOpenAddOutbound = () => {
    setObNodeIds(
      edgeNodes
        .filter((n) => n.status === "online" && n.role !== "exit")
        .slice(0, 2)
        .map((n) => n.id),
    );
    setAddOutboundOpen(true);
  };

  const handleSubmitOutbound = async () => {
    if (!imported || saving) return;
    setSaving(true);
    try {
      const ok = await onAddOutbound({ ...imported, nodeIds: obNodeIds });
      if (ok) closeAddOutbound();
    } finally {
      setSaving(false);
    }
  };

  const openAddRule = () => {
    setEditingRuleId(null);
    setRuleName("");
    setRuleOutboundTag("block");
    setRuleDomains("");
    setRuleIps("");
    setRulePorts("");
    setRuleProtocols("");
    setRuleMemberIds([]);
    setRuleModalOpen(true);
  };

  const openEditRule = (rule: RoutingRule) => {
    setEditingRuleId(rule.id);
    setRuleName(rule.name);
    setRuleOutboundTag(rule.outboundTag);
    setRuleDomains(rule.domains.join(", "));
    setRuleIps(rule.ips.join(", "));
    setRulePorts(rule.ports);
    setRuleProtocols(rule.protocols.join(", "));
    setRuleMemberIds([...rule.memberIds]);
    setRuleModalOpen(true);
  };

  const handleSubmitRule = async () => {
    if (!ruleName.trim()) {
      onToast("请填写规则名", "warning");
      return;
    }
    const domains = parseTokens(ruleDomains);
    const ips = parseTokens(ruleIps);
    const protocols = parseTokens(ruleProtocols);
    if (
      !domains.length &&
      !ips.length &&
      !rulePorts.trim() &&
      !protocols.length
    ) {
      onToast("至少填一项条件（域名、IP、端口或协议）", "warning");
      return;
    }
    const payload: RuleDraft = {
      name: ruleName.trim(),
      outboundTag: ruleOutboundTag,
      domains,
      ips,
      ports: rulePorts.trim(),
      protocols,
      memberIds: ruleMemberIds,
    };
    setSaving(true);
    try {
      const editingRule = editingRuleId
        ? rules.find((r) => r.id === editingRuleId) ?? null
        : null;
      const ok = editingRule
        ? await onUpdateRule(editingRule, payload)
        : await onAddRule(payload);
      if (ok) setRuleModalOpen(false);
    } finally {
      setSaving(false);
    }
  };

  const outboundNameByTag = useMemo(
    () => new Map(outbounds.map((o) => [o.tag, o.name])),
    [outbounds],
  );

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
          <div className="hw-plate-title">
            <GitBranch size={16} /> 出口与分流
          </div>

          <button
            className="key key-sm key-signal"
            disabled={dirtyCount === 0}
            onClick={() => void onSyncAllDirty()}
          >
            <RefreshCw size={14} /> 同步到节点 ({dirtyCount})
          </button>
        </div>

        <div className="routing-split">
          {/* LEFT: Outbounds */}
          <section className="hw-plate routing-column">
            <div className="hw-plate-head">
              <div className="hw-plate-title">
                <Globe size={15} /> 出口 ({outbounds.length})
              </div>
              <button
                className="key key-sm key-dark"
                onClick={handleOpenAddOutbound}
              >
                <Plus size={13} /> 添加出口
              </button>
            </div>

            <div className={`outbound-list${draggingOutbound && draggingOutbound.source !== "builtin" ? " is-reordering" : ""}`}>
              {outbounds.map((ob, idx) => {
                const source = ob.source || "external";
                const isDragging = draggingOutboundId === ob.id;
                const isDragOver =
                  dragOverOutboundId === ob.id && draggingOutboundId !== ob.id;
                const usedRuleCount = rules.filter(
                  (r) => r.outboundTag === ob.tag,
                ).length;
                const obProbes = probeMap.get(ob.tag) || {};

                return (
                  <div
                    key={ob.id}
                    draggable
                    onDragStart={(e) => {
                      setDraggingOutboundId(ob.id);
                      e.dataTransfer.effectAllowed = "copyMove";
                      e.dataTransfer.setData("text/plain", ob.id);
                    }}
                    onDragEnd={endDrag}
                    onDragOver={(e) => {
                      if (
                        !draggingOutboundId ||
                        draggingOutboundId === ob.id ||
                        source === "builtin" ||
                        draggingOutbound?.source === "builtin"
                      )
                        return;
                      e.preventDefault();
                      setDragOverOutboundId(ob.id);
                    }}
                    onDragLeave={(e) => {
                      if (
                        isPointerStillInside(
                          e.currentTarget,
                          e.relatedTarget,
                          e.clientX,
                          e.clientY,
                        )
                      ) {
                        return;
                      }
                      setDragOverOutboundId((prev) =>
                        prev === ob.id ? null : prev,
                      );
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (
                        draggingOutboundId &&
                        draggingOutboundId !== ob.id &&
                        source !== "builtin" &&
                        draggingOutbound?.source !== "builtin"
                      ) {
                        const ids = customOutbounds.map((o) => o.id);
                        const from = ids.indexOf(draggingOutboundId);
                        const to = ids.indexOf(ob.id);
                        if (from >= 0 && to >= 0 && from !== to) {
                          const next = [...ids];
                          const [moved] = next.splice(from, 1);
                          next.splice(to, 0, moved);
                          void onReorderOutbounds(next);
                        }
                      }
                      endDrag();
                    }}
                    onClick={() => openOutboundModal(ob, "deploy")}
                    style={{ "--stagger": idx } as CSSProperties}
                    className={`outbound-unit hw-stagger-row${source === "builtin" ? " is-builtin" : ""}${isDragging ? " is-dragging" : ""}${isDragOver ? " is-drag-over" : ""}`}
                  >
                    <div className="outbound-unit-head">
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 7,
                          minWidth: 0,
                        }}
                      >
                        <span className="drag-grip" aria-hidden="true">
                          <GripVertical size={14} />
                        </span>
                        <span
                          className={`spec-tag mono${
                            ob.tag === "block"
                              ? " spec-tag-fault"
                              : source === "builtin"
                                ? ""
                                : " spec-tag-signal"
                          }`}
                        >
                          {ob.tag}
                        </span>
                        <strong
                          style={{
                            fontSize: 13.5,
                            fontWeight: 600,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {ob.name}
                        </strong>
                      </div>

                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 5,
                          flexShrink: 0,
                        }}
                      >
                        {source === "builtin" && (
                          <span className="spec-tag">内置</span>
                        )}
                        {source === "managed" && (
                          <>
                            <span className="spec-tag spec-tag-signal">落地</span>
                            <span className="spec-tag mono">
                              {ob.protocol.toUpperCase()}
                            </span>
                          </>
                        )}
                        {source === "external" && (
                          <>
                            <span className="spec-tag mono">
                              {ob.protocol.toUpperCase()}
                            </span>
                            <button
                              type="button"
                              className="key key-icon"
                              style={{ width: 25, height: 25 }}
                              title="修改"
                              onClick={(e) => {
                                e.stopPropagation();
                                openOutboundModal(ob, "edit");
                              }}
                            >
                              <Pencil size={12} />
                            </button>
                            <button
                              type="button"
                              className="key key-icon key-danger"
                              style={{ width: 25, height: 25 }}
                              title="删除"
                              onClick={(e) => {
                                e.stopPropagation();
                                const refs = rules.filter(
                                  (r) => r.outboundTag === ob.tag,
                                );
                                if (refs.length && !confirm(`删除出口「${ob.name}」？关联的 ${refs.length} 条规则将改为 BLOCK，重新发布分流后生效。`)) return;
                                void onDeleteOutbound(ob.id);
                              }}
                            >
                              <Trash2 size={12} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {source !== "builtin" && (
                      <div
                        className="mono"
                        style={{
                          fontSize: 12,
                          color: "var(--ink-2)",
                          paddingLeft: 21,
                        }}
                      >
                        {ob.address}:{ob.port}
                      </div>
                    )}

                    <div
                      className="outbound-unit-foot"
                      style={{ paddingLeft: 21 }}
                    >
                      {source === "builtin" ? (
                        <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                          已关联 {usedRuleCount} 条规则
                        </span>
                      ) : ob.nodeIds.length > 0 ? (
                        <div
                          style={{
                            display: "flex",
                            gap: 5,
                            flexWrap: "wrap",
                            alignItems: "center",
                          }}
                        >
                          {ob.nodeIds.map((nid) => {
                            const p = obProbes[nid];
                            return (
                              <span
                                key={nid}
                                className="outbound-node-pill mono num"
                              >
                                <span
                                  className={`led led-${!p ? "off" : p.reachable ? "on" : "fault"}`}
                                  style={{ width: 6, height: 6 }}
                                />
                                {nid}
                                {p?.reachable && p.latencyMs > 0
                                  ? ` ${p.latencyMs}ms`
                                  : ""}
                              </span>
                            );
                          })}
                        </div>
                      ) : (
                        <span style={{ fontSize: 12, color: "var(--signal)" }}>
                          未部署 · 点击选择线路机
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* RIGHT: Routing Rules */}
          <section className="hw-plate routing-column">
            <div className="hw-plate-head">
              <div className="hw-plate-title">
                <GitBranch size={15} /> 分流规则 ({sortedRules.length})
              </div>
              <button className="key key-sm key-dark" onClick={openAddRule}>
                <Plus size={13} /> 添加规则
              </button>
            </div>

            {draggingOutbound && (
              <div className="drag-banner">
                拖到下方规则上松手，绑定为{" "}
                <span className="mono">{draggingOutbound.tag}</span>（
                {draggingOutbound.name}）
              </div>
            )}

            <div className="rule-drop-list">
              {sortedRules.map((rule, idx) => {
                const isDropTarget =
                  dragOverRuleId === rule.id && Boolean(draggingOutbound);
                const obName = outboundNameByTag.get(rule.outboundTag);
                const slotTone =
                  rule.outboundTag === "block"
                    ? "slot-fault"
                    : rule.outboundTag === "direct"
                      ? "slot-neutral"
                      : "slot-signal";

                return (
                  <div
                    key={rule.id}
                    onDragEnter={(e) => {
                      if (!draggingOutbound) return;
                      e.preventDefault();
                      setDragOverRuleId(rule.id);
                    }}
                    onDragOver={(e) => {
                      if (!draggingOutbound) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "copy";
                      setDragOverRuleId(rule.id);
                    }}
                    onDragLeave={(e) => {
                      if (
                        isPointerStillInside(
                          e.currentTarget,
                          e.relatedTarget,
                          e.clientX,
                          e.clientY,
                        )
                      ) {
                        return;
                      }
                      setDragOverRuleId((prev) =>
                        prev === rule.id ? null : prev,
                      );
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (draggingOutbound) {
                        void onAssignRuleOutbound(rule, draggingOutbound.tag);
                      }
                      endDrag();
                    }}
                    className={`rule-drop-row hw-stagger-row${draggingOutbound ? " drop-ready" : ""}${isDropTarget ? " drop-active" : ""}`}
                    style={{ "--stagger": idx, opacity: rule.enabled ? 1 : 0.52 } as CSSProperties}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 10,
                        flex: "1 1 220px",
                        minWidth: 0,
                        cursor: "pointer",
                      }}
                      onClick={() => openEditRule(rule)}
                      title="点击修改规则"
                    >
                      <span
                        className="mono"
                        style={{
                          fontSize: 13,
                          fontWeight: 700,
                          color: "var(--ink-2)",
                          width: 22,
                          flexShrink: 0,
                          paddingTop: 2,
                        }}
                      >
                        #{rule.priority}
                      </span>

                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 5,
                          flex: 1,
                          minWidth: 0,
                        }}
                      >
                        <strong style={{ fontSize: 13.5, fontWeight: 600 }}>
                          {rule.name}
                        </strong>
                        <RuleConditionStrip rule={rule} memberMap={memberMap} />
                      </div>
                    </div>

                    <div className="rule-right-controls">
                      <div
                        className={`rule-outbound-slot ${isDropTarget ? "slot-hover" : slotTone}`}
                        onClick={() => openEditRule(rule)}
                        style={{ cursor: "pointer" }}
                        title="拖入左侧出口覆盖，或点击修改"
                      >
                        {isDropTarget && draggingOutbound ? (
                          <span
                            className="mono"
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 5,
                            }}
                          >
                            {draggingOutbound.tag === "block" ? (
                              <Ban size={12} />
                            ) : (
                              "→"
                            )}{" "}
                            {draggingOutbound.tag}
                          </span>
                        ) : (
                          <>
                            <span
                              className="mono"
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 5,
                              }}
                            >
                              {rule.outboundTag === "block" ? (
                                <Ban size={12} />
                              ) : (
                                "→"
                              )}{" "}
                              {rule.outboundTag}
                            </span>
                            {obName && (
                              <span className="slot-sub">{obName}</span>
                            )}
                          </>
                        )}
                      </div>

                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 4,
                        }}
                      >
                        <button
                          className="key key-icon"
                          style={{ width: 27, height: 27 }}
                          onClick={() => openEditRule(rule)}
                          title="编辑"
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          className="key key-icon"
                          style={{ width: 27, height: 27 }}
                          disabled={idx === 0}
                          onClick={() => void onMoveRule(rule.id, -1)}
                          title="上移"
                        >
                          <ArrowUp size={13} />
                        </button>
                        <button
                          className="key key-icon"
                          style={{ width: 27, height: 27 }}
                          disabled={idx === sortedRules.length - 1}
                          onClick={() => void onMoveRule(rule.id, 1)}
                          title="下移"
                        >
                          <ArrowDown size={13} />
                        </button>
                        <button
                          className={`key key-sm${rule.enabled ? " key-dark" : ""}`}
                          style={{ height: 27, padding: "0 8px" }}
                          onClick={() => void onToggleRule(rule)}
                        >
                          {rule.enabled ? "启用" : "停用"}
                        </button>
                        <button
                          className="key key-icon key-danger"
                          style={{ width: 27, height: 27 }}
                          onClick={() => void onDeleteRule(rule.id)}
                          title="删除"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}

              <div className="fallback-bar">
                <span className="spec-tag mono">默认</span>
                <span>其余流量走</span>
                <span className="spec-tag mono">→ direct</span>
              </div>
            </div>
          </section>
        </div>
      </div>

      {/* Modal 1: Outbound Deploy / Speedtest / Edit */}
      <Modal
        open={Boolean(activeOutbound)}
        onClose={() => !saving && setActiveOutboundId(null)}
        wide
        title={
          activeOutbound ? `${activeOutbound.name} (${activeOutbound.tag})` : ""
        }
        subtitle={
          activeOutbound
            ? `${activeOutbound.protocol.toUpperCase()} · ${activeOutbound.address}:${activeOutbound.port}`
            : ""
        }
        footer={
          outboundModalTab === "edit" && activeOutbound?.source !== "managed" ? (
            <>
              <button
                className="key key-sm"
                disabled={saving}
                onClick={() => setActiveOutboundId(null)}
              >
                取消
              </button>
              <button
                className="key key-sm key-signal"
                disabled={saving}
                onClick={() => void handleSaveOutboundEdit()}
              >
                保存修改
              </button>
            </>
          ) : (
            <>
              {activeOutbound?.source === "managed" &&
                activeOutbound.managedExitId && (
                  <button
                    className="key key-sm"
                    style={{ marginRight: "auto" }}
                    onClick={() => {
                      const id = activeOutbound.managedExitId!;
                      setActiveOutboundId(null);
                      onJumpToManagedExit(id);
                    }}
                  >
                    修改落地配置 <ArrowUpRight size={13} />
                  </button>
                )}
              <button
                className="key key-sm"
                disabled={saving}
                onClick={() => setActiveOutboundId(null)}
              >
                关闭
              </button>
              <button
                className="key key-sm key-signal"
                disabled={!selectionDirty || saving}
                onClick={() => void handleSaveDeployNodes()}
              >
                <Check size={14} />{" "}
                {selectionDirty ? "保存并部署" : "已是最新"}
              </button>
            </>
          )
        }
      >
        {activeOutbound && (
          <>
            {activeOutbound.source !== "managed" && (
              <NavStrip activeKey={outboundModalTab} style={{ width: "fit-content" }}>
                <button
                  type="button"
                  className={`hw-nav-key${outboundModalTab === "deploy" ? " active" : ""}`}
                  onClick={() => setOutboundModalTab("deploy")}
                >
                  {outboundModalTab === "deploy" && <span className="nav-dot" />}
                  部署与测速
                </button>
                <button
                  type="button"
                  className={`hw-nav-key${outboundModalTab === "edit" ? " active" : ""}`}
                  onClick={() => setOutboundModalTab("edit")}
                >
                  {outboundModalTab === "edit" && <span className="nav-dot" />}
                  修改配置
                </button>
              </NavStrip>
            )}

            {outboundModalTab === "deploy" ? (
              <>
                <div className="field">
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                    }}
                  >
                    <label>
                      部署到线路机 ({selectedNodeIds.length}/{edgeNodes.length})
                    </label>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="key key-sm"
                        onClick={() =>
                          setSelectedNodeIds(edgeNodes.filter((n) => n.role !== "exit").map((n) => n.id))
                        }
                      >
                        全选线路机
                      </button>
                      <button
                        type="button"
                        className="key key-sm"
                        onClick={() => setSelectedNodeIds([])}
                      >
                        清空
                      </button>
                    </div>
                  </div>

                  <div className="deploy-node-grid">
                    {edgeNodes.map((node) => {
                      const checked = selectedNodeIds.includes(node.id);
                      return (
                        <button
                          type="button"
                          key={node.id}
                          className={`deploy-node-chip${checked ? " checked" : ""}`}
                          onClick={() => toggleSelectedNode(node.id)}
                        >
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 6,
                            }}
                          >
                            <span
                              className={`led led-${node.status === "online" ? "on" : "fault"}`}
                            />
                            <strong className="mono" style={{ fontSize: 13 }}>
                              {node.id}
                            </strong>
                          </div>
                          <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                            {node.role === "exit" ? "落地机" : node.region || "线路机"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="hw-plate" style={{ boxShadow: "none" }}>
                  <div
                    className="hw-plate-head"
                    style={{ padding: "9px 13px" }}
                  >
                    <div className="hw-plate-title" style={{ fontSize: 13 }}>
                      <Server size={14} /> 已部署 ({activeOutbound.nodeIds.length}
                      )
                    </div>
                    <button
                      type="button"
                      className="key key-sm key-dark"
                      disabled={probing || activeOutbound.nodeIds.length === 0}
                      onClick={() => void handleTriggerProbe()}
                    >
                      <Activity size={13} /> {probing ? "测速中..." : "一键测速"}
                    </button>
                  </div>

                  {activeOutbound.nodeIds.length === 0 ? (
                    <div
                      style={{
                        padding: "16px 13px",
                        fontSize: 12.5,
                        color: "var(--ink-2)",
                        textAlign: "center",
                      }}
                    >
                      暂未部署，勾选上方线路机后点「保存并部署」
                    </div>
                  ) : (
                    <div className="probe-result-list">
                      {activeOutbound.nodeIds.map((nid) => {
                        const node = nodeMap.get(nid);
                        const probe = (probeMap.get(activeOutbound.tag) || {})[
                          nid
                        ];
                        return (
                          <div
                            className="spec-row"
                            key={nid}
                            style={{ padding: "9px 13px" }}
                          >
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 8,
                              }}
                            >
                              <span
                                className={`led led-${
                                  node?.status === "offline"
                                    ? "fault"
                                    : !probe
                                      ? "off"
                                      : probe.reachable
                                        ? "on"
                                        : "fault"
                                }`}
                              />
                              <strong className="mono" style={{ fontSize: 13 }}>
                                {nid}
                              </strong>
                              <span
                                style={{ fontSize: 12, color: "var(--ink-2)" }}
                              >
                                {node?.region ?? ""}
                              </span>
                            </div>

                            <div className="num">
                              {probing ? (
                                <span className="spec-tag mono">测速中…</span>
                              ) : !probe ? (
                                <span className="spec-tag">未测</span>
                              ) : probe.reachable ? (
                                <span
                                  className="spec-tag mono"
                                  style={{
                                    color: latencyColor(probe.latencyMs),
                                    borderColor: latencyColor(probe.latencyMs),
                                  }}
                                >
                                  {probe.latencyMs} ms
                                </span>
                              ) : (
                                <span className="spec-tag spec-tag-fault">
                                  不可达
                                  {probe.error ? ` · ${probe.error}` : ""}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="field-row">
                  <div className="field">
                    <label>名称</label>
                    <input
                      className="hw-input"
                      value={editObName}
                      onChange={(e) => setEditObName(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>标签</label>
                    <input
                      className="hw-input mono"
                      value={editObTag}
                      onChange={(e) => setEditObTag(e.target.value)}
                    />
                  </div>
                </div>
                <div className="field-row">
                  <div className="field">
                    <label>协议</label>
                    <select
                      className="hw-select"
                      value={editObProtocol}
                      onChange={(e) => setEditObProtocol(e.target.value)}
                    >
                      <option value="socks">SOCKS5</option>
                      <option value="http">HTTP</option>
                      <option value="vless">VLESS</option>
                      <option value="shadowsocks">Shadowsocks</option>
                      <option value="trojan">Trojan</option>
                    </select>
                  </div>
                  <div className="field">
                    <label>端口</label>
                    <input
                      className="hw-input num"
                      type="number"
                      value={editObPort}
                      onChange={(e) => setEditObPort(e.target.value)}
                    />
                  </div>
                </div>
                <div className="field">
                  <label>地址</label>
                  <input
                    className="hw-input mono"
                    value={editObAddress}
                    onChange={(e) => setEditObAddress(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>账号密码 / 密钥（可选）</label>
                  <input
                    className="hw-input mono"
                    placeholder="user:pass 或 UUID / 密钥"
                    value={editObCredential}
                    onChange={(e) => setEditObCredential(e.target.value)}
                  />
                </div>
              </>
            )}
          </>
        )}
      </Modal>

      {/* Modal 2: Add External Outbound */}
      <Modal
        open={addOutboundOpen}
        onClose={() => !saving && closeAddOutbound()}
        wide
        title="添加外部出口"
        subtitle="粘贴单条节点分享链接，自动识别名称、协议和连接参数。"
        footer={
          <>
            <button
              className="key key-sm"
              disabled={saving}
              onClick={closeAddOutbound}
            >
              取消
            </button>
            <button
              className="key key-sm key-signal"
              disabled={saving || !imported}
              onClick={() => void handleSubmitOutbound()}
            >
              添加
            </button>
          </>
        }
      >
        <div className="field">
          <label htmlFor="obLink">节点链接</label>
          <input
            id="obLink"
            name="obLink"
            className="hw-input mono"
            type="password"
            autoComplete="off"
            autoFocus
            disabled={saving}
            placeholder="ss://… 或 vless://…"
            value={link}
            onChange={(e) => setLink(e.target.value)}
            aria-invalid={!!link && !imported}
            aria-describedby="link-preview"
          />
        </div>
        <div
          id="link-preview"
          aria-live="polite"
          className={link && !imported ? "hw-alert-box" : "hw-info-box"}
          style={{ overflowWrap: "anywhere" }}
        >
          {imported ? (
            <>
              <strong>{imported.name}</strong>
              <div className="mono">
                {imported.protocol} · {imported.address.includes(":") ? `[${imported.address}]` : imported.address}:{imported.port}
              </div>
              <div>标签 · {imported.tag}</div>
            </>
          ) : link ? "链接无效或参数暂不支持，请检查节点分享链接。" :
            "支持 Shadowsocks、VLESS、Trojan、SOCKS5 和 HTTP。"}
        </div>

        <div className="field">
          <label>部署到线路机</label>
          <div className="deploy-node-grid">
            {edgeNodes.map((node) => {
              const checked = obNodeIds.includes(node.id);
              return (
                <button
                  type="button"
                  key={node.id}
                  className={`deploy-node-chip${checked ? " checked" : ""}`}
                  onClick={() =>
                    setObNodeIds((prev) =>
                      prev.includes(node.id)
                        ? prev.filter((x) => x !== node.id)
                        : [...prev, node.id],
                    )
                  }
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span
                      className={`led led-${node.status === "online" ? "on" : "fault"}`}
                    />
                    <strong className="mono" style={{ fontSize: 13 }}>
                      {node.id}
                    </strong>
                  </div>
                  <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                    {node.role === "exit" ? "落地机" : node.region || "线路机"}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </Modal>

      {/* Modal 3: Add / Edit Rule */}
      <Modal
        open={ruleModalOpen}
        onClose={() => !saving && setRuleModalOpen(false)}
        wide
        title={editingRuleId ? "修改规则" : "添加规则"}
        footer={
          <>
            {editingRuleId && (
              <button
                className="key key-sm key-danger"
                style={{ marginRight: "auto" }}
                disabled={saving}
                onClick={async () => {
                  const ok = await onDeleteRule(editingRuleId);
                  if (ok) setRuleModalOpen(false);
                }}
              >
                <Trash2 size={13} /> 删除
              </button>
            )}
            <button
              className="key key-sm"
              disabled={saving}
              onClick={() => setRuleModalOpen(false)}
            >
              取消
            </button>
            <button
              className="key key-sm key-signal"
              disabled={saving}
              onClick={() => void handleSubmitRule()}
            >
              {editingRuleId ? "保存" : "添加"}
            </button>
          </>
        }
      >
        {!editingRuleId && (
          <div className="field">
            <label>预设</label>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {RULE_PRESETS.map((p) => (
                <button
                  type="button"
                  key={p.label}
                  className="key key-sm"
                  onClick={() => {
                    setRuleName(p.name);
                    setRuleOutboundTag(
                      outbounds.some((o) => o.tag === p.outboundTag)
                        ? p.outboundTag
                        : "direct",
                    );
                    setRuleDomains(p.domains.join(", "));
                    setRuleIps(p.ips.join(", "));
                    setRulePorts(p.ports);
                    setRuleProtocols(p.protocols.join(", "));
                  }}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="field-row">
          <div className="field">
            <label>名称</label>
            <input
              className="hw-input"
              placeholder="例如：BT"
              value={ruleName}
              onChange={(e) => setRuleName(e.target.value)}
            />
          </div>
          <div className="field">
            <label>出口</label>
            <select
              className="hw-select"
              value={ruleOutboundTag}
              onChange={(e) => setRuleOutboundTag(e.target.value)}
            >
              {outbounds.map((o) => (
                <option key={o.id} value={o.tag}>
                  {o.name} ({o.tag})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="field">
          <label>域名（逗号或换行分隔）</label>
          <input
            className="hw-input mono"
            placeholder="geosite:openai, domain:claude.ai"
            value={ruleDomains}
            onChange={(e) => setRuleDomains(e.target.value)}
          />
        </div>

        <div className="field-row">
          <div className="field">
            <label>IP / CIDR</label>
            <input
              className="hw-input mono"
              placeholder="geoip:private, geoip:cn"
              value={ruleIps}
              onChange={(e) => setRuleIps(e.target.value)}
            />
          </div>
          <div className="field">
            <label>协议</label>
            <input
              className="hw-input mono"
              placeholder="bittorrent"
              value={ruleProtocols}
              onChange={(e) => setRuleProtocols(e.target.value)}
            />
          </div>
        </div>

        <div className="field">
          <label>端口</label>
          <input
            className="hw-input mono"
            placeholder="25,465,587"
            value={rulePorts}
            onChange={(e) => setRulePorts(e.target.value)}
          />
        </div>

        <div className="field">
          <label>限定车友（不选则全员生效）</label>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {members.map((m) => {
              const checked = ruleMemberIds.includes(m.id);
              return (
                <button
                  type="button"
                  key={m.id}
                  className={`key key-sm${checked ? " key-dark" : ""}`}
                  onClick={() =>
                    setRuleMemberIds((prev) =>
                      prev.includes(m.id)
                        ? prev.filter((x) => x !== m.id)
                        : [...prev, m.id],
                    )
                  }
                >
                  {m.nickname}
                </button>
              );
            })}
          </div>
        </div>
      </Modal>
    </div>
  );
}
