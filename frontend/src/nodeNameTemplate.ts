import type { NodeNameVariable } from "./types.ts";

export const DEFAULT_NODE_NAME_TEMPLATE = "{flag} {inbound}";
export const MAX_NODE_NAME_TEMPLATE_RUNES = 128;

export const DEFAULT_NODE_NAME_VARIABLES: readonly NodeNameVariable[] = [
  {
    token: "{flag}",
    name: "flag",
    label: "国旗",
    description: "按服务器地区自动识别的国旗图标，未识别时为空",
    example: "🇭🇰",
  },
  {
    token: "{inbound}",
    name: "inbound",
    label: "线路入站标识",
    description: "线路的入站标签，为空时回退车位组名",
    example: "hk-reality",
  },
  {
    token: "{group}",
    name: "group",
    label: "车位组",
    description: "车位所属的分组名称",
    example: "HK-PRO",
  },
  {
    token: "{region}",
    name: "region",
    label: "服务器地区",
    description: "服务器配置的地区原文，未配置时为空",
    example: "中国香港",
  },
  {
    token: "{node}",
    name: "node",
    label: "服务器名称",
    description: "服务器在面板中的名称（ID）",
    example: "hk-edge-01",
  },
  {
    token: "{protocol}",
    name: "protocol",
    label: "协议",
    description: "线路协议简称（VLESS / VMess / Trojan / SS / Hysteria2）",
    example: "VLESS",
  },
  {
    token: "{transport}",
    name: "transport",
    label: "传输方式",
    description: "传输层协议（TCP / WS / gRPC / XHTTP / HTTPUpgrade）；SS 与 Hysteria2 为空",
    example: "TCP",
  },
];

const KNOWN_VARIABLE_NAMES = new Set(
  DEFAULT_NODE_NAME_VARIABLES.map((item) => item.name),
);

export type NodeNameSample = {
  flag: string;
  region: string;
  inboundTag: string;
  groupId: string;
  nodeId: string;
  protocol: string;
  transport: string;
};

export const NODE_NAME_PREVIEW_SAMPLES: ReadonlyArray<{
  label: string;
  sample: NodeNameSample;
}> = [
  {
    label: "常规线路",
    sample: {
      flag: "🇭🇰",
      region: "中国香港",
      inboundTag: "hk-reality",
      groupId: "HK-PRO",
      nodeId: "hk-edge-01",
      protocol: "vless",
      transport: "tcp",
    },
  },
  {
    label: "无地区线路",
    sample: {
      flag: "",
      region: "",
      inboundTag: "jp-ws-443",
      groupId: "JP-LITE",
      nodeId: "jp-edge-02",
      protocol: "trojan",
      transport: "ws",
    },
  },
  {
    label: "Hysteria 2",
    sample: {
      flag: "🇺🇸",
      region: "美国洛杉矶",
      inboundTag: "us-hy2",
      groupId: "US-UNLIMITED",
      nodeId: "us-edge-01",
      protocol: "hysteria",
      transport: "hysteria",
    },
  },
];

type TemplateValidation = {
  valid: boolean;
  normalized: string;
  error?: string;
  unknownTokens: string[];
};

const SEPARATOR_CHARS = new Set([
  "-",
  "|",
  "/",
  "·",
  "•",
  "_",
  ":",
  ",",
  "–",
  "—",
]);

const BRACKET_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["(", ")"],
  ["[", "]"],
  ["（", "）"],
  ["【", "】"],
];

function isGoSpace(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  if (
    cp === 0x20 ||
    (cp >= 0x09 && cp <= 0x0d) ||
    cp === 0x85 ||
    cp === 0xa0
  ) {
    return true;
  }
  return (
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  );
}

function trimGoSpaceLeft(value: string): string {
  const chars = Array.from(value);
  let start = 0;
  while (start < chars.length && isGoSpace(chars[start])) start += 1;
  return chars.slice(start).join("");
}

