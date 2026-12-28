import type { CSSProperties } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  Copy,
  Edit3,
  ExternalLink,
  History,
  Layers,
  Link2,
  Minus,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Scale,
  Search,
  Trash2,
  UserPlus,
  XCircle,
} from "lucide-react";
import type { LinkSet, Seat, SeatHistoryPeriod } from "../types";
import type { MembersPageProps } from "./MembersPageTypes";
import {
  GiB,
  daysUntil,
  formatBytes,
  formatDate,
  formatQuota,
  formatRelative,
  getResetDay,
  isExpiringSeat,
  isLowQuotaSeat,
  isUnlimitedExpiry,
  isUnlimitedQuota,
  loadMemberLinks,
  loadMemberPreview,
  loadSeatHistory,
} from "../api";
import { Drawer, Modal } from "../components/Overlays";
import { ExpandCollapse, NavStrip } from "../components/Motion";
import { UsageReviewModal } from "../components/UsageReviewModal";
import { buildMemberSubscriptionUrls } from "../publicOrigin";
import { copyToClipboard } from "../clipboard";
import { formatRouteSpecTag } from "../routeProtocol";

const IP_LIMIT_PRESETS: (number | null)[] = [null, 2, 3, 4, 5];
const MAX_GROUP_BATCH = 64;

type OccupiedRouteInfo = {
  seat: Seat;
  kind: "current" | "pending";
};

function buildMemberRouteOccupancy(memberSeats: Seat[]): Map<string, OccupiedRouteInfo> {
  const map = new Map<string, OccupiedRouteInfo>();
  for (const s of memberSeats) {
    if (s.current?.routeId) {
      map.set(s.current.routeId, { seat: s, kind: "current" });
    }
    if (s.pending?.routeId && !map.has(s.pending.routeId)) {
      map.set(s.pending.routeId, { seat: s, kind: "pending" });
    }
  }
  return map;
}

const PREVIEW_PROTO_LABELS: Record<string, string> = {
  vless: "VLESS",
  ss: "Shadowsocks",
  hysteria2: "Hysteria 2",
  hy2: "Hysteria 2",
  hysteria: "Hysteria 2",
  trojan: "Trojan",
  vmess: "VMess",
};

function decodeVmessName(uri: string): string {
  const payload = uri.slice("vmess://".length).split("#")[0].trim();
  if (!payload) return "";
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    const json = new TextDecoder("utf-8").decode(bytes);
    const parsed = JSON.parse(json) as { ps?: unknown };
    return typeof parsed.ps === "string" ? parsed.ps.trim() : "";
  } catch {
    return "";
  }
}

function parsePreviewNodes(preview: string) {
  return preview
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((uri, idx) => {
      const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(uri);
      const scheme = schemeMatch ? schemeMatch[1].toLowerCase() : "";
      const proto = scheme ? PREVIEW_PROTO_LABELS[scheme] ?? scheme.toUpperCase() : "";
      let name = "";
      if (scheme === "vmess") {
        name = decodeVmessName(uri);
      }
      if (!name) {
        const hashIdx = uri.lastIndexOf("#");
        if (hashIdx !== -1) {
          const raw = uri.slice(hashIdx + 1).trim();
          if (raw) {
            try {
              name = decodeURIComponent(raw);
            } catch {
              name = raw;
            }
          }
        }
      }
      const baseName = name || `节点 ${idx + 1}`;
      const label = proto ? `${baseName}（${proto}）` : baseName;
      return { uri, label, copyLabel: `${baseName} 节点链接` };
    });
}

function seatLed(seat: Seat): "on" | "warn" | "fault" | "off" {
  if (
    seat.review ||
    seat.reasons.includes("expired") ||
    seat.reasons.includes("exhausted") ||
    seat.reasons.includes("ip_blocked")
  )
    return "fault";
  if (seat.reasons.includes("paused")) return "off";
  if (
    seat.reasons.includes("unassigned") ||
    seat.pending ||
    isExpiringSeat(seat) ||
    isLowQuotaSeat(seat)
  )
    return "warn";
  return "on";
}

function seatStateWord(seat: Seat): string {
  if (seat.review) return "流量待核对";
  if (seat.effectiveRouteId) return "使用中";
  if (seat.pending && !seat.current) {
    if (seat.syncState === "pending") return "等待服务器确认";
    if (seat.syncState === "failed") return "下发失败待重试";
    return "待确认分配";
  }
  if (seat.reasons.includes("expired")) return "已到期";
  if (seat.reasons.includes("exhausted")) return "流量用尽";
  if (seat.reasons.includes("ip_blocked")) return "IP 超限封禁";
  if (seat.reasons.includes("unassigned")) return "未分配线路";
  if (seat.paused) return "已暂停";
  return "受限";
}

function SegmentedMeter({
  remaining,
  total,
  led,
  unlimited = false,
}: {
  remaining: number;
  total: number;
  led: "on" | "warn" | "fault" | "off";
  unlimited?: boolean;
}) {
  const isInf = unlimited || total === 0;
  const ratio = isInf
    ? 1
    : Math.max(0, Math.min(1, remaining / Math.max(1, total)));
  const litCount = isInf && led === "off" ? 0 : Math.round(ratio * 20);
  const litClass =
    led === "fault"
      ? "lit-fault"
      : led === "warn" || (!isInf && ratio <= 0.2)
        ? "lit-signal"
        : "lit-ok";

  return (
    <div
      className="seg-meter"
      title={isInf ? "不限流量" : `剩余 ${Math.round(ratio * 100)}%`}
    >
      {Array.from({ length: 20 }, (_, i) => (
        <div
          key={i}
          style={{ "--seg-i": i } as CSSProperties}
          className={`seg-cell${i < litCount ? ` ${litClass}` : ""}`}
        />
      ))}
    </div>
  );
}

