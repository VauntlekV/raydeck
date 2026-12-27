import assert from "node:assert/strict";
import test from "node:test";
import {
  applyQuickExitIp,
  getExitIpBindingMode,
  isDualStackExitStrategy,
  isExitStrategyLocked,
  reconcileExitStrategy,
  resolveEffectiveExitStrategy,
} from "./src/exitStrategy.ts";

test("getExitIpBindingMode classifies outbound IP combinations", () => {
  assert.equal(getExitIpBindingMode("", ""), "none");
  assert.equal(getExitIpBindingMode("  ", undefined), "none");
  assert.equal(getExitIpBindingMode("23.246.164.154", ""), "v4_only");
  assert.equal(getExitIpBindingMode("", "2602:faa8:784:c4::a"), "v6_only");
  assert.equal(
    getExitIpBindingMode("23.246.164.154", "2602:faa8:784:c4::a"),
    "dual",
  );
});

test("isExitStrategyLocked only locks single-family bindings", () => {
  assert.equal(isExitStrategyLocked("", ""), false);
  assert.equal(isExitStrategyLocked("23.246.164.154", ""), true);
  assert.equal(isExitStrategyLocked("", "2602:faa8:784:c4::a"), true);
  assert.equal(
    isExitStrategyLocked("23.246.164.154", "2602:faa8:784:c4::a"),
    false,
  );
});

test("resolveEffectiveExitStrategy normalizes legacy mismatched states", () => {
  assert.equal(
    resolveEffectiveExitStrategy("auto", "23.246.164.154", ""),
    "ipv4_only",
  );
  assert.equal(
    resolveEffectiveExitStrategy("ipv6_first", "23.246.164.154", ""),
    "ipv4_only",
  );
  assert.equal(
    resolveEffectiveExitStrategy("auto", "", "2602:faa8:784:c4::a"),
    "ipv6_only",
  );
  assert.equal(
    resolveEffectiveExitStrategy("ipv4_only", "23.246.164.154", "2602:faa8:784:c4::a"),
    "auto",
  );
  assert.equal(
    resolveEffectiveExitStrategy("ipv6_first", "23.246.164.154", "2602:faa8:784:c4::a"),
    "ipv6_first",
  );
  assert.equal(resolveEffectiveExitStrategy("warp", "", ""), "warp");
  assert.equal(resolveEffectiveExitStrategy("ipv4_first", "", ""), "ipv4_first");
});

test("reconcileExitStrategy locks single-side and restores preferred strategy when unlocked", () => {
  assert.equal(reconcileExitStrategy("auto", "23.246.164.154", ""), "ipv4_only");
  assert.equal(
    reconcileExitStrategy("auto", "23.246.164.154", "2602:faa8:784:c4::a"),
    "auto",
  );
  assert.equal(
    reconcileExitStrategy("ipv6_first", "23.246.164.154", "2602:faa8:784:c4::a"),
    "ipv6_first",
  );
  assert.equal(
    reconcileExitStrategy("ipv4_only", "23.246.164.154", "2602:faa8:784:c4::a"),
    "auto",
  );
  assert.equal(reconcileExitStrategy("ipv4_only", "", ""), "ipv4_only");
  assert.equal(reconcileExitStrategy("ipv6_first", "", ""), "ipv6_first");
  assert.equal(isDualStackExitStrategy("auto"), true);
  assert.equal(isDualStackExitStrategy("ipv4_only"), false);
  assert.equal(isDualStackExitStrategy("warp"), false);
});

