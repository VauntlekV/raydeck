import type { CSSProperties } from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Ban,
  Check,
  ChevronDown,
  Copy,
  GitBranch,
  Globe,
  GripVertical,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  Trash2,
  Unlink,
} from "lucide-react";
import type {
  DesiredRuleView,
  Member,
  NodeInfo,
  NodeRoutingView,
  Outbound,
  OutboundProbe,
  RoutingRule,
  ToastItem,
} from "../types";
import { formatHostPort } from "../api";
import { parseOutboundLink } from "../outboundLink";
import { loadEdgeNodeOrder, sortNodesByOrder } from "../nodeOrder";
import {
  filterRulesForScope,
  isSharedRuleOnNode,
  summarizeDefaultOutbounds,
  summarizeRuleNodes,
} from "../routingScope";
import {
  RULE_PRESETS,
  formatDomainInput,
  resolvePresetOutboundTag,
} from "../routingPresets";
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
  nodeIds: string[];
  memberIds: string[];
  autoAttachOutbound?: boolean;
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

const SYNC_STATE_LABELS: Record<NodeRoutingView["syncState"], string> = {
  applied: "已同步",
  dirty: "有待同步变更",
  pending: "同步中",
  failed: "发布失败",
  unsupported: "不支持路由同步",
};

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
  const className =
    token.kind === "member" ? "rule-member-chip" : "spec-tag mono rule-cond-tag";
  return (
    <span key={token.key} className={className}>
      {token.label}
    </span>
  );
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
      list.push({
        key: `p:${rule.ports}`,
        label: `port:${rule.ports}`,
        kind: "mono",
      });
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
  }, [
    rule.domains,
    rule.ips,
    rule.ports,
    rule.protocols,
    rule.memberIds,
    memberMap,
  ]);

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
      if (
        last &&
        (count < tokens.length || last.offsetLeft + last.offsetWidth > available)
      ) {
        while (
          count > 1 &&
          (chips[count] as HTMLElement).offsetLeft + more.offsetWidth > available
        ) {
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
    <div ref={containerRef} className="rule-conditions-wrap" title={fullSummary}>
      <div className="rule-conditions-line">
        {tokens.slice(0, visibleCount).map(ruleChip)}
        {hiddenCount > 0 && (
          <span className="spec-tag mono rule-more-tag">+{hiddenCount}</span>
        )}
      </div>

      {/* Offscreen single-line measurement mirror */}
      <div
        ref={measureRef}
        className="rule-conditions-measure"
        aria-hidden="true"
      >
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
  onSplitRuleForNode,
  onDetachRuleFromNode,
  onDeleteRule,
  onToggleRule,
  onMoveRule,
  onSetDefaultOutbound,
  onSyncNodeRouting,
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
  onAssignRuleOutbound: (
    rule: RoutingRule,
    outboundTag: string,
    options?: { autoAttachOutbound?: boolean },
  ) => Promise<void>;
  onAddRule: (draft: RuleDraft) => Promise<boolean>;
  onUpdateRule: (rule: RoutingRule, draft: RuleDraft) => Promise<boolean>;
  onSplitRuleForNode: (
    sourceRule: RoutingRule,
    targetNodeId: string,
    draft: RuleDraft,
  ) => Promise<boolean>;
  onDetachRuleFromNode: (rule: RoutingRule, nodeId: string) => Promise<boolean>;
  onDeleteRule: (id: string) => Promise<boolean>;
  onToggleRule: (rule: RoutingRule) => Promise<void>;
  onMoveRule: (
    ruleId: string,
    dir: -1 | 1,
    visibleRuleIds?: string[],
  ) => Promise<void>;
  onSetDefaultOutbound: (
    nodeIds: string[],
    outboundTag: string,
    options?: { autoAttachOutbound?: boolean },
  ) => Promise<boolean>;
  onSyncNodeRouting: (nodeId: string) => Promise<boolean>;
  onSyncAllDirty: () => Promise<void>;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const [activeScope, setActiveScope] = useState<string | null>(null);

  const outbounds = useMemo(
    () => [...BUILTIN_OUTBOUNDS, ...customOutbounds],
    [customOutbounds],
  );

  // Map: nodeId -> NodeRoutingView
  const nodeRoutingMap = useMemo(
    () => new Map(nodeRouting.map((v) => [v.nodeId, v])),
    [nodeRouting],
  );

  // Map: tag -> nodeId -> OutboundProbe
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
  const [dragOverFallback, setDragOverFallback] = useState(false);
  function endDrag() {
    setDraggingOutboundId(null);
    setDragOverOutboundId(null);
    setDragOverRuleId(null);
    setDragOverFallback(false);
  }

  const [activeOutboundId, setActiveOutboundId] = useState<string | null>(null);
  const [outboundModalTab, setOutboundModalTab] = useState<"deploy" | "edit">(
    "deploy",
  );
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [quickAttachingTag, setQuickAttachingTag] = useState<string | null>(
    null,
  );
  const [savingDefaultOutbound, setSavingDefaultOutbound] = useState(false);
  const [syncingNodeId, setSyncingNodeId] = useState<string | null>(null);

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
  const [ruleNodeIds, setRuleNodeIds] = useState<string[]>([]);
  const [ruleMemberIds, setRuleMemberIds] = useState<string[]>([]);
  const [splitForNodeId, setSplitForNodeId] = useState<string | null>(null);
  const [autoAttachOutbound, setAutoAttachOutbound] = useState(true);

  const memberMap = useMemo(
    () => new Map(members.map((m) => [m.id, m])),
    [members],
  );
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const tabNodes = useMemo(() => {
    const savedOrder = loadEdgeNodeOrder();
    const active = nodes.filter((n) => n.status !== "waiting");
    const edges = sortNodesByOrder(
      active.filter((n) => (n.role || "edge") !== "exit"),
      savedOrder,
    );
    const exits = active.filter((n) => n.role === "exit");
    return [...edges, ...exits];
  }, [nodes]);

  const tabNodeIds = useMemo(() => tabNodes.map((n) => n.id), [tabNodes]);

  const edgeOnlyIds = useMemo(
    () => tabNodes.filter((n) => (n.role || "edge") !== "exit").map((n) => n.id),
    [tabNodes],
  );

  useEffect(() => {
    if (
      activeScope !== null &&
      !tabNodes.some((node) => node.id === activeScope)
    ) {
      setActiveScope(null);
    }
  }, [activeScope, tabNodes]);

  const selectedNodeId = activeScope;
  const selectedRoutingView = selectedNodeId
    ? nodeRoutingMap.get(selectedNodeId) ?? null
    : null;

  const selectedDefaultOutbound = selectedRoutingView
    ? selectedRoutingView.defaultOutbound || "direct"
    : "";
  const selectedDefaultOutboundSkipped = Boolean(
    selectedNodeId &&
      selectedRoutingView &&
      selectedRoutingView.defaultOutboundActive === false &&
      selectedRoutingView.defaultOutboundSkipReason,
  );
  const selectedDefaultOutboundUnsupported = Boolean(
    selectedNodeId &&
      selectedRoutingView &&
      selectedRoutingView.routingCapable &&
      selectedRoutingView.defaultOutboundCapable === false &&
      selectedRoutingView.defaultOutboundActive !== false &&
      selectedDefaultOutbound &&
      selectedDefaultOutbound !== "direct",
  );
  const batchDefaultNodeIds = useMemo(
    () => (edgeOnlyIds.length > 0 ? edgeOnlyIds : tabNodeIds),
    [edgeOnlyIds, tabNodeIds],
  );
  const globalDefaultSummary = useMemo(
    () => summarizeDefaultOutbounds(batchDefaultNodeIds, nodeRoutingMap),
    [batchDefaultNodeIds, nodeRoutingMap],
  );
  const defaultNodeCountByTag = useMemo(() => {
    const counts = new Map<string, number>();
    for (const id of tabNodeIds) {
      const view = nodeRoutingMap.get(id);
      if (!view) continue;
      const tag =
        view.defaultOutboundActive === false
          ? "direct"
          : view.defaultOutbound || "direct";
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return counts;
  }, [tabNodeIds, nodeRoutingMap]);

  const desiredRuleById = useMemo(() => {
    const map = new Map<string, DesiredRuleView>();
    if (!selectedRoutingView) return map;
    for (const dr of selectedRoutingView.desiredRules || []) {
      map.set(dr.id, dr);
    }
    return map;
  }, [selectedRoutingView]);

  const dirtyCount = nodeRouting.filter((n) => n.syncState === "dirty").length;

  const globalRules = useMemo(
    () => filterRulesForScope(rules, null, tabNodeIds),
    [rules, tabNodeIds],
  );

  const visibleRules = useMemo(
    () =>
      activeScope === null
        ? globalRules
        : filterRulesForScope(rules, activeScope, tabNodeIds),
    [rules, activeScope, globalRules, tabNodeIds],
  );
  const visibleRuleIds = useMemo(
    () => visibleRules.map((r) => r.id),
    [visibleRules],
  );

  const { deployedOutbounds, undeployedOutbounds } = useMemo(() => {
    if (!selectedNodeId) {
      return {
        deployedOutbounds: outbounds,
        undeployedOutbounds: [] as Outbound[],
      };
    }
    const deployed: Outbound[] = [];
    const undeployed: Outbound[] = [];
    for (const ob of outbounds) {
      if (ob.source === "builtin" || ob.nodeIds.includes(selectedNodeId)) {
        deployed.push(ob);
      } else {
        undeployed.push(ob);
      }
    }
    return { deployedOutbounds: deployed, undeployedOutbounds: undeployed };
  }, [outbounds, selectedNodeId]);

  const customOutboundByTag = useMemo(
    () => new Map(customOutbounds.map((o) => [o.tag, o])),
    [customOutbounds],
  );
  const missingDefaultOutboundForNode =
    selectedDefaultOutboundSkipped &&
    selectedRoutingView?.defaultOutboundSkipReason === "本机未分配该出口"
      ? customOutboundByTag.get(selectedDefaultOutbound) ?? null
      : null;
  const outboundNameByTag = useMemo(
    () => new Map(outbounds.map((o) => [o.tag, o.name])),
    [outbounds],
  );

  const draggingOutbound = draggingOutboundId
    ? outbounds.find((o) => o.id === draggingOutboundId) ?? null
    : null;

  const activeOutbound = activeOutboundId
    ? outbounds.find((o) => o.id === activeOutboundId) ?? null
    : null;

  const editingRule = editingRuleId
    ? rules.find((r) => r.id === editingRuleId) ?? null
    : null;

  const canSplitEditingRule = Boolean(
    selectedNodeId &&
      editingRule &&
      isSharedRuleOnNode(editingRule, selectedNodeId),
  );

  const effectiveModalNodeIds = splitForNodeId ? [splitForNodeId] : ruleNodeIds;

  const missingOutboundNodes = useMemo(() => {
    const ob = customOutboundByTag.get(ruleOutboundTag);
    if (!ob) return [];
    return effectiveModalNodeIds.filter((nid) => !ob.nodeIds.includes(nid));
  }, [customOutboundByTag, ruleOutboundTag, effectiveModalNodeIds]);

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

  const handleQuickAttachOutboundToNode = async (
    ob: Outbound,
    nodeId: string,
  ) => {
    if (ob.nodeIds.includes(nodeId) || quickAttachingTag) return;
    setQuickAttachingTag(ob.tag);
    try {
      await onUpdateOutboundNodes(ob, [...ob.nodeIds, nodeId]);
    } finally {
      setQuickAttachingTag(null);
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
    if (selectedNodeId) {
      setObNodeIds([selectedNodeId]);
    } else {
      setObNodeIds(
        tabNodes
          .filter((n) => n.status === "online" && n.role !== "exit")
          .slice(0, 2)
          .map((n) => n.id),
      );
    }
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
    setRuleNodeIds(selectedNodeId ? [selectedNodeId] : [...tabNodeIds]);
    setRuleMemberIds([]);
    setSplitForNodeId(null);
    setAutoAttachOutbound(true);
    setRuleModalOpen(true);
  };

  const openEditRule = (
    rule: RoutingRule,
    options?: { overrideOutboundTag?: string; preselectSplit?: boolean },
  ) => {
    setEditingRuleId(rule.id);
    setRuleName(rule.name);
    setRuleOutboundTag(options?.overrideOutboundTag ?? rule.outboundTag);
    setRuleDomains(formatDomainInput(rule.domains));
    setRuleIps(rule.ips.join(", "));
    setRulePorts(rule.ports);
    setRuleProtocols(rule.protocols.join(", "));
    setRuleNodeIds([...rule.nodeIds]);
    setRuleMemberIds([...rule.memberIds]);
    setSplitForNodeId(
      options?.preselectSplit &&
        selectedNodeId &&
        isSharedRuleOnNode(rule, selectedNodeId)
        ? selectedNodeId
        : null,
    );
    setAutoAttachOutbound(true);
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
    const targetNodeIds = splitForNodeId ? [splitForNodeId] : ruleNodeIds;
    if (targetNodeIds.length === 0) {
      onToast("请至少选择一台生效服务器", "warning");
      return;
    }
    const payload: RuleDraft = {
      name: ruleName.trim(),
      outboundTag: ruleOutboundTag,
      domains,
      ips,
      ports: rulePorts.trim(),
      protocols,
      nodeIds: targetNodeIds,
      memberIds: ruleMemberIds,
      autoAttachOutbound:
        missingOutboundNodes.length > 0 && autoAttachOutbound,
    };
    setSaving(true);
    try {
      let ok = false;
      if (editingRuleId && !editingRule) {
        onToast("原规则已不存在，请关闭后重试", "warning");
        return;
      }
      if (
        editingRule &&
        splitForNodeId &&
        isSharedRuleOnNode(editingRule, splitForNodeId)
      ) {
        ok = await onSplitRuleForNode(editingRule, splitForNodeId, payload);
      } else if (editingRule) {
        ok = await onUpdateRule(editingRule, payload);
      } else {
        ok = await onAddRule(payload);
      }
      if (ok) {
        setRuleModalOpen(false);
        setSplitForNodeId(null);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDropOutboundOnRule = (rule: RoutingRule, ob: Outbound) => {
    const needAutoAttach = Boolean(
      selectedNodeId &&
        ob.source !== "builtin" &&
        !ob.nodeIds.includes(selectedNodeId),
    );
    if (selectedNodeId && isSharedRuleOnNode(rule, selectedNodeId)) {
      if (rule.outboundTag === ob.tag) {
        if (needAutoAttach) {
          void handleQuickAttachOutboundToNode(ob, selectedNodeId);
          return;
        }
        onToast(`「${rule.name}」当前已是 ${ob.tag}`, "info");
        return;
      }
      openEditRule(rule, {
        overrideOutboundTag: ob.tag,
        preselectSplit: true,
      });
      return;
    }
    void onAssignRuleOutbound(rule, ob.tag, {
      autoAttachOutbound: needAutoAttach,
    });
  };

  const handleSyncSingleNode = async (nodeId: string) => {
    if (syncingNodeId) return;
    setSyncingNodeId(nodeId);
    try {
      await onSyncNodeRouting(nodeId);
    } finally {
      setSyncingNodeId(null);
    }
  };

  const handleChangeDefaultOutbound = async (nextTag: string) => {
    if (!nextTag || savingDefaultOutbound) return;
    if (selectedNodeId) {
      const ob = customOutboundByTag.get(nextTag);
      const needsAttach = Boolean(ob && !ob.nodeIds.includes(selectedNodeId));
      if (
        selectedRoutingView &&
        nextTag === selectedDefaultOutbound &&
        !selectedDefaultOutboundSkipped &&
        !needsAttach
      ) {
        onToast(`${selectedNodeId} 当前默认出口已是 ${nextTag}`, "info");
        return;
      }
      setSavingDefaultOutbound(true);
      try {
        await onSetDefaultOutbound([selectedNodeId], nextTag, {
          autoAttachOutbound: true,
        });
      } finally {
        setSavingDefaultOutbound(false);
      }
      return;
    }

    if (batchDefaultNodeIds.length === 0) return;
    if (
      globalDefaultSummary.kind === "uniform" &&
      globalDefaultSummary.allActive &&
      globalDefaultSummary.tag === nextTag
    ) {
      onToast(`当前全部服务器默认出口已是 ${nextTag}`, "info");
      return;
    }
    const scopeText =
      edgeOnlyIds.length > 0 && edgeOnlyIds.length < tabNodeIds.length
        ? `全部 ${batchDefaultNodeIds.length} 台线路机`
        : `全部 ${batchDefaultNodeIds.length} 台服务器`;
    const targetName = outboundNameByTag.get(nextTag);
    const targetLabel = targetName ? `${nextTag}（${targetName}）` : nextTag;
    const extraHint =
      nextTag !== "direct" && nextTag !== "block"
        ? "\n\n未部署该出口的服务器将自动部署，随后点击「同步到节点」生效。"
        : "\n\n修改后点击「同步到节点」生效。";
    if (
      batchDefaultNodeIds.length > 1 &&
      !confirm(
        `确定将${scopeText}的默认出口统一改为「${targetLabel}」吗？${extraHint}`,
      )
    ) {
      return;
    }
    setSavingDefaultOutbound(true);
    try {
      await onSetDefaultOutbound(batchDefaultNodeIds, nextTag, {
        autoAttachOutbound: true,
      });
    } finally {
      setSavingDefaultOutbound(false);
    }
  };

  const renderOutboundCard = (
    ob: Outbound,
    idx: number,
    undeployed = false,
  ) => {
    const source = ob.source || "external";
    const isDragging = draggingOutboundId === ob.id;
    const isDragOver =
      dragOverOutboundId === ob.id && draggingOutboundId !== ob.id;
    const allowReorder = !selectedNodeId && source !== "builtin";
    const scopedRuleCount = visibleRules.filter(
      (r) => r.outboundTag === ob.tag,
    ).length;
    const obProbes = probeMap.get(ob.tag) || {};
    const nodeProbe = selectedNodeId ? obProbes[selectedNodeId] : undefined;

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
            !allowReorder ||
            !draggingOutboundId ||
            draggingOutboundId === ob.id ||
            draggingOutbound?.source === "builtin"
          ) {
            return;
          }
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
          setDragOverOutboundId((prev) => (prev === ob.id ? null : prev));
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (
            allowReorder &&
            draggingOutboundId &&
            draggingOutboundId !== ob.id &&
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
        className={`outbound-unit hw-stagger-row${source === "builtin" ? " is-builtin" : ""}${undeployed ? " is-undeployed" : ""}${isDragging ? " is-dragging" : ""}${isDragOver ? " is-drag-over" : ""}`}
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
            {source === "builtin" && <span className="spec-tag">内置</span>}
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
                    const refs = rules.filter((r) => r.outboundTag === ob.tag);
                    const defaultRefs = nodeRouting.filter(
                      (n) => (n.defaultOutbound || "direct") === ob.tag,
                    );
                    if (refs.length || defaultRefs.length) {
                      const impacts: string[] = [];
                      if (refs.length) impacts.push(`${refs.length} 条规则`);
                      if (defaultRefs.length) {
                        impacts.push(`${defaultRefs.length} 台服务器的默认出口`);
                      }
                      if (
                        !confirm(
                          `删除出口「${ob.name}」？关联的 ${impacts.join("与")}将改为 BLOCK，重新发布分流后生效。`,
                        )
                      ) {
                        return;
                      }
                    }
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
              wordBreak: "break-all",
            }}
          >
            {formatHostPort(ob.address, ob.port)}
          </div>
        )}

        <div className="outbound-unit-foot" style={{ paddingLeft: 21 }}>
          {source === "builtin" ? (
            <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
              {selectedNodeId ? "本机已关联" : "已关联"} {scopedRuleCount} 条规则
              {selectedNodeId && selectedDefaultOutbound === ob.tag
                ? " · 本机默认"
                : !selectedNodeId &&
                    ob.tag === "block" &&
                    (defaultNodeCountByTag.get("block") ?? 0) > 0
                  ? ` · ${defaultNodeCountByTag.get("block")} 台默认`
                  : ""}
            </span>
          ) : selectedNodeId ? (
            undeployed ? (
              <div className="outbound-scoped-foot">
                <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                  {ob.nodeIds.length > 0
                    ? `已部署到其他 ${ob.nodeIds.length} 台`
                    : "尚未部署到任何服务器"}
                </span>
                <button
                  type="button"
                  className="key key-sm"
                  style={{ height: 24, padding: "0 8px", fontSize: 12 }}
                  disabled={quickAttachingTag === ob.tag}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleQuickAttachOutboundToNode(ob, selectedNodeId);
                  }}
                >
                  <Plus size={11} />{" "}
                  {quickAttachingTag === ob.tag ? "部署中…" : "部署到本机"}
                </button>
              </div>
            ) : (
              <div className="outbound-scoped-foot">
                <span className="outbound-node-pill mono num">
                  <span
                    className={`led led-${!nodeProbe ? "off" : nodeProbe.reachable ? "on" : "fault"}`}
                    style={{ width: 6, height: 6 }}
                  />
                  {!nodeProbe
                    ? "未测速"
                    : nodeProbe.reachable
                      ? nodeProbe.latencyMs > 0
                        ? `${nodeProbe.latencyMs} ms`
                        : "可达"
                      : "不可达"}
                </span>
                <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                  {selectedDefaultOutbound === ob.tag
                    ? `本机默认 · ${scopedRuleCount} 条规则`
                    : `本机 ${scopedRuleCount} 条规则`}
                </span>
              </div>
            )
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
                  <span key={nid} className="outbound-node-pill mono num">
                    <span
                      className={`led led-${!p ? "off" : p.reachable ? "on" : "fault"}`}
                      style={{ width: 6, height: 6 }}
                    />
                    {nid}
                    {p?.reachable && p.latencyMs > 0 ? ` ${p.latencyMs}ms` : ""}
                  </span>
                );
              })}
              {(defaultNodeCountByTag.get(ob.tag) ?? 0) > 0 && (
                <span className="spec-tag spec-tag-signal">
                  默认 ×{defaultNodeCountByTag.get(ob.tag)}
                </span>
              )}
            </div>
          ) : (
            <span style={{ fontSize: 12, color: "var(--signal)" }}>
              未部署 · 点击选择线路机
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="hw-scroll">
      <div className="hw-container">
        <div className="routing-header-bar">
          <div className="hw-plate-title">
            <GitBranch size={16} /> 出口与分流
          </div>

          <div className="routing-header-actions">
            {selectedNodeId && selectedRoutingView && (
              <>
                <span
                  className={`spec-tag${
                    selectedRoutingView.syncState === "failed"
                      ? " spec-tag-fault"
                      : selectedRoutingView.syncState === "dirty" ||
                          selectedRoutingView.syncState === "pending"
                        ? " spec-tag-signal"
                        : ""
                  }`}
                >
                  {SYNC_STATE_LABELS[selectedRoutingView.syncState] ||
                    selectedRoutingView.syncState}
                  {selectedRoutingView.releaseVersion > 0
                    ? ` · v${selectedRoutingView.releaseVersion}`
                    : ""}
                </span>

                <button
                  className={`key key-sm${
                    selectedRoutingView.syncState === "dirty" ||
                    selectedRoutingView.syncState === "failed"
                      ? " key-signal"
                      : ""
                  }`}
                  disabled={
                    !selectedRoutingView.routingCapable ||
                    selectedDefaultOutboundUnsupported ||
                    selectedRoutingView.syncState === "pending" ||
                    savingDefaultOutbound ||
                    syncingNodeId === selectedNodeId
                  }
                  title={
                    !selectedRoutingView.routingCapable
                      ? "该服务器 Agent 暂不支持路由同步"
                      : selectedDefaultOutboundUnsupported
                        ? "该节点 Agent 版本过旧，请先升级 Agent 后再同步自定义默认出口"
                        : selectedRoutingView.syncState === "pending"
                          ? "当前同步任务执行中"
                          : `立即将分流配置同步到 ${selectedNodeId}`
                  }
                  onClick={() => void handleSyncSingleNode(selectedNodeId)}
                >
                  <RefreshCw size={14} />{" "}
                  {syncingNodeId === selectedNodeId
                    ? "同步中…"
                    : `同步 ${selectedNodeId}`}
                </button>
              </>
            )}

            <button
              className={`key key-sm${!selectedNodeId ? " key-signal" : ""}`}
              disabled={dirtyCount === 0 || savingDefaultOutbound}
              onClick={() => void onSyncAllDirty()}
            >
              <RefreshCw size={14} />{" "}
              {selectedNodeId ? `同步全部 (${dirtyCount})` : `同步到节点 (${dirtyCount})`}
            </button>
          </div>
        </div>

        {/* Server scope switcher tabs */}
        {tabNodes.length > 0 && (
          <div className="routing-scope-strip">
            <NavStrip
              activeKey={activeScope === null ? "__all__" : `node:${activeScope}`}
              className="routing-node-tabs"
            >
              <button
                type="button"
                className={`hw-nav-key${activeScope === null ? " active" : ""}`}
                onClick={() => setActiveScope(null)}
                title="仅显示全部服务器共有的分流规则"
              >
                {activeScope === null && <span className="nav-dot" />}
                <span>全部</span>
                <span className="routing-tab-count mono">
                  {globalRules.length}
                </span>
              </button>

              {tabNodes.map((node) => {
                const isActive = activeScope === node.id;
                const view = nodeRoutingMap.get(node.id);
                const state = view?.syncState;
                const nodeRuleCount = rules.filter((r) =>
                  r.nodeIds.includes(node.id),
                ).length;

                return (
                  <button
                    type="button"
                    key={node.id}
                    className={`hw-nav-key${isActive ? " active" : ""}`}
                    onClick={() => setActiveScope(node.id)}
                    title={
                      view
                        ? `${node.id} · ${SYNC_STATE_LABELS[view.syncState] || view.syncState}`
                        : node.id
                    }
                  >
                    <span
                      className={`led led-${node.status === "online" ? "on" : "fault"}`}
                      style={{ width: 6, height: 6 }}
                    />
                    <span className="mono">{node.id}</span>
                    {node.role === "exit" && (
                      <span className="routing-tab-role">落地</span>
                    )}
                    <span className="routing-tab-count mono">
                      {nodeRuleCount}
                    </span>
                    {(state === "dirty" || state === "failed") && (
                      <span
                        className={`routing-tab-state${state === "failed" ? " is-fault" : " is-dirty"}`}
                        aria-label={
                          state === "failed" ? "发布失败" : "有待同步变更"
                        }
                      />
                    )}
                  </button>
                );
              })}
            </NavStrip>
          </div>
        )}

        {selectedNodeId && selectedRoutingView?.lastError && (
          <div className="hw-alert-box" style={{ marginTop: -2 }}>
            <strong>{selectedNodeId} 发布失败：</strong>
            {selectedRoutingView.lastError}
          </div>
        )}

        <div className="routing-split">
          {/* LEFT: Outbounds */}
          <section className="hw-plate routing-column">
            <div className="hw-plate-head">
              <div className="hw-plate-title">
                <Globe size={15} />{" "}
                {selectedNodeId
                  ? `本机可用出口 (${deployedOutbounds.length})`
                  : `出口 (${outbounds.length})`}
              </div>
              <button
                className="key key-sm key-dark"
                onClick={handleOpenAddOutbound}
              >
                <Plus size={13} /> 添加出口
              </button>
            </div>

            <div
              className={`outbound-list${
                !selectedNodeId &&
                draggingOutbound &&
                draggingOutbound.source !== "builtin"
                  ? " is-reordering"
                  : ""
              }`}
            >
              {deployedOutbounds.map((ob, idx) =>
                renderOutboundCard(ob, idx, false),
              )}

              {selectedNodeId && undeployedOutbounds.length > 0 && (
                <>
                  <div className="outbound-group-divider">
                    <span>
                      未部署到 <span className="mono">{selectedNodeId}</span> (
                      {undeployedOutbounds.length})
                    </span>
                  </div>
                  {undeployedOutbounds.map((ob, idx) =>
                    renderOutboundCard(
                      ob,
                      deployedOutbounds.length + idx,
                      true,
                    ),
                  )}
                </>
              )}
            </div>
          </section>

          {/* RIGHT: Routing Rules */}
          <section className="hw-plate routing-column">
            <div className="hw-plate-head">
              <div className="hw-plate-title">
                <GitBranch size={15} />{" "}
                {selectedNodeId ? (
                  <>
                    <span className="mono">{selectedNodeId}</span> 分流规则 (
                    {visibleRules.length})
                  </>
                ) : (
                  `分流规则 (${visibleRules.length})`
                )}
              </div>
              <button className="key key-sm key-dark" onClick={openAddRule}>
                <Plus size={13} /> 添加规则
              </button>
            </div>

            {draggingOutbound && (
              <div className="drag-banner">
                拖到下方规则或底部「默认」栏松手，绑定为{" "}
                <span className="mono">{draggingOutbound.tag}</span>（
                {draggingOutbound.name}）
                {selectedNodeId
                  ? " · 拖到多机共享规则时会自动弹出拆分确认"
                  : ""}
              </div>
            )}

            <div className="rule-drop-list">
              {visibleRules.length === 0 ? (
                <div className="routing-empty-state">
                  <div style={{ fontWeight: 600, color: "var(--ink)" }}>
                    {selectedNodeId
                      ? `${selectedNodeId} 暂未绑定任何分流规则`
                      : rules.length > 0
                        ? "暂无全部服务器共有的分流规则"
                        : "暂未配置分流规则"}
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
                    {selectedNodeId
                      ? !selectedRoutingView
                        ? "当前服务器路由状态尚未加载，暂无法确认默认出口生效情况。可点击上方「添加规则」或下方选择默认出口。"
                        : selectedDefaultOutboundSkipped
                          ? `当前服务器已设默认出口 ${selectedDefaultOutbound} 未参与编译（${selectedRoutingView.defaultOutboundSkipReason}），${selectedRoutingView.syncState === "applied" ? "当前已回退直连 (direct)" : "同步后将回退直连 (direct)"}。可点击下方「部署该出口」或添加分流规则。`
                          : `当前服务器所有流量将按下方默认出口 (${selectedDefaultOutbound}) 处理${selectedRoutingView.syncState === "applied" ? "" : "（同步后生效）"}。可点击上方「添加规则」为本机单独配置，或切到「全部」复用现有共享规则。`
                      : rules.length > 0
                        ? `当前有 ${rules.length} 条仅对部分服务器生效的规则，请切换上方对应服务器标签查看，或点击「添加规则」新增全局规则。`
                        : "点击上方「添加规则」开始配置域名、IP、端口或协议分流。"}
                  </div>
                </div>
              ) : (
                visibleRules.map((rule, idx) => {
                  const isDropTarget =
                    dragOverRuleId === rule.id && Boolean(draggingOutbound);
                  const obName = outboundNameByTag.get(rule.outboundTag);
                  const slotTone =
                    rule.outboundTag === "block"
                      ? "slot-fault"
                      : rule.outboundTag === "direct"
                        ? "slot-neutral"
                        : "slot-signal";

                  const isShared = selectedNodeId
                    ? isSharedRuleOnNode(rule, selectedNodeId)
                    : false;
                  const scopeSummary = summarizeRuleNodes(
                    rule.nodeIds,
                    edgeOnlyIds,
                    tabNodeIds,
                  );
                  const desired = selectedNodeId
                    ? desiredRuleById.get(rule.id)
                    : undefined;
                  const skippedReason =
                    selectedNodeId &&
                    rule.enabled &&
                    desired &&
                    !desired.activeOnNode
                      ? desired.skipReason
                      : "";
                  const missingOutboundForNode =
                    skippedReason === "本机未分配该出口"
                      ? customOutboundByTag.get(rule.outboundTag) ?? null
                      : null;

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
                          handleDropOutboundOnRule(rule, draggingOutbound);
                        }
                        endDrag();
                      }}
                      className={`rule-drop-row hw-stagger-row${draggingOutbound ? " drop-ready" : ""}${isDropTarget ? " drop-active" : ""}`}
                      style={
                        {
                          "--stagger": idx,
                          opacity: rule.enabled ? 1 : 0.52,
                        } as CSSProperties
                      }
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
                            width: 24,
                            flexShrink: 0,
                            paddingTop: 2,
                          }}
                          title={
                            selectedNodeId
                              ? `本机顺序 #${idx + 1}（全局优先级 #${rule.priority}）`
                              : `优先级 #${rule.priority}`
                          }
                        >
                          #{selectedNodeId ? idx + 1 : rule.priority}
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
                          <div className="rule-title-line">
                            <strong
                              style={{ fontSize: 13.5, fontWeight: 600 }}
                            >
                              {rule.name}
                            </strong>

                            {selectedNodeId ? (
                              isShared ? (
                                <span
                                  className="spec-tag rule-scope-tag"
                                  title={`与 ${rule.nodeIds.join("、")} 共享；点编辑可拆分本机独立副本`}
                                >
                                  共享 · {rule.nodeIds.length} 台
                                </span>
                              ) : (
                                <span className="spec-tag spec-tag-signal rule-scope-tag">
                                  仅本机
                                </span>
                              )
                            ) : (
                              <span
                                className={`spec-tag rule-scope-tag${
                                  scopeSummary.kind === "empty"
                                    ? " spec-tag-fault"
                                    : scopeSummary.kind === "single"
                                      ? " spec-tag-signal mono"
                                      : ""
                                }`}
                                title={
                                  rule.nodeIds.length > 0
                                    ? `生效服务器：${rule.nodeIds.join("、")}`
                                    : "当前未绑定任何服务器"
                                }
                              >
                                {scopeSummary.label}
                              </span>
                            )}

                            {skippedReason && (
                              <span
                                className="spec-tag spec-tag-fault rule-skip-tag"
                                title={`本机编译已跳过：${skippedReason}`}
                              >
                                <AlertTriangle size={11} /> 已跳过 ·{" "}
                                {skippedReason}
                              </span>
                            )}

                            {missingOutboundForNode && selectedNodeId && (
                              <button
                                type="button"
                                className="key key-sm"
                                style={{
                                  height: 21,
                                  padding: "0 7px",
                                  fontSize: 11.5,
                                }}
                                disabled={
                                  quickAttachingTag ===
                                  missingOutboundForNode.tag
                                }
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleQuickAttachOutboundToNode(
                                    missingOutboundForNode,
                                    selectedNodeId,
                                  );
                                }}
                              >
                                部署该出口
                              </button>
                            )}
                          </div>

                          <RuleConditionStrip
                            rule={rule}
                            memberMap={memberMap}
                          />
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
                            title={
                              isShared
                                ? "编辑或拆分为本机独立副本"
                                : "编辑"
                            }
                            aria-label={
                              isShared
                                ? `编辑或拆分 ${rule.name}`
                                : `编辑 ${rule.name}`
                            }
                          >
                            <Pencil size={12} />
                          </button>
                          <button
                            className="key key-icon"
                            style={{ width: 27, height: 27 }}
                            disabled={idx === 0}
                            onClick={() =>
                              void onMoveRule(rule.id, -1, visibleRuleIds)
                            }
                            title="上移"
                            aria-label={`上移 ${rule.name}`}
                          >
                            <ArrowUp size={13} />
                          </button>
                          <button
                            className="key key-icon"
                            style={{ width: 27, height: 27 }}
                            disabled={idx === visibleRules.length - 1}
                            onClick={() =>
                              void onMoveRule(rule.id, 1, visibleRuleIds)
                            }
                            title="下移"
                            aria-label={`下移 ${rule.name}`}
                          >
                            <ArrowDown size={13} />
                          </button>
                          <button
                            className={`key key-sm${rule.enabled ? " key-dark" : ""}`}
                            style={{ height: 27, padding: "0 8px" }}
                            title={
                              isShared
                                ? `多机共享规则（${rule.nodeIds.length} 台），切换会同步影响其他服务器`
                                : rule.enabled
                                  ? "停用规则"
                                  : "启用规则"
                            }
                            onClick={() => {
                              if (
                                isShared &&
                                !confirm(
                                  `「${rule.name}」当前由 ${rule.nodeIds.length} 台服务器共享，确定全部${rule.enabled ? "停用" : "启用"}吗？\n\n${
                                    rule.enabled
                                      ? `如果只想取消 ${selectedNodeId} 上的这条规则，可点右侧「移出本机」按钮。`
                                      : `如果只想在 ${selectedNodeId} 单独启用，可先点编辑拆分独立副本后再启用。`
                                  }`,
                                )
                              ) {
                                return;
                              }
                              void onToggleRule(rule);
                            }}
                          >
                            {rule.enabled ? "启用" : "停用"}
                          </button>

                          {selectedNodeId && isShared ? (
                            <button
                              className="key key-icon"
                              style={{ width: 27, height: 27 }}
                              onClick={() =>
                                void onDetachRuleFromNode(rule, selectedNodeId)
                              }
                              title={`仅从 ${selectedNodeId} 移出（不影响其他服务器）`}
                              aria-label={`从 ${selectedNodeId} 移出 ${rule.name}`}
                            >
                              <Unlink size={12} />
                            </button>
                          ) : (
                            <button
                              className="key key-icon key-danger"
                              style={{ width: 27, height: 27 }}
                              onClick={() => {
                                if (
                                  rule.nodeIds.length > 1 &&
                                  !confirm(
                                    `「${rule.name}」当前由 ${rule.nodeIds.length} 台服务器共享，确定彻底删除整条规则吗？`,
                                  )
                                ) {
                                  return;
                                }
                                void onDeleteRule(rule.id);
                              }}
                              title="删除规则"
                              aria-label={`删除 ${rule.name}`}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}

              {(() => {
                const isFallbackDropTarget =
                  dragOverFallback && Boolean(draggingOutbound);
                const activeTag = selectedNodeId
                  ? selectedDefaultOutbound
                  : globalDefaultSummary.kind === "uniform"
                    ? globalDefaultSummary.tag
                    : "";
                const activeName = activeTag
                  ? outboundNameByTag.get(activeTag)
                  : "";
                const fallbackSlotTone = isFallbackDropTarget
                  ? "slot-hover"
                  : activeTag === "block"
                    ? "slot-fault"
                    : !activeTag || activeTag === "direct"
                      ? "slot-neutral"
                      : "slot-signal";
                const deployedCustom = selectedNodeId
                  ? customOutbounds.filter((o) =>
                      o.nodeIds.includes(selectedNodeId),
                    )
                  : customOutbounds;
                const undeployedCustom = selectedNodeId
                  ? customOutbounds.filter(
                      (o) => !o.nodeIds.includes(selectedNodeId),
                    )
                  : [];
                const canChangeDefault =
                  Boolean(selectedNodeId) || batchDefaultNodeIds.length > 0;
                const showMissingTagOption = Boolean(
                  activeTag &&
                    activeTag !== "direct" &&
                    activeTag !== "block" &&
                    !customOutboundByTag.has(activeTag),
                );

                return (
                  <div
                    className={`fallback-bar${draggingOutbound && canChangeDefault ? " drop-ready" : ""}${isFallbackDropTarget ? " drop-active" : ""}`}
                    onDragEnter={(e) => {
                      if (!draggingOutbound || !canChangeDefault) return;
                      e.preventDefault();
                      setDragOverFallback(true);
                    }}
                    onDragOver={(e) => {
                      if (!draggingOutbound || !canChangeDefault) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "copy";
                      setDragOverFallback(true);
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
                      setDragOverFallback(false);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (draggingOutbound && canChangeDefault) {
                        void handleChangeDefaultOutbound(draggingOutbound.tag);
                      }
                      endDrag();
                    }}
                  >
                    <div className="fallback-bar-left">
                      <span className="spec-tag mono">默认</span>
                      <span>其余流量走</span>
                      {!selectedNodeId &&
                        (globalDefaultSummary.kind === "mixed" ||
                          globalDefaultSummary.kind === "unknown") && (
                          <span
                            className="spec-tag spec-tag-signal"
                            title={
                              globalDefaultSummary.counts.length > 0
                                ? globalDefaultSummary.counts
                                    .map((c) => `${c.tag}: ${c.count} 台`)
                                    .join("，")
                                : globalDefaultSummary.label
                            }
                          >
                            {globalDefaultSummary.label}
                          </span>
                        )}
                      {!selectedNodeId &&
                        globalDefaultSummary.kind === "uniform" &&
                        batchDefaultNodeIds.length > 1 && (
                          <span className="spec-tag rule-scope-tag">
                            {edgeOnlyIds.length > 0 &&
                            edgeOnlyIds.length < tabNodeIds.length
                              ? `全部 ${batchDefaultNodeIds.length} 台线路机`
                              : `全部 ${batchDefaultNodeIds.length} 台`}
                          </span>
                        )}
                      {selectedNodeId && !selectedRoutingView && (
                        <span className="spec-tag spec-tag-signal">
                          路由状态未就绪
                        </span>
                      )}
                      {selectedDefaultOutboundUnsupported && (
                        <span
                          className="spec-tag spec-tag-fault rule-skip-tag"
                          title="该节点 Agent 尚未支持自定义默认出口，请升级 Agent 后再同步"
                        >
                          <AlertTriangle size={11} /> 需升级 Agent 才能同步
                        </span>
                      )}
                      {selectedDefaultOutboundSkipped &&
                        selectedRoutingView?.defaultOutboundSkipReason && (
                          <span
                            className="spec-tag spec-tag-fault rule-skip-tag"
                            title={`本机编译已跳过：${selectedRoutingView.defaultOutboundSkipReason}，${selectedRoutingView.syncState === "applied" ? "当前回退 direct" : "同步后回退 direct"}`}
                          >
                            <AlertTriangle size={11} /> 已跳过（
                            {selectedRoutingView.syncState === "applied"
                              ? "当前回退 direct"
                              : "同步后回退 direct"}
                            ） · {selectedRoutingView.defaultOutboundSkipReason}
                          </span>
                        )}
                      {missingDefaultOutboundForNode && selectedNodeId && (
                        <button
                          type="button"
                          className="key key-sm"
                          style={{
                            height: 22,
                            padding: "0 8px",
                            fontSize: 11.5,
                          }}
                          disabled={savingDefaultOutbound}
                          onClick={() =>
                            void handleChangeDefaultOutbound(
                              missingDefaultOutboundForNode.tag,
                            )
                          }
                        >
                          部署该出口
                        </button>
                      )}
                    </div>

                    <div className="fallback-bar-controls">
                      <div
                        className={`rule-outbound-slot fallback-slot-select ${fallbackSlotTone}${savingDefaultOutbound ? " is-busy" : ""}`}
                        title={
                          selectedNodeId
                            ? `点击切换 ${selectedNodeId} 的默认出口，或拖入左侧出口`
                            : "点击统一修改默认出口，或拖入左侧出口"
                        }
                      >
                        {isFallbackDropTarget && draggingOutbound ? (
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
                        ) : activeTag ? (
                          <>
                            <span
                              className="mono"
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 5,
                              }}
                            >
                              {activeTag === "block" ? (
                                <Ban size={12} />
                              ) : (
                                "→"
                              )}{" "}
                              {activeTag}
                            </span>
                            {activeName && (
                              <span className="slot-sub">{activeName}</span>
                            )}
                          </>
                        ) : (
                          <span>统一修改</span>
                        )}
                        <ChevronDown
                          size={13}
                          className="fallback-select-chevron"
                          aria-hidden="true"
                        />
                        <select
                          className="fallback-native-select"
                          aria-label={
                            selectedNodeId
                              ? `${selectedNodeId} 默认出口`
                              : "统一修改默认出口"
                          }
                          disabled={!canChangeDefault || savingDefaultOutbound}
                          value={activeTag}
                          onChange={(e) => {
                            const next = e.target.value;
                            if (next) {
                              void handleChangeDefaultOutbound(next);
                            }
                          }}
                        >
                          {!activeTag && (
                            <option value="" disabled>
                              选择统一默认出口…
                            </option>
                          )}
                          {showMissingTagOption && (
                            <option value={activeTag}>
                              → {activeTag}（未找到出口）
                            </option>
                          )}
                          <optgroup label="内置">
                            <option value="direct">→ direct · 直连</option>
                            <option value="block">⊘ block · 阻断</option>
                          </optgroup>
                          {deployedCustom.length > 0 && (
                            <optgroup
                              label={
                                selectedNodeId ? "本机已部署出口" : "出口"
                              }
                            >
                              {deployedCustom.map((ob) => (
                                <option key={ob.id} value={ob.tag}>
                                  → {ob.tag} · {ob.name}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          {undeployedCustom.length > 0 && (
                            <optgroup label="未部署出口（选中将自动部署到本机）">
                              {undeployedCustom.map((ob) => (
                                <option key={ob.id} value={ob.tag}>
                                  → {ob.tag} · {ob.name}
                                </option>
                              ))}
                            </optgroup>
                          )}
                        </select>
                      </div>

                      {selectedNodeId &&
                        selectedDefaultOutbound &&
                        selectedDefaultOutbound !== "direct" && (
                        <button
                          type="button"
                          className="key key-sm"
                          style={{ height: 28, padding: "0 8px", fontSize: 12 }}
                          disabled={savingDefaultOutbound}
                          onClick={() =>
                            void handleChangeDefaultOutbound("direct")
                          }
                          title="将默认兜底出口恢复为直连 (direct)"
                        >
                          <RotateCcw size={12} /> 恢复直连
                        </button>
                      )}
                    </div>
                  </div>
                );
              })()}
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
            ? `${activeOutbound.protocol.toUpperCase()} · ${formatHostPort(activeOutbound.address, activeOutbound.port)}`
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
              <NavStrip
                activeKey={outboundModalTab}
                style={{ width: "fit-content" }}
              >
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
                      部署到线路机 ({selectedNodeIds.length}/{tabNodes.length})
                    </label>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="key key-sm"
                        onClick={() => setSelectedNodeIds([...edgeOnlyIds])}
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
                    {tabNodes.map((node) => {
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
                            {node.role === "exit"
                              ? "落地机"
                              : node.region || "线路机"}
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
                      <Server size={14} /> 已部署 (
                      {activeOutbound.nodeIds.length})
                    </div>
                    <button
                      type="button"
                      className="key key-sm key-dark"
                      disabled={probing || activeOutbound.nodeIds.length === 0}
                      onClick={() => void handleTriggerProbe()}
                    >
                      <Activity size={13} />{" "}
                      {probing ? "测速中..." : "一键测速"}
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
                {imported.protocol} ·{" "}
                {imported.address.includes(":")
                  ? `[${imported.address}]`
                  : imported.address}
                :{imported.port}
              </div>
              <div>标签 · {imported.tag}</div>
            </>
          ) : link ? (
            "链接无效或参数暂不支持，请检查节点分享链接。"
          ) : (
            "支持 Shadowsocks、VLESS、Trojan、SOCKS5 和 HTTP。"
          )}
        </div>

        <div className="field">
          <label>部署到线路机</label>
          <div className="deploy-node-grid">
            {tabNodes.map((node) => {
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
        onClose={() => {
          if (saving) return;
          setRuleModalOpen(false);
          setSplitForNodeId(null);
        }}
        wide
        title={
          editingRuleId
            ? splitForNodeId
              ? `拆分规则 · 仅对 ${splitForNodeId} 生效`
              : "修改规则"
            : selectedNodeId
              ? `为 ${selectedNodeId} 添加规则`
              : "添加规则"
        }
        footer={
          <>
            {editingRuleId && !splitForNodeId && (
              <button
                className="key key-sm key-danger"
                style={{ marginRight: "auto" }}
                disabled={saving}
                onClick={async () => {
                  if (
                    editingRule &&
                    editingRule.nodeIds.length > 1 &&
                    !confirm(
                      `「${editingRule.name}」当前由 ${editingRule.nodeIds.length} 台服务器共享，确定彻底删除整条规则吗？`,
                    )
                  ) {
                    return;
                  }
                  const ok = await onDeleteRule(editingRuleId);
                  if (ok) {
                    setRuleModalOpen(false);
                    setSplitForNodeId(null);
                  }
                }}
              >
                <Trash2 size={13} />{" "}
                {editingRule && editingRule.nodeIds.length > 1
                  ? "删除整条规则"
                  : "删除"}
              </button>
            )}
            <button
              className="key key-sm"
              disabled={saving}
              onClick={() => {
                setRuleModalOpen(false);
                setSplitForNodeId(null);
              }}
            >
              取消
            </button>
            <button
              className="key key-sm key-signal"
              disabled={saving}
              onClick={() => void handleSubmitRule()}
            >
              {splitForNodeId
                ? "拆分并保存"
                : editingRuleId
                  ? "保存"
                  : "添加"}
            </button>
          </>
        }
      >
        {canSplitEditingRule && selectedNodeId && editingRule && (
          <div
            className={`routing-scope-banner${splitForNodeId ? " is-splitting" : ""}`}
          >
            <div className="routing-scope-banner-text">
              {splitForNodeId ? (
                <>
                  <strong>已启用拆分副本模式</strong>
                  <span>
                    保存后会把 <code className="mono">{selectedNodeId}</code>{" "}
                    从原共享规则移出，并在原优先级位置新建仅对本机生效的独立规则，其余{" "}
                    {editingRule.nodeIds.length - 1} 台服务器不受影响。
                  </span>
                </>
              ) : (
                <>
                  <strong>
                    多机共享规则（{editingRule.nodeIds.length} 台）
                  </strong>
                  <span>
                    当前共享给{" "}
                    <code className="mono">
                      {editingRule.nodeIds.join("、")}
                    </code>
                    ，直接保存会同步影响全部已勾选服务器。
                  </span>
                </>
              )}
            </div>
            <button
              type="button"
              className={`key key-sm${splitForNodeId ? "" : " key-dark"}`}
              style={{ flexShrink: 0 }}
              onClick={() =>
                setSplitForNodeId((prev) => (prev ? null : selectedNodeId))
              }
            >
              <Copy size={12} />{" "}
              {splitForNodeId
                ? "改回编辑原共享规则"
                : `仅对 ${selectedNodeId} 生效（拆分副本）`}
            </button>
          </div>
        )}

        {!editingRuleId && (
          <div className="field">
            <label>预设</label>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {RULE_PRESETS.map((p) => (
                <button
                  type="button"
                  key={p.id}
                  className="key key-sm"
                  title={p.description}
                  onClick={() => {
                    setRuleName(p.name);
                    setRuleOutboundTag(
                      resolvePresetOutboundTag(p, {
                        currentOutboundTag: ruleOutboundTag,
                        customOutbounds,
                        selectedNodeId,
                      }),
                    );
                    setRuleDomains(formatDomainInput(p.domains));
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
              {outbounds.map((o) => {
                const missingOnScopedNode = Boolean(
                  selectedNodeId &&
                    o.source !== "builtin" &&
                    !o.nodeIds.includes(selectedNodeId),
                );
                return (
                  <option key={o.id} value={o.tag}>
                    {o.name} ({o.tag})
                    {missingOnScopedNode ? " · 未部署到本机" : ""}
                  </option>
                );
              })}
            </select>
          </div>
        </div>

        {missingOutboundNodes.length > 0 && (
          <label className="routing-auto-attach-box">
            <input
              type="checkbox"
              checked={autoAttachOutbound}
              onChange={(e) => setAutoAttachOutbound(e.target.checked)}
            />
            <span>
              出口 <code className="mono">{ruleOutboundTag}</code> 尚未部署到{" "}
              <code className="mono">{missingOutboundNodes.join("、")}</code>
              ，保存时自动部署（不勾选则这些机器将跳过本规则）
            </span>
          </label>
        )}

        <div className="field">
          <label>
            域名（逗号或换行分隔）
            {parseTokens(ruleDomains).length > 0 && (
              <span
                className="mono"
                style={{
                  marginLeft: 6,
                  fontWeight: 500,
                  color: "var(--ink-2)",
                }}
              >
                · {parseTokens(ruleDomains).length} 项
              </span>
            )}
          </label>
          <textarea
            className="hw-input mono"
            rows={4}
            spellCheck={false}
            placeholder="geosite:category-ai-!cn, domain:claude.ai"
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
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <label>
              生效服务器 ({effectiveModalNodeIds.length}/{tabNodes.length})
            </label>
            {!splitForNodeId && (
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="key key-sm"
                  onClick={() => setRuleNodeIds([...tabNodeIds])}
                >
                  {tabNodeIds.length > edgeOnlyIds.length ? "全部服务器" : "全选"}
                </button>
                {tabNodeIds.length > edgeOnlyIds.length && (
                  <button
                    type="button"
                    className="key key-sm"
                    onClick={() => setRuleNodeIds([...edgeOnlyIds])}
                  >
                    仅线路机
                  </button>
                )}
                <button
                  type="button"
                  className="key key-sm"
                  onClick={() => setRuleNodeIds([])}
                >
                  清空
                </button>
              </div>
            )}
          </div>

          {splitForNodeId ? (
            <div className="hw-info-box" style={{ padding: "8px 11px" }}>
              拆分副本仅绑定至 <strong className="mono">{splitForNodeId}</strong>
              ；如需同时勾选多台服务器，可点上方「改回编辑原共享规则」。
            </div>
          ) : (
            <div className="deploy-node-grid">
              {tabNodes.map((node) => {
                const checked = ruleNodeIds.includes(node.id);
                return (
                  <button
                    type="button"
                    key={node.id}
                    className={`deploy-node-chip${checked ? " checked" : ""}`}
                    onClick={() =>
                      setRuleNodeIds((prev) =>
                        prev.includes(node.id)
                          ? prev.filter((x) => x !== node.id)
                          : [...prev, node.id],
                      )
                    }
                  >
                    <div
                      style={{ display: "flex", alignItems: "center", gap: 6 }}
                    >
                      <span
                        className={`led led-${node.status === "online" ? "on" : "fault"}`}
                      />
                      <strong className="mono" style={{ fontSize: 13 }}>
                        {node.id}
                      </strong>
                    </div>
                    <span style={{ fontSize: 12, color: "var(--ink-2)" }}>
                      {node.role === "exit"
                        ? "落地机"
                        : node.region || "线路机"}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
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