export function MembersPage(props: MembersPageProps) {
  const {
    members,
    seats,
    routes,
    nodes,
    links,
    publicOrigin,
    initialFilter,
    selectedMemberId,
    onSelectMember,
    onOpenPublicOriginSettings,
    onToast,
  } = props;

  const [scope, setScope] = useState<"member" | "all">(
    initialFilter && initialFilter !== "all" ? "all" : "member",
  );
  const [search, setSearch] = useState("");
  const [allFilter, setAllFilter] = useState<string>(initialFilter || "all");
  const [expandedSeatId, setExpandedSeatId] = useState<string | null>(null);

  const [moving, setMoving] = useState<Pick<Seat, "id" | "memberId" | "groupId"> | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameVal, setRenameVal] = useState("");
  const [editNote, setEditNote] = useState("");

  // History drawer (lazy loaded)
  const [historySeatId, setHistorySeatId] = useState<string | null>(null);
  const [historyItems, setHistoryItems] = useState<SeatHistoryPeriod[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  // Usage review & settlement modal
  const [reviewSeatId, setReviewSeatId] = useState<string | null>(null);

  // Subscription drawer (lazy loaded)
  const [subDrawerMemberId, setSubDrawerMemberId] = useState<string | null>(
    null,
  );
  const [subTab, setSubTab] = useState<"links" | "vless">("links");
  const [subLink, setSubLink] = useState<{ memberId: string; data: LinkSet } | null>(null);
  const [subPreview, setSubPreview] = useState<{ memberId: string; text: string } | null>(null);
  const [subPreviewError, setSubPreviewError] = useState<string | null>(null);
  const [subLoading, setSubLoading] = useState(false);
  const subReqSeqRef = useRef(0);

  const [addMemberOpen, setAddMemberOpen] = useState(false);
  const [newMemberName, setNewMemberName] = useState("");
  const [newMemberNote, setNewMemberNote] = useState("");
  const [deletion, setDeletion] = useState<{
    kind: "members" | "seats";
    id: string;
    title: string;
    detail: string;
  } | null>(null);

  const [createSeatMemberId, setCreateSeatMemberId] = useState<string | null>(null);
  const [csGroup, setCsGroup] = useState("");
  const [csQuota, setCsQuota] = useState("100");
  const [csQuotaUnlimited, setCsQuotaUnlimited] = useState(false);
  const [csDays, setCsDays] = useState("90");
  const [csDaysUnlimited, setCsDaysUnlimited] = useState(false);
  const [csIp, setCsIp] = useState("3");
  const [csIpPrev, setCsIpPrev] = useState("3");
  const [csRouteIds, setCsRouteIds] = useState<string[]>([]);
  const [csBackup, setCsBackup] = useState("");

  // Manage routes in one group for a locked memberId (batch add / remove / quick switch)
  const [manageGroup, setManageGroup] = useState<{
    memberId: string;
    groupId: string;
  } | null>(null);
  const [mgAddRouteIds, setMgAddRouteIds] = useState<string[]>([]);
  const [mgRemoveSeatIds, setMgRemoveSeatIds] = useState<string[]>([]);
  const [mgQuota, setMgQuota] = useState("100");
  const [mgQuotaUnlimited, setMgQuotaUnlimited] = useState(false);
  const [mgDays, setMgDays] = useState("90");
  const [mgDaysUnlimited, setMgDaysUnlimited] = useState(false);
  const [mgIp, setMgIp] = useState("3");
  const [mgIpPrev, setMgIpPrev] = useState("3");

  const [quickModal, setQuickModal] = useState<
    | { kind: "renew"; seatId: string; snapshot: Seat }
    | { kind: "quota"; seatId: string; isDefault: boolean; snapshot: Seat }
    | { kind: "resetDate"; seatId: string; snapshot: Seat }
    | { kind: "assign"; seatId: string; snapshot: Seat }
    | { kind: "switch"; seatId: string; snapshot: Seat }
    | null
  >(null);
  const [qmDays, setQmDays] = useState("30");
  const [qmDaysUnlimited, setQmDaysUnlimited] = useState(false);
  const [qmQuota, setQmQuota] = useState("100");
  const [qmQuotaUnlimited, setQmQuotaUnlimited] = useState(false);
  const [qmResetDay, setQmResetDay] = useState("1");
  const [qmRoute, setQmRoute] = useState("");
  const [qmBackup, setQmBackup] = useState("");
  const [customIpSeatId, setCustomIpSeatId] = useState<string | null>(null);
  const [customIpVal, setCustomIpVal] = useState("");
  const [busy, setBusy] = useState(false);

  const routeMap = useMemo(
    () => new Map(routes.map((r) => [r.id, r])),
    [routes],
  );
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const memberMap = useMemo(
    () => new Map(members.map((m) => [m.id, m])),
    [members],
  );
  const linkMap = useMemo(
    () => new Map(links.map((l) => [l.memberId, l])),
    [links],
  );
  const groups = useMemo(
    () => Array.from(new Set(routes.map((r) => r.groupId))),
    [routes],
  );

  const seatsByMember = useMemo(() => {
    const map = new Map<string, Seat[]>();
    for (const s of seats) {
      const arr = map.get(s.memberId) ?? [];
      arr.push(s);
      map.set(s.memberId, arr);
    }
    return map;
  }, [seats]);

  const filteredMembers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return members;
    return members.filter((m) => {
      const mSeats = seatsByMember.get(m.id) ?? [];
      return (
        m.nickname.toLowerCase().includes(q) ||
        (m.note || "").toLowerCase().includes(q) ||
        mSeats.some((s) => s.groupId.toLowerCase().includes(q))
      );
    });
  }, [members, seatsByMember, search]);

  const activeMember = memberMap.get(selectedMemberId) ?? members[0];
  const activeMemberSeats = activeMember
    ? seatsByMember.get(activeMember.id) ?? []
    : [];
  const activeMemberLink = activeMember
    ? linkMap.get(activeMember.id)
    : undefined;

  const activeMemberHeldRouteMap = useMemo(
    () => buildMemberRouteOccupancy(activeMemberSeats),
    [activeMemberSeats],
  );

  const createSeatMember = createSeatMemberId
    ? memberMap.get(createSeatMemberId) ?? null
    : null;
  const createSeatMemberOccupancy = useMemo(
    () =>
      createSeatMemberId
        ? buildMemberRouteOccupancy(seatsByMember.get(createSeatMemberId) ?? [])
        : new Map<string, OccupiedRouteInfo>(),
    [createSeatMemberId, seatsByMember],
  );

  const manageGroupMember = manageGroup
    ? memberMap.get(manageGroup.memberId) ?? null
    : null;
  const manageGroupMemberSeats = useMemo(
    () =>
      manageGroup
        ? (seatsByMember.get(manageGroup.memberId) ?? []).filter(
            (s) => s.groupId === manageGroup.groupId,
          )
        : [],
    [manageGroup, seatsByMember],
  );
  const manageGroupOccupancy = useMemo(
    () => buildMemberRouteOccupancy(manageGroupMemberSeats),
    [manageGroupMemberSeats],
  );

  // Close locked modals immediately if their target member disappeared during background refresh.
  useEffect(() => {
    if (createSeatMemberId && !memberMap.has(createSeatMemberId)) {
      setCreateSeatMemberId(null);
      setCsRouteIds([]);
      onToast("目标车友已不存在，操作已取消", "warning");
    }
  }, [createSeatMemberId, memberMap, onToast]);

  useEffect(() => {
    if (manageGroup && !memberMap.has(manageGroup.memberId)) {
      setManageGroup(null);
      setMgAddRouteIds([]);
      setMgRemoveSeatIds([]);
      onToast("目标车友已不存在，操作已取消", "warning");
    }
  }, [manageGroup, memberMap, onToast]);

  const activeMemberSeatGroups = useMemo(() => {
    const grouped = new Map<string, Seat[]>();
    for (const s of activeMemberSeats) {
      const list = grouped.get(s.groupId) ?? [];
      list.push(s);
      grouped.set(s.groupId, list);
    }
    return Array.from(grouped.entries()).map(([groupId, groupSeats]) => {
      const groupRoutes = routes.filter((r) => r.groupId === groupId);
      const unheldRouteCount = groupRoutes.filter(
        (r) => !activeMemberHeldRouteMap.has(r.id),
      ).length;
      const validCount = groupSeats.filter((s) => s.effectiveRouteId).length;
      return {
        groupId,
        seats: groupSeats,
        totalRoutes: groupRoutes.length,
        unheldRouteCount,
        validCount,
      };
    });
  }, [activeMemberSeats, activeMemberHeldRouteMap, routes]);

  const openManageGroup = (memberId: string, groupId: string) => {
    const existing = (seatsByMember.get(memberId) ?? []).filter(
      (s) => s.groupId === groupId,
    );
    const ref = existing[0];
    if (ref) {
      const baseQuota = ref.defaultQuotaBytes ?? ref.quotaBytes;
      if (isUnlimitedQuota(baseQuota)) {
        setMgQuotaUnlimited(true);
        setMgQuota("100");
      } else {
        setMgQuotaUnlimited(false);
        setMgQuota(String(Math.max(1, Math.round(baseQuota / GiB))));
      }
      if (isUnlimitedExpiry(ref.expiresAt)) {
        setMgDaysUnlimited(true);
        setMgDays("90");
      } else {
        setMgDaysUnlimited(false);
        const remDays = Math.max(1, daysUntil(ref.expiresAt));
        setMgDays(String(remDays));
      }
      if (ref.ipLimit === null) {
        setMgIp("");
        setMgIpPrev("3");
      } else {
        setMgIp(String(ref.ipLimit));
        setMgIpPrev(String(ref.ipLimit));
      }
    } else {
      setMgQuota("100");
      setMgQuotaUnlimited(false);
      setMgDays("90");
      setMgDaysUnlimited(false);
      setMgIp("3");
      setMgIpPrev("3");
    }
    setMgAddRouteIds([]);
    setMgRemoveSeatIds([]);
    setManageGroup({ memberId, groupId });
  };

  const filteredAllSeats = useMemo(() => {
    const q = search.trim().toLowerCase();
    return seats.filter((s) => {
      const m = memberMap.get(s.memberId);
      if (allFilter === "active" && !s.effectiveRouteId) return false;
      if (allFilter === "expiring" && !isExpiringSeat(s)) return false;
      if (
        allFilter === "low" &&
        (s.reasons.includes("expired") || !isLowQuotaSeat(s))
      )
        return false;
      if (allFilter === "review" && !s.review) return false;
      if (allFilter === "paused" && !s.paused) return false;
      if (allFilter === "unassigned" && s.current !== null) return false;
      if (!q) return true;
      return (
        s.groupId.toLowerCase().includes(q) ||
        (m?.nickname.toLowerCase().includes(q) ?? false)
      );
    });
  }, [seats, memberMap, allFilter, search]);

  const activeSummary = useMemo(() => {
    const valid = activeMemberSeats.filter((s) => s.effectiveRouteId).length;
    const unexpired = activeMemberSeats.filter(
      (s) => !s.reasons.includes("expired"),
    );
    const hasUnlimited = unexpired.some((s) => isUnlimitedQuota(s.quotaBytes));
    const rem = unexpired.reduce((a, b) => a + b.remainingBytes, 0);
    const total = unexpired.reduce((a, b) => a + b.quotaBytes, 0);
    return { valid, count: activeMemberSeats.length, rem, total, hasUnlimited };
  }, [activeMemberSeats]);

  const historySeat = historySeatId
    ? seats.find((s) => s.id === historySeatId) ?? null
    : null;
  const reviewSeat = reviewSeatId
    ? seats.find((s) => s.id === reviewSeatId) ?? null
    : null;
  const subMember = subDrawerMemberId
    ? memberMap.get(subDrawerMemberId) ?? null
    : null;
  const quickSeat = quickModal
    ? seats.find((s) => s.id === quickModal.seatId) ?? null
    : null;

  // Load seat history when drawer opens
  useEffect(() => {
    if (!historySeatId) return;
    let live = true;
    setHistoryLoading(true);
    setHistoryItems([]);
    loadSeatHistory(historySeatId)
      .then((items) => {
        if (live) setHistoryItems(items);
      })
      .catch((e) => {
        if (live) onToast(e instanceof Error ? e.message : "读取历史账单失败", "error");
      })
      .finally(() => {
        if (live) setHistoryLoading(false);
      });
    return () => {
      live = false;
    };
  }, [historySeatId]);

  // Load subscription links & preview when drawer opens
  const fetchSubDrawer = async (
    memberId: string,
    reset: "" | "subscription" = "",
  ) => {
    const seq = ++subReqSeqRef.current;
    setSubLoading(true);
    setSubPreviewError(null);
    try {
      const l = await loadMemberLinks(memberId, reset);
      if (seq !== subReqSeqRef.current) return;
      setSubLink({ memberId, data: l });
      if (reset) {
        await props.onRefresh();
        if (seq !== subReqSeqRef.current) return;
        onToast("旧订阅链接已作废并重新生成", "success");
      }
      try {
        const preview = await loadMemberPreview(memberId);
        if (seq !== subReqSeqRef.current) return;
        setSubPreview({ memberId, text: preview });
        setSubPreviewError(null);
      } catch (previewErr) {
        if (seq !== subReqSeqRef.current) return;
        setSubPreview(null);
        setSubPreviewError(
          previewErr instanceof Error ? previewErr.message : "读取节点预览失败",
        );
      }
    } catch (e) {
      if (seq !== subReqSeqRef.current) return;
      onToast(e instanceof Error ? e.message : "读取订阅链接失败", "error");
    } finally {
      if (seq === subReqSeqRef.current) {
        setSubLoading(false);
      }
    }
  };

  useEffect(() => {
    subReqSeqRef.current++;
    setSubLink(null);
    setSubPreview(null);
    setSubPreviewError(null);
    if (!subDrawerMemberId) {
      setSubLoading(false);
      return;
    }
    void fetchSubDrawer(subDrawerMemberId, "");
  }, [subDrawerMemberId]);

  const copyText = async (text: string, label: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      onToast(`已复制 ${label}`, "success");
    } else {
      onToast(`复制 ${label} 失败，请手动选中复制`, "warning");
    }
  };

  const openRenew = (seat: Seat) => {
    setQmDays("30");
    setQmDaysUnlimited(false);
    setQuickModal({ kind: "renew", seatId: seat.id, snapshot: seat });
  };

  const openQuota = (seat: Seat, isDefault: boolean) => {
    const base = isDefault
      ? seat.defaultQuotaBytes ?? seat.quotaBytes
      : seat.quotaBytes;
    if (isUnlimitedQuota(base)) {
      setQmQuotaUnlimited(true);
      setQmQuota("100");
    } else {
      setQmQuotaUnlimited(false);
      setQmQuota(String(Number((base / GiB).toFixed(2))));
    }
    setQuickModal({ kind: "quota", seatId: seat.id, isDefault, snapshot: seat });
  };

  const openResetDate = (seat: Seat) => {
    setQmResetDay(String(getResetDay(seat.resetsAt, seat.resetDay)));
    setQuickModal({ kind: "resetDate", seatId: seat.id, snapshot: seat });
  };

  const applyCustomIpLimit = async (seatId: string) => {
    const parsed = Number(customIpVal.trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 999) {
      onToast("请输入 1 ~ 999 之间的整数", "warning");
      return;
    }
    const ok = await props.onUpdateIpLimit(seatId, parsed);
    if (ok) setCustomIpSeatId(null);
  };

  const occupiedRoutesByOtherSeats = (seat: Seat) => {
    const occupied = new Set<string>();
    for (const s of seatsByMember.get(seat.memberId) ?? []) {
      if (s.id === seat.id) continue;
      if (s.current?.routeId) occupied.add(s.current.routeId);
      if (s.pending?.routeId) occupied.add(s.pending.routeId);
    }
    return occupied;
  };

  const openAssign = (seat: Seat) => {
    const otherOccupied = occupiedRoutesByOtherSeats(seat);
    const gRoutes = routes.filter(
      (r) => r.groupId === seat.groupId && !otherOccupied.has(r.id),
    );
    setQmRoute(seat.current?.routeId ?? gRoutes[0]?.id ?? "");
    setQmBackup(seat.current?.backupRouteId ?? "");
    setQuickModal({ kind: "assign", seatId: seat.id, snapshot: seat });
  };

  const openSwitch = (seat: Seat) => {
    const otherOccupied = occupiedRoutesByOtherSeats(seat);
    const candidates = routes.filter(
      (r) =>
        r.groupId === seat.groupId &&
        r.id !== seat.current?.routeId &&
        !otherOccupied.has(r.id),
    );
    const backupAlt = seat.current?.backupRouteId
      ? candidates.find((r) => r.id === seat.current?.backupRouteId)
      : undefined;
    const alt = backupAlt ?? candidates[0];
    setQmRoute(alt?.id ?? "");
    setQuickModal({ kind: "switch", seatId: seat.id, snapshot: seat });
  };

  const renderChannelStrip = (seat: Seat, idx: number, showOwner: boolean) => {
    const member = memberMap.get(seat.memberId);
    const route = seat.current ? routeMap.get(seat.current.routeId) : undefined;
    const backup = seat.current?.backupRouteId
      ? routeMap.get(seat.current.backupRouteId)
      : undefined;
    const pendingRoute = seat.pending
      ? routeMap.get(seat.pending.routeId)
      : undefined;
    const pendingNode = pendingRoute
      ? nodeMap.get(pendingRoute.nodeId)
      : undefined;
    const canSimulateConfirm = Boolean(
      seat.pending && pendingNode && !pendingNode.managed && seat.syncState === "",
    );

    const led = seatLed(seat);
    const expired = seat.reasons.includes("expired");
    const unlimitedQuota = isUnlimitedQuota(seat.quotaBytes);
    const unlimitedExpiry = isUnlimitedExpiry(seat.expiresAt);
    const days = unlimitedExpiry ? Infinity : daysUntil(seat.expiresAt);
    const isExpanded = expandedSeatId === seat.id;
    const remPct = unlimitedQuota
      ? 100
      : Math.round(
          (seat.remainingBytes / Math.max(1, seat.quotaBytes)) * 100,
        );
    const usedTotal = seat.uploadBytes + seat.downloadBytes + seat.carriedBytes;
    const defaultQuota = seat.defaultQuotaBytes ?? seat.quotaBytes;
    const chLabel = String(idx + 1).padStart(2, "0");

    return (
      <div
        className={`channel-strip seat hw-stagger-row${isExpanded ? " expanded" : ""}`}
        style={{ "--stagger": idx } as CSSProperties}
        key={seat.id}
      >
        <div
          className="channel-main"
          onClick={() => setExpandedSeatId(isExpanded ? null : seat.id)}
        >
          <div className="channel-id">
            <span className="channel-index-badge">{chLabel}</span>
            <span className={`led led-${led}`} />
            <div style={{ minWidth: 0 }}>
              <div className="channel-name">
                <span>{seat.groupId}</span>
                {(route || pendingRoute) && (
                  <span
                    className="mono"
                    style={{
                      fontWeight: 600,
                      fontSize: 12.5,
                      color: "var(--ink-2)",
                      marginLeft: 6,
                    }}
                  >
                    · {(route ?? pendingRoute)!.inboundTag}
                  </span>
                )}
                {showOwner && member && (
                  <span
                    style={{
                      fontWeight: 600,
                      fontSize: 13.5,
                      color: "var(--ink-2)",
                      marginLeft: 7,
                    }}
                  >
                    {member.nickname}
                  </span>
                )}
              </div>
              <div className="channel-state-txt">{seatStateWord(seat)}</div>
            </div>
          </div>

          <div className="channel-meter-col">
            <div className="channel-quota-line num">
              <span className="channel-quota-rem">
                {unlimitedQuota ? "无限" : formatBytes(seat.remainingBytes)}
              </span>
              <span className="channel-quota-tot">
                {unlimitedQuota
                  ? "不限月额度"
                  : `共 ${formatBytes(seat.quotaBytes)} (${remPct}%)`}
              </span>
            </div>
            <SegmentedMeter
              remaining={seat.remainingBytes}
              total={seat.quotaBytes}
              led={led}
              unlimited={unlimitedQuota}
            />
            <div className="channel-io-line num">
              <span>已用 {formatBytes(usedTotal, 0)}</span>
              <span>
                IP {seat.ipLimit === null ? "不限" : `≤${seat.ipLimit}`}
              </span>
            </div>
          </div>

          <div>
            {route ? (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  flexWrap: "wrap",
                }}
              >
                <div className="patch-jack">
                  <span className="patch-jack-socket" />
                  <span>{route.nodeId}</span>
                </div>
                {backup && (
                  <span className="patch-backup-wire">备 {backup.nodeId}</span>
                )}
              </div>
            ) : seat.pending ? (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  flexWrap: "wrap",
                }}
              >
                <span className="spec-tag spec-tag-signal mono">
                  待生效 {pendingRoute?.nodeId ?? seat.pending.routeId}
                </span>
                {canSimulateConfirm && (
                  <button
                    className="key key-sm key-signal"
                    onClick={(e) => {
                      e.stopPropagation();
                      void props.onConfirmProposal(seat.pending!.id);
                    }}
                  >
                    模拟确认
                  </button>
                )}
                <button
                  className="key key-sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    void props.onCancelProposal(seat.pending!.id);
                  }}
                  title="取消分配申请"
                >
                  <XCircle size={13} /> 取消
                </button>
              </div>
            ) : (
              <button
                className="key key-sm key-dark"
                onClick={(e) => {
                  e.stopPropagation();
                  openAssign(seat);
                }}
              >
                分配线路
              </button>
            )}
          </div>

          <div className="num">
            <div
              style={{
                fontSize: 15,
                fontWeight: 800,
                color: expired
                  ? "var(--fault)"
                  : !unlimitedExpiry && days <= 7
                    ? "var(--signal)"
                    : "var(--ink)",
              }}
            >
              {unlimitedExpiry ? "长期有效" : expired ? "已过期" : `剩 ${days} 天`}
            </div>
            <div
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: "var(--ink-2)",
              }}
            >
              {unlimitedExpiry ? "无到期限制" : formatDate(seat.expiresAt)}
            </div>
          </div>

          <div className="channel-actions">
            {expired ? (
              <button
                className="key key-sm key-dark"
                onClick={(e) => {
                  e.stopPropagation();
                  openRenew(seat);
                }}
              >
                续费重开
              </button>
            ) : (
              <button
                className="key key-sm"
                onClick={(e) => {
                  e.stopPropagation();
                  openRenew(seat);
                }}
              >
                {unlimitedExpiry ? "有效期" : "续费"}
              </button>
            )}
            <button
              className={`key key-sm${isExpanded ? " key-dark" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                setExpandedSeatId(isExpanded ? null : seat.id);
              }}
            >
              <ChevronDown
                size={15}
                className={`hw-chevron${isExpanded ? " is-open" : ""}`}
              />
              管理
            </button>
          </div>
        </div>

        <ExpandCollapse open={isExpanded}>
          <div className="channel-bay">
            <div className="bay-module">
              <div className="bay-module-title">
                <span>流量与续费</span>
                <button
                  className="key key-sm"
                  onClick={() => setHistorySeatId(seat.id)}
                >
                  <History size={14} /> 历史账单
                </button>
              </div>
              <div className="num" style={{ fontSize: 14, fontWeight: 600 }}>
                本期已用 {formatBytes(usedTotal)}
                {seat.carriedBytes > 0 && (
                  <span style={{ color: "var(--fault)", marginLeft: 8 }}>
                    含上期超额 {formatBytes(seat.carriedBytes)}
                  </span>
                )}
              </div>
              <div
                style={{
                  fontSize: 13.5,
                  fontWeight: 600,
                  color: "var(--ink-2)",
                }}
                className="num"
              >
                每月默认 {formatQuota(defaultQuota)} · 每月{" "}
                {getResetDay(seat.resetsAt, seat.resetDay)} 号重置（下次{" "}
                {formatDate(seat.resetsAt)}）
              </div>
              <div
                style={{
                  display: "flex",
                  gap: 6,
                  flexWrap: "wrap",
                  marginTop: 2,
                }}
              >
                {!unlimitedExpiry ? (
                  <>
                    <button
                      className="key key-sm"
                      onClick={() => void props.onRenewSeat(seat, 30)}
                    >
                      +30天
                    </button>
                    <button
                      className="key key-sm"
                      onClick={() => void props.onRenewSeat(seat, 90)}
                    >
                      +90天
                    </button>
                  </>
                ) : (
                  <button
                    className="key key-sm"
                    onClick={() => openRenew(seat)}
                  >
                    修改有效期
                  </button>
                )}
                <button
                  className="key key-sm"
                  onClick={() => openQuota(seat, false)}
                >
                  调整本期额度
                </button>
                <button
                  className="key key-sm"
                  onClick={() => openQuota(seat, true)}
                >
                  调整默认额度
                </button>
                <button
                  className="key key-sm"
                  onClick={() => openResetDate(seat)}
                >
                  调整重置日期
                </button>
                {seat.review && (
                  <button
                    className="key key-sm key-signal"
                    onClick={() => setReviewSeatId(seat.id)}
                  >
                    <Scale size={13} />
                    流量异常核对
                  </button>
                )}
              </div>
            </div>

            <div className="bay-module">
              <div className="bay-module-title">
                <span>线路与 IP 限制</span>
                <button
                  className="key key-sm"
                  onClick={() => openAssign(seat)}
                >
                  {seat.current ? "改备用线" : "分配线路"}
                </button>
              </div>
              <div className="mono" style={{ fontSize: 14, fontWeight: 700 }}>
                {route
                  ? `${route.nodeId} / ${route.inboundTag}`
                  : pendingRoute
                    ? `待生效 ${pendingRoute.nodeId} / ${pendingRoute.inboundTag}`
                    : "未分配线路"}
                {seat.current?.exitPolicy && seat.current.exitPolicy !== "direct"
                  ? ` → ${seat.current.exitPolicy}`
                  : ""}
              </div>
              {(() => {
                const isCustomIp =
                  seat.ipLimit !== null &&
                  !IP_LIMIT_PRESETS.includes(seat.ipLimit);
                const editingCustomIp = customIpSeatId === seat.id;
                return (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                      alignItems: "flex-start",
                    }}
                  >
                    <span style={{ fontSize: 13.5, fontWeight: 700 }}>
                      IP 上限
                    </span>
                    <div className="seg-switch" role="group" aria-label="IP 上限">
                      {IP_LIMIT_PRESETS.map((lim) => (
                        <button
                          key={String(lim)}
                          className={`seg-switch-btn${seat.ipLimit === lim && !editingCustomIp ? " active" : ""}`}
                          onClick={() => {
                            void props.onUpdateIpLimit(seat.id, lim);
                            if (editingCustomIp) setCustomIpSeatId(null);
                          }}
                        >
                          {lim === null ? "不限" : lim}
                        </button>
                      ))}
                      <button
                        className={`seg-switch-btn${isCustomIp || editingCustomIp ? " active" : ""}`}
                        onClick={() => {
                          if (editingCustomIp) {
                            setCustomIpSeatId(null);
                          } else {
                            setCustomIpVal(String(isCustomIp ? seat.ipLimit : 6));
                            setCustomIpSeatId(seat.id);
                          }
                        }}
                      >
                        {isCustomIp ? `自定义 ${seat.ipLimit}` : "自定义"}
                      </button>
                    </div>
                    {editingCustomIp && (() => {
                      const trimmed = customIpVal.trim();
                      const curVal = trimmed === "" ? NaN : Number(trimmed);
                      const validCur = Number.isInteger(curVal)
                        ? Math.max(1, Math.min(999, curVal))
                        : 6;
                      return (
                        <form
                          className="custom-ip-row"
                          onSubmit={(e) => {
                            e.preventDefault();
                            void applyCustomIpLimit(seat.id);
                          }}
                        >
                          <div className="hw-stepper">
                            <button
                              type="button"
                              className="hw-stepper-btn"
                              aria-label="减少 IP 上限"
                              disabled={validCur <= 1}
                              onClick={() =>
                                setCustomIpVal(String(Math.max(1, validCur - 1)))
                              }
                            >
                              <Minus size={13} />
                            </button>
                            <input
                              className="hw-stepper-input mono num"
                              type="number"
                              inputMode="numeric"
                              min={1}
                              max={999}
                              step={1}
                              autoFocus
                              aria-label="自定义 IP 上限数量"
                              value={customIpVal}
                              onChange={(e) => setCustomIpVal(e.target.value)}
                            />
                            <button
                              type="button"
                              className="hw-stepper-btn"
                              aria-label="增加 IP 上限"
                              disabled={validCur >= 999}
                              onClick={() =>
                                setCustomIpVal(String(Math.min(999, validCur + 1)))
                              }
                            >
                              <Plus size={13} />
                            </button>
                          </div>
                          <button
                            type="submit"
                            className="key key-sm key-signal"
                          >
                            应用
                          </button>
                          <button
                            type="button"
                            className="key key-sm"
                            onClick={() => setCustomIpSeatId(null)}
                          >
                            取消
                          </button>
                        </form>
                      );
                    })()}
                  </div>
                );
              })()}
            </div>

            <div className="bay-module">
              <div className="bay-module-title">
                <span>状态与换线</span>
                <span className="spec-tag">
                  {seat.syncState === "applied"
                    ? "节点已同步"
                    : seat.syncState === "pending"
                      ? "等待服务器确认"
                      : seat.syncState === "revoking"
                        ? "停用中"
                        : seat.syncState === "failed"
                          ? "下发失败"
                          : "本地记录"}
                </span>
              </div>
              <div
                style={{
                  fontSize: 13.5,
                  fontWeight: 600,
                  color: "var(--ink-2)",
                }}
              >
                最近统计：
                {seat.lastSampled ? formatRelative(seat.lastSampled) : "尚无记录"}
              </div>
              <div
                style={{
                  display: "flex",
                  gap: 7,
                  flexWrap: "wrap",
                  marginTop: "auto",
                }}
              >
                <button
                  className="key key-sm"
                  onClick={() => void props.onTogglePause(seat)}
                >
                  {seat.paused ? <Play size={14} /> : <Pause size={14} />}
                  {seat.paused ? "恢复使用" : "暂停使用"}
                </button>
                <button className="key key-sm" onClick={() => setMoving(seat)}>
                  <Edit3 size={14} /> 修改归属
                </button>
                <button
                  className="key key-sm key-danger"
                  onClick={() => setDeletion({
                    kind: "seats",
                    id: seat.id,
                    title: `删除车位 · ${member?.nickname ?? ""} / ${seat.groupId}`,
                    detail: "将从订阅中移除此车位，保留车友、其他车位和原订阅链接。",
                  })}
                >
                  <Trash2 size={14} /> 删除车位
                </button>
                {seat.current && (
                  <>
                    <button
                      className="key key-sm"
                      onClick={() => openSwitch(seat)}
                    >
                      <ArrowLeftRight size={14} /> 切换线路
                    </button>
                    <button
                      className="key key-sm key-danger"
                      onClick={() => {
                        if (!confirm(`确定收回 ${seat.groupId} 的当前线路授权？`))
                          return;
                        void props.onRevokeAssignment(seat.current!.id);
                      }}
                    >
                      <Trash2 size={14} /> 收回线路
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </ExpandCollapse>
      </div>
    );
  };

  return (
    <div className="patchbay-wrap">
      <div className="patchbay-layout">
        <aside className="roster-deck">
          <div className="roster-deck-head">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <span style={{ fontSize: 15, fontWeight: 800 }}>
                车友 ({members.length})
              </span>
              <button
                className="key key-sm key-dark"
                onClick={() => setAddMemberOpen(true)}
              >
                <UserPlus size={14} /> 新增车友
              </button>
            </div>
            <div className="search-field">
              <Search size={15} />
              <input
                className="hw-input"
                placeholder="搜昵称或分组..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          <div className="roster-deck-list">
            {filteredMembers.map((m, idx) => {
              const mSeats = seatsByMember.get(m.id) ?? [];
              const validCount = mSeats.filter((s) => s.effectiveRouteId).length;
              const unexpired = mSeats.filter(
                (s) => !s.reasons.includes("expired"),
              );
              const hasUnlimited = unexpired.some((s) =>
                isUnlimitedQuota(s.quotaBytes),
              );
              const totalRem = unexpired.reduce(
                (a, s) => a + s.remainingBytes,
                0,
              );
              const totalQuota = unexpired.reduce(
                (a, s) => a + s.quotaBytes,
                0,
              );
              const ratio =
                hasUnlimited && totalQuota === 0
                  ? 1
                  : totalQuota > 0
                    ? Math.max(0, Math.min(1, totalRem / totalQuota))
                    : 0;
              const barColor =
                mSeats.some((s) => s.review) || (totalQuota > 0 && ratio <= 0.1)
                  ? "var(--fault)"
                  : totalQuota > 0 && ratio <= 0.25
                    ? "var(--signal)"
                    : "var(--power-led)";
              const isSelected = scope === "member" && activeMember?.id === m.id;
              return (
                <button
                  key={m.id}
                  style={{ "--stagger": idx } as CSSProperties}
                  className={`roster-slot hw-stagger-row${isSelected ? " active" : ""}`}
                  onClick={() => {
                    onSelectMember(m.id);
                    setScope("member");
                    setRenaming(false);
                  }}
                >
                  <div className="roster-slot-top">
                    <div className="roster-slot-name">{m.nickname}</div>
                    <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
                      {mSeats.slice(0, 3).map((s) => (
                        <span key={s.id} className={`led led-${seatLed(s)}`} />
                      ))}
                    </div>
                  </div>
                  <div className="roster-slot-sub num">
                    {validCount}/{mSeats.length} 有效 ·{" "}
                    {hasUnlimited && totalQuota === 0
                      ? "不限流量"
                      : hasUnlimited
                        ? `余 ${formatBytes(totalRem, 0)} + 无限`
                        : `余 ${formatBytes(totalRem, 0)}`}
                  </div>
                  <div className="roster-mini-bar">
                    <div
                      className="roster-mini-fill"
                      style={{
                        width: `${Math.round(ratio * 100)}%`,
                        background: barColor,
                      }}
                    />
                  </div>
                </button>
              );
            })}
            {filteredMembers.length === 0 && (
              <div
                style={{
                  padding: 20,
                  textAlign: "center",
                  fontSize: 13,
                  color: "var(--ink-2)",
                }}
              >
                暂无车友
              </div>
            )}
          </div>
        </aside>

        <main className="console-bay">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            <NavStrip activeKey={scope}>
              <button
                className={`hw-nav-key${scope === "member" ? " active" : ""}`}
                onClick={() => setScope("member")}
              >
                {scope === "member" && <span className="nav-dot" />}
                按车友查看
              </button>
              <button
                className={`hw-nav-key${scope === "all" ? " active" : ""}`}
                onClick={() => setScope("all")}
              >
                {scope === "all" && <span className="nav-dot" />}
                全部车位 ({seats.length})
              </button>
            </NavStrip>

            {scope === "all" && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {[
                  { id: "all", label: "全部" },
                  { id: "active", label: "使用中" },
                  { id: "expiring", label: "7日临期" },
                  { id: "low", label: "余量不足" },
                  { id: "paused", label: "已暂停" },
                  { id: "unassigned", label: "未分配" },
                ].map((f) => (
                  <button
                    key={f.id}
                    className={`key key-sm${allFilter === f.id ? " key-dark" : ""}`}
                    onClick={() => setAllFilter(f.id)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {scope === "member" && activeMember ? (
            <div key={activeMember.id} className="subview-stage" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <section className="member-console-hero">
                <div className="hero-plate-left">
                  <div>
                    <div className="hero-member-title">
                      {renaming ? (
                        <form
                          className="member-rename-form"
                          onSubmit={async (e) => {
                            e.preventDefault();
                            if (!renameVal.trim()) return;
                            const ok = await props.onRenameMember(
                              activeMember.id,
                              renameVal.trim(),
                              editNote.trim(),
                            );
                            if (ok) setRenaming(false);
                          }}
                        >
                          <input
                            className="hw-input member-rename-nick"
                            aria-label="车友昵称"
                            autoFocus
                            value={renameVal}
                            onChange={(e) => setRenameVal(e.target.value)}
                          />
                          <input
                            className="hw-input member-rename-note"
                            aria-label="车友备注"
                            placeholder="备注（可选）"
                            value={editNote}
                            onChange={(e) => setEditNote(e.target.value)}
                          />
                          <div className="member-rename-actions">
                            <button type="submit" className="key key-sm key-signal">
                              <Check size={14} /> 保存
                            </button>
                            <button
                              type="button"
                              className="key key-sm"
                              onClick={() => setRenaming(false)}
                            >
                              取消
                            </button>
                          </div>
                        </form>
                      ) : (
                        <>
                          <span>{activeMember.nickname}</span>
                          <button
                            className="key key-icon"
                            title="修改昵称和备注"
                            aria-label="修改昵称和备注"
                            onClick={() => {
                              setEditNote(activeMember.note ?? "");
                              setRenameVal(activeMember.nickname);
                              setRenaming(true);
                            }}
                          >
                            <Edit3 size={15} />
                          </button>
                        </>
                      )}
                    </div>
                    <div
                      style={{
                        marginTop: 6,
                        fontSize: 14,
                        fontWeight: 600,
                        color: "var(--ink-2)",
                      }}
                    >
                      订阅最近拉取：
                      {activeMemberLink?.fetched
                        ? formatRelative(activeMemberLink.fetched)
                        : "从未拉取"}
                      {activeMember.note ? ` · ${activeMember.note}` : ""}
                    </div>
                  </div>

                  <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                    <button
                      className="key"
                      onClick={() => {
                        setSubDrawerMemberId(activeMember.id);
                        setSubTab("links");
                      }}
                    >
                      <Link2 size={15} /> 订阅与自助查询
                    </button>
                    <button
                      className="key key-signal"
                      onClick={() => {
                        const firstGroup = groups[0] ?? "HK";
                        const gRoutes = routes.filter(
                          (r) => r.groupId === firstGroup,
                        );
                        const available = gRoutes.filter(
                          (r) => !activeMemberHeldRouteMap.has(r.id),
                        );
                        setCsGroup(firstGroup);
                        setCsQuota("100");
                        setCsQuotaUnlimited(false);
                        setCsDays("90");
                        setCsDaysUnlimited(false);
                        setCsIp("3");
                        setCsIpPrev("3");
                        setCsRouteIds(
                          available.slice(0, MAX_GROUP_BATCH).map((r) => r.id),
                        );
                        setCsBackup(
                          available.length === 1
                            ? gRoutes.find((r) => r.id !== available[0].id)?.id ?? ""
                            : "",
                        );
                        setCreateSeatMemberId(activeMember.id);
                      }}
                    >
                      <Plus size={15} /> 下放线路 / 开通车位
                    </button>
                    <button
                      className="key key-danger"
                      onClick={() => setDeletion({
                        kind: "members",
                        id: activeMember.id,
                        title: "删除车友 · " + activeMember.nickname,
                        detail: `将删除该车友及名下全部 ${activeMemberSeats.length} 个车位，立即作废订阅和自助查询链接。`,
                      })}
                    >
                      <Trash2 size={15} /> 删除车友
                    </button>
                  </div>
                </div>

                <div className="hero-focal-right focal-surface">
                  <div className="focal-top-row">
                    <div>
                      <span className="focal-big-val num">
                        {activeSummary.hasUnlimited && activeSummary.total === 0
                          ? "无限"
                          : formatBytes(activeSummary.rem, 0)}
                      </span>
                      <span className="focal-unit num">
                        {activeSummary.hasUnlimited && activeSummary.total === 0
                          ? "/ 不限流量"
                          : activeSummary.hasUnlimited
                            ? `/ ${formatBytes(activeSummary.total, 0)} + 无限`
                            : `/ ${formatBytes(activeSummary.total, 0)} 可用`}
                      </span>
                    </div>
                    <span className="led-status">
                      <span
                        className={`led led-${activeSummary.valid > 0 ? "on" : "warn"}`}
                      />
                      <span className="mono">
                        {activeSummary.valid}/{activeSummary.count} 生效
                      </span>
                    </span>
                  </div>
                  <SegmentedMeter
                    remaining={activeSummary.rem}
                    total={Math.max(1, activeSummary.total)}
                    led={activeSummary.valid > 0 ? "on" : "warn"}
                    unlimited={
                      activeSummary.hasUnlimited && activeSummary.total === 0
                    }
                  />
                  <div className="focal-stat-pair">
                    <span>
                      ID{" "}
                      <strong className="mono">
                        {activeMember.id.slice(0, 12)}
                      </strong>
                    </span>
                    <button
                      style={{
                        color: "var(--signal)",
                        fontWeight: 700,
                        fontSize: 13.5,
                      }}
                      onClick={() => copyText(activeMember.id, "车友 ID")}
                    >
                      复制完整 ID
                    </button>
                  </div>
                </div>
              </section>

              <section className="channel-rack">
                <div className="rack-header">
                  <span>
                    车位列表 ({activeMemberSeats.length} 个车位 ·{" "}
                    {activeMemberSeatGroups.length} 个分组)
                  </span>
                  <span style={{ fontWeight: 600, color: "var(--ink-2)" }}>
                    点击任意车位展开详细操作，同分组支持一键增减线路
                  </span>
                </div>
                {(() => {
                  let runningIdx = 0;
                  return activeMemberSeatGroups.map((grp) => (
                    <div className="seat-group-section" key={grp.groupId}>
                      <div className="seat-group-bar">
                        <div className="seat-group-bar-left">
                          <span className="spec-tag spec-tag-signal mono">
                            {grp.groupId}
                          </span>
                          <span className="seat-group-meta num">
                            已下放 {grp.seats.length} 个车位（{grp.validCount} 生效）
                          </span>
                          {grp.unheldRouteCount > 0 && (
                            <span className="spec-tag num">
                              组内另有 {grp.unheldRouteCount} 条可添加线路
                            </span>
                          )}
                        </div>
                        {grp.totalRoutes > 0 && (
                          <button
                            type="button"
                            className="key key-xs"
                            onClick={() => openManageGroup(activeMember.id, grp.groupId)}
                          >
                            <Layers size={12} /> 管理组内线路
                          </button>
                        )}
                      </div>
                      {grp.seats.map((s) => {
                        const idx = runningIdx++;
                        return renderChannelStrip(s, idx, false);
                      })}
                    </div>
                  ));
                })()}
                {activeMemberSeats.length === 0 && (
                  <div
                    style={{
                      padding: 36,
                      textAlign: "center",
                      fontWeight: 700,
                    }}
                  >
                    该车友暂未下放线路，点击上方「下放线路 / 开通车位」一次性勾选分组线路开通
                  </div>
                )}
              </section>
            </div>
          ) : scope === "member" ? (
            <div className="plate-card" style={{ padding: 36, textAlign: "center" }}>
              <strong>暂无车友档案</strong>
              <span style={{ fontSize: 13, color: "var(--ink-2)" }}>
                点击左侧「新增车友」添加第一位车友。
              </span>
            </div>
          ) : (
            <section key={`all-${allFilter}`} className="channel-rack subview-stage">
              <div className="rack-header">
                <span>全部车位 ({filteredAllSeats.length})</span>
                <span style={{ fontWeight: 600, color: "var(--ink-2)" }}>
                  点击任意车位展开详细操作
                </span>
              </div>
              {filteredAllSeats.map((s, idx) =>
                renderChannelStrip(s, idx, true),
              )}
              {filteredAllSeats.length === 0 && (
                <div
                  style={{
                    padding: 36,
                    textAlign: "center",
                    fontWeight: 700,
                  }}
                >
                  当前筛选下没有车位
                </div>
              )}
            </section>
          )}
        </main>

        {/* History Ledger Drawer */}
        <Drawer
          open={Boolean(historySeat)}
          onClose={() => setHistorySeatId(null)}
          title={historySeat ? `历史账单 · ${historySeat.groupId}` : ""}
          subtitle="按计费周期倒序记录"
        >
          {historySeat && (
            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                marginBottom: 4,
              }}
            >
              <button
                className={`key key-sm${historySeat.review ? " key-signal" : ""}`}
                onClick={() => {
                  const id = historySeat.id;
                  setHistorySeatId(null);
                  setReviewSeatId(id);
                }}
              >
                <Scale size={13} />
                {historySeat.review ? "处理流量异常" : "查看异常结算记录"}
              </button>
            </div>
          )}
          {historyLoading && <div className="hw-info-box">正在加载历史账本…</div>}
          {!historyLoading && historyItems.length === 0 && (
            <div
              className="plate-card"
              style={{ textAlign: "center", fontWeight: 700 }}
            >
              暂无历史周期
            </div>
          )}
          {!historyLoading &&
            historyItems.map((p, idx) => (
              <div className="plate-card" key={idx}>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <strong className="num" style={{ fontSize: 15 }}>
                    {formatDate(p.startsAt)} → {formatDate(p.resetsAt)}
                  </strong>
                  <span
                    className={`spec-tag${p.review ? " spec-tag-fault" : ""}`}
                  >
                    {p.review
                      ? "计数异常待核对"
                      : idx === 0
                        ? isUnlimitedQuota(p.quotaBytes)
                          ? "最新期 · 不限流量"
                          : `最新期 · 余 ${formatBytes(p.remainingBytes)}`
                        : isUnlimitedQuota(p.quotaBytes)
                          ? "不限流量"
                          : `余 ${formatBytes(p.remainingBytes)}`}
                  </span>
                </div>
                <div
                  className="num"
                  style={{
                    fontSize: 14,
                    fontWeight: 600,
                    color: "var(--ink-2)",
                  }}
                >
                  总额度 {formatQuota(p.quotaBytes)} · 已用{" "}
                  {formatBytes(p.uploadBytes + p.downloadBytes)}
                </div>
                {p.changes.map((c, ci) => (
                  <span
                    key={ci}
                    className="spec-tag spec-tag-signal"
                    style={{ width: "fit-content" }}
                  >
                    调额 {formatQuota(c.previousBytes)} →{" "}
                    {formatQuota(c.newBytes)}
                  </span>
                ))}
              </div>
            ))}
        </Drawer>

        {/* Subscription & Lookup Drawer */}
        <Drawer
          open={Boolean(subMember)}
          onClose={() => setSubDrawerMemberId(null)}
          wide
          title={subMember ? `${subMember.nickname} · 订阅与自助查询` : ""}
          subtitle="故障换线与切回均不改变订阅地址"
          tabs={[
            { id: "links", label: "订阅链接" },
            { id: "vless", label: "节点预览" },
          ]}
          activeTab={subTab}
          onTabChange={(id) => setSubTab(id as "links" | "vless")}
        >
          {subLoading && <div className="hw-info-box">正在加载订阅信息…</div>}

          {subMember && subLink && subLink.memberId === subMember.id && subTab === "links" && (
            <>
              {(() => {
                const effectiveOrigin = publicOrigin || subLink.data.publicOrigin || "";
                const urls = buildMemberSubscriptionUrls(
                  effectiveOrigin,
                  subLink.data.subscription,
                  subLink.data.lookup,
                );
                if (!urls) {
                  return (
                    <div
                      className="plate-card"
                      style={{
                        borderColor: "var(--signal)",
                        gap: 8,
                      }}
                    >
                      <strong style={{ fontSize: 14 }}>尚未配置订阅公开域名</strong>
                      <div style={{ fontSize: 13, color: "var(--ink-2)" }}>
                        请先在「系统 → 系统信息」填写可访问的 HTTPS 订阅域名，再复制分享给车友。
                      </div>
                      {onOpenPublicOriginSettings && (
                        <div>
                          <button
                            type="button"
                            className="key key-sm key-signal"
                            onClick={() => {
                              setSubDrawerMemberId(null);
                              onOpenPublicOriginSettings();
                            }}
                          >
                            前往配置订阅域名
                          </button>
                        </div>
                      )}
                    </div>
                  );
                }
                return (
                  <div className="field">
                    <label>通用订阅链接（Mihomo / VLESS / 浏览器自适应）</label>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <input
                        className="hw-input mono"
                        style={{ minWidth: 0, flex: 1 }}
                        readOnly
                        aria-label="通用订阅链接"
                        value={urls.unified}
                      />
                      <button
                        type="button"
                        className="key"
                        style={{ flexShrink: 0 }}
                        onClick={() => void copyText(urls.unified, "通用订阅")}
                      >
                        <Copy size={14} /> 复制
                      </button>
                      <a
                        className="key"
                        style={{ flexShrink: 0 }}
                        href={urls.unified}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="在新标签页打开订阅网页"
                      >
                        <ExternalLink size={14} /> 打开
                      </a>
                    </div>
                  </div>
                );
              })()}
              <div
                className="plate-card"
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                }}
              >
                <div>
                  <strong style={{ fontSize: 14.5 }}>安全轮换令牌</strong>
                  <div style={{ fontSize: 13.5, color: "var(--ink-2)" }}>
                    轮换后旧链接立刻失效
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    className="key key-sm key-danger"
                    disabled={subLoading}
                    onClick={() =>
                      void fetchSubDrawer(subMember.id, "subscription")
                    }
                  >
                    <RefreshCw size={14} /> 重置订阅
                  </button>
                </div>
              </div>
            </>
          )}

          {subMember && subTab === "vless" && !subLoading && (() => {
            if (subPreviewError) {
              return (
                <div
                  className="plate-card"
                  style={{
                    borderColor: "var(--signal)",
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                  }}
                >
                  <span style={{ color: "var(--ink-2)", fontSize: 13 }}>
                    节点预览加载失败：{subPreviewError}
                  </span>
                  <button
                    type="button"
                    className="key key-sm"
                    onClick={() => void fetchSubDrawer(subMember.id, "")}
                  >
                    <RefreshCw size={13} /> 重试
                  </button>
                </div>
              );
            }
            const activePreview =
              subPreview && subPreview.memberId === subMember.id
                ? subPreview.text
                : "";
            const previewNodes = parsePreviewNodes(activePreview);
            if (previewNodes.length === 0) {
              return (
                <div className="plate-card" style={{ color: "var(--ink-2)" }}>
                  当前无已发布生效节点
                </div>
              );
            }
            return (
              <>
                {previewNodes.length > 1 && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                    }}
                  >
                    <span style={{ fontSize: 13, fontWeight: 600, color: "var(--ink-2)" }}>
                      共 {previewNodes.length} 个已发布生效节点
                    </span>
                    <button
                      type="button"
                      className="key key-sm"
                      onClick={() =>
                        void copyText(
                          previewNodes.map((n) => n.uri).join("\n"),
                          "全部节点链接",
                        )
                      }
                    >
                      <Copy size={13} /> 复制全部
                    </button>
                  </div>
                )}
                {previewNodes.map((item, idx) => (
                  <div className="field" key={`${idx}-${item.uri}`}>
                    <label>{item.label}</label>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <input
                        className="hw-input mono"
                        style={{ minWidth: 0, flex: 1 }}
                        readOnly
                        aria-label={item.label}
                        value={item.uri}
                      />
                      <button
                        type="button"
                        className="key"
                        style={{ flexShrink: 0 }}
                        onClick={() => void copyText(item.uri, item.copyLabel)}
                      >
                        <Copy size={14} /> 复制
                      </button>
                    </div>
                  </div>
                ))}
              </>
            );
          })()}
        </Drawer>

        {/* Add Member Modal */}
        <Modal
          open={addMemberOpen}
          onClose={() => !busy && setAddMemberOpen(false)}
          title="新增车友"
          footer={
            <>
              <button
                className="key"
                disabled={busy}
                onClick={() => setAddMemberOpen(false)}
              >
                取消
              </button>
              <button
                className="key key-signal"
                disabled={busy}
                onClick={async () => {
                  if (!newMemberName.trim()) return;
                  setBusy(true);
                  try {
                    const ok = await props.onAddMember(
                      newMemberName.trim(),
                      newMemberNote.trim(),
                    );
                    if (ok) {
                      setNewMemberName("");
                      setNewMemberNote("");
                      setAddMemberOpen(false);
                    }
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                确认新增
              </button>
            </>
          }
        >
          <div className="field">
            <label>车友昵称</label>
            <input
              className="hw-input"
              name="name"
              autoFocus
              placeholder="例如：阿K"
              value={newMemberName}
              onChange={(e) => setNewMemberName(e.target.value)}
            />
          </div>
          <div className="field">
            <label>备注（可选）</label>
            <input
              className="hw-input"
              name="note"
              placeholder="如：香港+日本双车位"
              value={newMemberNote}
              onChange={(e) => setNewMemberNote(e.target.value)}
            />
          </div>
        </Modal>

        {/* Create Seat / Batch Assign Group Routes Modal */}
        <Modal
          open={Boolean(createSeatMember)}
          onClose={() => !busy && setCreateSeatMemberId(null)}
          wide
          title={`为「${createSeatMember?.nickname ?? ""}」下放分组线路 / 开通车位`}
          subtitle="同一分组支持一次性勾选多条线路，自动为每条线路独立开通车位并下发授权"
          footer={
            <>
              <button
                className="key"
                disabled={busy}
                onClick={() => setCreateSeatMemberId(null)}
              >
                取消
              </button>
              <button
                className="key key-signal"
                disabled={busy}
                onClick={async () => {
                  if (!createSeatMember || !csGroup.trim()) {
                    onToast("请填写车位分组", "warning");
                    return;
                  }
                  const validSelected = csRouteIds.filter(
                    (id) =>
                      !createSeatMemberOccupancy.has(id) &&
                      routeMap.get(id)?.groupId === csGroup.trim(),
                  );
                  if (validSelected.length !== csRouteIds.length) {
                    setCsRouteIds(validSelected);
                    if (validSelected.length !== 1) setCsBackup("");
                    onToast("部分所选线路状态已变化，已更新可选列表，请核对后重试", "warning");
                    return;
                  }
                  if (validSelected.length > MAX_GROUP_BATCH) {
                    onToast(`单次最多下放 ${MAX_GROUP_BATCH} 条线路`, "warning");
                    return;
                  }
                  setBusy(true);
                  try {
                    const ok = await props.onCreateSeat({
                      memberId: createSeatMember.id,
                      groupId: csGroup.trim(),
                      quotaGiB: csQuotaUnlimited
                        ? 0
                        : Math.max(1, Number(csQuota) || 100),
                      days: csDaysUnlimited
                        ? 0
                        : Math.max(1, Number(csDays) || 30),
                      ipLimit: csIp.trim() ? Math.max(1, Number(csIp)) : null,
                      routeIds: validSelected,
                      backupRouteId: validSelected.length === 1 ? csBackup : "",
                    });
                    if (ok) setCreateSeatMemberId(null);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {csRouteIds.length > 1
                  ? `一次性下放 ${csRouteIds.length} 条线路`
                  : csRouteIds.length === 1
                    ? "确认开通并下发"
                    : "仅开通空车位"}
              </button>
            </>
          }
        >
          <div className="field-row">
            <div className="field">
              <label>车位分组（groupId）</label>
              {groups.length > 0 ? (
                <select
                  className="hw-select"
                  name="group"
                  value={csGroup}
                  onChange={(e) => {
                    const g = e.target.value;
                    setCsGroup(g);
                    const gRoutes = routes.filter((r) => r.groupId === g);
                    const available = gRoutes.filter(
                      (r) => !createSeatMemberOccupancy.has(r.id),
                    );
                    setCsRouteIds(
                      available.slice(0, MAX_GROUP_BATCH).map((r) => r.id),
                    );
                    setCsBackup(
                      available.length === 1
                        ? gRoutes.find((r) => r.id !== available[0].id)?.id ?? ""
                        : "",
                    );
                  }}
                >
                  {groups.map((g) => {
                    const cnt = routes.filter((r) => r.groupId === g).length;
                    return (
                      <option key={g} value={g}>
                        {g}（{cnt} 条线路）
                      </option>
                    );
                  })}
                </select>
              ) : (
                <input
                  className="hw-input"
                  name="group"
                  placeholder="例如：HK / JP / US"
                  value={csGroup}
                  onChange={(e) => setCsGroup(e.target.value)}
                />
              )}
            </div>
            <div className="field">
              <label>单车位月额度 (GiB)</label>
              <div className="hw-input-addon-wrap hw-input-addon-single">
                <input
                  className="hw-input num"
                  name="quota"
                  type="number"
                  min={1}
                  placeholder={csQuotaUnlimited ? "无限" : "例如：100"}
                  value={csQuotaUnlimited ? "" : csQuota}
                  onChange={(e) => {
                    const val = e.target.value;
                    setCsQuotaUnlimited(false);
                    setCsQuota(val);
                  }}
                />
                <div className="hw-input-addons">
                  <button
                    type="button"
                    className={`hw-input-chip hw-input-chip-text${csQuotaUnlimited ? " is-active" : ""}`}
                    aria-pressed={csQuotaUnlimited}
                    title={csQuotaUnlimited ? "当前不限月额度，点击恢复数字额度" : "设为不限月额度"}
                    onClick={() => {
                      if (csQuotaUnlimited) {
                        setCsQuotaUnlimited(false);
                        if (!csQuota.trim()) setCsQuota("100");
                      } else {
                        setCsQuotaUnlimited(true);
                      }
                    }}
                  >
                    无限
                  </button>
                </div>
              </div>
            </div>
          </div>
          <div className="field-row">
            <div className="field">
              <label>有效期 (天)</label>
              <div className="hw-input-addon-wrap hw-input-addon-single">
                <input
                  className="hw-input num"
                  name="days"
                  type="number"
                  min={1}
                  placeholder={csDaysUnlimited ? "长期有效" : "例如：90"}
                  value={csDaysUnlimited ? "" : csDays}
                  onChange={(e) => {
                    const val = e.target.value;
                    setCsDaysUnlimited(false);
                    setCsDays(val);
                  }}
                />
                <div className="hw-input-addons">
                  <button
                    type="button"
                    className={`hw-input-chip hw-input-chip-text${csDaysUnlimited ? " is-active" : ""}`}
                    aria-pressed={csDaysUnlimited}
                    title={csDaysUnlimited ? "当前长期有效，点击恢复有限天数" : "设为长期有效"}
                    onClick={() => {
                      if (csDaysUnlimited) {
                        setCsDaysUnlimited(false);
                        if (!csDays.trim()) setCsDays("90");
                      } else {
                        setCsDaysUnlimited(true);
                      }
                    }}
                  >
                    无限
                  </button>
                </div>
              </div>
            </div>
            <div className="field">
              <label>IP 上限</label>
              <div className="hw-input-addon-wrap hw-input-addon-single">
                <input
                  className="hw-input num"
                  name="ip"
                  type="number"
                  min={1}
                  placeholder="无限"
                  value={csIp}
                  onChange={(e) => {
                    const val = e.target.value;
                    setCsIp(val);
                    if (val.trim()) setCsIpPrev(val);
                  }}
                />
                <div className="hw-input-addons">
                  <button
                    type="button"
                    className={`hw-input-chip hw-input-chip-text${!csIp.trim() ? " is-active" : ""}`}
                    aria-pressed={!csIp.trim()}
                    title={!csIp.trim() ? "当前不限 IP，点击恢复数量上限" : "设为不限 IP"}
                    onClick={() => {
                      if (!csIp.trim()) {
                        setCsIp(csIpPrev || "3");
                      } else {
                        setCsIpPrev(csIp);
                        setCsIp("");
                      }
                    }}
                  >
                    无限
                  </button>
                </div>
              </div>
            </div>
          </div>

          {(() => {
            const gRoutes = routes.filter((r) => r.groupId === csGroup);
            const available = gRoutes.filter(
              (r) => !createSeatMemberOccupancy.has(r.id),
            );
            const selectedSet = new Set(csRouteIds);
            return (
              <div className="field">
                <div className="sni-label-row">
                  <label>
                    选择要下放的线路（已选 {csRouteIds.length} / 可选{" "}
                    {available.length}）
                  </label>
                  {available.length > 0 && (
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="key key-xs"
                        onClick={() => {
                          if (available.length > MAX_GROUP_BATCH) {
                            onToast(`单次最多选择 ${MAX_GROUP_BATCH} 条线路，已选中前 ${MAX_GROUP_BATCH} 条`, "warning");
                          }
                          const all = available
                            .slice(0, MAX_GROUP_BATCH)
                            .map((r) => r.id);
                          setCsRouteIds(all);
                          if (all.length !== 1) setCsBackup("");
                        }}
                      >
                        全选可用
                      </button>
                      <button
                        type="button"
                        className="key key-xs"
                        onClick={() => {
                          setCsRouteIds([]);
                          setCsBackup("");
                        }}
                      >
                        清空
                      </button>
                    </div>
                  )}
                </div>

                {gRoutes.length === 0 ? (
                  <div className="hw-info-box">
                    当前分组暂无线路，将先为车友开通 1 个待分配空车位，添加线路后可随时分配。
                  </div>
                ) : (
                  <div className="group-route-picker">
                    {gRoutes.map((r) => {
                      const occ = createSeatMemberOccupancy.get(r.id);
                      const checked = selectedSet.has(r.id);
                      const node = nodeMap.get(r.nodeId);
                      return (
                        <label
                          key={r.id}
                          className={`group-route-item${checked ? " is-selected" : ""}${occ ? " is-held" : ""}`}
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(occ) || checked}
                            disabled={Boolean(occ)}
                            onChange={(e) => {
                              if (
                                e.target.checked &&
                                csRouteIds.length >= MAX_GROUP_BATCH
                              ) {
                                onToast(
                                  `单次最多下放 ${MAX_GROUP_BATCH} 条线路`,
                                  "warning",
                                );
                                return;
                              }
                              const next = e.target.checked
                                ? [...csRouteIds, r.id]
                                : csRouteIds.filter((id) => id !== r.id);
                              setCsRouteIds(next);
                              if (next.length !== 1) {
                                setCsBackup("");
                              } else if (csBackup === next[0]) {
                                setCsBackup("");
                              }
                            }}
                          />
                          <span
                            className={`led led-${node?.status === "online" ? "on" : "off"}`}
                          />
                          <div className="group-route-item-main">
                            <div className="group-route-item-title mono">
                              {r.nodeId} / {r.inboundTag}
                            </div>
                            <div className="group-route-item-sub">
                              {node?.region ? `${node.region} · ` : ""}
                              {formatRouteSpecTag(r)}
                            </div>
                          </div>
                          {occ ? (
                            <span className="spec-tag">
                              {occ.kind === "pending" && occ.seat.current
                                ? "换线待生效"
                                : "已持有"}
                            </span>
                          ) : checked ? (
                            <span className="spec-tag spec-tag-signal">本次下放</span>
                          ) : null}
                        </label>
                      );
                    })}
                  </div>
                )}

                {csRouteIds.length > 1 && (
                  <div className="route-field-hint">
                    本次将为所选 {csRouteIds.length} 条线路各开通 1 个独立车位并自动下发授权；每条线路按以上参数独立计量与限流，开通后可在各自车位内单独调额、暂停或设置备用线路。
                  </div>
                )}
                {csRouteIds.length === 0 && gRoutes.length > 0 && (
                  <div className="route-field-hint">
                    未勾选任何线路时，将仅开通 1 个「未分配线路」空车位。
                  </div>
                )}
              </div>
            );
          })()}

          {csRouteIds.length === 1 && (
            <div className="field">
              <label>备用线路（隐藏，可选）</label>
              <select
                className="hw-select"
                value={csBackup}
                onChange={(e) => setCsBackup(e.target.value)}
              >
                <option value="">无</option>
                {routes
                  .filter(
                    (r) => r.groupId === csGroup && r.id !== csRouteIds[0],
                  )
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.nodeId} / {r.inboundTag}
                    </option>
                  ))}
              </select>
            </div>
          )}
        </Modal>

        {/* Manage Member Group Routes Modal (add / remove / switch within one group) */}
        <Modal
          open={Boolean(manageGroup && manageGroupMember)}
          onClose={() => !busy && setManageGroup(null)}
          wide
          title={
            manageGroup && manageGroupMember
              ? `管理分组线路 · ${manageGroupMember.nickname} / ${manageGroup.groupId}`
              : ""
          }
          subtitle="勾选可一次性补充下放同组新线路，取消勾选可移除对应车位并撤权（历史账单保留）"
          footer={
            <>
              <button
                className="key"
                disabled={busy}
                onClick={() => setManageGroup(null)}
              >
                取消
              </button>
              <button
                className="key key-signal"
                disabled={
                  busy ||
                  (mgAddRouteIds.length === 0 && mgRemoveSeatIds.length === 0)
                }
                onClick={async () => {
                  if (!manageGroup || !manageGroupMember) return;
                  const validSeatIds = new Set(
                    manageGroupMemberSeats.map((s) => s.id),
                  );
                  const validRemove = mgRemoveSeatIds.filter((id) =>
                    validSeatIds.has(id),
                  );
                  const validAdd = mgAddRouteIds.filter(
                    (id) =>
                      !manageGroupOccupancy.has(id) &&
                      routeMap.get(id)?.groupId === manageGroup.groupId,
                  );
                  if (
                    validAdd.length !== mgAddRouteIds.length ||
                    validRemove.length !== mgRemoveSeatIds.length
                  ) {
                    setMgAddRouteIds(validAdd);
                    setMgRemoveSeatIds(validRemove);
                    onToast("该分组的线路或车位状态已变化，已同步最新选择，请核对后重试", "warning");
                    return;
                  }
                  if (validAdd.length === 0 && validRemove.length === 0) {
                    onToast("分组线路状态已变化，请核对后重试", "warning");
                    setMgAddRouteIds([]);
                    setMgRemoveSeatIds([]);
                    return;
                  }
                  if (
                    validAdd.length > MAX_GROUP_BATCH ||
                    validRemove.length > MAX_GROUP_BATCH
                  ) {
                    onToast(
                      `单次新增或移除均不能超过 ${MAX_GROUP_BATCH} 条线路`,
                      "warning",
                    );
                    return;
                  }
                  setBusy(true);
                  try {
                    const ok = await props.onUpdateGroupRoutes({
                      memberId: manageGroup.memberId,
                      groupId: manageGroup.groupId,
                      addRouteIds: validAdd,
                      removeSeatIds: validRemove,
                      quotaGiB: mgQuotaUnlimited
                        ? 0
                        : Math.max(1, Number(mgQuota) || 100),
                      days: mgDaysUnlimited
                        ? 0
                        : Math.max(1, Number(mgDays) || 30),
                      ipLimit: mgIp.trim() ? Math.max(1, Number(mgIp)) : null,
                    });
                    if (ok) setManageGroup(null);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {busy
                  ? "正在应用变更…"
                  : `应用分组变更（+${mgAddRouteIds.length} / -${mgRemoveSeatIds.length}）`}
              </button>
            </>
          }
        >
          {manageGroup && manageGroupMember && (() => {
            const groupRoutes = routes.filter(
              (r) => r.groupId === manageGroup.groupId,
            );
            const addSet = new Set(mgAddRouteIds);
            const removeSet = new Set(mgRemoveSeatIds);
            return (
              <>
                <div className="field">
                  <div className="sni-label-row">
                    <label>
                      {manageGroup.groupId} 分组线路清单（共 {groupRoutes.length} 条）
                    </label>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="key key-xs"
                        onClick={() => {
                          setMgRemoveSeatIds([]);
                          const candidates = groupRoutes
                            .filter((r) => !manageGroupOccupancy.has(r.id))
                            .map((r) => r.id);
                          if (candidates.length > MAX_GROUP_BATCH) {
                            onToast(
                              `单次最多新增 ${MAX_GROUP_BATCH} 条线路，已选中前 ${MAX_GROUP_BATCH} 条`,
                              "warning",
                            );
                          }
                          setMgAddRouteIds(
                            candidates.slice(0, MAX_GROUP_BATCH),
                          );
                        }}
                      >
                        全选组内线路
                      </button>
                      <button
                        type="button"
                        className="key key-xs"
                        onClick={() => {
                          setMgAddRouteIds([]);
                          setMgRemoveSeatIds([]);
                        }}
                      >
                        重置勾选
                      </button>
                    </div>
                  </div>
                  <div className="group-route-picker">
                    {groupRoutes.map((r) => {
                      const occ = manageGroupOccupancy.get(r.id);
                      const heldSeat = occ?.seat;
                      const isTransferTarget = Boolean(
                        occ && occ.kind === "pending" && occ.seat.current,
                      );
                      const markedRemove =
                        heldSeat && !isTransferTarget
                          ? removeSet.has(heldSeat.id)
                          : false;
                      const markedAdd = !occ && addSet.has(r.id);
                      const checked = occ ? !markedRemove : markedAdd;
                      const node = nodeMap.get(r.nodeId);
                      return (
                        <div
                          key={r.id}
                          className={`group-route-item${
                            markedRemove
                              ? " is-removing"
                              : markedAdd
                                ? " is-adding"
                                : isTransferTarget
                                  ? " is-held"
                                  : occ
                                    ? " is-selected"
                                    : ""
                          }`}
                        >
                          <label className="group-route-check-label">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={isTransferTarget}
                              onChange={(e) => {
                                if (isTransferTarget) return;
                                if (heldSeat) {
                                  if (e.target.checked) {
                                    setMgRemoveSeatIds((prev) =>
                                      prev.filter((id) => id !== heldSeat.id),
                                    );
                                  } else {
                                    if (
                                      mgRemoveSeatIds.length >= MAX_GROUP_BATCH
                                    ) {
                                      onToast(
                                        `单次最多移除 ${MAX_GROUP_BATCH} 个车位`,
                                        "warning",
                                      );
                                      return;
                                    }
                                    setMgRemoveSeatIds((prev) => [
                                      ...prev,
                                      heldSeat.id,
                                    ]);
                                  }
                                } else {
                                  if (e.target.checked) {
                                    if (
                                      mgAddRouteIds.length >= MAX_GROUP_BATCH
                                    ) {
                                      onToast(
                                        `单次最多新增 ${MAX_GROUP_BATCH} 条线路`,
                                        "warning",
                                      );
                                      return;
                                    }
                                    setMgAddRouteIds((prev) => [...prev, r.id]);
                                  } else {
                                    setMgAddRouteIds((prev) =>
                                      prev.filter((id) => id !== r.id),
                                    );
                                  }
                                }
                              }}
                            />
                            <span
                              className={`led led-${node?.status === "online" ? "on" : "off"}`}
                            />
                            <div className="group-route-item-main">
                              <div className="group-route-item-title mono">
                                {r.nodeId} / {r.inboundTag}
                              </div>
                              <div className="group-route-item-sub">
                                {node?.region ? `${node.region} · ` : ""}
                                {formatRouteSpecTag(r)}
                                {heldSeat && (
                                  <>
                                    {" · "}
                                    {isUnlimitedQuota(heldSeat.quotaBytes)
                                      ? "不限流量"
                                      : `余 ${formatBytes(heldSeat.remainingBytes, 0)}`}
                                    {" · "}
                                    {isUnlimitedExpiry(heldSeat.expiresAt)
                                      ? "长期有效"
                                      : `${formatDate(heldSeat.expiresAt)} 到期`}
                                  </>
                                )}
                              </div>
                            </div>
                          </label>
                          <div className="group-route-item-actions">
                            {isTransferTarget ? (
                              <span className="spec-tag spec-tag-signal">
                                换线待生效
                              </span>
                            ) : markedRemove ? (
                              <span className="spec-tag spec-tag-fault">
                                将移除并撤权
                              </span>
                            ) : markedAdd ? (
                              <span className="spec-tag spec-tag-signal">
                                将新开下放
                              </span>
                            ) : heldSeat ? (
                              <>
                                <span className="spec-tag">
                                  {seatStateWord(heldSeat)}
                                </span>
                                {heldSeat.current && groupRoutes.length > 1 && (
                                  <button
                                    type="button"
                                    className="key key-xs"
                                    title="无损切换到同组另一条线路并继承剩余流量与到期时间"
                                    onClick={() => {
                                      setManageGroup(null);
                                      openSwitch(heldSeat);
                                    }}
                                  >
                                    <ArrowLeftRight size={11} /> 换线
                                  </button>
                                )}
                              </>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {mgAddRouteIds.length > 0 && (
                  <div className="route-proto-panel">
                    <div className="route-proto-panel-head">
                      <span className="route-proto-panel-title">
                        新增下放的 {mgAddRouteIds.length} 条线路车位参数（已自动预填同组配置）
                      </span>
                    </div>
                    <div className="field-row">
                      <div className="field">
                        <label>单车位月额度 (GiB)</label>
                        <div className="hw-input-addon-wrap hw-input-addon-single">
                          <input
                            className="hw-input num"
                            type="number"
                            min={1}
                            placeholder={mgQuotaUnlimited ? "无限" : "100"}
                            value={mgQuotaUnlimited ? "" : mgQuota}
                            onChange={(e) => {
                              setMgQuotaUnlimited(false);
                              setMgQuota(e.target.value);
                            }}
                          />
                          <div className="hw-input-addons">
                            <button
                              type="button"
                              className={`hw-input-chip hw-input-chip-text${mgQuotaUnlimited ? " is-active" : ""}`}
                              aria-pressed={mgQuotaUnlimited}
                              onClick={() => {
                                if (mgQuotaUnlimited) {
                                  setMgQuotaUnlimited(false);
                                  if (!mgQuota.trim()) setMgQuota("100");
                                } else {
                                  setMgQuotaUnlimited(true);
                                }
                              }}
                            >
                              无限
                            </button>
                          </div>
                        </div>
                      </div>
                      <div className="field">
                        <label>有效期 (天)</label>
                        <div className="hw-input-addon-wrap hw-input-addon-single">
                          <input
                            className="hw-input num"
                            type="number"
                            min={1}
                            placeholder={mgDaysUnlimited ? "长期有效" : "90"}
                            value={mgDaysUnlimited ? "" : mgDays}
                            onChange={(e) => {
                              setMgDaysUnlimited(false);
                              setMgDays(e.target.value);
                            }}
                          />
                          <div className="hw-input-addons">
                            <button
                              type="button"
                              className={`hw-input-chip hw-input-chip-text${mgDaysUnlimited ? " is-active" : ""}`}
                              aria-pressed={mgDaysUnlimited}
                              onClick={() => {
                                if (mgDaysUnlimited) {
                                  setMgDaysUnlimited(false);
                                  if (!mgDays.trim()) setMgDays("90");
                                } else {
                                  setMgDaysUnlimited(true);
                                }
                              }}
                            >
                              无限
                            </button>
                          </div>
                        </div>
                      </div>
                      <div className="field">
                        <label>IP 上限</label>
                        <div className="hw-input-addon-wrap hw-input-addon-single">
                          <input
                            className="hw-input num"
                            type="number"
                            min={1}
                            placeholder="无限"
                            value={mgIp}
                            onChange={(e) => {
                              setMgIp(e.target.value);
                              if (e.target.value.trim()) setMgIpPrev(e.target.value);
                            }}
                          />
                          <div className="hw-input-addons">
                            <button
                              type="button"
                              className={`hw-input-chip hw-input-chip-text${!mgIp.trim() ? " is-active" : ""}`}
                              aria-pressed={!mgIp.trim()}
                              onClick={() => {
                                if (!mgIp.trim()) {
                                  setMgIp(mgIpPrev || "3");
                                } else {
                                  setMgIpPrev(mgIp);
                                  setMgIp("");
                                }
                              }}
                            >
                              无限
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {mgRemoveSeatIds.length > 0 && (
                  <div className="hw-alert-box">
                    取消勾选的 {mgRemoveSeatIds.length} 个车位将被退役并排队向对应服务器撤权，同时从该车友订阅中移除（历史账单会完整保留；如需保留剩余流量平滑迁移，请点右侧「换线」）。
                  </div>
                )}
              </>
            );
          })()}
        </Modal>

        {/* Quick Actions Modal */}
        <Modal
          open={Boolean(quickModal && quickSeat)}
          onClose={() => !busy && setQuickModal(null)}
          title={
            quickModal?.kind === "renew"
              ? `续费 · ${quickSeat?.groupId}`
              : quickModal?.kind === "quota"
                ? `${quickModal.isDefault ? "调整默认额度" : "调整本期额度"} · ${quickSeat?.groupId}`
                : quickModal?.kind === "resetDate"
                  ? `调整重置日期 · ${quickSeat?.groupId}`
                  : quickModal?.kind === "switch"
                    ? `切换线路 · ${quickSeat?.groupId}`
                    : quickSeat?.current
                      ? `修改备用线路 · ${quickSeat.groupId}`
                      : `分配主/备线路 · ${quickSeat?.groupId}`
          }
          footer={
            <>
              <button
                className="key"
                disabled={busy}
                onClick={() => setQuickModal(null)}
              >
                取消
              </button>
              <button
                className="key key-signal"
                disabled={busy}
                onClick={async () => {
                  if (!quickModal || !quickSeat) return;
                  const baseSeat = quickModal.snapshot;
                  setBusy(true);
                  try {
                    let ok = false;
                    if (quickModal.kind === "renew") {
                      if (qmDaysUnlimited && isUnlimitedExpiry(baseSeat.expiresAt)) {
                        onToast("该车位已是长期有效", "info");
                        return;
                      }
                      ok = await props.onRenewSeat(
                        baseSeat,
                        qmDaysUnlimited ? 0 : Math.max(1, Number(qmDays) || 30),
                      );
                    } else if (quickModal.kind === "quota") {
                      const nextQuotaGiB = qmQuotaUnlimited
                        ? 0
                        : Math.max(1, Number(qmQuota) || 100);
                      const nextQuotaBytes =
                        nextQuotaGiB <= 0 ? 0 : Math.round(nextQuotaGiB * GiB);
                      const origBytes = quickModal.isDefault
                        ? baseSeat.defaultQuotaBytes ?? baseSeat.quotaBytes
                        : baseSeat.quotaBytes;
                      if (nextQuotaBytes === origBytes) {
                        onToast(
                          quickModal.isDefault
                            ? "默认额度未发生变化"
                            : "本期额度未发生变化",
                          "info",
                        );
                        setQuickModal(null);
                        return;
                      }
                      ok = await props.onAdjustQuota(
                        baseSeat,
                        nextQuotaGiB,
                        quickModal.isDefault,
                      );
                    } else if (quickModal.kind === "resetDate") {
                      const day = Number(qmResetDay.trim());
                      if (!Number.isInteger(day) || day < 1 || day > 31) {
                        onToast("请输入 1 ~ 31 之间的整数日期", "warning");
                        return;
                      }
                      ok = await props.onUpdateResetDay(quickSeat.id, day);
                    } else if (quickModal.kind === "switch") {
                      if (qmRoute) {
                        ok = await props.onSwitchRoute(quickSeat, qmRoute);
                      }
                    } else if (qmRoute) {
                      ok = await props.onAssignRoute(
                        quickSeat,
                        qmRoute,
                        qmBackup || null,
                      );
                    }
                    if (ok) setQuickModal(null);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                确认提交
              </button>
            </>
          }
        >
          {quickModal?.kind === "renew" && quickSeat && (
            <>
              {isUnlimitedExpiry(quickSeat.expiresAt) && (
                <div
                  style={{ fontSize: 13, fontWeight: 500, color: "var(--ink-2)" }}
                >
                  当前车位长期有效；输入天数可从今日起改设有限有效期。
                </div>
              )}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {[30, 90, 180, 365].map((d) => (
                  <button
                    key={d}
                    className={`key key-sm${!qmDaysUnlimited && qmDays === String(d) ? " key-dark" : ""}`}
                    onClick={() => {
                      setQmDaysUnlimited(false);
                      setQmDays(String(d));
                    }}
                  >
                    {isUnlimitedExpiry(quickSeat.expiresAt) ? `${d} 天` : `+${d} 天`}
                  </button>
                ))}
              </div>
              <div className="field">
                <label>
                  {isUnlimitedExpiry(quickSeat.expiresAt) ? "有效天数（自今日起）" : "延长天数"}
                </label>
                <div className="hw-input-addon-wrap hw-input-addon-single">
                  <input
                    className="hw-input num"
                    name="days"
                    type="number"
                    min={1}
                    placeholder={qmDaysUnlimited ? "长期有效" : "例如：30"}
                    value={qmDaysUnlimited ? "" : qmDays}
                    onChange={(e) => {
                      setQmDaysUnlimited(false);
                      setQmDays(e.target.value);
                    }}
                  />
                  <div className="hw-input-addons">
                    <button
                      type="button"
                      className={`hw-input-chip hw-input-chip-text${qmDaysUnlimited ? " is-active" : ""}`}
                      disabled={isUnlimitedExpiry(quickSeat.expiresAt)}
                      aria-pressed={qmDaysUnlimited}
                      title={
                        isUnlimitedExpiry(quickSeat.expiresAt)
                          ? "当前已是长期有效"
                          : qmDaysUnlimited
                            ? "点击恢复按天续费"
                            : "设为长期有效"
                      }
                      onClick={() => {
                        if (qmDaysUnlimited) {
                          setQmDaysUnlimited(false);
                          if (!qmDays.trim()) setQmDays("30");
                        } else {
                          setQmDaysUnlimited(true);
                        }
                      }}
                    >
                      无限
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
          {quickModal?.kind === "quota" && (
            <>
              <div
                style={{ fontSize: 13, fontWeight: 500, color: "var(--ink-2)" }}
              >
                {quickModal.isDefault
                  ? "修改每月默认重置额度，下次周期重置时生效，不影响当前周期已分配流量。"
                  : "仅调整当前计费周期的总额度，下次重置仍按每月默认额度恢复。"}
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {[50, 100, 150, 200, 300].map((g) => (
                  <button
                    key={g}
                    className={`key key-sm${!qmQuotaUnlimited && qmQuota === String(g) ? " key-dark" : ""}`}
                    onClick={() => {
                      setQmQuotaUnlimited(false);
                      setQmQuota(String(g));
                    }}
                  >
                    {g} GiB
                  </button>
                ))}
              </div>
              <div className="field">
                <label>
                  {quickModal.isDefault ? "默认月额度 (GiB)" : "本期总额度 (GiB)"}
                </label>
                <div className="hw-input-addon-wrap hw-input-addon-single">
                  <input
                    className="hw-input num"
                    name="quota"
                    type="number"
                    min={1}
                    placeholder={qmQuotaUnlimited ? "无限" : "例如：100"}
                    value={qmQuotaUnlimited ? "" : qmQuota}
                    onChange={(e) => {
                      setQmQuotaUnlimited(false);
                      setQmQuota(e.target.value);
                    }}
                  />
                  <div className="hw-input-addons">
                    <button
                      type="button"
                      className={`hw-input-chip hw-input-chip-text${qmQuotaUnlimited ? " is-active" : ""}`}
                      aria-pressed={qmQuotaUnlimited}
                      title={qmQuotaUnlimited ? "当前不限额度，点击恢复数字额度" : "设为不限额度"}
                      onClick={() => {
                        if (qmQuotaUnlimited) {
                          setQmQuotaUnlimited(false);
                          if (!qmQuota.trim()) setQmQuota("100");
                        } else {
                          setQmQuotaUnlimited(true);
                        }
                      }}
                    >
                      无限
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
          {quickModal?.kind === "resetDate" && quickSeat && (
            <>
              <div
                style={{ fontSize: 13, fontWeight: 500, color: "var(--ink-2)" }}
              >
                当前为每月{" "}
                <strong className="mono">
                  {getResetDay(quickSeat.resetsAt, quickSeat.resetDay)}
                </strong>{" "}
                号重置（下次{" "}
                <strong className="mono">{formatDate(quickSeat.resetsAt)}</strong>
                ）。若当月不足 29~31 天，将自动在月末最后一天重置。
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {[1, 5, 10, 15, 20, 25, 28].map((d) => (
                  <button
                    key={d}
                    className={`key key-sm${qmResetDay === String(d) ? " key-dark" : ""}`}
                    onClick={() => setQmResetDay(String(d))}
                  >
                    每月 {d} 号
                  </button>
                ))}
              </div>
              <div className="field">
                <label>每月重置日（1 ~ 31 号）</label>
                <input
                  className="hw-input num"
                  type="number"
                  min={1}
                  max={31}
                  step={1}
                  value={qmResetDay}
                  onChange={(e) => setQmResetDay(e.target.value)}
                />
              </div>
            </>
          )}
          {quickModal?.kind === "assign" && quickSeat && (() => {
            const otherOccupied = occupiedRoutesByOtherSeats(quickSeat);
            const availableMainRoutes = routes.filter(
              (r) => r.groupId === quickSeat.groupId && !otherOccupied.has(r.id),
            );
            return (
              <>
                {!quickSeat.current && (
                  <div className="field">
                    <label>主入站线路（同组 {quickSeat.groupId}）</label>
                    {availableMainRoutes.length === 0 ? (
                      <div className="hw-info-box">
                        该分组内的所有线路均已由该车友其他车位占用，暂无可新分配的主线路。
                      </div>
                    ) : (
                      <select
                        className="hw-select"
                        value={qmRoute}
                        onChange={(e) => setQmRoute(e.target.value)}
                      >
                        {availableMainRoutes.map((r) => (
                          <option key={r.id} value={r.id}>
                            [{r.groupId}] {r.nodeId} / {r.inboundTag}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}
                <div className="field">
                  <label>备用线路（同组隐藏，可选）</label>
                  <select
                    className="hw-select"
                    value={qmBackup}
                    onChange={(e) => setQmBackup(e.target.value)}
                  >
                    <option value="">不设置备用</option>
                    {routes
                      .filter(
                        (r) =>
                          r.groupId === quickSeat.groupId && r.id !== qmRoute,
                      )
                      .map((r) => (
                        <option key={r.id} value={r.id}>
                          [{r.groupId}] {r.nodeId} / {r.inboundTag}
                        </option>
                      ))}
                  </select>
                </div>
              </>
            );
          })()}
          {quickModal?.kind === "switch" && quickSeat && (() => {
            const otherOccupied = occupiedRoutesByOtherSeats(quickSeat);
            const switchCandidates = routes.filter(
              (r) =>
                r.groupId === quickSeat.groupId &&
                r.id !== quickSeat.current?.routeId &&
                !otherOccupied.has(r.id),
            );
            return (
              <>
                <div
                  style={{ fontSize: 13.5, fontWeight: 500, color: "var(--ink-2)" }}
                >
                  切换后车友订阅链接不变，流量自动衔接，旧节点由后台自动停用。
                </div>
                <div className="field">
                  <label>切换到同组目标线路</label>
                  {switchCandidates.length === 0 ? (
                    <div className="hw-info-box">
                      同组暂无其他空闲线路可供切换（已被该车友其他车位占用的线路不可重复切换）。
                    </div>
                  ) : (
                    <select
                      className="hw-select"
                      value={qmRoute}
                      onChange={(e) => setQmRoute(e.target.value)}
                    >
                      {switchCandidates.map((r) => (
                        <option key={r.id} value={r.id}>
                          [{r.groupId}] {r.nodeId} / {r.inboundTag}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </>
            );
          })()}
        </Modal>

        {moving && (
          <Modal open title="修改车位归属" onClose={() => !busy && setMoving(null)}
            footer={<>
              <button className="key" disabled={busy} onClick={() => setMoving(null)}>取消</button>
              <button className="key key-signal" disabled={busy || !moving.groupId.trim()}
                onClick={async () => {
                  setBusy(true);
                  try {
                    if (await props.onMoveSeat(moving.id, { memberId: moving.memberId, groupId: moving.groupId.trim() })) {
                      onSelectMember(moving.memberId);
                      setMoving(null);
                    }
                  } finally { setBusy(false); }
                }}>保存归属</button>
            </>}>
            <div className="field">
              <label htmlFor="seat-owner">所属车友</label>
              <select id="seat-owner" className="hw-select" value={moving.memberId}
                onChange={(e) => setMoving({ ...moving, memberId: e.target.value })}>
                {members.map((m) => <option key={m.id} value={m.id}>{m.nickname} · {m.id}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="seat-group">车位分组</label>
              <input id="seat-group" className="hw-input" value={moving.groupId}
                onChange={(e) => setMoving({ ...moving, groupId: e.target.value })} />
            </div>
            <div className="hw-alert-box">变更后期限、额度和历史用量随车位保留。原线路将解绑，离线节点重连后撤权。请为新归属手动分配线路。</div>
          </Modal>
        )}

        <Modal
          open={!!deletion}
          onClose={() => !busy && setDeletion(null)}
          title={deletion?.title ?? ""}
          footer={
            <>
              <button className="key" disabled={busy} onClick={() => setDeletion(null)}>
                取消
              </button>
              <button
                className="key key-danger"
                disabled={busy}
                onClick={async () => {
                  if (!deletion || busy) return;
                  setBusy(true);
                  try {
                    if (await props.onDeleteMemberItem(deletion.kind, deletion.id)) setDeletion(null);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <Trash2 size={14} /> {busy ? "正在删除…" : "确认删除"}
              </button>
            </>
          }
        >
          <div style={{ fontSize: 14.5, fontWeight: 600 }}>{deletion?.detail}</div>
          <div className="hw-alert-box">
            删除后无法恢复，历史账单和用量会保留。主控将撤销线路授权，离线服务器需等 Agent 重连后才会停用旧凭据。
          </div>
        </Modal>
        <UsageReviewModal
          seat={reviewSeat}
          memberName={
            reviewSeat ? memberMap.get(reviewSeat.memberId)?.nickname : undefined
          }
          onClose={() => setReviewSeatId(null)}
          onSettled={props.onRefresh}
          onToast={onToast}
        />
      </div>
    </div>
  );
}
