import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_NODE_NAME_TEMPLATE,
  DEFAULT_NODE_NAME_VARIABLES,
  formatNodeName,
  insertVariableToken,
  validateNodeNameTemplate,
} from "./src/nodeNameTemplate.ts";

const hkSample = {
  flag: "🇭🇰",
  region: "中国香港",
  inboundTag: "hk-reality",
  groupId: "HK-PRO",
  nodeId: "hk-edge-01",
  protocol: "vless",
  transport: "tcp",
};

test("default node name template renders <flag> <inbound> without pipe separator", () => {
  assert.equal(DEFAULT_NODE_NAME_TEMPLATE, "{flag} {inbound}");
  assert.equal(formatNodeName(DEFAULT_NODE_NAME_TEMPLATE, hkSample), "🇭🇰 hk-reality");
  assert.equal(
    formatNodeName("", { ...hkSample, flag: "", region: "" }),
    "hk-reality",
  );
  assert.equal(
    formatNodeName(DEFAULT_NODE_NAME_TEMPLATE, {
      ...hkSample,
      inboundTag: "  ",
    }),
    "🇭🇰 HK-PRO",
  );
  assert.equal(
    formatNodeName(DEFAULT_NODE_NAME_TEMPLATE, {
      ...hkSample,
      inboundTag: "🇭🇰 hk-reality",
    }),
    "🇭🇰 hk-reality",
  );
});

test("formatNodeName supports all 7 variables and cleans empty separators/brackets", () => {
  assert.equal(DEFAULT_NODE_NAME_VARIABLES.length, 7);
  assert.equal(
    formatNodeName(
      "{flag} {region} | {inbound} [{group}] ({node}) {protocol}/{transport}",
      hkSample,
    ),
    "🇭🇰 中国香港 | hk-reality [HK-PRO] (hk-edge-01) VLESS/TCP",
  );

  // Leading empty variable drops leading separator
  assert.equal(
    formatNodeName("{flag} | {inbound}", { ...hkSample, flag: "", region: "" }),
    "hk-reality",
  );

  // Middle empty variable deduplicates separators
  assert.equal(
    formatNodeName("{flag} | {region} | {inbound}", { ...hkSample, region: "" }),
    "🇭🇰 | hk-reality",
  );
  assert.equal(
    formatNodeName("{flag} {region} | {inbound}", { ...hkSample, region: "" }),
    "🇭🇰 | hk-reality",
  );

  // Trailing empty variable drops trailing separator or empty brackets
  const hy2Sample = {
    ...hkSample,
    inboundTag: "us-hy2",
    protocol: "hysteria",
    transport: "hysteria",
  };
  assert.equal(
    formatNodeName("{flag} {inbound} - {transport}", hy2Sample),
    "🇭🇰 us-hy2",
  );
  assert.equal(
    formatNodeName("{flag} {inbound} ({transport})", hy2Sample),
    "🇭🇰 us-hy2",
  );

  // Literal leading separator without empty variable stays intact
  assert.equal(formatNodeName("| {inbound}", hkSample), "| hk-reality");

  // Single-pass expansion prevents variable injection
  assert.equal(
    formatNodeName("{inbound}", { ...hkSample, inboundTag: "{group}" }),
    "{group}",
  );

  // Completely empty result falls back to cleaned inbound / group
  assert.equal(
    formatNodeName("{region}", { ...hkSample, region: "", flag: "" }),
    "hk-reality",
  );
  assert.equal(
    formatNodeName("{region}", {
      ...hkSample,
      region: "",
      flag: "",
      inboundTag: "hk\x00  reality",
    }),
    "hk reality",
  );
});

test("formatNodeName matches Go FormatNodeName edge cases", () => {
  const noRegionSample = {
    flag: "",
    region: "",
    inboundTag: "jp-ws-443",
    groupId: "JP-LITE",
    nodeId: "jp-edge-02",
    protocol: "trojan",
    transport: "ws",
  };
  assert.equal(formatNodeName("| {flag} {inbound}", noRegionSample), "| jp-ws-443");
  assert.equal(formatNodeName("{inbound} - {region} |", noRegionSample), "jp-ws-443 -");
  assert.equal(
    formatNodeName("{inbound} {flag} {region} | {protocol}", noRegionSample),
    "jp-ws-443 | Trojan",
  );
  // Default template returns empty string when inbound and group are both empty even if flag is set
  assert.equal(
    formatNodeName(DEFAULT_NODE_NAME_TEMPLATE, {
      ...hkSample,
      inboundTag: "",
      groupId: "",
    }),
    "",
  );
});

test("validateNodeNameTemplate accepts valid templates and rejects typos or control chars", () => {
  assert.equal(validateNodeNameTemplate("").valid, true);
  assert.equal(validateNodeNameTemplate("  {flag} {inbound}  ").normalized, "{flag} {inbound}");
  assert.equal(validateNodeNameTemplate("{flag} | {group} · {protocol}").valid, true);

  assert.equal(validateNodeNameTemplate("{falg} {inbound}").valid, false);
  assert.deepEqual(validateNodeNameTemplate("{falg} {inbound}").unknownTokens, ["{falg}"]);
  assert.equal(validateNodeNameTemplate("{flag").valid, false);
  assert.equal(validateNodeNameTemplate("flag}").valid, false);
  assert.equal(validateNodeNameTemplate("{flag}\n{inbound}").valid, false);
  assert.equal(validateNodeNameTemplate("a".repeat(129)).valid, false);
});

test("insertVariableToken inserts smoothly at cursor with smart spacing between tokens", () => {
  assert.deepEqual(insertVariableToken("", "{flag}", 0, 0), {
    value: "{flag}",
    cursor: 6,
  });
  assert.deepEqual(insertVariableToken("{flag}", "{inbound}", 6, 6), {
    value: "{flag} {inbound}",
    cursor: 16,
  });
  assert.deepEqual(insertVariableToken("{flag} - ", "{protocol}", 9, 9), {
    value: "{flag} - {protocol}",
    cursor: 19,
  });
});
