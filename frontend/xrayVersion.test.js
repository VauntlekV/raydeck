import assert from "node:assert/strict";
import test from "node:test";
import {
  compareXrayVersion,
  formatXrayVersion,
  isXrayOutdated,
  normalizeXrayVersion,
  parseXrayVersion,
} from "./src/xrayVersion.ts";

test("normalizeXrayVersion and parseXrayVersion handle optional v prefix", () => {
  assert.equal(normalizeXrayVersion("26.12.22"), "26.12.22");
  assert.equal(normalizeXrayVersion("v26.12.22"), "26.12.22");
  assert.equal(normalizeXrayVersion(" V26.12.22 "), "26.12.22");
  assert.equal(normalizeXrayVersion("custom"), "custom");
  assert.equal(normalizeXrayVersion(""), "");

  assert.deepEqual(parseXrayVersion("26.12.22"), [26, 12, 22]);
  assert.deepEqual(parseXrayVersion("v26.12.22"), [26, 12, 22]);
  assert.equal(parseXrayVersion("v26.12.22-rc1"), null);
  assert.equal(parseXrayVersion(""), null);
});

test("isXrayOutdated treats matching versions with or without v prefix as up to date", () => {
  assert.equal(compareXrayVersion("26.12.22", "v26.12.22"), 0);
  assert.equal(isXrayOutdated("26.12.22", "v26.12.22"), false);
  assert.equal(isXrayOutdated("v26.12.22", "v26.12.22"), false);
  assert.equal(isXrayOutdated("26.12.22", "26.12.22"), false);
});

test("isXrayOutdated detects older versions without flagging newer or missing versions", () => {
  assert.equal(isXrayOutdated("25.3.6", "v26.12.22"), true);
  assert.equal(isXrayOutdated("26.9.10", "v26.12.22"), true);
  assert.equal(isXrayOutdated("26.12.25", "v26.12.22"), false);
  assert.equal(isXrayOutdated("", "v26.12.22"), false);
  assert.equal(isXrayOutdated("26.12.22", ""), false);
  assert.equal(isXrayOutdated("26.12.22-rc1", "v26.12.22-rc1"), false);
  assert.equal(isXrayOutdated("26.12.22-rc1", "v26.12.22-rc2"), true);
});

test("formatXrayVersion normalizes display with v prefix", () => {
  assert.equal(formatXrayVersion("26.12.22"), "v26.12.22");
  assert.equal(formatXrayVersion("v26.12.22"), "v26.12.22");
  assert.equal(formatXrayVersion("custom"), "custom");
  assert.equal(formatXrayVersion(""), "未知");
  assert.equal(formatXrayVersion(undefined), "未知");
});
