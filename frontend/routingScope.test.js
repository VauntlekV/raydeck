import assert from "node:assert/strict";
import test from "node:test";
import {
  buildReorderedRuleIds,
  buildSplitRuleOrder,
  filterRulesForScope,
  isSharedRuleOnNode,
  removeNodeFromRuleIds,
  summarizeDefaultOutbounds,
  summarizeRuleNodes,
} from "./src/routingScope.ts";

const sampleRules = [
  { id: "r2", priority: 2, nodeIds: ["hk-1"] },
  { id: "r1", priority: 1, nodeIds: ["hk-1", "jp-1"] },
  { id: "r3", priority: 3, nodeIds: ["jp-1"] },
  { id: "r4", priority: 4, nodeIds: ["hk-1", "jp-1", "sg-1"] },
];

test("filterRulesForScope returns global shared-by-all or single-node rules (including node literally named 'all')", () => {
  const allNodes = ["hk-1", "jp-1", "sg-1"];
  assert.deepEqual(
    filterRulesForScope(sampleRules, null, allNodes).map((r) => r.id),
    ["r4"],
  );
  assert.deepEqual(
    filterRulesForScope(sampleRules, null, ["hk-1", "jp-1"]).map((r) => r.id),
    ["r1", "r4"],
  );
  assert.deepEqual(
    filterRulesForScope(sampleRules, null, ["hk-1", "jp-1", "sg-1", "us-1"]),
    [],
  );
  assert.deepEqual(
    filterRulesForScope(sampleRules, null, []).map((r) => r.id),
    ["r1", "r2", "r3", "r4"],
  );
  assert.deepEqual(
    filterRulesForScope(sampleRules, "hk-1", allNodes).map((r) => r.id),
    ["r1", "r2", "r4"],
  );
  assert.deepEqual(
    filterRulesForScope(sampleRules, "jp-1", allNodes).map((r) => r.id),
    ["r1", "r3", "r4"],
  );
  assert.deepEqual(filterRulesForScope(sampleRules, "us-1", allNodes), []);
  // Real node named "all" must not be confused with global scope (null)
  const rulesWithAllNode = [
    { id: "only-all", priority: 1, nodeIds: ["all"] },
    { id: "only-hk", priority: 2, nodeIds: ["hk-1"] },
  ];
  assert.deepEqual(
    filterRulesForScope(rulesWithAllNode, "all", ["all", "hk-1"]).map((r) => r.id),
    ["only-all"],
  );
});

test("isSharedRuleOnNode detects shared vs node-only rules", () => {
  assert.equal(isSharedRuleOnNode({ nodeIds: ["hk-1", "jp-1"] }, "hk-1"), true);
  assert.equal(isSharedRuleOnNode({ nodeIds: ["hk-1"] }, "hk-1"), false);
  assert.equal(isSharedRuleOnNode({ nodeIds: ["hk-1", "jp-1"] }, "us-1"), false);
  assert.equal(isSharedRuleOnNode({ nodeIds: ["hk-1", "jp-1"] }, null), false);
  assert.equal(isSharedRuleOnNode({ nodeIds: ["all", "hk-1"] }, "all"), true);
});

