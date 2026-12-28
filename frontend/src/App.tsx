import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertCircle,
  CheckCircle2,
  Info,
  LogOut,
  Search,
} from "lucide-react";
import { BrandMark } from "./components/BrandMark";
import type {
  FirewallTakeoverItem,
  ManagedExit,
  Member,
  MemberLinkSummary,
  NavPageId,
  NodeCarrierRoutesView,
  NodeInfo,
  NodeRemoval,
  NodeRole,
  NodeRoutingView,
  Outbound,
  OwnerInfo,
  ProbeNode,
  Route,
  RoutingRule,
  Seat,
  StatsTrendMonth,
  SystemInfo,
  ThemeMode,
  ToastItem,
  Transfer,
  UpdateState,
} from "./types";
import {
  ApiError,
  DAY,
  GiB,
  Unauthorized,
  applyMemberGroupRoutes,
  buildOutboundConfigJson,
  formatRevision,
  hasAvailableUpdate,
  isExpiringSeat,
  isLowQuotaSeat,
  loadCarrierRoutes,
  loadInitialData,
  loadMonitor,
  loadOwnerInfo,
  loadRoutingNodes,
  probeNodeCarrierRoutes,
  probeNodeRouting,
  reorderOutbounds,
  reorderRoutingRules,
  request,
  setAgentAutoUpdate,
  setNodeDefaultOutbound,
  syncAllRouting,
  syncNodeExits,
  syncNodeRouting,
  takeoverNodeFirewall,
  triggerBatchAgentUpdate,
  triggerNodeAgentUpdate,
  updateNodeMeta,
  updateOutboundNodes,
} from "./api";
import { OverviewPage } from "./pages/OverviewPage";
import type { ManagedExitDraft } from "./pages/ExitsPage";
import type { OutboundDraft, RuleDraft } from "./pages/RoutingPage";
import { LoginPage } from "./pages/LoginPage";
import { UpdateModal } from "./components/UpdateModal";
import {
  buildReorderedRuleIds,
  buildSplitRuleOrder,
  removeNodeFromRuleIds,
  sortRulesByPriority,
} from "./routingScope";

const MembersPage = lazy(() =>
  import("./pages/MembersPage").then((m) => ({ default: m.MembersPage })),
);
const NodesPage = lazy(() =>
  import("./pages/NodesPage").then((m) => ({ default: m.NodesPage })),
);
const RoutesPage = lazy(() =>
  import("./pages/RoutesPage").then((m) => ({ default: m.RoutesPage })),
);
const ExitsPage = lazy(() =>
  import("./pages/ExitsPage").then((m) => ({ default: m.ExitsPage })),
);
const RoutingPage = lazy(() =>
  import("./pages/RoutingPage").then((m) => ({ default: m.RoutingPage })),
);
const SubscriptionsPage = lazy(() =>
  import("./pages/SubscriptionsPage").then((m) => ({
    default: m.SubscriptionsPage,
  })),
);
const OpsSettingsPage = lazy(() =>
  import("./pages/OpsSettingsPage").then((m) => ({
    default: m.OpsSettingsPage,
  })),
);
import {
  NavStrip,
  ThemeRocker,
  getSavedThemeMode,
  resolveTheme,
  transitionTheme,
  useAnimatedPresence,
} from "./components/Motion";

const NAV_ORDER: NavPageId[] = [
  "overview",
  "members",
  "nodes",
  "routes",
  "exits",
  "routing",
  "subscriptions",
  "ops",
];

type AnimatedToast = ToastItem & { exiting?: boolean };

