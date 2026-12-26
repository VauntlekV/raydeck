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