test("buildReorderedRuleIds moves narrower rules without disturbing other nodes", () => {
  const visibleJp = ["r1", "r3", "r4"];
  // Moving jp-only r3 up past shared r1 places r3 before r1, keeping hk-1's [r1, r2, r4] intact.
  const afterJpUp = buildReorderedRuleIds(sampleRules, visibleJp, "r3", -1);
  assert.deepEqual(afterJpUp, ["r3", "r1", "r2", "r4"]);
  assert.deepEqual(
    afterJpUp.filter((id) =>
      sampleRules.find((r) => r.id === id)?.nodeIds.includes("hk-1"),
    ),
    ["r1", "r2", "r4"],
  );
  assert.deepEqual(
    afterJpUp.filter((id) =>
      sampleRules.find((r) => r.id === id)?.nodeIds.includes("jp-1"),
    ),
    ["r3", "r1", "r4"],
  );

  // Moving shared r4 up past hk-only r2 moves r2 after r4, keeping jp-1's [r1, r3, r4] intact.
  const visibleHk = ["r1", "r2", "r4"];
  const afterHkUp = buildReorderedRuleIds(sampleRules, visibleHk, "r4", -1);
  assert.deepEqual(afterHkUp, ["r1", "r3", "r4", "r2"]);
  assert.deepEqual(
    afterHkUp.filter((id) =>
      sampleRules.find((r) => r.id === id)?.nodeIds.includes("jp-1"),
    ),
    ["r1", "r3", "r4"],
  );
  assert.deepEqual(
    afterHkUp.filter((id) =>
      sampleRules.find((r) => r.id === id)?.nodeIds.includes("hk-1"),
    ),
    ["r1", "r4", "r2"],
  );

  // Equal-scope rules still swap cleanly (including global view).
  assert.deepEqual(
    buildReorderedRuleIds(sampleRules, ["r1", "r2", "r3", "r4"], "r2", 1),
    ["r1", "r3", "r2", "r4"],
  );

  // Boundary no-ops return null.
  assert.equal(buildReorderedRuleIds(sampleRules, visibleHk, "r1", -1), null);
  assert.equal(buildReorderedRuleIds(sampleRules, visibleHk, "r4", 1), null);
});

test("buildSplitRuleOrder inserts the split copy immediately after source rule", () => {
  assert.deepEqual(buildSplitRuleOrder(sampleRules, "r1", "r1-copy"), [
    "r1",
    "r1-copy",
    "r2",
    "r3",
    "r4",
  ]);
  assert.deepEqual(buildSplitRuleOrder(sampleRules, "r4", "r4-copy"), [
    "r1",
    "r2",
    "r3",
    "r4",
    "r4-copy",
  ]);
  assert.deepEqual(buildSplitRuleOrder(sampleRules, "missing", "new-id"), [
    "r1",
    "r2",
    "r3",
    "r4",
    "new-id",
  ]);
});

test("removeNodeFromRuleIds strips only the target node", () => {
  assert.deepEqual(removeNodeFromRuleIds(["hk-1", "jp-1", "sg-1"], "jp-1"), [
    "hk-1",
    "sg-1",
  ]);
});

test("summarizeRuleNodes formats empty, single, all-edges, and subset scopes", () => {
  const edges = ["hk-1", "jp-1", "sg-1"];
  assert.deepEqual(summarizeRuleNodes([], edges), {
    kind: "empty",
    label: "未绑定节点",
    count: 0,
  });
  assert.deepEqual(summarizeRuleNodes(["hk-1"], edges), {
    kind: "single",
    label: "hk-1",
    count: 1,
  });
  assert.deepEqual(summarizeRuleNodes(["hk-1", "jp-1", "sg-1"], edges), {
    kind: "all-edges",
    label: "全部线路机",
    count: 3,
  });
  assert.deepEqual(summarizeRuleNodes(["hk-1", "jp-1"], edges), {
    kind: "subset",
    label: "hk-1、jp-1",
    count: 2,
  });
  assert.deepEqual(summarizeRuleNodes(["hk-1", "jp-1", "exit-1"], edges), {
    kind: "subset",
    label: "hk-1 等 3 台",
    count: 3,
  });
  assert.deepEqual(
    summarizeRuleNodes(
      ["hk-1", "jp-1", "exit-1"],
      ["hk-1", "jp-1"],
      ["hk-1", "jp-1", "exit-1"],
    ),
    {
      kind: "all-nodes",
      label: "全部服务器",
      count: 3,
    },
  );
});