test("applyQuickExitIp keeps existing address and prefers IPv4 when clicking IPv6 on dual-stack nodes", () => {
  const dualNode = {
    availablePublicIps: {
      v4: ["23.246.164.154"],
      v6: ["2602:faa8:784:c4::a", "2600:1700:350:6ef8::1"],
    },
    bindableByFamily: {
      v4: ["23.246.164.154"],
      v6: ["2602:faa8:784:c4::a", "2600:1700:350:6ef8::1"],
    },
  };

  // Fresh exit: clicking IPv6 fills outboundIpv6 and defaults address to node's IPv4.
  assert.deepEqual(
    applyQuickExitIp({
      ip: "2600:1700:350:6ef8::1",
      isIPv6: true,
      isBindable: true,
      preferredStrategy: "auto",
      current: {
        address: "",
        listenIp: "",
        ipStrategy: "auto",
        outboundIpv4: "",
        outboundIpv6: "",
      },
      ...dualNode,
    }),
    {
      address: "23.246.164.154",
      listenIp: "",
      ipStrategy: "ipv6_only",
      outboundIpv4: "",
      outboundIpv6: "2600:1700:350:6ef8::1",
    },
  );

  // Existing IPv4 or custom domain address: clicking IPv6 never overwrites address.
  assert.deepEqual(
    applyQuickExitIp({
      ip: "2600:1700:350:6ef8::1",
      isIPv6: true,
      isBindable: true,
      preferredStrategy: "ipv6_first",
      current: {
        address: "aether.example.com",
        listenIp: "",
        ipStrategy: "ipv4_only",
        outboundIpv4: "23.246.164.154",
        outboundIpv6: "",
      },
      ...dualNode,
    }),
    {
      address: "aether.example.com",
      listenIp: "",
      ipStrategy: "ipv6_first",
      outboundIpv4: "23.246.164.154",
      outboundIpv6: "2600:1700:350:6ef8::1",
    },
  );

  // Clicking IPv4 fills address and outboundIpv4 while keeping existing outboundIpv6.
  assert.deepEqual(
    applyQuickExitIp({
      ip: "23.246.164.154",
      isIPv6: false,
      isBindable: true,
      preferredStrategy: "ipv6_first",
      current: {
        address: "23.246.164.154",
        listenIp: "",
        ipStrategy: "ipv6_only",
        outboundIpv4: "",
        outboundIpv6: "2600:1700:350:6ef8::1",
      },
      ...dualNode,
    }),
    {
      address: "23.246.164.154",
      listenIp: "",
      ipStrategy: "ipv6_first",
      outboundIpv4: "23.246.164.154",
      outboundIpv6: "2600:1700:350:6ef8::1",
    },
  );
});

test("applyQuickExitIp handles pure-IPv6, NAT, and WARP exits cleanly", () => {
  const pureV6Node = {
    availablePublicIps: {
      v4: [],
      v6: ["2600:1700:1::1", "2600:1700:2::1"],
    },
    bindableByFamily: {
      v4: [],
      v6: ["2600:1700:1::1", "2600:1700:2::1"],
    },
  };

  // Pure-IPv6 multi-IP node falls back to IPv6 address and isolates listenIp.
  assert.deepEqual(
    applyQuickExitIp({
      ip: "2600:1700:2::1",
      isIPv6: true,
      isBindable: true,
      preferredStrategy: "auto",
      current: {
        address: "",
        listenIp: "",
        ipStrategy: "auto",
        outboundIpv4: "",
        outboundIpv6: "",
      },
      ...pureV6Node,
    }),
    {
      address: "2600:1700:2::1",
      listenIp: "2600:1700:2::1",
      ipStrategy: "ipv6_only",
      outboundIpv4: "",
      outboundIpv6: "2600:1700:2::1",
    },
  );

  // WARP mode does not bind outbound IPv6 and preserves existing address.
  assert.deepEqual(
    applyQuickExitIp({
      ip: "2600:1700:2::1",
      isIPv6: true,
      isBindable: true,
      preferredStrategy: "warp",
      current: {
        address: "23.246.164.154",
        listenIp: "",
        ipStrategy: "warp",
        outboundIpv4: "",
        outboundIpv6: "",
      },
      availablePublicIps: { v4: ["23.246.164.154"], v6: ["2600:1700:2::1"] },
      bindableByFamily: { v4: ["23.246.164.154"], v6: ["2600:1700:2::1"] },
    }),
    {
      address: "23.246.164.154",
      listenIp: "",
      ipStrategy: "warp",
      outboundIpv4: "",
      outboundIpv6: "",
    },
  );

  // NAT IPv4 only updates address without setting outboundIpv4.
  assert.deepEqual(
    applyQuickExitIp({
      ip: "1.2.3.4",
      isIPv6: false,
      isBindable: false,
      preferredStrategy: "auto",
      current: {
        address: "",
        listenIp: "",
        ipStrategy: "auto",
        outboundIpv4: "",
        outboundIpv6: "",
      },
      availablePublicIps: { v4: ["1.2.3.4"], v6: [] },
      bindableByFamily: { v4: [], v6: [] },
    }),
    {
      address: "1.2.3.4",
      listenIp: "",
      ipStrategy: "auto",
      outboundIpv4: "",
      outboundIpv6: "",
    },
  );
});
