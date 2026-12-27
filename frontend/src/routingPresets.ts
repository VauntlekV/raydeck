import type { Outbound } from "./types";

export type RulePresetOutbound = "direct" | "block" | "custom";

export type RoutingRulePreset = {
  id: string;
  label: string;
  name: string;
  description: string;
  outbound: RulePresetOutbound;
  domains: string[];
  ips: string[];
  ports: string;
  protocols: string[];
};

const LANDING_CORE_DOMAINS = [
  "geosite:category-ai-!cn",
  "geosite:category-social-media-!cn",
  "geosite:google",
  "geosite:cloudflare",
  "geosite:category-ip-geo-detect",
];

const DIRECT_BYPASS_DOMAINS = [
  "geosite:cn",
  "geosite:category-speedtest",
  "geosite:connectivity-check",
  "domain:cachefly.net",
  "full:g.cn",
  "full:www.google.com",
  "full:www.youtube.com",
  "full:www.googlevideo.com",
  "full:www.gstatic.com",
  "full:speed.cloudflare.com",
  "domain:an.facebook.com",
  "domain:ep1.facebook.com",
  "domain:ep2.facebook.com",
  "domain:ep3.facebook.com",
  "domain:ep4.facebook.com",
  "domain:ep5.facebook.com",
  "domain:ep6.facebook.com",
  "domain:ep7.facebook.com",
  "domain:ep8.facebook.com",
  "domain:ep9.facebook.com",
  "domain:igsonar.com",
  "domain:pixel.facebook.com",
  "domain:analytics.facebook.com",
  "domain:doubleclick.net",
  "domain:doubleclick-cn.net",
  "domain:googlesyndication.com",
  "domain:googlesyndication-cn.com",
  "domain:googleadservices.com",
  "domain:admob.com",
  "domain:admob-cn.com",
  "domain:app-measurement.com",
  "domain:app-analytics-services.com",
  "domain:google.cn",
  "domain:googleapis.cn",
  "domain:gstatic.cn",
  "domain:gvt1-cn.com",
  "domain:gvt2-cn.com",
  "domain:gvt3-cn.com",
  "domain:google-analytics.com",
  "full:analytics.google.com",
  "full:firebaselogging.googleapis.com",
  "full:firebaselogging-pa.googleapis.com",
  "full:firebase-settings.crashlytics.com",
  "full:crashlyticsreports-pa.googleapis.com",
  "full:clientmetrics-pa.googleapis.com",
  "full:locationhistory-pa.googleapis.com",
  "full:wireless-location-pa.googleapis.com",
];

export const RULE_PRESETS: RoutingRulePreset[] = [
  {
    id: "landing-core",
    label: "常用落地",
    name: "常用落地",
    description: "AI、海外社媒、Google、Cloudflare 与 IP 检测走落地出口",
    outbound: "custom",
    domains: [...LANDING_CORE_DOMAINS],
    ips: [],
    ports: "",
    protocols: [],
  },
  {
    id: "direct-bypass",
    label: "直连省流",
    name: "直连省流",
    description: "国内、测速、连通检测与广告/遥测直连（47 项），避免杂流走落地",
    outbound: "direct",
    domains: [...DIRECT_BYPASS_DOMAINS],
    ips: [],
    ports: "",
    protocols: [],
  },
  {
    id: "ai",
    label: "AI",
    name: "AI",
    description: "海外 AI 服务（geosite:category-ai-!cn）",
    outbound: "custom",
    domains: ["geosite:category-ai-!cn"],
    ips: [],
    ports: "",
    protocols: [],
  },
  {
    id: "streaming",
    label: "流媒体",
    name: "流媒体",
    description: "Netflix、Disney+、YouTube 走落地出口",
    outbound: "custom",
    domains: ["geosite:netflix", "geosite:disney", "geosite:youtube"],
    ips: [],
    ports: "",
    protocols: [],
  },
  {
    id: "block-ping0",
    label: "屏蔽 ping0",
    name: "屏蔽 ping0",
    description: "阻断 ping0.cc，避免节点/落地 IP 被探测站刷分",
    outbound: "block",
    domains: ["ping0.cc"],
    ips: [],
    ports: "",
    protocols: [],
  },
  {
    id: "block-private",
    label: "私有地址",
    name: "私有地址",
    description: "阻断局域网与保留地址（geoip:private）",
    outbound: "block",
    domains: [],
    ips: ["geoip:private"],
    ports: "",
    protocols: [],
  },
  {
    id: "block-mail",
    label: "邮件端口",
    name: "邮件端口",
    description: "阻断常见 SMTP 发信端口（25,465,587,2525）",
    outbound: "block",
    domains: [],
    ips: [],
    ports: "25,465,587,2525",
    protocols: [],
  },
  {
    id: "block-bt",
    label: "BT",
    name: "BT",
    description: "阻断 BitTorrent 协议流量",
    outbound: "block",
    domains: [],
    ips: [],
    ports: "",
    protocols: ["bittorrent"],
  },
];

export function resolvePresetOutboundTag(
  preset: Pick<RoutingRulePreset, "outbound">,
  options: {
    currentOutboundTag?: string;
    customOutbounds: Pick<Outbound, "tag" | "nodeIds">[];
    selectedNodeId?: string | null;
  },
): string {
  if (preset.outbound === "direct" || preset.outbound === "block") {
    return preset.outbound;
  }
  const { currentOutboundTag, customOutbounds, selectedNodeId } = options;
  if (currentOutboundTag) {
    const current = customOutbounds.find((o) => o.tag === currentOutboundTag);
    if (current && (!selectedNodeId || current.nodeIds.includes(selectedNodeId))) {
      return current.tag;
    }
  }
  if (selectedNodeId) {
    const deployed = customOutbounds.find((o) =>
      o.nodeIds.includes(selectedNodeId),
    );
    if (deployed) return deployed.tag;
  }
  const anyDeployed = customOutbounds.find((o) => o.nodeIds.length > 0);
  return anyDeployed?.tag ?? customOutbounds[0]?.tag ?? "direct";
}

export function formatDomainInput(domains: string[]): string {
  return domains.length > 3 ? domains.join("\n") : domains.join(", ");
}
