import type {
  ManagedExit,
  Member,
  NodeDetail,
  NodeDetailHostedExit,
  NodeDetailInbound,
  NodeDetailMember,
  NodeDetailOutbound,
  NodeInfo,
  NodeRoutingView,
  Outbound,
  Route,
  RoutingRule,
  Seat,
} from "../types";

export function buildFallbackDetail(
  node: NodeInfo,
  routes: Route[],
  seats: Seat[],
  members: Member[],
  exits: ManagedExit[],
  outbounds: Outbound[],
  rules: RoutingRule[],
  nodeRouting: NodeRoutingView[],
): NodeDetail {
  const localRoutes = routes.filter((r) => r.nodeId === node.id);
  const routeById = new Map(localRoutes.map((r) => [r.id, r]));
  const memberById = new Map(members.map((m) => [m.id, m]));
  const exitById = new Map(exits.map((e) => [e.id, e]));
  const outboundByTag = new Map(outbounds.map((o) => [o.tag, o]));
  const routingView = nodeRouting.find((v) => v.nodeId === node.id);

  const activeByRoute = new Map<string, number>();
  const backupByRoute = new Map<string, number>();
  const detailMembers: NodeDetailMember[] = [];

  for (const s of seats) {
    const member = memberById.get(s.memberId);
    const pushMember = (
      routeId: string,
      binding: NodeDetailMember["binding"],
      exitPolicy: string,
    ) => {
      const r = routeById.get(routeId);
      if (!r) return;
      detailMembers.push({
        memberId: s.memberId,
        nickname: member?.nickname || s.memberId,
        note: member?.note || "",
        seatId: s.id,
        groupId: s.groupId,
        routeId: r.id,
        inboundTag: r.inboundTag,
        binding,
        exitPolicy: exitPolicy || "direct",
        syncState: s.syncState,
        paused: s.paused,
        reasons: s.reasons || [],
        quotaBytes: s.quotaBytes,
        remainingBytes: s.remainingBytes,
        uploadBytes: s.uploadBytes,
        downloadBytes: s.downloadBytes,
        expiresAt: s.expiresAt,
      });
    };

    if (s.current && routeById.has(s.current.routeId)) {
      activeByRoute.set(
        s.current.routeId,
        (activeByRoute.get(s.current.routeId) ?? 0) + 1,
      );
      pushMember(s.current.routeId, "main", s.current.exitPolicy);
    }
    if (s.pending && routeById.has(s.pending.routeId)) {
      pushMember(s.pending.routeId, "pending", s.pending.exitPolicy);
    }
    const backupRouteIds = new Map<string, string>();
    if (s.current?.backupRouteId && routeById.has(s.current.backupRouteId)) {
      backupRouteIds.set(s.current.backupRouteId, s.current.exitPolicy);
    }
    if (s.pending?.backupRouteId && routeById.has(s.pending.backupRouteId)) {
      if (!backupRouteIds.has(s.pending.backupRouteId))
        backupRouteIds.set(s.pending.backupRouteId, s.pending.exitPolicy);
    }
    for (const [bid, policy] of backupRouteIds) {
      backupByRoute.set(bid, (backupByRoute.get(bid) ?? 0) + 1);
      if (bid !== s.current?.routeId && bid !== s.pending?.routeId)
        pushMember(bid, "backup", policy);
    }
  }

  const bindingRank: Record<NodeDetailMember["binding"], number> = {
    main: 0,
    pending: 1,
    backup: 2,
  };
  detailMembers.sort(
    (a, b) =>
      bindingRank[a.binding] - bindingRank[b.binding] ||
      a.nickname.localeCompare(b.nickname, "zh-CN") ||
      a.groupId.localeCompare(b.groupId),
  );

  const inbounds: NodeDetailInbound[] = localRoutes.map((r) => ({
    routeId: r.id,
    groupId: r.groupId,
    inboundTag: r.inboundTag,
    protocol: r.protocol || "vless",
    host: r.host,
    port: r.port,
    listen: "",
    serverPort: 0,
    transport: r.transport || "tcp",
    clientFlow: r.clientFlow || "",
    sni: r.sni || "",
    publishState: "",
    publishVersion: 0,
    portError: "",
    activeSeats: activeByRoute.get(r.id) ?? 0,
    backupSeats: backupByRoute.get(r.id) ?? 0,
  }));

  const liveByTag = new Map(
    (routingView?.liveOutbounds || []).map((p) => [p.tag, p]),
  );

  const detailOutbounds: NodeDetailOutbound[] = (
    routingView?.desiredOutbounds ?? [
      { id: "", tag: "direct", name: "直连", protocol: "freedom", address: "", port: 0, builtin: true },
      { id: "", tag: "block", name: "阻断", protocol: "blackhole", address: "", port: 0, builtin: true },
      ...outbounds
        .filter((o) => o.nodeIds.includes(node.id))
        .map((o) => ({
          id: o.id,
          tag: o.tag,
          name: o.name,
          protocol: o.protocol,
          address: o.address,
          port: o.port,
          builtin: false,
        })),
    ]
  ).map((d) => {
    const ob = outboundByTag.get(d.tag);
    const managedExit = ob?.managedExitId
      ? exitById.get(ob.managedExitId)
      : undefined;
    const probe = liveByTag.get(d.tag);
    return {
      id: d.id,
      tag: d.tag,
      name: d.name,
      protocol: d.protocol,
      address: d.address,
      port: d.port,
      source: d.builtin
        ? "builtin"
        : ob?.source === "managed" || managedExit
          ? "managed"
          : "external",
      managedExitId: ob?.managedExitId || undefined,
      exitNodeId: managedExit?.nodeId || undefined,
      builtin: d.builtin,
      probed: Boolean(probe),
      reachable: probe?.reachable ?? false,
      latencyMs: probe?.latencyMs ?? 0,
      loss: probe?.loss,
      samples: probe?.samples,
      txBps: probe?.txBps,
      rxBps: probe?.rxBps,
      checkedAt: probe?.checkedAt ?? 0,
      error: probe?.error || undefined,
    };
  });

  const hostedExits: NodeDetailHostedExit[] = exits
    .filter((e) => e.nodeId === node.id)
    .map((e) => {
      const ob = outbounds.find((o) => o.managedExitId === e.id);
      return {
        id: e.id,
        name: e.name,
        tag: e.tag,
        protocol: e.protocol,
        listenIp: e.listenIp || "",
        listenPort: e.listenPort,
        address: e.address,
        ipStrategy: e.ipStrategy,
        outboundIpv4: e.outboundIpv4 || "",
        outboundIpv6: e.outboundIpv6 || "",
        whitelistEnabled: e.whitelistEnabled ?? true,
        whitelistMode: e.whitelistMode ?? "all_edges",
        whitelistExtraIps: e.whitelistExtraIps ?? [],
        effectiveWhitelistIps: e.effectiveWhitelistIps ?? [],
        syncState: e.syncState ?? "",
        enabled: e.enabled,
        deployedEdgeIds: ob?.nodeIds ?? [],
      };
    });

  const fallbackRules =
    routingView?.desiredRules ??
    rules
      .filter((r) => r.nodeIds.includes(node.id))
      .sort((a, b) => a.priority - b.priority)
      .map((r) => ({
        id: r.id,
        priority: r.priority,
        name: r.name,
        enabled: r.enabled,
        outboundTag: r.outboundTag,
        domains: r.domains,
        ips: r.ips,
        ports: r.ports,
        network: r.network,
        protocols: r.protocols,
        inboundTags: r.inboundTags,
        memberIds: r.memberIds,
        memberNames: r.memberIds.map((id) => memberById.get(id)?.nickname || id),
        resolvedUsers: [],
        activeOnNode: r.enabled,
        skipReason: r.enabled ? "" : "规则已停用",
      }));

  return {
    id: node.id,
    certificateId: node.certificateId,
    region: node.region ?? "",
    regionManual: node.regionManual,
    role: node.role || "edge",
    status: node.status,
    major: node.major,
    minor: node.minor,
    lastSeen: node.lastSeen,
    managed: node.managed,
    publisher: node.publisher,
    routingCapable: Boolean(node.routingCapable),
    coreCapable: Boolean(node.coreCapable),
    telemetryCapable: Boolean(node.telemetryCapable),
    agentUpdateCapable: Boolean(node.agentUpdateCapable),
    exitCapable: Boolean(node.exitCapable),
    firewallWhitelistCapable: Boolean(node.firewallWhitelistCapable),
    publicIps: node.publicIps ?? [],
    localIps: node.localIps ?? [],
    agentVersion: node.agentVersion ?? "",
    agentUpdateState: node.agentUpdateState ?? "",
    agentUpdateTarget: node.agentUpdateTarget ?? "",
    agentUpdateError: node.agentUpdateError ?? "",
    agentUpdateAt: node.agentUpdateAt ?? 0,
    firewall: {
      capable: Boolean(node.firewallCapable),
      state: node.firewallState ?? "",
      reportedAt: 0,
      error: "",
      managedPorts: [],
      whitelistedPorts: [],
      conflicts: node.firewallConflicts ?? [],
    },
    inbounds,
    outbounds: detailOutbounds,
    hostedExits,
    routing: {
      routingCapable: Boolean(routingView?.routingCapable ?? node.routingCapable),
      defaultOutboundCapable: routingView?.defaultOutboundCapable,
      syncState:
        routingView?.syncState ?? (node.routingCapable ? "dirty" : "unsupported"),
      releaseVersion: routingView?.releaseVersion ?? 0,
      reportedAt: routingView?.reportedAt ?? 0,
      probePending: Boolean(routingView?.probePending),
      lastError: routingView?.lastError ?? "",
      defaultOutbound: routingView?.defaultOutbound,
      defaultOutboundActive: routingView?.defaultOutboundActive,
      defaultOutboundSkipReason: routingView?.defaultOutboundSkipReason || "",
      rules: fallbackRules,
    },
    members: detailMembers,
  };
}
