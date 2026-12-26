import type { NodeInfo } from "./types";

function isIPv4Literal(value: string): boolean {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)) {
    return false;
  }
  return value.split(".").every((part) => Number(part) <= 255);
}

function parseIPv6Groups(value: string): number[] | null {
  if (!value || !value.includes(":") || value.includes("%") || /\s/.test(value)) {
    return null;
  }
  const dbl = value.split("::");
  if (dbl.length > 2) return null;
  const parseHalf = (part: string, allowV4Tail: boolean): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (allowV4Tail && i === tokens.length - 1 && tok.includes(".")) {
        if (!isIPv4Literal(tok)) return null;
        const octets = tok.split(".").map(Number);
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(tok)) {
        out.push(parseInt(tok, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  if (dbl.length === 1) {
    const groups = parseHalf(dbl[0], true);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseHalf(dbl[0], false);
  const right = parseHalf(dbl[1], true);
  if (!left || !right || left.length + right.length >= 8) return null;
  const fill = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...fill, ...right];
}

function canonicalIpKey(ip: string): string | null {
  if (isIPv4Literal(ip)) return `v4:${ip}`;
  const v6 = parseIPv6Groups(ip);
  if (!v6) return null;
  return `v6:${v6.map((g) => g.toString(16).padStart(4, "0")).join(":")}`;
}

function normalizeCandidateIp(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function splitNodeHostIps(
  node?: Pick<NodeInfo, "publicIps" | "localIps"> | null,
): { v4: string[]; v6: string[] } {
  const v4: string[] = [];
  const v6: string[] = [];
  const seen = new Set<string>();
  for (const list of [node?.publicIps, node?.localIps]) {
    for (const raw of list ?? []) {
      const ip = normalizeCandidateIp(raw);
      if (!ip) continue;
      const key = canonicalIpKey(ip);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (key.startsWith("v4:")) {
        v4.push(ip);
      } else {
        v6.push(ip);
      }
    }
  }
  return { v4, v6 };
}

export function findMatchedNodeIpIndex(
  candidates: string[],
  currentHost: string,
): number {
  const normalized = normalizeCandidateIp(currentHost);
  if (!normalized) return -1;
  const targetKey = canonicalIpKey(normalized);
  if (targetKey) {
    return candidates.findIndex((ip) => canonicalIpKey(ip) === targetKey);
  }
  return candidates.findIndex(
    (ip) => ip.toLowerCase() === normalized.toLowerCase(),
  );
}

export function pickNextNodeIp(
  candidates: string[],
  currentHost: string,
): string | null {
  if (candidates.length === 0) return null;
  const idx = findMatchedNodeIpIndex(candidates, currentHost);
  if (idx < 0) return candidates[0];
  return candidates[(idx + 1) % candidates.length];
}
