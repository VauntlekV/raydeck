import type { ManagedExitIPStrategy } from "./types";

export type ExitIpBindingMode = "none" | "v4_only" | "v6_only" | "dual";

export function getExitIpBindingMode(
  outboundIpv4?: string,
  outboundIpv6?: string,
): ExitIpBindingMode {
  const hasV4 = Boolean(outboundIpv4?.trim());
  const hasV6 = Boolean(outboundIpv6?.trim());
  if (hasV4 && hasV6) return "dual";
  if (hasV4) return "v4_only";
  if (hasV6) return "v6_only";
  return "none";
}

export function isDualStackExitStrategy(
  strategy: ManagedExitIPStrategy,
): boolean {
  return (
    strategy === "auto" ||
    strategy === "ipv4_first" ||
    strategy === "ipv6_first"
  );
}

export function isExitStrategyLocked(
  outboundIpv4?: string,
  outboundIpv6?: string,
): boolean {
  const mode = getExitIpBindingMode(outboundIpv4, outboundIpv6);
  return mode === "v4_only" || mode === "v6_only";
}

export function resolveEffectiveExitStrategy(
  strategy: ManagedExitIPStrategy,
  outboundIpv4?: string,
  outboundIpv6?: string,
): ManagedExitIPStrategy {
  if (strategy === "warp") return "warp";
  return reconcileExitStrategy(strategy, outboundIpv4, outboundIpv6);
}

export function reconcileExitStrategy(
  preferredStrategy: ManagedExitIPStrategy,
  outboundIpv4?: string,
  outboundIpv6?: string,
): ManagedExitIPStrategy {
  const mode = getExitIpBindingMode(outboundIpv4, outboundIpv6);
  if (mode === "v4_only") return "ipv4_only";
  if (mode === "v6_only") return "ipv6_only";
  if (mode === "dual") {
    return isDualStackExitStrategy(preferredStrategy)
      ? preferredStrategy
      : "auto";
  }
  return preferredStrategy;
}

export type QuickApplyExitIpInput = {
  ip: string;
  isIPv6: boolean;
  isBindable: boolean;
  preferredStrategy: ManagedExitIPStrategy;
  current: {
    address: string;
    listenIp: string;
    ipStrategy: ManagedExitIPStrategy;
    outboundIpv4: string;
    outboundIpv6: string;
  };
  availablePublicIps: {
    v4: string[];
    v6: string[];
  };
  bindableByFamily: {
    v4: string[];
    v6: string[];
  };
};

export type QuickApplyExitIpResult = {
  address: string;
  listenIp: string;
  ipStrategy: ManagedExitIPStrategy;
  outboundIpv4: string;
  outboundIpv6: string;
};

export function applyQuickExitIp(
  input: QuickApplyExitIpInput,
): QuickApplyExitIpResult {
  const {
    ip,
    isIPv6,
    isBindable,
    preferredStrategy,
    current,
    availablePublicIps,
    bindableByFamily,
  } = input;

  const next: QuickApplyExitIpResult = {
    address: current.address,
    listenIp: current.listenIp,
    ipStrategy: current.ipStrategy,
    outboundIpv4: current.outboundIpv4,
    outboundIpv6: current.outboundIpv6,
  };

  if (isIPv6) {
    if (!current.address.trim()) {
      const preferredV4 = bindableByFamily.v4[0] ?? availablePublicIps.v4[0];
      next.address = preferredV4 ?? ip;
    }
    if (!isBindable) {
      return next;
    }
    if (current.ipStrategy !== "warp") {
      next.outboundIpv6 = ip;
      next.ipStrategy = reconcileExitStrategy(
        preferredStrategy,
        next.outboundIpv4,
        next.outboundIpv6,
      );
    }
    if (
      bindableByFamily.v4.length === 0 &&
      bindableByFamily.v6.length > 1
    ) {
      next.listenIp = ip;
    }
    return next;
  }

  next.address = ip;
  if (!isBindable) {
    return next;
  }
  if (current.ipStrategy !== "warp") {
    next.outboundIpv4 = ip;
    next.ipStrategy = reconcileExitStrategy(
      preferredStrategy,
      next.outboundIpv4,
      next.outboundIpv6,
    );
  }
  if (bindableByFamily.v6.length === 0 && bindableByFamily.v4.length > 1) {
    next.listenIp = ip;
  }
  return next;
}