test("summarizeDefaultOutbounds handles empty, uniform, skipped, unsupported, unknown, and mixed defaults", () => {
  const map = new Map([
    ["hk-1", { defaultOutbound: "jp-exit", defaultOutboundActive: true, defaultOutboundCapable: true }],
    ["jp-1", { defaultOutbound: "direct", defaultOutboundActive: true, defaultOutboundCapable: true }],
    ["sg-1", { defaultOutbound: "direct", defaultOutboundActive: true, defaultOutboundCapable: true }],
    ["us-1", { defaultOutbound: "block", defaultOutboundActive: true, defaultOutboundCapable: true }],
    ["skip-1", { defaultOutbound: "jp-exit", defaultOutboundActive: false, defaultOutboundSkipReason: "本机未分配该出口", defaultOutboundCapable: true }],
    ["old-1", { defaultOutbound: "jp-exit", defaultOutboundActive: true, defaultOutboundCapable: false }],
  ]);

  assert.deepEqual(summarizeDefaultOutbounds([], map), {
    kind: "empty",
    tag: "direct",
    allActive: true,
    skippedCount: 0,
    unsupportedCount: 0,
    unknownCount: 0,
    counts: [],
    label: "direct",
  });

  assert.deepEqual(summarizeDefaultOutbounds(["jp-1", "sg-1"], map), {
    kind: "uniform",
    tag: "direct",
    allActive: true,
    skippedCount: 0,
    unsupportedCount: 0,
    unknownCount: 0,
    counts: [{ tag: "direct", count: 2 }],
    label: "direct",
  });

  // Unattached default outbound must not be treated as uniform active "jp-exit"
  assert.deepEqual(summarizeDefaultOutbounds(["hk-1", "skip-1"], map), {
    kind: "mixed",
    tag: "",
    allActive: false,
    skippedCount: 1,
    unsupportedCount: 0,
    unknownCount: 0,
    counts: [
      { tag: "jp-exit", count: 1 },
      { tag: "direct", count: 1 },
    ],
    label: "1 台走 jp-exit · 1 台走 direct · 1 台未部署已跳过",
  });

  // Old agent without defaultOutboundCapable must not be treated as uniform active
  assert.deepEqual(summarizeDefaultOutbounds(["hk-1", "old-1"], map), {
    kind: "mixed",
    tag: "",
    allActive: false,
    skippedCount: 0,
    unsupportedCount: 1,
    unknownCount: 0,
    counts: [
      { tag: "jp-exit", count: 1 },
      { tag: "direct", count: 1 },
    ],
    label: "1 台走 jp-exit · 1 台走 direct · 1 台需升级 Agent",
  });

  // Missing routing view must not be misreported as confirmed direct
  assert.deepEqual(summarizeDefaultOutbounds(["missing-1"], map), {
    kind: "unknown",
    tag: "",
    allActive: false,
    skippedCount: 0,
    unsupportedCount: 0,
    unknownCount: 1,
    counts: [],
    label: "路由状态未就绪",
  });

  assert.deepEqual(summarizeDefaultOutbounds(["hk-1", "jp-1", "sg-1"], map), {
    kind: "mixed",
    tag: "",
    allActive: false,
    skippedCount: 0,
    unsupportedCount: 0,
    unknownCount: 0,
    counts: [
      { tag: "direct", count: 2 },
      { tag: "jp-exit", count: 1 },
    ],
    label: "2 台走 direct · 1 台走 jp-exit",
  });

  assert.deepEqual(
    summarizeDefaultOutbounds(["hk-1", "jp-1", "sg-1", "us-1"], map),
    {
      kind: "mixed",
      tag: "",
      allActive: false,
      skippedCount: 0,
      unsupportedCount: 0,
      unknownCount: 0,
      counts: [
        { tag: "direct", count: 2 },
        { tag: "block", count: 1 },
        { tag: "jp-exit", count: 1 },
      ],
      label: "2 台走 direct · 1 台走 block 等 3 种",
    },
  );
});
