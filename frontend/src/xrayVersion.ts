const XRAY_VERSION_RE = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)$/i;

export function normalizeXrayVersion(version?: string): string {
  const trimmed = (version || "").trim();
  if (!trimmed) return "";
  return trimmed.replace(/^v(?=\d)/i, "");
}

export function parseXrayVersion(
  version?: string,
): [number, number, number] | null {
  const trimmed = (version || "").trim();
  if (!trimmed) return null;
  const match = XRAY_VERSION_RE.exec(trimmed);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareXrayVersion(a?: string, b?: string): number | null {
  const pa = parseXrayVersion(a);
  const pb = parseXrayVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function isXrayOutdated(current?: string, latest?: string): boolean {
  const cur = normalizeXrayVersion(current);
  const lat = normalizeXrayVersion(latest);
  if (!cur || !lat) return false;
  const cmp = compareXrayVersion(cur, lat);
  if (cmp !== null) return cmp < 0;
  return cur !== lat;
}

export function formatXrayVersion(version?: string): string {
  const normalized = normalizeXrayVersion(version);
  if (!normalized) return "未知";
  return /^\d/.test(normalized) ? `v${normalized}` : normalized;
}