function trimGoSpaceRight(value: string): string {
  const chars = Array.from(value);
  let end = chars.length;
  while (end > 0 && isGoSpace(chars[end - 1])) end -= 1;
  return chars.slice(0, end).join("");
}

function trimGoSpace(value: string): string {
  return trimGoSpaceRight(trimGoSpaceLeft(value));
}

function isSeparatorOnly(value: string): boolean {
  if (!value) return false;
  for (const ch of value) {
    if (!isGoSpace(ch) && !SEPARATOR_CHARS.has(ch)) {
      return false;
    }
  }
  return true;
}

function stripEmptyBrackets(left: string, right: string): [string, string] {
  const l = trimGoSpaceRight(left);
  const r = trimGoSpaceLeft(right);
  for (const [open, close] of BRACKET_PAIRS) {
    if (l.endsWith(open) && r.startsWith(close)) {
      return [l.slice(0, -open.length), r.slice(close.length)];
    }
  }
  return [left, right];
}

function cleanNodeName(value: string): string {
  let stripped = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) continue;
    stripped += ch;
  }
  const fields: string[] = [];
  let cur = "";
  for (const ch of stripped) {
    if (isGoSpace(ch)) {
      if (cur) {
        fields.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) fields.push(cur);
  return fields.join(" ");
}

// Even positions are literals, odd positions are variable names (mirrors Go parseNodeName).
function parseTemplateParts(tpl: string): {
  parts: string[];
  unbalanced: boolean;
  unknownTokens: string[];
} {
  const parts: string[] = [];
  const unknownTokens: string[] = [];
  let rest = tpl;

  while (true) {
    const open = rest.indexOf("{");
    const literal = open === -1 ? rest : rest.slice(0, open);
    if (literal.includes("}")) {
      return { parts: [], unbalanced: true, unknownTokens };
    }
    parts.push(literal);
    if (open === -1) {
      return { parts, unbalanced: false, unknownTokens };
    }
    const afterOpen = rest.slice(open + 1);
    const close = afterOpen.indexOf("}");
    const nestedOpen = afterOpen.indexOf("{");
    if (close === -1 || (nestedOpen !== -1 && nestedOpen < close)) {
      return { parts: [], unbalanced: true, unknownTokens };
    }
    const name = afterOpen.slice(0, close);
    if (!KNOWN_VARIABLE_NAMES.has(name)) {
      unknownTokens.push(`{${name}}`);
    }
    parts.push(name);
    rest = afterOpen.slice(close + 1);
  }
}

export function validateNodeNameTemplate(raw: string): TemplateValidation {
  const normalized = trimGoSpace(raw);
  if (!normalized) {
    return { valid: true, normalized: "", unknownTokens: [] };
  }
  const runes = Array.from(normalized);
  if (runes.length > MAX_NODE_NAME_TEMPLATE_RUNES) {
    return {
      valid: false,
      normalized,
      error: `模板长度不能超过 ${MAX_NODE_NAME_TEMPLATE_RUNES} 个字符`,
      unknownTokens: [],
    };
  }
  for (const ch of runes) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return {
        valid: false,
        normalized,
        error: "模板不能包含换行或控制字符",
        unknownTokens: [],
      };
    }
  }
  const parsed = parseTemplateParts(normalized);
  if (parsed.unbalanced) {
    return {
      valid: false,
      normalized,
      error: "变量花括号未配对，请检查 { 和 }",
      unknownTokens: parsed.unknownTokens,
    };
  }
  if (parsed.unknownTokens.length > 0) {
    return {
      valid: false,
      normalized,
      error: `包含不支持的变量：${Array.from(new Set(parsed.unknownTokens)).join("、")}`,
      unknownTokens: parsed.unknownTokens,
    };
  }
  return { valid: true, normalized, unknownTokens: [] };
}

