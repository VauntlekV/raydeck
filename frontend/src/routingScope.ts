export type ScopedRuleLike = {
  id: string;
  priority: number;
  nodeIds: string[];
};

export type RuleScopeSummary = {
  kind: "empty" | "all-nodes" | "all-edges" | "single" | "subset";
  label: string;
  count: number;
};

export function sortRulesByPriority<T extends { id: string; priority: number }>(
  rules: readonly T[],
): T[] {
  return [...rules].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}

export function filterRulesForScope<T extends ScopedRuleLike>(
  rules: readonly T[],
  scopeNodeId: string | null,
  allNodeIds?: readonly string[],
): T[] {
  const sorted = sortRulesByPriority(rules);
  if (scopeNodeId === null) {
    if (!allNodeIds || allNodeIds.length === 0) return sorted;
    return sorted.filter((rule) =>
      allNodeIds.every((id) => rule.nodeIds.includes(id)),
    );
  }
  return sorted.filter((rule) => rule.nodeIds.includes(scopeNodeId));
}

export function isSharedRuleOnNode(
  rule: Pick<ScopedRuleLike, "nodeIds">,
  nodeId: string | null,
): boolean {
  if (!nodeId) return false;
  return rule.nodeIds.includes(nodeId) && rule.nodeIds.length > 1;
}

export function removeNodeFromRuleIds(
  nodeIds: readonly string[],
  targetNodeId: string,
): string[] {
  return nodeIds.filter((id) => id !== targetNodeId);
}

/**
 * Reorder a rule by one visible slot (up = -1, down = +1) inside either the
 * global view or a single-node tab without disturbing unrelated nodes' order:
 * when the two swapped rules differ in scope breadth (e.g. a node-only rule
 * moving past a shared rule), move the narrower rule adjacent to the broader
 * rule so hidden rules on other nodes keep their relative order against the
 * broader rule.
 */
export function buildReorderedRuleIds(
  allRules: readonly ScopedRuleLike[],
  visibleRuleIds: readonly string[],
  ruleId: string,
  dir: -1 | 1,
): string[] | null {
  const allSorted = sortRulesByPriority(allRules);
  const allSortedIds = allSorted.map((r) => r.id);
  const idx = visibleRuleIds.indexOf(ruleId);
  const swapIdx = idx + dir;
  if (idx < 0 || swapIdx < 0 || swapIdx >= visibleRuleIds.length) {
    return null;
  }
  const earlierId = visibleRuleIds[Math.min(idx, swapIdx)];
  const laterId = visibleRuleIds[Math.max(idx, swapIdx)];
  const earlierPos = allSortedIds.indexOf(earlierId);
  const laterPos = allSortedIds.indexOf(laterId);
  if (earlierPos < 0 || laterPos < 0 || earlierPos >= laterPos) {
    return null;
  }

  const ruleMap = new Map(allSorted.map((r) => [r.id, r]));
  const earlierScope = ruleMap.get(earlierId)?.nodeIds.length ?? 0;
  const laterScope = ruleMap.get(laterId)?.nodeIds.length ?? 0;

  if (earlierScope > laterScope) {
    // Move the narrower later rule immediately before the broader earlier rule.
    const next = [...allSortedIds];
    next.splice(laterPos, 1);
    next.splice(earlierPos, 0, laterId);
    return next;
  }
  if (laterScope > earlierScope) {
    // Move the narrower earlier rule immediately after the broader later rule.
    const next = [...allSortedIds];
    next.splice(earlierPos, 1);
    next.splice(laterPos, 0, earlierId);
    return next;
  }

  const next = [...allSortedIds];
  [next[earlierPos], next[laterPos]] = [next[laterPos], next[earlierPos]];
  return next;
}

/**
 * Place a newly split node-local copy immediately next to its original shared
 * rule so that the node's effective priority order stays intact.
 */
export function buildSplitRuleOrder(
  allRules: readonly ScopedRuleLike[],
  sourceRuleId: string,
  newRuleId: string,
): string[] {
  const ordered = sortRulesByPriority(allRules)
    .map((r) => r.id)
    .filter((id) => id !== newRuleId);
  const idx = ordered.indexOf(sourceRuleId);
  if (idx < 0) {
    return [...ordered, newRuleId];
  }
  const next = [...ordered];
  next.splice(idx + 1, 0, newRuleId);
  return next;
}

