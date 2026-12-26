import type { CarrierTraceTargets } from "./types";

export type CarrierProvincePreset = {
  code: string;
  name: string;
  region: string;
  targets: CarrierTraceTargets;
};

export type CarrierProvinceGroup = {
  region: string;
  provinces: CarrierProvincePreset[];
};

export function buildZstaticTargets(code: string): CarrierTraceTargets {
  return {
    ct4: `${code}-ct-v4.ip.zstaticcdn.com:80`,
    cu4: `${code}-cu-v4.ip.zstaticcdn.com:80`,
    cm4: `${code}-cm-v4.ip.zstaticcdn.com:80`,
    ct6: `${code}-ct-v6.ip.zstaticcdn.com:80`,
    cu6: `${code}-cu-v6.ip.zstaticcdn.com:80`,
    cm6: `${code}-cm-v6.ip.zstaticcdn.com:80`,
  };
}

const PROVINCE_SPEC: { region: string; items: [string, string][] }[] = [
  {
    region: "华南",
    items: [
      ["gd", "广东"],
      ["gx", "广西"],
      ["hi", "海南"],
    ],
  },
  {
    region: "华东",
    items: [
      ["sh", "上海"],
      ["js", "江苏"],
      ["zj", "浙江"],
      ["ah", "安徽"],
      ["fj", "福建"],
      ["jx", "江西"],
      ["sd", "山东"],
    ],
  },
  {
    region: "华北",
    items: [
      ["bj", "北京"],
      ["tj", "天津"],
      ["he", "河北"],
      ["sx", "山西"],
      ["nm", "内蒙古"],
    ],
  },
  {
    region: "华中",
    items: [
      ["ha", "河南"],
      ["hb", "湖北"],
      ["hn", "湖南"],
    ],
  },
  {
    region: "西南",
    items: [
      ["cq", "重庆"],
      ["sc", "四川"],
      ["gz", "贵州"],
      ["yn", "云南"],
      ["xz", "西藏"],
    ],
  },
  {
    region: "西北",
    items: [
      ["sn", "陕西"],
      ["gs", "甘肃"],
      ["qh", "青海"],
      ["nx", "宁夏"],
      ["xj", "新疆"],
    ],
  },
  {
    region: "东北",
    items: [
      ["ln", "辽宁"],
      ["jl", "吉林"],
      ["hl", "黑龙江"],
    ],
  },
];

export const CARRIER_PROVINCE_GROUPS: CarrierProvinceGroup[] =
  PROVINCE_SPEC.map((group) => ({
    region: group.region,
    provinces: group.items.map(([code, name]) => ({
      code,
      name,
      region: group.region,
      targets: buildZstaticTargets(code),
    })),
  }));

export const CARRIER_PROVINCE_PRESETS: CarrierProvincePreset[] =
  CARRIER_PROVINCE_GROUPS.flatMap((group) => group.provinces);

export const DEFAULT_CARRIER_TARGETS: CarrierTraceTargets =
  buildZstaticTargets("gd");

export const CARRIER_QUICK_PRESETS: {
  id: string;
  label: string;
  targets: CarrierTraceTargets;
}[] = [
  { id: "gd", label: "华南 · 广东（默认）", targets: buildZstaticTargets("gd") },
  { id: "sh", label: "华东 · 上海", targets: buildZstaticTargets("sh") },
  { id: "bj", label: "华北 · 北京", targets: buildZstaticTargets("bj") },
];

export function targetsEqual(
  a: CarrierTraceTargets,
  b: CarrierTraceTargets,
): boolean {
  return (
    a.ct4.trim().toLowerCase() === b.ct4.trim().toLowerCase() &&
    a.cu4.trim().toLowerCase() === b.cu4.trim().toLowerCase() &&
    a.cm4.trim().toLowerCase() === b.cm4.trim().toLowerCase() &&
    a.ct6.trim().toLowerCase() === b.ct6.trim().toLowerCase() &&
    a.cu6.trim().toLowerCase() === b.cu6.trim().toLowerCase() &&
    a.cm6.trim().toLowerCase() === b.cm6.trim().toLowerCase()
  );
}

export function findMatchingProvincePreset(
  targets: CarrierTraceTargets,
): CarrierProvincePreset | undefined {
  return CARRIER_PROVINCE_PRESETS.find((preset) =>
    targetsEqual(targets, preset.targets),
  );
}