function normalizeProtocolDisplay(protocol: string): string {
  const raw = trimGoSpace(protocol);
  switch (raw.toLowerCase()) {
    case "":
    case "vless":
      return "VLESS";
    case "vmess":
      return "VMess";
    case "trojan":
      return "Trojan";
    case "shadowsocks":
    case "ss":
      return "SS";
    case "hysteria":
    case "hysteria2":
    case "hy2":
      return "Hysteria2";
    default:
      return raw;
  }
}

function normalizeTransportDisplay(protocolLabel: string, transport: string): string {
  if (protocolLabel === "SS" || protocolLabel === "Hysteria2") {
    return "";
  }
  const raw = trimGoSpace(transport);
  switch (raw.toLowerCase()) {
    case "":
    case "tcp":
      return "TCP";
    case "ws":
      return "WS";
    case "grpc":
      return "gRPC";
    case "xhttp":
      return "XHTTP";
    case "httpupgrade":
      return "HTTPUpgrade";
    default:
      return raw;
  }
}

export function formatNodeName(tpl: string, sample: NodeNameSample): string {
  const checked = validateNodeNameTemplate(tpl);
  const effectiveTpl =
    checked.valid && checked.normalized ? checked.normalized : DEFAULT_NODE_NAME_TEMPLATE;
  const { parts } = parseTemplateParts(effectiveTpl);

  const group = trimGoSpace(sample.groupId);
  const inbound = trimGoSpace(sample.inboundTag) || group;
  if (effectiveTpl === DEFAULT_NODE_NAME_TEMPLATE && inbound === "") {
    return "";
  }
  const region = trimGoSpace(sample.region);
  const flag = trimGoSpace(sample.flag);
  const node = trimGoSpace(sample.nodeId);
  const protocol = normalizeProtocolDisplay(sample.protocol);
  const transport = normalizeTransportDisplay(protocol, sample.transport);

  const values: Record<string, string> = {
    flag,
    inbound,
    group,
    region,
    node,
    protocol,
    transport,
  };

  for (let i = 1; i < parts.length; i += 2) {
    const name = parts[i];
    let value = values[name] ?? "";
    if (
      name === "flag" &&
      flag !== "" &&
      i + 2 < parts.length &&
      trimGoSpace(parts[i + 1]) === "" &&
      parts[i + 2] === "inbound" &&
      (inbound === flag || inbound.startsWith(`${flag} `))
    ) {
      value = "";
    }
    parts[i] = value;
    if (value === "") {
      [parts[i - 1], parts[i + 1]] = stripEmptyBrackets(
        parts[i - 1],
        parts[i + 1],
      );
    }
  }

  // Hold separators across empty variables until the next non-empty fragment (matches Go FormatNodeName).
  let out = "";
  let sep = "";
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i];
    if (p === "") continue;
    if (i % 2 === 0 && i > 0 && isSeparatorOnly(p)) {
      if (
        out.length > 0 &&
        (sep === "" || (trimGoSpace(sep) === "" && trimGoSpace(p) !== ""))
      ) {
        sep = p;
      }
      continue;
    }
    out += sep;
    sep = "";
    out += p;
  }
  if (parts[parts.length - 1] !== "") {
    out += sep;
  }

  return cleanNodeName(out) || cleanNodeName(inbound);
}

export function insertVariableToken(
  value: string,
  token: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
): { value: string; cursor: number } {
  const start =
    typeof selectionStart === "number" && selectionStart >= 0
      ? Math.min(selectionStart, value.length)
      : value.length;
  const end =
    typeof selectionEnd === "number" && selectionEnd >= start
      ? Math.min(selectionEnd, value.length)
      : start;
  const before = value.slice(0, start);
  const after = value.slice(end);
  const needLeadingSpace = before.endsWith("}");
  const needTrailingSpace = after.startsWith("{");
  const inserted = `${needLeadingSpace ? " " : ""}${token}${needTrailingSpace ? " " : ""}`;
  const nextValue = `${before}${inserted}${after}`;
  const cursor = before.length + (needLeadingSpace ? 1 : 0) + token.length;
  return { value: nextValue, cursor };
}
