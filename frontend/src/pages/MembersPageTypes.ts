import type {
  Member,
  MemberLinkSummary,
  NodeInfo,
  Outbound,
  Route,
  Seat,
  ToastItem,
} from "../types";

export type MembersPageProps = {
  members: Member[];
  seats: Seat[];
  routes: Route[];
  nodes: NodeInfo[];
  links: MemberLinkSummary[];
  outbounds: Outbound[];
  publicOrigin: string;
  initialFilter?: string;
  selectedMemberId: string;
  onSelectMember: (id: string) => void;
  onOpenPublicOriginSettings?: () => void;
  onAddMember: (nickname: string, note: string) => Promise<boolean>;
  onRenameMember: (id: string, nickname: string, note: string) => Promise<boolean>;
  onMoveSeat: (id: string, v: Pick<Seat, "memberId" | "groupId">) => Promise<boolean>;
  onDeleteMemberItem: (kind: "members" | "seats", id: string) => Promise<boolean>;
  onCreateSeat: (payload: {
    memberId: string;
    groupId: string;
    quotaGiB: number;
    days: number;
    ipLimit: number | null;
    routeId: string;
    backupRouteId: string;
    exitPolicy: string;
  }) => Promise<boolean>;
  onRenewSeat: (seat: Seat, addDays: number) => Promise<boolean>;
  onAdjustQuota: (
    seat: Seat,
    newQuotaGiB: number,
    isDefault: boolean,
  ) => Promise<boolean>;
  onUpdateResetDay: (seatId: string, dayOfMonth: number) => Promise<boolean>;
  onUpdateIpLimit: (seatId: string, ipLimit: number | null) => Promise<boolean>;
  onTogglePause: (seat: Seat) => Promise<boolean>;
  onAssignRoute: (
    seat: Seat,
    routeId: string,
    backupRouteId: string | null,
    exitPolicy: string,
  ) => Promise<boolean>;
  onConfirmProposal: (proposalId: string) => Promise<boolean>;
  onCancelProposal: (proposalId: string) => Promise<boolean>;
  onSwitchRoute: (
    seat: Seat,
    targetRouteId: string,
    exitPolicy: string,
  ) => Promise<boolean>;
  onRevokeAssignment: (assignmentId: string) => Promise<boolean>;
  onRefresh: () => Promise<void>;
  onToast: (message: string, tone?: ToastItem["tone"]) => void;
};
