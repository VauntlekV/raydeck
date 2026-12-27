import assert from "node:assert/strict";
import test from "node:test";
import {
  loadEdgeNodeOrder,
  moveNodeIdByOffset,
  renameOrderId,
  reorderFilteredIds,
  reorderNodeIds,
  saveEdgeNodeOrder,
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

test("reorderFilteredIds keeps hidden items in their original slots", () => {
  const all = ["a1", "b1", "a2", "b2", "a3"];
  const visible = ["a1", "a2", "a3"];
  assert.deepEqual(reorderFilteredIds(all, visible, "a2", "a1"), [
    "a2",
    "b1",
    "a1",
    "b2",
    "a3",
  ]);
  assert.deepEqual(reorderFilteredIds(all, visible, "a1", "a3"), [
    "a2",
    "b1",
    "a3",
    "b2",
    "a1",
  ]);
  assert.equal(reorderFilteredIds(all, visible, "b1", "a1"), null);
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

test("storage helpers tolerate malformed JSON, duplicates, and storage errors", () => {
  const store = new Map();
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(k, String(v));
    },
  };
  try {
    saveEdgeNodeOrder(["hk-1", "jp-1"]);
    assert.deepEqual(loadEdgeNodeOrder(), ["hk-1", "jp-1"]);

    store.set("raydeck-edge-node-order", "{not-json");
    assert.deepEqual(loadEdgeNodeOrder(), []);

    store.set(
      "raydeck-edge-node-order",
      JSON.stringify([" hk-1 ", 123, "", "hk-1", "jp-1"]),
    );
    assert.deepEqual(loadEdgeNodeOrder(), ["hk-1", "jp-1"]);
  } finally {
    globalThis.localStorage = prev;
  }
});
