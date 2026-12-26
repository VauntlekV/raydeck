import assert from "node:assert/strict";
import test from "node:test";
import {
  buildZstaticTargets,
  CARRIER_PROVINCE_GROUPS,
  CARRIER_PROVINCE_PRESETS,
  DEFAULT_CARRIER_TARGETS,
  findMatchingProvincePreset,
} from "./src/carrierPresets.ts";

test("all 31 mainland provinces have unique ISO codes and valid Zstatic CDN targets", () => {
  assert.equal(CARRIER_PROVINCE_GROUPS.length, 7);
  assert.equal(CARRIER_PROVINCE_PRESETS.length, 31);

  const codes = new Set(CARRIER_PROVINCE_PRESETS.map((p) => p.code));
  const names = new Set(CARRIER_PROVINCE_PRESETS.map((p) => p.name));
  assert.equal(codes.size, 31);
  assert.equal(names.size, 31);

  for (const preset of CARRIER_PROVINCE_PRESETS) {
    assert.match(preset.code, /^[a-z]{2}$/);
    assert.equal(preset.targets.ct4, `${preset.code}-ct-v4.ip.zstaticcdn.com:80`);
    assert.equal(preset.targets.cu4, `${preset.code}-cu-v4.ip.zstaticcdn.com:80`);
    assert.equal(preset.targets.cm4, `${preset.code}-cm-v4.ip.zstaticcdn.com:80`);
    assert.equal(preset.targets.ct6, `${preset.code}-ct-v6.ip.zstaticcdn.com:80`);
    assert.equal(preset.targets.cu6, `${preset.code}-cu-v6.ip.zstaticcdn.com:80`);
    assert.equal(preset.targets.cm6, `${preset.code}-cm-v6.ip.zstaticcdn.com:80`);
  }

  assert.equal(findMatchingProvincePreset(DEFAULT_CARRIER_TARGETS)?.code, "gd");
  assert.equal(findMatchingProvincePreset(buildZstaticTargets("sc"))?.name, "四川");
  assert.equal(findMatchingProvincePreset(buildZstaticTargets("ha"))?.name, "河南");
  assert.equal(findMatchingProvincePreset(buildZstaticTargets("sn"))?.name, "陕西");
  assert.equal(findMatchingProvincePreset(buildZstaticTargets("sx"))?.name, "山西");
  assert.equal(findMatchingProvincePreset(buildZstaticTargets("hi"))?.name, "海南");
  assert.equal(
    findMatchingProvincePreset({
      ...DEFAULT_CARRIER_TARGETS,
      ct4: "8.8.8.8",
    }),
    undefined,
  );
});