export function App() {
  const [auth, setAuth] = useState<
    "checking" | "loggedOut" | "loggingIn" | "loggedIn" | "loggingOut"
  >("checking");
  const [shellEntrance, setShellEntrance] = useState(false);
  const [loginNotice, setLoginNotice] = useState("");
  const authTimerRef = useRef<number | null>(null);
  const pageRef = useRef<NavPageId>("overview");

  const [page, setPage] = useState<NavPageId>("overview");
  const [opsInitialTab, setOpsInitialTab] = useState<
    "xray" | "backup" | "admin" | "audit" | "system"
  >("xray");
  const [navDir, setNavDir] = useState<1 | -1>(1);
  const [memberInitialFilter, setMemberInitialFilter] = useState<string>("all");
  const [selectedMemberId, setSelectedMemberId] = useState<string>("");

  const [members, setMembers] = useState<Member[]>([]);
  const [seats, setSeats] = useState<Seat[]>([]);
  const [nodes, setNodes] = useState<NodeInfo[]>([]);
  const [probes, setProbes] = useState<ProbeNode[]>([]);
  const [routes, setRoutes] = useState<Route[]>([]);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [managedExits, setManagedExits] = useState<ManagedExit[]>([]);
  const [focusExitId, setFocusExitId] = useState<string | null>(null);
  const [links, setLinks] = useState<MemberLinkSummary[]>([]);
  const [outbounds, setOutbounds] = useState<Outbound[]>([]);
  const [rules, setRules] = useState<RoutingRule[]>([]);
  const [nodeRouting, setNodeRouting] = useState<NodeRoutingView[]>([]);
  const [carrierRoutes, setCarrierRoutes] = useState<NodeCarrierRoutesView[]>([]);
  const [trend, setTrend] = useState<StatsTrendMonth[]>([]);
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [owner, setOwner] = useState<OwnerInfo | null>(null);

  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateState, setUpdateState] = useState<UpdateState | null>(null);
  const notifiedUpdateRef = useRef<string>("");

  const [theme, setTheme] = useState<ThemeMode>(() => getSavedThemeMode());
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState("");
  const [toasts, setToasts] = useState<AnimatedToast[]>([]);
  const cmdPresence = useAnimatedPresence(cmdOpen, 170);

  const navigateTo = useCallback((nextPage: NavPageId) => {
    pageRef.current = nextPage;
    setPage((prev) => {
      if (prev === nextPage) return prev;
      const fromIdx = NAV_ORDER.indexOf(prev);
      const toIdx = NAV_ORDER.indexOf(nextPage);
      setNavDir(toIdx >= fromIdx ? 1 : -1);
      return nextPage;
    });
  }, []);

  useEffect(() => {
    return () => {
      if (authTimerRef.current !== null) {
        window.clearTimeout(authTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", resolveTheme(theme));
    try {
      localStorage.setItem("raydeck-theme", theme);
    } catch {
      // ignore storage failure
    }
  }, [theme]);

  // Live-track OS color scheme when set to "system"
  useEffect(() => {
    if (theme !== "system" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onSystemChange = () => {
      transitionTheme("system", "system", setTheme);
    };
    mq.addEventListener("change", onSystemChange);
    return () => mq.removeEventListener("change", onSystemChange);
  }, [theme]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((v) => !v);
        setCmdQuery("");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const dismissToast = useCallback((id: string) => {
    let shouldSchedule = false;
    setToasts((prev) => {
      const target = prev.find((t) => t.id === id);
      if (!target || target.exiting) return prev;
      shouldSchedule = true;
      return prev.map((t) => (t.id === id ? { ...t, exiting: true } : t));
    });
    if (shouldSchedule) {
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 200);
    }
  }, []);

  const toast = useCallback(
    (message: string, tone: ToastItem["tone"] = "info") => {
      const id = `${Date.now()}-${Math.random()}`;
      setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
      window.setTimeout(() => dismissToast(id), 3600);
    },
    [dismissToast],
  );

  const handleApiError = useCallback(
    (err: unknown, fallback = "操作失败") => {
      if (err instanceof Unauthorized) {
        setAuth("loggedOut");
        setLoginNotice("会话已过期，请重新登录");
        return;
      }
      toast(err instanceof Error ? err.message : fallback, "error");
    },
    [toast],
  );

  const refreshProbes = useCallback(async (configured?: boolean) => {
    if (configured === false) return;
    try {
      const res = await loadMonitor();
      setProbes(res.nodes || []);
    } catch {
      // monitor disabled or unreachable
    }
  }, []);

  const probeRevision = useRef({ routing: 0, carrier: 0, firewall: 0 });
  const probeTimers = useRef(new Set<number>());
  useEffect(() => {
    if (auth !== "loggedIn") return;
    const timers = probeTimers.current;
    return () => {
      timers.forEach(clearTimeout);
      timers.clear();
      probeRevision.current = { routing: 0, carrier: 0, firewall: 0 };
    };
  }, [auth]);

  const loadAndApplyAll = useCallback(async () => {
    const revision = probeRevision.current;
    const routing = ++revision.routing;
    const carrier = ++revision.carrier;
    const firewall = ++revision.firewall;
    try {
      const data = await loadInitialData();
      setMembers(data.members);
      setRoutes(data.routes);
      setSeats(data.seats);
      setNodes((prev) => {
        if (revision === probeRevision.current && firewall === revision.firewall) {
          return data.nodes;
        }
        // Preserve optimistic takeoverPending flags if a takeover raced with an earlier refresh.
        const pendingByNode = new Map<string, Set<string>>();
        for (const n of prev) {
          const set = new Set(
            (n.firewallConflicts ?? [])
              .filter((c) => c.takeoverPending)
              .map((c) => `${c.port}/${c.protocol}`),
          );
          if (set.size > 0) pendingByNode.set(n.id, set);
        }
        return data.nodes.map((n) => {
          const pending = pendingByNode.get(n.id);
          if (!pending || !n.firewallConflicts?.length) return n;
          return {
            ...n,
            firewallConflicts: n.firewallConflicts.map((c) =>
              pending.has(`${c.port}/${c.protocol}`)
                ? { ...c, takeoverPending: true }
                : c,
            ),
          };
        });
      });
      setTransfers(data.transfers);
      setOutbounds(data.outbounds);
      setRules(data.rules);
      setManagedExits(data.exits);
      setLinks(data.links);
      setTrend(data.trend);
      setSystem(data.system);
      setOwner(data.owner);
      if (revision === probeRevision.current) {
        if (routing === revision.routing && data.nodeRouting)
          setNodeRouting(data.nodeRouting);
        if (carrier === revision.carrier && data.carrierRoutes)
          setCarrierRoutes(data.carrierRoutes);
      }
      if (data.updateState) {
        setUpdateState((prev) =>
          prev?.status === "running" ? prev : data.updateState,
        );
        if (
          hasAvailableUpdate(data.updateState) &&
          notifiedUpdateRef.current !== data.updateState.latest
        ) {
          notifiedUpdateRef.current = data.updateState.latest;
          toast(
            `检测到主控新版本 ${formatRevision(data.updateState.latest)}`,
            "info",
          );
        }
      }
      setSelectedMemberId((prev) => {
        if (prev && data.members.some((m) => m.id === prev)) return prev;
        return data.members[0]?.id ?? "";
      });
      if (
        data.system?.monitorConfigured &&
        (pageRef.current === "overview" || pageRef.current === "nodes")
      ) {
        void refreshProbes(true);
      }
      return data;
    } catch (err) {
      if (err instanceof Unauthorized) {
        setAuth("loggedOut");
        setLoginNotice("会话已失效，请重新登录");
      }
      return null;
    }
  }, [refreshProbes, toast]);

  const refreshAll = useCallback(async () => {
    await loadAndApplyAll();
  }, [loadAndApplyAll]);

  // Check session on mount
  useEffect(() => {
    let live = true;
    request("session")
      .then(() => {
        if (!live) return;
        setShellEntrance(true);
        setAuth("loggedIn");
        void refreshAll();
      })
      .catch(() => {
        if (live) setAuth("loggedOut");
      });
    return () => {
      live = false;
    };
  }, [refreshAll]);

  // Periodic background refresh when logged in (paused while tab is hidden)
  useEffect(() => {
    if (auth !== "loggedIn") return;
    const timer = setInterval(() => {
      if (!document.hidden) void refreshAll();
    }, 15_000);
    const onVis = () => {
      if (!document.hidden) void refreshAll();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [auth, refreshAll]);

  // Live probe telemetry polling on Overview & Nodes views
  useEffect(() => {
    if (auth !== "loggedIn" || !system?.monitorConfigured) return;
    if (page !== "overview" && page !== "nodes") return;
    void refreshProbes(true);
    const timer = setInterval(() => {
      if (!document.hidden) void refreshProbes(true);
    }, 10_000);
    return () => clearInterval(timer);
  }, [auth, page, system?.monitorConfigured, refreshProbes]);

  const alertSeatCount = useMemo(
    () =>
      seats.filter(
        (s) =>
          !s.reasons.includes("expired") &&
          (s.review || isExpiringSeat(s) || isLowQuotaSeat(s)),
      ).length,
    [seats],
  );
  const dirtyRoutingCount = nodeRouting.filter(
    (n) => n.syncState === "dirty",
  ).length;

  const hasUpdate = hasAvailableUpdate(updateState);
  const currentVersionLabel = formatRevision(system?.revision);

  /* ========= Member & Seat Handlers ========= */

  const handleAddMember = async (nickname: string, note: string) => {
    try {
      const res = await request<{ id: string }>("admin/members", "POST", {
        nickname,
        note,
      });
      await refreshAll();
      setSelectedMemberId(res.id);
      toast(`已添加车友「${nickname}」`, "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleRenameMember = async (id: string, nickname: string, note: string) => {
    try {
      await request("admin/members/" + encodeURIComponent(id), "PATCH", {
        nickname,
        note,
      });
      await refreshAll();
      toast("车友信息已更新", "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleDeleteMemberItem = async (kind: "members" | "seats", id: string) => {
    try {
      await request(`admin/${kind}/${encodeURIComponent(id)}`, "DELETE");
      await refreshAll();
      toast(kind === "members" ? "已删除车友，订阅和查询链接已作废" : "已删除车位，历史账单已保留", "info");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleCreateSeat = async (p: {
    memberId: string;
    groupId: string;
    quotaGiB: number;
    days: number;
    ipLimit: number | null;
    routeIds: string[];
    backupRouteId: string;
  }) => {
    try {
      const expiresAt = p.days <= 0 ? 0 : Date.now() + p.days * DAY;
      const quotaBytes = p.quotaGiB <= 0 ? 0 : Math.round(p.quotaGiB * GiB);
      if (p.routeIds.length > 0) {
        await applyMemberGroupRoutes(p.memberId, {
          groupId: p.groupId,
          addRouteIds: p.routeIds,
          removeSeatIds: [],
          quotaBytes,
          expiresAt,
          ipLimit: p.ipLimit,
          backupRouteId:
            p.routeIds.length === 1 && p.backupRouteId ? p.backupRouteId : null,
          exitPolicy: "direct",
        });
        await refreshAll();
        toast(
          p.routeIds.length > 1
            ? `已一次性下放 ${p.groupId} 分组下的 ${p.routeIds.length} 条线路车位`
            : `已开通 ${p.groupId} 车位并下发线路`,
          "success",
        );
        return true;
      }
      await request<{ id: string }>("admin/seats", "POST", {
        memberId: p.memberId,
        groupId: p.groupId,
        quotaBytes,
        ipLimit: p.ipLimit,
        expiresAt,
      });
      await refreshAll();
      toast(`已开通 ${p.groupId} 待分配车位`, "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleUpdateGroupRoutes = async (p: {
    memberId: string;
    groupId: string;
    addRouteIds: string[];
    removeSeatIds: string[];
    quotaGiB: number;
    days: number;
    ipLimit: number | null;
  }) => {
    try {
      const payload: Parameters<typeof applyMemberGroupRoutes>[1] = {
        groupId: p.groupId,
        addRouteIds: p.addRouteIds,
        removeSeatIds: p.removeSeatIds,
      };
      if (p.addRouteIds.length > 0) {
        payload.quotaBytes = p.quotaGiB <= 0 ? 0 : Math.round(p.quotaGiB * GiB);
        payload.expiresAt = p.days <= 0 ? 0 : Date.now() + p.days * DAY;
        payload.ipLimit = p.ipLimit;
        payload.exitPolicy = "direct";
      }
      const res = await applyMemberGroupRoutes(p.memberId, payload);
      await refreshAll();
      const parts: string[] = [];
      if (res.createdSeatIds.length > 0) {
        parts.push(`新增下放 ${res.createdSeatIds.length} 条线路`);
      }
      if (res.retiredSeatIds.length > 0) {
        parts.push(`移除 ${res.retiredSeatIds.length} 个车位`);
      }
      toast(
        `${p.groupId} 分组线路已更新${parts.length > 0 ? `（${parts.join("，")}）` : ""}`,
        "success",
      );
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleRenewSeat = async (seat: Seat, addDays: number) => {
    try {
      const expired = seat.reasons.includes("expired");
      const nextExpires =
        addDays <= 0
          ? 0
          : (expired || seat.expiresAt === 0 ? Date.now() : seat.expiresAt) +
            addDays * DAY;
      await request(
        "admin/seats/" + encodeURIComponent(seat.id) + "/renewals",
        "POST",
        {
          expectedExpiresAt: seat.expiresAt,
          expiresAt: nextExpires,
        },
      );
      await refreshAll();
      toast(
        addDays <= 0
          ? "已设为长期有效"
          : seat.expiresAt === 0
            ? `已改为 ${addDays} 天有效期`
            : `续费成功 (+${addDays} 天)`,
        "success",
      );
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleAdjustQuota = async (
    seat: Seat,
    newQuotaGiB: number,
    isDefault: boolean,
  ) => {
    try {
      const quotaBytes = newQuotaGiB <= 0 ? 0 : Math.round(newQuotaGiB * GiB);
      if (isDefault) {
        await request(
          "admin/seats/" + encodeURIComponent(seat.id) + "/default-quota",
          "PUT",
          { quotaBytes },
        );
      } else {
        await request(
          "admin/seats/" + encodeURIComponent(seat.id) + "/quota",
          "PUT",
          {
            startsAt: seat.startsAt,
            expectedBytes: seat.quotaBytes,
            quotaBytes,
          },
        );
      }
      await refreshAll();
      toast(
        quotaBytes === 0
          ? `${isDefault ? "默认额度" : "本期额度"}已设为无限`
          : `${isDefault ? "默认额度" : "本期额度"}已调整为 ${newQuotaGiB} GiB`,
        "success",
      );
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleUpdateResetDay = async (seatId: string, dayOfMonth: number) => {
    try {
      await request(
        "admin/seats/" + encodeURIComponent(seatId) + "/reset-day",
        "PUT",
        { dayOfMonth },
      );
      await refreshAll();
      toast(`重置日期已设为每月 ${dayOfMonth} 号`, "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleUpdateIpLimit = async (seatId: string, ipLimit: number | null) => {
    try {
      await request(
        "admin/seats/" + encodeURIComponent(seatId) + "/ip-limit",
        "PUT",
        { ipLimit },
      );
      await refreshAll();
      toast(`IP 上限已设为 ${ipLimit ?? "不限"}`, "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleTogglePause = async (seat: Seat) => {
    try {
      const next = !seat.paused;
      await request(
        "admin/seats/" + encodeURIComponent(seat.id) + "/pause",
        "PUT",
        { paused: next },
      );
      await refreshAll();
      toast(next ? "车位已暂停" : "车位已恢复", "info");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleAssignRoute = async (
    seat: Seat,
    routeId: string,
    backupRouteId: string | null,
  ) => {
    try {
      if (seat.current) {
        await request(
          "admin/assignments/" +
            encodeURIComponent(seat.current.id) +
            "/backup",
          "PUT",
          { backupRouteId },
        );
        await refreshAll();
        toast("备用线路已更新", "success");
      } else {
        await request(
          "admin/seats/" + encodeURIComponent(seat.id) + "/assignments",
          "POST",
          {
            routeId,
            backupRouteId,
            exitPolicy: "direct",
          },
        );
        await refreshAll();
        toast("已提交线路分配申请", "success");
      }
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleConfirmProposal = async (proposalId: string) => {
    try {
      await request(
        "admin/proposals/" +
          encodeURIComponent(proposalId) +
          "/simulate-confirm",
        "POST",
      );
      await refreshAll();
      toast("已确认分配并生效", "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleCancelProposal = async (proposalId: string) => {
    try {
      await request(
        "admin/proposals/" + encodeURIComponent(proposalId),
        "DELETE",
      );
      await refreshAll();
      toast("已取消分配申请", "info");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleSwitchRoute = async (
    seat: Seat,
    targetRouteId: string,
  ) => {
    if (!seat.current) return false;
    try {
      const reqId = `tr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const res = await request<{ request: string; state: string }[]>(
        "admin/transfers",
        "POST",
        [
          {
            request: reqId,
            source: seat.current.id,
            route: targetRouteId,
            exit: "direct",
          },
        ],
      );
      await refreshAll();
      const outcome = res[0]?.state;
      if (outcome === "rejected") {
        toast("切换未受理：请确认源节点与目标节点均在线且支持托管切换", "warning");
        return false;
      }
      toast("线路已切换，旧节点授权将自动撤权；请提醒车友在客户端刷新原订阅（地址不变）", "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleRevokeAssignment = async (assignmentId: string) => {
    try {
      await request(
        "admin/assignments/" + encodeURIComponent(assignmentId),
        "DELETE",
      );
      await refreshAll();
      toast("已收回该车位的线路", "warning");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  /* ========= Node & Route Handlers ========= */

  const handleRegisterNode = async (
    id: string,
    region: string,
    role: NodeRole,
  ) => {
    try {
      await request("admin/nodes", "POST", { id, region, role });
      await refreshAll();
      toast(`已预登记服务器 ${id}`, "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleUpdateNodeMeta = async (
    id: string,
    patch: { id?: string; region?: string; role?: NodeRole },
  ) => {
    try {
      await updateNodeMeta(id, patch);
      await refreshAll();
      if (patch.role) {
        const label =
          patch.role === "edge"
            ? "线路机"
            : patch.role === "exit"
              ? "落地机"
              : "双角色";
        toast(`${id} 已切换为${label}`, "info");
      } else {
        toast(`已更新 ${patch.id ?? id}`, "success");
      }
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleRemoveNode = async (id: string, links?: NodeRemoval) => {
    try {
      await request(
        "admin/nodes/" + encodeURIComponent(id) + (links ? "" : "/registration"),
        "DELETE",
        links && {
          routes: links.routes.map((r) => r.id),
          exits: links.exits.map((e) => e.id),
          bindings: links.bindings,
          settle: true,
        },
      );
      await refreshAll();
      if (!links) toast(`已取消登记 ${id}`, "info");
      return true;
    } catch (err) {
      if (links && !(err instanceof Unauthorized)) throw err;
      handleApiError(err);
      return false;
    }
  };

  const handleAddRoute = async (payload: {
    nodeId: string;
    inboundTag: string;
    groupId: string;
  }) => {
    try {
      const res = await request<{ id: string }>("admin/routes", "POST", payload);
      await refreshAll();
      toast(`已添加线路 ${payload.nodeId} / ${payload.inboundTag}`, "success");
      return res.id;
    } catch (err) {
      handleApiError(err);
      return null;
    }
  };

  const handleMoveSeat = async (id: string, payload: object) => {
    try {
      await request("admin/seats/" + encodeURIComponent(id), "PATCH", payload);
      await refreshAll();
      toast("已更新车位归属", "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleDeleteRoute = async (routeId: string) => {
    try {
      await request("admin/routes/" + encodeURIComponent(routeId), "DELETE");
      await refreshAll();
      toast("已删除线路；支持入站同步的服务器将排队移除原 Xray 入站", "info");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  /* ========= Managed Exits Handlers ========= */

  const describeExitSyncToast = (
    actionLabel: string,
    name: string,
    saved?: ManagedExit,
  ) => {
    switch (saved?.syncState) {
      case "pending":
        return `${actionLabel}落地「${name}」，已同步出口并排队下发至落地机`;
      case "applied":
        return `${actionLabel}落地「${name}」，配置已是最新并已通知更新白名单`;
      case "dirty":
        return `${actionLabel}落地「${name}」，已同步出口，落地机当前离线或繁忙，恢复后将自动同步`;
      case "unsupported":
        return `${actionLabel}落地「${name}」，已同步为出口（该节点 Agent 暂不支持落地配置同步）`;
      case "failed":
        return `${actionLabel}落地「${name}」，落地机同步失败，请在落地页查看错误并重试`;
      default:
        return `${actionLabel}落地「${name}」并已同步出口`;
    }
  };

  const handleAddExit = async (draft: ManagedExitDraft) => {
    try {
      const res = await request<{ id: string }>("admin/exits", "POST", draft);
      const data = await loadAndApplyAll();
      const saved = data?.exits.find((e) => e.id === res.id);
      toast(
        describeExitSyncToast("已添加", draft.name, saved),
        saved?.syncState === "dirty" || saved?.syncState === "unsupported"
          ? "info"
          : "success",
      );
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleUpdateExit = async (id: string, draft: ManagedExitDraft) => {
    try {
      await request("admin/exits/" + encodeURIComponent(id), "PUT", draft);
      const data = await loadAndApplyAll();
      const saved = data?.exits.find((e) => e.id === id);
      toast(
        describeExitSyncToast("已保存", draft.name, saved),
        saved?.syncState === "dirty" || saved?.syncState === "unsupported"
          ? "info"
          : "success",
      );
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleDeleteExit = async (id: string) => {
    try {
      await request("admin/exits/" + encodeURIComponent(id), "DELETE");
      await refreshAll();
      toast("已删除落地，受影响的落地机将在空闲或上线后自动清理旧配置", "info");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleSyncNodeExits = async (nodeId: string) => {
    try {
      await syncNodeExits(nodeId);
      await refreshAll();
      toast(`已向 ${nodeId} 排队同步落地配置`, "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  /* ========= Outbounds & Routing Handlers ========= */

  const handleAddOutbound = async (draft: OutboundDraft) => {
    try {
      await request("admin/outbounds", "POST", draft);
      await refreshAll();
      toast(`已添加出口「${draft.name}」`, "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleUpdateOutbound = async (
    ob: Outbound,
    draft: Omit<OutboundDraft, "nodeIds" | "configJson">,
  ) => {
    try {
      const protocol =
        draft.protocol === "ss2022" ? "shadowsocks" : draft.protocol;
      await request("admin/outbounds/" + encodeURIComponent(ob.id), "PUT", {
        tag: draft.tag,
        name: draft.name,
        protocol,
        address: draft.address,
        port: draft.port,
        credential: draft.credential,
        configJson: buildOutboundConfigJson(draft, ob.configJson),
        remark: ob.remark || "",
        nodeIds: ob.nodeIds,
      });
      await refreshAll();
      toast(`已更新出口「${draft.name}」`, "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleUpdateOutboundNodes = async (ob: Outbound, nodeIds: string[]) => {
    try {
      await updateOutboundNodes(ob.id, nodeIds);
      await refreshAll();
      toast(
        nodeIds.length > 0
          ? `已将「${ob.name}」绑定至 ${nodeIds.length} 台线路机，请同步路由使其生效`
          : `已清空「${ob.name}」的部署线路机，请同步路由使其生效`,
        "success",
      );
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleDeleteOutbound = async (id: string) => {
    try {
      await request("admin/outbounds/" + encodeURIComponent(id), "DELETE");
      await refreshAll();
      toast("已删除出口", "info");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleReorderOutbounds = async (orderedIds: string[]) => {
    try {
      await reorderOutbounds(orderedIds);
      await refreshAll();
    } catch (err) {
      handleApiError(err);
    }
  };

  const probeNodes = async (nodeIds: string[], kind: "routing" | "carrier") => {
    if (!nodeIds.length) return;
    const revision = probeRevision.current;
    const carrier = kind === "carrier";
    const dirtyRoutingIds = !carrier
      ? nodeIds.filter((id) => {
          const rv = nodeRouting.find((item) => item.nodeId === id);
          if (!rv) return false;
          if (rv.syncState !== "dirty" && rv.syncState !== "failed") return false;
          const liveTags = new Set(rv.liveOutbounds.map((o) => o.tag));
          return rv.desiredOutbounds.some(
            (o) => o.tag !== "direct" && o.tag !== "block" && !liveTags.has(o.tag),
          );
        })
      : [];
    if (!carrier && dirtyRoutingIds.length === nodeIds.length) {
      toast(
        `${dirtyRoutingIds.join("、")} 尚未同步最新路由，新出口尚未写入节点配置，请先执行「同步路由」再探测`,
        "warning",
      );
      return;
    }
    const send = carrier ? probeNodeCarrierRoutes : probeNodeRouting;
    const results = await Promise.allSettled(nodeIds.map((id) => send(id)));
    if (revision !== probeRevision.current) return;
    const expired = results.find((r) => r.status === "rejected" && r.reason instanceof Unauthorized);
    if (expired?.status === "rejected") return handleApiError(expired.reason);
    const sent = new Set(nodeIds.filter((_, i) => results[i].status === "fulfilled"));
    const label = carrier ? "三网回程" : "出口";
    if (!sent.size) {
      const firstErr = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      const msg =
        firstErr?.reason instanceof ApiError
          ? firstErr.reason.message
          : `${label}探测下发失败，请检查主控与节点状态`;
      toast(msg, "error");
      return;
    }
    const failed = nodeIds.length - sent.size;
    const dirtyNote =
      dirtyRoutingIds.length > 0
        ? `（${dirtyRoutingIds.join("、")} 有未同步新出口，需先同步路由）`
        : "";
    toast(
      `已向 ${sent.size} 台服务器下发${label}探测` +
        (failed ? `，${failed} 台失败` : "") +
        dirtyNote,
      failed || dirtyRoutingIds.length > 0 ? "warning" : "info",
    );
    revision[kind]++;
    if (carrier) {
      setCarrierRoutes((prev) => {
        const existing = new Set(prev.map((item) => item.nodeId));
        const updated = prev.map((item) =>
          sent.has(item.nodeId) ? { ...item, probePending: true } : item,
        );
        for (const id of sent) {
          if (!existing.has(id)) {
            updated.push({ nodeId: id, probedAt: 0, probePending: true, routes: [] });
          }
        }
        return updated;
      });
    }
    for (const delay of carrier ? [2500, 6000] : [1800]) {
      const timer = window.setTimeout(async () => {
        probeTimers.current.delete(timer);
        const seq = ++revision[kind];
        const current = () => revision === probeRevision.current && seq === revision[kind];
        try {
          if (carrier) {
            const next = await loadCarrierRoutes();
            if (current()) setCarrierRoutes(next);
          } else {
            const next = await loadRoutingNodes();
            if (current()) setNodeRouting(next);
          }
        } catch (err) {
          if (current() && err instanceof Unauthorized) handleApiError(err);
        }
      }, delay);
      probeTimers.current.add(timer);
    }
  };
  const handleProbeOutboundNodes = (ids: string[]) => probeNodes(ids, "routing");
  const handleProbeCarrierRoutes = (ids: string[]) => probeNodes(ids, "carrier");

  const handleToggleAgentAutoUpdate = async (enabled: boolean) => {
    try {
      await setAgentAutoUpdate(enabled);
      setSystem((prev) => (prev ? { ...prev, agentAutoUpdate: enabled } : prev));
      toast(
        enabled
          ? "已开启主控升级后自动更新 Agent"
          : "已关闭自动更新 Agent（仍可手动升级）",
        "success",
      );
      if (enabled) {
        void refreshAll();
      }
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleUpgradeAgent = async (nodeId: string) => {
    try {
      await triggerNodeAgentUpdate(nodeId);
      setNodes((prev) =>
        prev.map((n) =>
          n.id === nodeId
            ? {
                ...n,
                agentUpdateState: "pending",
                agentUpdateTarget: system?.revision || n.agentUpdateTarget,
                agentUpdateError: "",
              }
            : n,
        ),
      );
      toast(`已向 ${nodeId} 下发 Agent 升级任务`, "info");
      window.setTimeout(() => void refreshAll(), 4000);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleUpgradeAllAgents = async () => {
    try {
      const res = await triggerBatchAgentUpdate();
      if (!res.queued.length) {
        toast("当前没有可在线升级的旧版 Agent", "info");
        return;
      }
      const queuedSet = new Set(res.queued);
      setNodes((prev) =>
        prev.map((n) =>
          queuedSet.has(n.id)
            ? {
                ...n,
                agentUpdateState: "pending",
                agentUpdateTarget: system?.revision || n.agentUpdateTarget,
                agentUpdateError: "",
              }
            : n,
        ),
      );
      toast(
        `已向 ${res.queued.length} 台服务器下发 Agent 升级` +
          (res.skipped.length ? `（跳过 ${res.skipped.length} 台进行中）` : ""),
        "success",
      );
      window.setTimeout(() => void refreshAll(), 4000);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleTakeoverFirewall = async (
    nodeId: string,
    ports: FirewallTakeoverItem[],
  ): Promise<boolean> => {
    const succeeded: FirewallTakeoverItem[] = [];
    let failed = false;
    for (let i = 0; i < ports.length; i += 64) {
      const batch = ports.slice(i, i + 64);
      try {
        await takeoverNodeFirewall(nodeId, batch);
        succeeded.push(...batch);
      } catch (err) {
        failed = true;
        handleApiError(err);
      }
    }
    if (succeeded.length === 0) return false;
    probeRevision.current.firewall += 1;
    const pendingKeys = new Set(succeeded.map((p) => `${p.port}/${p.protocol}`));
    setNodes((prev) =>
      prev.map((n) =>
        n.id === nodeId
          ? {
              ...n,
              firewallConflicts: (n.firewallConflicts ?? []).map((c) =>
                pendingKeys.has(`${c.port}/${c.protocol}`)
                  ? { ...c, takeoverPending: true }
                  : c,
              ),
            }
          : n,
      ),
    );
    const labels = succeeded.map((p) => `${p.port}/${p.protocol}`).join("、");
    toast(
      `已同意 ${nodeId} 接管 ${labels} 的 UFW 规则，等待服务器同步`,
      failed ? "warning" : "info",
    );
    for (const delay of [2200, 5200]) {
      const timer = window.setTimeout(() => {
        probeTimers.current.delete(timer);
        void refreshAll();
      }, delay);
      probeTimers.current.add(timer);
    }
    return !failed;
  };

  const edgeNodeIds = useMemo(
    () =>
      nodes
        .filter((n) => (n.role || "edge") !== "exit" && n.status !== "waiting")
        .map((n) => n.id),
    [nodes],
  );

  const handleAddRule = async (draft: RuleDraft) => {
    try {
      const targetNodeIds = draft.nodeIds;
      await request("admin/routing-rules", "POST", {
        name: draft.name,
        enabled: true,
        outboundTag: draft.outboundTag,
        domains: draft.domains,
        ips: draft.ips,
        ports: draft.ports,
        network: "",
        protocols: draft.protocols,
        inboundTags: [],
        remark: "",
        nodeIds: targetNodeIds,
        memberIds: draft.memberIds,
        autoAttachOutbound: Boolean(draft.autoAttachOutbound),
      });
      await refreshAll();
      toast(`已添加规则「${draft.name}」`, "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleUpdateRule = async (rule: RoutingRule, draft: RuleDraft) => {
    try {
      await request("admin/routing-rules/" + encodeURIComponent(rule.id), "PUT", {
        name: draft.name,
        enabled: rule.enabled,
        priority: rule.priority,
        outboundTag: draft.outboundTag,
        domains: draft.domains,
        ips: draft.ips,
        ports: draft.ports,
        network: rule.network || "",
        protocols: draft.protocols,
        inboundTags: rule.inboundTags || [],
        remark: rule.remark || "",
        nodeIds: draft.nodeIds,
        memberIds: draft.memberIds,
        autoAttachOutbound: Boolean(draft.autoAttachOutbound),
      });
      await refreshAll();
      toast(`已保存规则「${draft.name}」`, "success");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleSplitRuleForNode = async (
    sourceRule: RoutingRule,
    targetNodeId: string,
    draft: RuleDraft,
  ) => {
    let createdId = "";
    try {
      const remainingNodes = removeNodeFromRuleIds(
        sourceRule.nodeIds,
        targetNodeId,
      );
      if (remainingNodes.length === 0) {
        return await handleUpdateRule(sourceRule, {
          ...draft,
          nodeIds: [targetNodeId],
        });
      }
      const created = await request<{ id: string }>("admin/routing-rules", "POST", {
        name: draft.name,
        enabled: sourceRule.enabled,
        outboundTag: draft.outboundTag,
        domains: draft.domains,
        ips: draft.ips,
        ports: draft.ports,
        network: sourceRule.network || "",
        protocols: draft.protocols,
        inboundTags: sourceRule.inboundTags || [],
        remark: sourceRule.remark || "",
        nodeIds: [targetNodeId],
        memberIds: draft.memberIds,
        autoAttachOutbound: Boolean(draft.autoAttachOutbound),
      });
      createdId = created?.id || "";
      await request(
        "admin/routing-rules/" + encodeURIComponent(sourceRule.id),
        "PUT",
        {
          name: sourceRule.name,
          enabled: sourceRule.enabled,
          priority: sourceRule.priority,
          outboundTag: sourceRule.outboundTag,
          domains: sourceRule.domains,
          ips: sourceRule.ips,
          ports: sourceRule.ports,
          network: sourceRule.network || "",
          protocols: sourceRule.protocols,
          inboundTags: sourceRule.inboundTags || [],
          remark: sourceRule.remark || "",
          nodeIds: remainingNodes,
          memberIds: sourceRule.memberIds,
        },
      );
      if (createdId) {
        const nextOrder = buildSplitRuleOrder(rules, sourceRule.id, createdId);
        await reorderRoutingRules(nextOrder).catch(() => {});
      }
      await refreshAll();
      toast(`已为 ${targetNodeId} 拆分独立规则「${draft.name}」`, "success");
      return true;
    } catch (err) {
      if (createdId) {
        await request(
          "admin/routing-rules/" + encodeURIComponent(createdId),
          "DELETE",
        ).catch(() => {});
        await refreshAll().catch(() => {});
      }
      handleApiError(err);
      return false;
    }
  };

  const handleDetachRuleFromNode = async (
    rule: RoutingRule,
    nodeId: string,
  ) => {
    try {
      const remainingNodes = removeNodeFromRuleIds(rule.nodeIds, nodeId);
      await request("admin/routing-rules/" + encodeURIComponent(rule.id), "PUT", {
        name: rule.name,
        enabled: rule.enabled,
        priority: rule.priority,
        outboundTag: rule.outboundTag,
        domains: rule.domains,
        ips: rule.ips,
        ports: rule.ports,
        network: rule.network || "",
        protocols: rule.protocols,
        inboundTags: rule.inboundTags || [],
        remark: rule.remark || "",
        nodeIds: remainingNodes,
        memberIds: rule.memberIds,
      });
      await refreshAll();
      toast(`已将规则「${rule.name}」从 ${nodeId} 移出`, "info");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleAssignRuleOutbound = async (
    rule: RoutingRule,
    outboundTag: string,
    options?: { autoAttachOutbound?: boolean },
  ) => {
    if (rule.outboundTag === outboundTag && !options?.autoAttachOutbound) {
      toast(`「${rule.name}」当前已是 ${outboundTag}`, "info");
      return;
    }
    await handleUpdateRule(rule, {
      name: rule.name,
      outboundTag,
      domains: rule.domains,
      ips: rule.ips,
      ports: rule.ports,
      protocols: rule.protocols,
      nodeIds: rule.nodeIds,
      memberIds: rule.memberIds,
      autoAttachOutbound: options?.autoAttachOutbound,
    });
  };

  const handleToggleRule = async (rule: RoutingRule) => {
    try {
      await request("admin/routing-rules/" + encodeURIComponent(rule.id), "PUT", {
        name: rule.name,
        enabled: !rule.enabled,
        priority: rule.priority,
        outboundTag: rule.outboundTag,
        domains: rule.domains,
        ips: rule.ips,
        ports: rule.ports,
        network: rule.network || "",
        protocols: rule.protocols,
        inboundTags: rule.inboundTags || [],
        remark: rule.remark || "",
        nodeIds: rule.nodeIds,
        memberIds: rule.memberIds,
      });
      await refreshAll();
      toast("已切换规则状态", "info");
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleDeleteRule = async (id: string) => {
    try {
      await request("admin/routing-rules/" + encodeURIComponent(id), "DELETE");
      await refreshAll();
      toast("已删除规则", "info");
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleMoveRule = async (
    id: string,
    dir: -1 | 1,
    visibleRuleIds?: string[],
  ) => {
    const scopeIds =
      visibleRuleIds && visibleRuleIds.length > 0
        ? visibleRuleIds
        : sortRulesByPriority(rules).map((r) => r.id);
    const nextOrder = buildReorderedRuleIds(rules, scopeIds, id, dir);
    if (!nextOrder) return;
    try {
      await reorderRoutingRules(nextOrder);
      await refreshAll();
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleSetDefaultOutbound = async (
    nodeIds: string[],
    outboundTag: string,
    options?: { autoAttachOutbound?: boolean },
  ) => {
    const targets = Array.from(new Set(nodeIds.filter(Boolean)));
    if (targets.length === 0) return false;
    const autoAttach = options?.autoAttachOutbound ?? true;
    const succeeded: string[] = [];
    const failed: Array<{ nodeId: string; error: unknown }> = [];
    for (const nodeId of targets) {
      try {
        await setNodeDefaultOutbound(nodeId, outboundTag, autoAttach);
        succeeded.push(nodeId);
      } catch (err) {
        if (err instanceof Unauthorized) {
          handleApiError(err);
          return false;
        }
        failed.push({ nodeId, error: err });
      }
    }
    const refreshed = await loadAndApplyAll();
    const routingRefreshed = Boolean(refreshed && refreshed.nodeRouting);
    if (failed.length === 0) {
      if (!routingRefreshed) {
        toast(
          targets.length === 1
            ? `已提交 ${targets[0]} 默认出口修改，但刷新路由状态失败，请手动刷新确认`
            : `已提交 ${targets.length} 台服务器默认出口修改，但刷新路由状态失败，请手动刷新确认`,
          "warning",
        );
        return false;
      }
      if (targets.length === 1) {
        toast(
          outboundTag === "direct"
            ? `已将 ${targets[0]} 默认出口恢复为 direct（同步后生效）`
            : `已将 ${targets[0]} 默认出口改为 ${outboundTag}（同步后生效）`,
          "success",
        );
      } else {
        toast(
          outboundTag === "direct"
            ? `已将 ${targets.length} 台服务器默认出口恢复为 direct（同步后生效）`
            : `已将 ${targets.length} 台服务器默认出口改为 ${outboundTag}（同步后生效）`,
          "success",
        );
      }
      return true;
    }
    if (succeeded.length > 0) {
      const failedNodes = failed.map((item) => item.nodeId).join("、");
      const refreshNote = routingRefreshed ? "" : "（状态刷新失败，请手动刷新）";
      toast(
        `已更新 ${succeeded.length}/${targets.length} 台服务器默认出口，以下节点失败：${failedNodes}${refreshNote}`,
        "warning",
      );
      return false;
    }
    handleApiError(failed[0].error);
    return false;
  };

  const handleSyncRoutingNode = async (nodeId: string) => {
    try {
      await syncNodeRouting(nodeId);
      await refreshAll();
      toast(`已向 ${nodeId} 下发路由同步，生效后将自动探测`, "success");
      const revision = probeRevision.current;
      for (const delay of [2200, 5200]) {
        const timer = window.setTimeout(async () => {
          probeTimers.current.delete(timer);
          if (revision !== probeRevision.current) return;
          const seq = ++revision.routing;
          try {
            const next = await loadRoutingNodes();
            if (revision === probeRevision.current && seq === revision.routing) {
              setNodeRouting(next);
            }
          } catch (err) {
            if (revision === probeRevision.current && err instanceof Unauthorized) {
              handleApiError(err);
            }
          }
        }, delay);
        probeTimers.current.add(timer);
      }
      return true;
    } catch (err) {
      handleApiError(err);
      return false;
    }
  };

  const handleSyncAllDirty = async () => {
    try {
      const res = await syncAllRouting();
      await refreshAll();
      toast(
        res.synced.length > 0
          ? `已下发同步至 ${res.synced.length} 台节点`
          : "所有可用节点已是最新配置",
        "success",
      );
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleLoginSuccess = useCallback(() => {
    if (authTimerRef.current !== null) {
      window.clearTimeout(authTimerRef.current);
    }
    setAuth("loggingIn");
    setLoginNotice("");
    authTimerRef.current = window.setTimeout(() => {
      authTimerRef.current = null;
      setShellEntrance(true);
      setAuth("loggedIn");
      void refreshAll();
    }, 210);
  }, [refreshAll]);

  const handleLogout = async () => {
    if (authTimerRef.current !== null) {
      window.clearTimeout(authTimerRef.current);
    }
    setCmdOpen(false);
    setAuth("loggingOut");
    try {
      await request("session", "DELETE");
    } catch {
      // ignore
    }
    authTimerRef.current = window.setTimeout(() => {
      authTimerRef.current = null;
      setShellEntrance(false);
      pageRef.current = "overview";
      setPage("overview");
      setAuth("loggedOut");
      setLoginNotice("已退出登录");
    }, 190);
  };

  const navItems: { id: NavPageId; label: string; badge?: number }[] = [
    { id: "overview", label: "概览" },
    { id: "members", label: "车友与车位", badge: alertSeatCount || undefined },
    { id: "nodes", label: "服务器" },
    { id: "routes", label: "线路" },
    { id: "exits", label: "落地" },
    {
      id: "routing",
      label: "出口与分流",
      badge: dirtyRoutingCount || undefined,
    },
    { id: "subscriptions", label: "订阅" },
    { id: "ops", label: "系统" },
  ];

  const cmdItems = useMemo(() => {
    const q = cmdQuery.trim().toLowerCase();
    const list = [
      ...(
        [
          { mode: "light" as ThemeMode, label: "切换到日光模式" },
          { mode: "system" as ThemeMode, label: "主题跟随系统（自动）" },
          { mode: "dark" as ThemeMode, label: "切换到暗夜模式" },
        ]
          .filter((item) => item.mode !== theme)
          .map((item) => ({
            id: `cmd-theme-${item.mode}`,
            group: "外观",
            title: item.label,
            run: () => transitionTheme(item.mode, theme, setTheme),
          }))
      ),
      {
        id: "cmd-logout",
        group: "账号",
        title: "退出登录",
        run: () => void handleLogout(),
      },
      {
        id: "cmd-update",
        group: "版本",
        title: `检查主控更新 (${currentVersionLabel})`,
        run: () => setUpdateModalOpen(true),
      },
      {
        id: "cmd-backup",
        group: "系统",
        title: "数据备份与异地拉取",
        run: () => {
          setOpsInitialTab("backup");
          navigateTo("ops");
        },
      },
      ...navItems.map((n) => ({
        id: `nav-${n.id}`,
        group: "页面",
        title: n.label,
        run: () => navigateTo(n.id),
      })),
      ...members.map((m) => ({
        id: `m-${m.id}`,
        group: "车友",
        title: m.nickname,
        run: () => {
          setSelectedMemberId(m.id);
          navigateTo("members");
        },
      })),
      ...nodes.map((n) => ({
        id: `n-${n.id}`,
        group: "节点",
        title: n.region ? `${n.id} (${n.region})` : n.id,
        run: () => navigateTo("nodes"),
      })),
    ];
    return q
      ? list.filter((i) => i.title.toLowerCase().includes(q))
      : list.slice(0, 12);
  }, [cmdQuery, members, nodes, theme, currentVersionLabel, navigateTo]);

  if (auth === "checking") {
    return (
      <div className="login-shell" data-phase="enter">
        <div className="login-card">
          <div className="login-card-head">
            <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <BrandMark animated />
              <span className="hw-wordmark">RAYDECK</span>
            </div>
            <span className="spec-tag mono">连接中</span>
          </div>
          <div className="login-card-body">
            <div className="login-notice hw-loading-box">正在验证机主会话…</div>
          </div>
        </div>
      </div>
    );
  }

  if (auth === "loggedOut" || auth === "loggingIn") {
    return (
      <LoginPage
        notice={loginNotice}
        theme={theme}
        phase={auth === "loggingIn" ? "exiting" : "enter"}
        onToggleTheme={setTheme}
        onLoginSuccess={handleLoginSuccess}
      />
    );
  }

  return (
    <div
      className="hw-shell"
      data-phase={
        auth === "loggingOut"
          ? "exiting"
          : shellEntrance
            ? "entering"
            : "ready"
      }
    >
      <header className="hw-topbar">
        <div className="hw-topbar-inner">
          <div className="hw-brand">
            <span className="hw-screw" />
            <div className="hw-wordmark">
              <BrandMark />
              <span>RAYDECK</span>
              <span className="hw-power-led" />
            </div>
            <button
              className={`hw-version-btn${hasUpdate ? " has-update" : ""}`}
              onClick={() => setUpdateModalOpen(true)}
              title="点击检查主控版本与签名更新"
            >
              <span>{currentVersionLabel}</span>
              {hasUpdate && <span className="hw-version-badge">有更新</span>}
            </button>
          </div>

          <NavStrip as="nav" activeKey={page} ariaLabel="Main navigation">
            {navItems.map((item) => (
              <button
                key={item.id}
                className={`hw-nav-key${page === item.id ? " active" : ""}`}
                aria-current={page === item.id ? "page" : undefined}
                onClick={() => {
                  navigateTo(item.id);
                  if (item.id === "members") setMemberInitialFilter("all");
                }}
              >
                {page === item.id && <span className="nav-dot" />}
                <span>{item.label}</span>
                {item.badge !== undefined && (
                  <span key={`${item.id}-${item.badge}`} className="hw-alert-num">
                    {item.badge}
                  </span>
                )}
              </button>
            ))}
          </NavStrip>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              flexShrink: 0,
            }}
          >
            <ThemeRocker theme={theme} onChange={setTheme} />
            <button
              className="key key-sm"
              onClick={() => {
                setCmdOpen(true);
                setCmdQuery("");
              }}
              title="快速跳转 (⌘K)"
            >
              <Search size={13} /> <span className="mono">⌘K</span>
            </button>
            <button
              className="key key-icon"
              style={{ width: 28, height: 28 }}
              onClick={() => void handleLogout()}
              title="退出登录"
              aria-label="退出登录"
            >
              <LogOut size={13} />
            </button>
            <span className="hw-screw" />
          </div>
        </div>
      </header>

      <div className="hw-body">
        <div
          key={page}
          className="page-stage"
          data-dir={navDir > 0 ? "forward" : "backward"}
        >
          <Suspense
            fallback={
              <div className="hw-scroll">
                <div className="hw-container" />
              </div>
            }
          >
          {page === "overview" && (
            <OverviewPage
              members={members}
              seats={seats}
              nodes={nodes}
              probes={probes}
              monitorConfigured={Boolean(system?.monitorConfigured)}
              trend={trend}
              transfers={transfers}
              onNavigate={(nextPage, filter) => {
                if (filter) setMemberInitialFilter(filter);
                navigateTo(nextPage);
              }}
              onJumpToSeat={(memberId) => {
                setSelectedMemberId(memberId);
                setMemberInitialFilter("all");
                navigateTo("members");
              }}
            />
          )}

          {page === "members" && (
            <MembersPage
              key={memberInitialFilter}
              members={members}
              seats={seats}
              routes={routes}
              nodes={nodes}
              links={links}
              publicOrigin={system?.publicOrigin || ""}
              initialFilter={memberInitialFilter}
              selectedMemberId={selectedMemberId}
              onSelectMember={setSelectedMemberId}
              onOpenPublicOriginSettings={() => {
                setOpsInitialTab("system");
                navigateTo("ops");
              }}
              onAddMember={handleAddMember}
              onRenameMember={handleRenameMember}
              onDeleteMemberItem={handleDeleteMemberItem}
              onMoveSeat={handleMoveSeat}
              onCreateSeat={handleCreateSeat}
              onUpdateGroupRoutes={handleUpdateGroupRoutes}
              onRenewSeat={handleRenewSeat}
              onAdjustQuota={handleAdjustQuota}
              onUpdateResetDay={handleUpdateResetDay}
              onUpdateIpLimit={handleUpdateIpLimit}
              onTogglePause={handleTogglePause}
              onAssignRoute={handleAssignRoute}
              onConfirmProposal={handleConfirmProposal}
              onCancelProposal={handleCancelProposal}
              onSwitchRoute={handleSwitchRoute}
              onRevokeAssignment={handleRevokeAssignment}
              onRefresh={refreshAll}
              onToast={toast}
            />
          )}

          {page === "nodes" && (
            <NodesPage
              nodes={nodes}
              members={members}
              seats={seats}
              routes={routes}
              exits={managedExits}
              outbounds={outbounds}
              rules={rules}
              nodeRouting={nodeRouting}
              carrierRoutes={carrierRoutes}
              probes={probes}
              enrollmentEnabled={Boolean(system?.enrollmentEnabled)}
              controllerRevision={system?.revision}
              agentAutoUpdate={system?.agentAutoUpdate ?? true}
              onRegisterNode={handleRegisterNode}
              onUpdateNodeMeta={handleUpdateNodeMeta}
              onRemoveNode={handleRemoveNode}
              onProbeOutboundNodes={handleProbeOutboundNodes}
              onProbeCarrierRoutes={handleProbeCarrierRoutes}
              onSyncRoutingNode={handleSyncRoutingNode}
              onToggleAgentAutoUpdate={handleToggleAgentAutoUpdate}
              onUpgradeAgent={handleUpgradeAgent}
              onUpgradeAllAgents={handleUpgradeAllAgents}
              onTakeoverFirewall={handleTakeoverFirewall}
              onRefreshProbes={async () => {
                await refreshAll();
                await refreshProbes(system?.monitorConfigured);
              }}
              onToast={toast}
            />
          )}

          {page === "routes" && (
            <RoutesPage
              nodes={nodes}
              routes={routes}
              seats={seats}
              onAddRoute={handleAddRoute}
              onDeleteRoute={handleDeleteRoute}
              onTakeoverFirewall={handleTakeoverFirewall}
              onRefresh={refreshAll}
              onToast={toast}
            />
          )}

          {page === "exits" && (
            <ExitsPage
              nodes={nodes}
              routes={routes}
              exits={managedExits}
              outbounds={outbounds}
              rules={rules}
              focusExitId={focusExitId}
              onClearFocus={() => setFocusExitId(null)}
              onAddExit={handleAddExit}
              onUpdateExit={handleUpdateExit}
              onDeleteExit={handleDeleteExit}
              onSyncNodeExits={handleSyncNodeExits}
              onGoRouting={() => navigateTo("routing")}
              onToast={toast}
            />
          )}

          {page === "routing" && (
            <RoutingPage
              outbounds={outbounds}
              rules={rules}
              nodes={nodes}
              nodeRouting={nodeRouting}
              members={members}
              onAddOutbound={handleAddOutbound}
              onUpdateOutbound={handleUpdateOutbound}
              onDeleteOutbound={handleDeleteOutbound}
              onReorderOutbounds={handleReorderOutbounds}
              onUpdateOutboundNodes={handleUpdateOutboundNodes}
              onProbeOutboundNodes={handleProbeOutboundNodes}
              onJumpToManagedExit={(exitId) => {
                setFocusExitId(exitId);
                navigateTo("exits");
              }}
              onAssignRuleOutbound={handleAssignRuleOutbound}
              onAddRule={handleAddRule}
              onUpdateRule={handleUpdateRule}
              onSplitRuleForNode={handleSplitRuleForNode}
              onDetachRuleFromNode={handleDetachRuleFromNode}
              onDeleteRule={handleDeleteRule}
              onToggleRule={handleToggleRule}
              onMoveRule={handleMoveRule}
              onSetDefaultOutbound={handleSetDefaultOutbound}
              onSyncNodeRouting={handleSyncRoutingNode}
              onSyncAllDirty={handleSyncAllDirty}
              onToast={toast}
            />
          )}

          {page === "subscriptions" && (
            <SubscriptionsPage
              members={members}
              seats={seats}
              links={links}
              publicOrigin={system?.publicOrigin || ""}
              onOpenPublicOriginSettings={() => {
                setOpsInitialTab("system");
                navigateTo("ops");
              }}
              onRefresh={refreshAll}
              onToast={toast}
            />
          )}

          {page === "ops" && (
            <OpsSettingsPage
              owner={owner}
              system={system}
              updateState={updateState}
              initialTab={opsInitialTab}
              onOpenUpdateModal={() => setUpdateModalOpen(true)}
              onOwnerChanged={async () => {
                const next = await loadOwnerInfo().catch(() => null);
                if (next) setOwner(next);
                await refreshAll();
              }}
              onLogout={handleLogout}
              onToast={toast}
            />
          )}
          </Suspense>
        </div>
      </div>

      <UpdateModal
        open={updateModalOpen}
        onClose={() => setUpdateModalOpen(false)}
        currentRevision={system?.revision || "dev"}
        initialState={updateState}
        onStateChange={setUpdateState}
        onToast={toast}
      />

      {cmdPresence.mounted && (
        <div
          className="modal-backdrop"
          data-state={cmdPresence.state}
          onMouseDown={(e) =>
            e.target === e.currentTarget &&
            cmdPresence.state === "open" &&
            setCmdOpen(false)
          }
        >
          <div className="cmd-box" data-state={cmdPresence.state}>
            <div className="cmd-input-wrap">
              <Search size={17} />
              <input
                className="cmd-input"
                autoFocus
                placeholder="输入页面、车友昵称或节点..."
                value={cmdQuery}
                onChange={(e) => setCmdQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setCmdOpen(false);
                  if (e.key === "Enter" && cmdItems[0]) {
                    cmdItems[0].run();
                    setCmdOpen(false);
                  }
                }}
              />
              <span className="spec-tag mono">ESC</span>
            </div>
            <div className="cmd-list">
              {cmdItems.map((item, idx) => (
                <button
                  key={item.id}
                  className="cmd-item"
                  style={{ "--stagger": idx } as React.CSSProperties}
                  onClick={() => {
                    item.run();
                    setCmdOpen(false);
                  }}
                >
                  <span>{item.title}</span>
                  <span className="spec-tag">{item.group}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="toast-stack">
        {toasts.map((t) => (
          <div
            key={t.id}
            data-state={t.exiting ? "closing" : "open"}
            className={`toast${t.tone === "success" ? " ok" : t.tone === "warning" || t.tone === "error" ? " warn" : ""}`}
            onClick={() => dismissToast(t.id)}
            title="点击关闭"
          >
            {t.tone === "success" ? (
              <CheckCircle2
                size={20}
                color="var(--power-led)"
                style={{ flexShrink: 0 }}
              />
            ) : t.tone === "warning" || t.tone === "error" ? (
              <AlertCircle
                size={20}
                color="var(--fault)"
                style={{ flexShrink: 0 }}
              />
            ) : (
              <Info size={20} color="var(--signal)" style={{ flexShrink: 0 }} />
            )}
            <span>{t.message}</span>
            <span className="toast-progress" aria-hidden="true" />
          </div>
        ))}
      </div>
    </div>
  );
}
