import assert from "node:assert/strict";
import test from "node:test";
import {
  findMatchedNodeIpIndex,
  pickNextNodeIp,
  splitNodeHostIps,
} from "./src/nodeIps.ts";

test("splitNodeHostIps merges publicIps and localIps by family without duplicates", () => {
  assert.deepEqual(splitNodeHostIps(null), { v4: [], v6: [] });
  assert.deepEqual(
    splitNodeHostIps({
      publicIps: ["203.0.113.10", "2001:db8::1", "203.0.113.10"],
      localIps: ["203.0.113.11", "2001:DB8::1", "2001:db8::2"],
    }),
    {
      v4: ["203.0.113.10", "203.0.113.11"],
      v6: ["2001:db8::1", "2001:db8::2"],
    },
  );
});

test("splitNodeHostIps handles single-stack and ignores invalid entries", () => {
  assert.deepEqual(
    splitNodeHostIps({
      publicIps: [
        "",
        "example.com",
        "host:443",
        "999.1.1.1",
        "2001:0db8::1",
        "2001:db8::1",
        "[2600::a]",
      ],
      localIps: [],
    }),
    {
      v4: [],
      v6: ["2001:0db8::1", "2600::a"],
    },
  );
  assert.equal(findMatchedNodeIpIndex(["2001:db8::1"], "2001:0db8::1"), 0);
});

test("pickNextNodeIp fills first IP and cycles when multiple IPs exist", () => {
  assert.equal(pickNextNodeIp([], ""), null);
  assert.equal(pickNextNodeIp(["203.0.113.10"], "hk.example.com"), "203.0.113.10");
  assert.equal(pickNextNodeIp(["203.0.113.10"], "203.0.113.10"), "203.0.113.10");

  const multiV6 = ["2001:db8::1", "2001:db8::2"];
  assert.equal(pickNextNodeIp(multiV6, ""), "2001:db8::1");
  assert.equal(pickNextNodeIp(multiV6, "2001:DB8::1"), "2001:db8::2");
  assert.equal(pickNextNodeIp(multiV6, "2001:db8::2"), "2001:db8::1");
  assert.equal(findMatchedNodeIpIndex(multiV6, " [2001:DB8::2] "), 1);
});
