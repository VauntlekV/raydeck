import assert from "node:assert/strict";
import test from "node:test";
import {
  RULE_PRESETS,
  formatDomainInput,
  resolvePresetOutboundTag,
} from "./src/routingPresets.ts";

test("RULE_PRESETS entries are well-formed and free of missing ext dat references", () => {
  const ids = new Set();
  for (const preset of RULE_PRESETS) {
    assert.ok(preset.id && !ids.has(preset.id), `duplicate id ${preset.id}`);
    ids.add(preset.id);
    assert.ok(preset.label.trim().length > 0);
    assert.ok(preset.name.trim().length > 0);
    assert.ok(
      preset.domains.length > 0 ||
        preset.ips.length > 0 ||
        preset.ports.trim().length > 0 ||
        preset.protocols.length > 0,
      `preset ${preset.id} has no match conditions`,
    );

    const seenDomains = new Set();
    for (const d of preset.domains) {
      assert.equal(d, d.trim(), `whitespace in domain ${d}`);
      assert.ok(d.length > 0 && d.length <= 256);
      assert.ok(!seenDomains.has(d), `duplicate domain ${d} in ${preset.id}`);
      assert.ok(!d.startsWith("ext:"), `unsupported external dat ${d}`);
      seenDomains.add(d);
    }
    for (const ip of preset.ips) {
      assert.equal(ip, ip.trim(), `whitespace in ip ${ip}`);
      assert.ok(!ip.startsWith("ext:"), `unsupported external dat ${ip}`);
    }
  }
});

test("landing-core and direct-bypass match vmiss 3x-ui routing rules", () => {
  const landing = RULE_PRESETS.find((p) => p.id === "landing-core");
  assert.ok(landing);
  assert.equal(landing.outbound, "custom");
  assert.deepEqual(landing.domains, [
    "geosite:category-ai-!cn",
    "geosite:category-social-media-!cn",
    "geosite:google",
    "geosite:cloudflare",
    "geosite:category-ip-geo-detect",
  ]);

  const direct = RULE_PRESETS.find((p) => p.id === "direct-bypass");
  assert.ok(direct);
  assert.equal(direct.outbound, "direct");
  assert.equal(direct.domains.length, 47);
  assert.ok(direct.domains.includes("geosite:cn"));
  assert.ok(direct.domains.includes("geosite:category-speedtest"));
  assert.ok(direct.domains.includes("geosite:connectivity-check"));
  assert.ok(direct.domains.includes("domain:cachefly.net"));
  assert.ok(direct.domains.includes("full:www.googlevideo.com"));
  assert.ok(direct.domains.includes("domain:ep9.facebook.com"));
  assert.ok(direct.domains.includes("full:wireless-location-pa.googleapis.com"));

  const ping0 = RULE_PRESETS.find((p) => p.id === "block-ping0");
  assert.ok(ping0);
  assert.equal(ping0.outbound, "block");
  assert.deepEqual(ping0.domains, ["ping0.cc"]);
});

test("resolvePresetOutboundTag picks scoped custom outbound and respects builtin presets", () => {
  const customOutbounds = [
    { tag: "exit-us", nodeIds: ["n1"] },
    { tag: "exit-jp", nodeIds: ["n2"] },
  ];

  assert.equal(
    resolvePresetOutboundTag({ outbound: "direct" }, { customOutbounds }),
    "direct",
  );
  assert.equal(
    resolvePresetOutboundTag({ outbound: "block" }, { customOutbounds }),
    "block",
  );
  assert.equal(
    resolvePresetOutboundTag(
      { outbound: "custom" },
      { customOutbounds, selectedNodeId: "n2" },
    ),
    "exit-jp",
  );
  assert.equal(
    resolvePresetOutboundTag(
      { outbound: "custom" },
      { currentOutboundTag: "exit-jp", customOutbounds, selectedNodeId: null },
    ),
    "exit-jp",
  );
  assert.equal(
    resolvePresetOutboundTag(
      { outbound: "custom" },
      { currentOutboundTag: "exit-us", customOutbounds, selectedNodeId: "n2" },
    ),
    "exit-jp",
  );
  assert.equal(
    resolvePresetOutboundTag(
      { outbound: "custom" },
      {
        customOutbounds: [
          { tag: "exit-undeployed", nodeIds: [] },
          { tag: "exit-live", nodeIds: ["n1"] },
        ],
        selectedNodeId: null,
      },
    ),
    "exit-live",
  );
  assert.equal(
    resolvePresetOutboundTag(
      { outbound: "custom" },
      { customOutbounds: [], selectedNodeId: "n1" },
    ),
    "direct",
  );
});

test("formatDomainInput uses commas for short lists and newlines for long lists", () => {
  assert.equal(formatDomainInput(["geosite:category-ai-!cn"]), "geosite:category-ai-!cn");
  assert.equal(
    formatDomainInput(["geosite:netflix", "geosite:disney", "geosite:youtube"]),
    "geosite:netflix, geosite:disney, geosite:youtube",
  );
  assert.equal(
    formatDomainInput(["a", "b", "c", "d"]),
    "a\nb\nc\nd",
  );
});
