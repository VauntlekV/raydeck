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

type TemplateToken = {
  isVar: boolean;
  text: string;
};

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

function isSeparatorOnly(value: string): boolean {
  if (!value) return false;
  for (const ch of value) {
    if (!/\s/.test(ch) && !SEPARATOR_CHARS.has(ch)) {
      return false;
    }
  }
  return true;
}

function isSpaceOnly(value: string): boolean {
  return value.length > 0 && /^\s+$/.test(value);
}

function parseTemplateTokens(tpl: string): {
  tokens: TemplateToken[];
  unbalanced: boolean;
  unknownTokens: string[];
} {
  const tokens: TemplateToken[] = [];
  const unknownTokens: string[] = [];
  let literal = "";
  let i = 0;

  while (i < tpl.length) {
    const ch = tpl[i];
    if (ch === "{") {
      const close = tpl.indexOf("}", i + 1);
      const nestedOpen = tpl.indexOf("{", i + 1);
      if (close === -1 || (nestedOpen !== -1 && nestedOpen < close)) {
        return { tokens: [], unbalanced: true, unknownTokens };
      }
      if (literal) {
        tokens.push({ isVar: false, text: literal });
        literal = "";
      }
      const name = tpl.slice(i + 1, close);
      if (!KNOWN_VARIABLE_NAMES.has(name)) {
        unknownTokens.push(`{${name}}`);
      }
      tokens.push({ isVar: true, text: name });
      i = close + 1;
      continue;
    }
    if (ch === "}") {
      return { tokens: [], unbalanced: true, unknownTokens };
    }
    literal += ch;
    i += 1;
  }

  if (literal) {
    tokens.push({ isVar: false, text: literal });
  }
  return { tokens, unbalanced: false, unknownTokens };
}

export function validateNodeNameTemplate(raw: string): TemplateValidation {
  const normalized = raw.trim();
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
  const parsed = parseTemplateTokens(normalized);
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
  const raw = protocol.trim();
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
  const raw = transport.trim();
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

type RenderItem =
  | { kind: "nonEmpty"; text: string }
  | { kind: "sep"; text: string }
  | { kind: "emptyVar" };

export function formatNodeName(tpl: string, sample: NodeNameSample): string {
  const checked = validateNodeNameTemplate(tpl);
  const effectiveTpl =
    checked.valid && checked.normalized ? checked.normalized : DEFAULT_NODE_NAME_TEMPLATE;
  const { tokens } = parseTemplateTokens(effectiveTpl);

  const inbound = sample.inboundTag.trim() || sample.groupId.trim();
  const region = sample.region.trim();
  const flag = sample.flag.trim();
  const group = sample.groupId.trim();
  const node = sample.nodeId.trim();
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

  const resolved: { isVar: boolean; text: string }[] = tokens.map((tok, idx) => {
    if (!tok.isVar) {
      return { isVar: false, text: tok.text };
    }
    let val = values[tok.text] ?? "";
    if (tok.text === "flag" && val) {
      let nextIdx = idx + 1;
      if (
        nextIdx < tokens.length &&
        !tokens[nextIdx].isVar &&
        isSpaceOnly(tokens[nextIdx].text)
      ) {
        nextIdx += 1;
      }
      if (
        nextIdx < tokens.length &&
        tokens[nextIdx].isVar &&
        tokens[nextIdx].text === "inbound" &&
        (inbound === val ||
          inbound.startsWith(`${val} `) ||
          inbound.startsWith(`${val} | `))
      ) {
        val = "";
      }
    }
    return { isVar: true, text: val };
  });

  // Strip empty bracket pairs immediately wrapping an empty variable, e.g. "({transport})".
  for (let i = 1; i + 1 < resolved.length; i += 1) {
    if (!resolved[i].isVar || resolved[i].text !== "") continue;
    if (resolved[i - 1].isVar || resolved[i + 1].isVar) continue;
    const left = resolved[i - 1].text;
    const right = resolved[i + 1].text;
    for (const [open, close] of BRACKET_PAIRS) {
      const leftTrim = left.trimEnd();
      const rightTrim = right.trimStart();
      if (leftTrim.endsWith(open) && rightTrim.startsWith(close)) {
        resolved[i - 1].text = leftTrim.slice(0, -open.length);
        resolved[i + 1].text = rightTrim.slice(close.length);
        break;
      }
    }
  }

  const items: RenderItem[] = [];
  for (const tok of resolved) {
    if (tok.isVar) {
      if (tok.text === "") {
        items.push({ kind: "emptyVar" });
      } else {
        items.push({ kind: "nonEmpty", text: tok.text });
      }
    } else if (tok.text !== "") {
      if (isSeparatorOnly(tok.text)) {
        items.push({ kind: "sep", text: tok.text });
      } else {
        items.push({ kind: "nonEmpty", text: tok.text });
      }
    }
  }

  // Collapse adjacent emptyVar / separator items cleanly.
  const out: string[] = [];
  let idx = 0;
  let hasContent = false;
  while (idx < items.length) {
    const cur = items[idx];
    if (cur.kind === "nonEmpty") {
      out.push(cur.text);
      hasContent = true;
      idx += 1;
      continue;
    }
    // Gather contiguous run of sep / emptyVar.
    let end = idx;
    let sawEmptyVar = false;
    const seps: string[] = [];
    while (end < items.length && items[end].kind !== "nonEmpty") {
      const item = items[end];
      if (item.kind === "emptyVar") {
        sawEmptyVar = true;
      } else if (item.kind === "sep") {
        seps.push(item.text);
      }
      end += 1;
    }
    const hasAfter = end < items.length;
    if (!sawEmptyVar) {
      out.push(...seps);
    } else if (!hasContent || !hasAfter) {
      // Drop leading/trailing separators attached to empty variables.
    } else if (seps.length > 0) {
      const chosen =
        seps.length >= 2 && isSpaceOnly(seps[0]) && !isSpaceOnly(seps[1])
          ? seps[1]
          : seps[0];
      out.push(chosen);
    }
    idx = end;
  }

  const cleaned = out
    .join("")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return cleaned || inbound;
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
  const needLeadingSpace = before.endsWith("}") && !before.endsWith(" ");
  const needTrailingSpace = after.startsWith("{") && !after.startsWith(" ");
  const inserted = `${needLeadingSpace ? " " : ""}${token}${needTrailingSpace ? " " : ""}`;
  const nextValue = `${before}${inserted}${after}`;
  const cursor = before.length + (needLeadingSpace ? 1 : 0) + token.length;
  return { value: nextValue, cursor };
}
