import assert from "node:assert/strict";
import test from "node:test";
import { extractRegionCode } from "./src/regionCode.ts";

test("extractRegionCode handles Chinese region labels reported by agent", () => {
  assert.equal(extractRegionCode("中国香港"), "HK");
  assert.equal(extractRegionCode("中国台湾台北"), "TW");
  assert.equal(extractRegionCode("日本东京"), "JP");
  assert.equal(extractRegionCode("新加坡"), "SG");
  assert.equal(extractRegionCode("美国洛杉矶"), "US");
  assert.equal(extractRegionCode("美国圣何塞"), "US");
  assert.equal(extractRegionCode("韩国春川"), "KR");
  assert.equal(extractRegionCode("德国法兰克福"), "DE");
  assert.equal(extractRegionCode("英国伦敦"), "GB");
  assert.equal(extractRegionCode("印度尼西亚雅加达"), "ID");
  assert.equal(extractRegionCode("印度孟买"), "IN");
});

test("extractRegionCode handles ISO codes, flags, and English names", () => {
  assert.equal(extractRegionCode("hk"), "HK");
  assert.equal(extractRegionCode("US"), "US");
  assert.equal(extractRegionCode("uk"), "GB");
  assert.equal(extractRegionCode("🇭🇰 香港"), "HK");
  assert.equal(extractRegionCode("🇯🇵"), "JP");
  assert.equal(extractRegionCode("United States - San Jose"), "US");
  assert.equal(extractRegionCode("JP-Tokyo-01"), "JP");
  assert.equal(extractRegionCode("NZ"), "NZ");
});

test("extractRegionCode avoids false positives on ambiguous short words and empty inputs", () => {
  assert.equal(extractRegionCode(""), "");
  assert.equal(extractRegionCode("   "), "");
  assert.equal(extractRegionCode("Edge in Cloud"), "");
  assert.equal(extractRegionCode("未知机房"), "");
});
