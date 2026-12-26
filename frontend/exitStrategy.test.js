import assert from "node:assert/strict";
import test from "node:test";
import {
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
