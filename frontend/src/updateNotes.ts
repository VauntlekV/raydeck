import type { UpdateState } from "./types";

export const MAX_NOTES_LINES = 8;
export const MAX_NOTES_CHARS = 360;

const SEMVER_TAG_RE = /^v\d+\.\d+\.\d+$/;
const GITHUB_RELEASE_URL_RE =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases\/tag\/[A-Za-z0-9._-]+$/;

export function summarizeReleaseNotes(raw?: string): {
  text: string;
  truncated: boolean;
} {
  const normalized = (raw || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!normalized) {
    return { text: "", truncated: false };
  }

  let truncated = normalized.endsWith("…");
  const lines = normalized.split("\n");
  let preview = normalized;
  if (lines.length > MAX_NOTES_LINES) {
    preview = lines.slice(0, MAX_NOTES_LINES).join("\n").trimEnd();
    truncated = true;
  }

  const chars = Array.from(preview);
  if (chars.length > MAX_NOTES_CHARS) {
    preview = chars.slice(0, MAX_NOTES_CHARS).join("").trimEnd();
    truncated = true;
  }

  if (truncated && !preview.endsWith("…")) {
    preview += "…";
  }

  return { text: preview, truncated };
}

export function resolveReleaseUrl(
  state: Pick<UpdateState, "latest" | "releaseUrl"> | null | undefined,
  repo: string,
): string {
  if (state?.releaseUrl && GITHUB_RELEASE_URL_RE.test(state.releaseUrl)) {
    return state.releaseUrl;
  }
  if (state?.latest && SEMVER_TAG_RE.test(state.latest)) {
    const fallback = `https://github.com/${repo}/releases/tag/${state.latest}`;
    if (GITHUB_RELEASE_URL_RE.test(fallback)) {
      return fallback;
    }
  }
  return "";
}

export function mergeUpdateState(
  prev: UpdateState | null,
  next: UpdateState,
): UpdateState {
  if (!prev || !next.latest || prev.latest !== next.latest) {
    return next;
  }
  return {
    ...next,
    releaseUrl: next.releaseUrl || prev.releaseUrl,
    releaseNotes: next.releaseNotes ?? prev.releaseNotes,
  };
}
