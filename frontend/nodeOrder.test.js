import assert from "node:assert/strict";
import test from "node:test";
import {
  moveNodeIdByOffset,
  renameOrderId,
  reorderNodeIds,
  sortNodesByOrder,
} from "./src/nodeOrder.ts";

test("sortNodesByOrder applies saved order and appends unseen nodes stably", () => {
  const nodes = [
    { id: "hk-1" },
    { id: "jp-1" },
    { id: "us-1" },
    { id: "sg-1" },
  ];
  const sorted = sortNodesByOrder(nodes, ["us-1", "missing-node", "hk-1"]);
  assert.deepEqual(
    sorted.map((n) => n.id),
    ["us-1", "hk-1", "jp-1", "sg-1"],
  );
  assert.deepEqual(
    sortNodesByOrder(nodes, []).map((n) => n.id),
    ["hk-1", "jp-1", "us-1", "sg-1"],
  );
});

test("reorderNodeIds moves dragged node to target index and rejects no-ops", () => {
  assert.deepEqual(reorderNodeIds(["a", "b", "c"], "c", "a"), ["c", "a", "b"]);
  assert.deepEqual(reorderNodeIds(["a", "b", "c"], "a", "c"), ["b", "c", "a"]);
  assert.equal(reorderNodeIds(["a", "b", "c"], "a", "a"), null);
  assert.equal(reorderNodeIds(["a", "b", "c"], "x", "a"), null);
});

test("moveNodeIdByOffset shifts node within bounds", () => {
  assert.deepEqual(moveNodeIdByOffset(["a", "b", "c"], "b", -1), ["b", "a", "c"]);
  assert.deepEqual(moveNodeIdByOffset(["a", "b", "c"], "b", 1), ["a", "c", "b"]);
  assert.equal(moveNodeIdByOffset(["a", "b", "c"], "a", -1), null);
  assert.equal(moveNodeIdByOffset(["a", "b", "c"], "c", 1), null);
});

test("renameOrderId preserves slot when node is renamed", () => {
  assert.deepEqual(renameOrderId(["a", "b", "c"], "b", "b-new"), [
    "a",
    "b-new",
    "c",
  ]);
  assert.deepEqual(renameOrderId(["a", "b", "c"], "b", "c"), ["a", "c"]);
});
