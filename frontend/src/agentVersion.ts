import type { AgentUpdateState, NodeInfo } from "./types";

const SEMVER_RE = /^v([0-9]+)\.([0-9]+)\.([0-9]+)$/;

export function parseSemver(version?: string): [number, number, number] | null {
  if (!version) return null;
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isReleaseTag(version?: string): boolean {
  return parseSemver(version) !== null;
}

export function compareSemver(a?: string, b?: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export type AgentVersionBadgeStatus =
  | "hidden"
  | "current"
  | "outdated"
  | "updating"
  | "failed"
  | "dev";

export type AgentVersionView = {
  status: AgentVersionBadgeStatus;
  version: string;
  label: string;
  outdated: boolean;
  busy: boolean;
  canAutoUpgrade: boolean;
  tooltip: string;
};

type VersionNodeLike = Pick<
  NodeInfo,
  | "status"
  | "managed"
  | "agentVersion"
  | "agentUpdateCapable"
  | "agentUpdateState"
  | "agentUpdateTarget"
  | "agentUpdateError"
>;

export function isAgentUpdateBusy(state?: AgentUpdateState): boolean {
  return state === "pending" || state === "updating" || state === "restarting";
}

export function getAgentVersionView(
  node: VersionNodeLike,
  controllerRevision?: string,
): AgentVersionView {
  if (node.status === "waiting" || !node.managed) {
    return {
      status: "hidden",
      version: "",
      label: "",
      outdated: false,
      busy: false,
      canAutoUpgrade: false,
      tooltip: "",
    };
  }

  const rawVersion = (node.agentVersion || "").trim();
  const ctrl = (controllerRevision || "").trim();
  const ctrlRelease = isReleaseTag(ctrl);
  const cmp = ctrlRelease ? compareSemver(rawVersion, ctrl) : null;
  const outdated =
    ctrlRelease && (rawVersion === "" || (cmp !== null && cmp < 0));

  const state = node.agentUpdateState || "";
  const busy = outdated && isAgentUpdateBusy(state);
  const failed = outdated && state === "failed";
  const canAutoUpgrade =
    outdated &&
    node.status === "online" &&
    Boolean(node.agentUpdateCapable) &&
    !busy;

  if (busy) {
    const target = node.agentUpdateTarget || ctrl;
    const stage =
      state === "restarting"
        ? "重启中…"
        : state === "updating"
          ? "升级中…"
          : "排队升级…";
    return {
      status: "updating",
      version: rawVersion,
      label: stage,
      outdated: true,
      busy: true,
      canAutoUpgrade: false,
      tooltip: `正在将 Agent 从 ${rawVersion || "旧版"} 升级至 ${target}`,
    };
  }

  if (failed) {
    const errText = node.agentUpdateError
      ? `：${node.agentUpdateError}`
      : "";
    return {
      status: "failed",
      version: rawVersion,
      label: rawVersion ? `旧版 ${rawVersion}` : "升级失败",
      outdated: true,
      busy: false,
      canAutoUpgrade,
      tooltip: `Agent 升级至 ${node.agentUpdateTarget || ctrl} 失败${errText}`,
    };
  }

  if (outdated) {
    const label = rawVersion ? `旧版 ${rawVersion}` : "旧版 Agent";
    const hint = node.agentUpdateCapable
      ? `主控版本 ${ctrl}，当前运行 ${rawVersion || "旧版"}，支持在线升级`
      : `主控版本 ${ctrl}，当前运行 ${rawVersion || "旧版"}（该版本不支持在线自动升级，需先手动升级一次）`;
    return {
      status: "outdated",
      version: rawVersion,
      label,
      outdated: true,
      busy: false,
      canAutoUpgrade,
      tooltip: hint,
    };
  }

  if (rawVersion) {
    const isDev = !isReleaseTag(rawVersion);
    return {
      status: isDev ? "dev" : "current",
      version: rawVersion,
      label: rawVersion,
      outdated: false,
      busy: false,
      canAutoUpgrade: false,
      tooltip: ctrlRelease
        ? `Agent 版本 ${rawVersion}（与主控 ${ctrl} 一致）`
        : `Agent 版本 ${rawVersion}`,
    };
  }

  return {
    status: "dev",
    version: "",
    label: "旧版 Agent",
    outdated: false,
    busy: false,
    canAutoUpgrade: false,
    tooltip: "该 Agent 未上报构建版本号（早于支持版本核对的发行版）",
  };
}