export function summarizeRuleNodes(
  ruleNodeIds: readonly string[],
  edgeNodeIds: readonly string[],
  allNodeIds?: readonly string[],
): RuleScopeSummary {
  const unique = Array.from(new Set(ruleNodeIds.filter(Boolean)));
  if (unique.length === 0) {
    return { kind: "empty", label: "未绑定节点", count: 0 };
  }
  if (
    allNodeIds &&
    allNodeIds.length > 0 &&
    allNodeIds.every((id) => unique.includes(id))
  ) {
    return {
      kind: "all-nodes",
      label: allNodeIds.length === 1 ? allNodeIds[0] : "全部服务器",
      count: unique.length,
    };
  }
  if (unique.length === 1) {
    return { kind: "single", label: unique[0], count: 1 };
  }
  if (
    edgeNodeIds.length > 0 &&
    edgeNodeIds.every((id) => unique.includes(id)) &&
    unique.length === edgeNodeIds.length
  ) {
    return { kind: "all-edges", label: "全部线路机", count: unique.length };
  }
  if (unique.length === 2) {
    return {
      kind: "subset",
      label: `${unique[0]}、${unique[1]}`,
      count: 2,
    };
  }
  return {
    kind: "subset",
    label: `${unique[0]} 等 ${unique.length} 台`,
    count: unique.length,
  };
}

export type DefaultOutboundViewLike = {
  defaultOutbound?: string;
  defaultOutboundActive?: boolean;
  defaultOutboundSkipReason?: string;
  defaultOutboundCapable?: boolean;
  syncState?: string;
};

export type DefaultOutboundSummary = {
  kind: "empty" | "uniform" | "mixed" | "unknown";
  tag: string;
  allActive: boolean;
  skippedCount: number;
  unsupportedCount: number;
  unknownCount: number;
  counts: Array<{ tag: string; count: number }>;
  label: string;
};

export function summarizeDefaultOutbounds(
  nodeIds: readonly string[],
  routingByNode: ReadonlyMap<string, DefaultOutboundViewLike>,
): DefaultOutboundSummary {
  const unique = Array.from(new Set(nodeIds.filter(Boolean)));
  if (unique.length === 0) {
    return {
      kind: "empty",
      tag: "direct",
      allActive: true,
      skippedCount: 0,
      unsupportedCount: 0,
      unknownCount: 0,
      counts: [],
      label: "direct",
    };
  }
  const map = new Map<string, number>();
  let skippedCount = 0;
  let unsupportedCount = 0;
  let unknownCount = 0;
  for (const id of unique) {
    const view = routingByNode.get(id);
    if (!view) {
      unknownCount += 1;
      continue;
    }
    const configured = view.defaultOutbound || "direct";
    const skipped = view.defaultOutboundActive === false;
    const unsupported =
      !skipped &&
      configured !== "direct" &&
      view.defaultOutboundCapable === false;
    if (skipped) {
      skippedCount += 1;
    } else if (unsupported) {
      unsupportedCount += 1;
    }
    const effective = skipped || unsupported ? "direct" : configured;
    map.set(effective, (map.get(effective) ?? 0) + 1);
  }
  if (unknownCount === unique.length) {
    return {
      kind: "unknown",
      tag: "",
      allActive: false,
      skippedCount: 0,
      unsupportedCount: 0,
      unknownCount,
      counts: [],
      label: "路由状态未就绪",
    };
  }
  const counts = Array.from(map.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (a.tag === "direct") return 1;
      if (b.tag === "direct") return -1;
      return a.tag.localeCompare(b.tag);
    });
  if (
    unknownCount === 0 &&
    skippedCount === 0 &&
    unsupportedCount === 0 &&
    counts.length === 1
  ) {
    return {
      kind: "uniform",
      tag: counts[0].tag,
      allActive: true,
      skippedCount: 0,
      unsupportedCount: 0,
      unknownCount: 0,
      counts,
      label: counts[0].tag,
    };
  }
  const parts: string[] = [];
  if (
    counts.length === 1 &&
    skippedCount === unique.length &&
    unsupportedCount === 0 &&
    unknownCount === 0
  ) {
    parts.push(`${skippedCount} 台未部署（同步后回退 direct）`);
  } else {
    const preview = counts
      .slice(0, 2)
      .map((item) => `${item.count} 台走 ${item.tag}`)
      .join(" · ");
    const extra = counts.length > 2 ? ` 等 ${counts.length} 种` : "";
    if (preview) parts.push(`${preview}${extra}`);
    if (skippedCount > 0) {
      parts.push(`${skippedCount} 台未部署已跳过`);
    }
    if (unsupportedCount > 0) {
      parts.push(`${unsupportedCount} 台需升级 Agent`);
    }
  }
  if (unknownCount > 0) {
    parts.push(`${unknownCount} 台状态未知`);
  }
  return {
    kind: "mixed",
    tag: "",
    allActive: false,
    skippedCount,
    unsupportedCount,
    unknownCount,
    counts,
    label: parts.join(" · "),
  };
}
