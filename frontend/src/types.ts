export type ThemeMode = "light" | "system" | "dark";
export type ResolvedTheme = "light" | "dark";

export type NavPageId =
  | "overview"
  | "members"
  | "nodes"
  | "routes"
  | "exits"
  | "routing"
  | "subscriptions"
  | "ops";

export type Member = {
  id: string;
  nickname: string;
  note?: string;
  createdAt?: number;
};

export type NodeStatus = "online" | "offline" | "waiting" | "incompatible";

export type NodeRole = "edge" | "exit" | "both";

export type AgentUpdateState =
  | ""
  | "pending"
  | "updating"
  | "restarting"
  | "succeeded"
  | "failed";

export type FirewallState = "" | "active" | "inactive" | "absent" | "error";

export type FirewallPort = {
  port: number;
  protocol: "tcp" | "udp";
};

export type FirewallTakeoverItem = {
  port: number;
  protocol: "tcp" | "udp";
  rule: string;
  comment: string;
};

export type FirewallConflict = {
  port: number;
  protocol: "tcp" | "udp";
  comment: string;
  rule: string;
  takeoverPending?: boolean;
};

export type FirewallWhitelistPort = {
  port: number;
  protocol: "tcp" | "udp";
  listenIp?: string;
  sources: string[];
};

export type NodeDetailFirewall = {
  capable: boolean;
  state: FirewallState;
  reportedAt: number;
  error: string;
  managedPorts: FirewallPort[];
  whitelistedPorts?: FirewallWhitelistPort[];
  conflicts: FirewallConflict[];
};

export type NodeRemoval = {
  bindings: string[];
  routes: Pick<Route, "id" | "inboundTag">[];
  exits: Pick<ManagedExit, "id" | "name">[];
};

export type NodeInfo = {
  certificateId?: string;
  id: string;
  region?: string;
  regionManual?: boolean;
  role?: NodeRole;
  status: NodeStatus;
  major: number;
  minor: number;
  lastSeen: number;
  managed: boolean;
  publisher: boolean;
  routingCapable?: boolean;
  coreCapable?: boolean;
  telemetryCapable?: boolean;
  agentUpdateCapable?: boolean;
  agentVersion?: string;
  agentUpdateState?: AgentUpdateState;
  agentUpdateTarget?: string;
  agentUpdateError?: string;
  agentUpdateAt?: number;
  firewallCapable?: boolean;
  firewallWhitelistCapable?: boolean;
  firewallState?: FirewallState;
  firewallConflicts?: FirewallConflict[];
  sniProbeCapable?: boolean;
  exitCapable?: boolean;
  inboundV2Capable?: boolean;
  publicIps?: string[];
  localIps?: string[];
};

export type SNICandidate = {
  domain: string;
  group: "speed" | "near";
  latencyMs: number;
};

export type NodeSNIProbeView = {
  nodeId: string;
  capable: boolean;
  probedAt: number;
  probePending: boolean;
  region: "" | "us-west" | "jp" | "hk" | "sg";
  tested: number;
  candidates: SNICandidate[];
  error: string;
};

export type ManagedExitProtocol = "ss2022" | "vless" | "socks";

export type ManagedExitIPStrategy =
  | "auto"
  | "ipv4_only"
  | "ipv6_only"
  | "ipv4_first"
  | "ipv6_first"
  | "warp";

export type ManagedExitWhitelistMode = "all_edges" | "deployed_edges";

export type ManagedExitSyncState =
  | ""
  | "applied"
  | "pending"
  | "dirty"
  | "failed"
  | "unsupported";

export type ManagedExit = {
  id: string;
  nodeId: string;
  name: string;
  tag: string;
  protocol: ManagedExitProtocol;
  listenIp: string;
  listenPort: number;
  address: string;
  credential: string;
  ipStrategy: ManagedExitIPStrategy;
  outboundIpv4: string;
  outboundIpv6: string;
  whitelistEnabled: boolean;
  whitelistMode: ManagedExitWhitelistMode;
  whitelistExtraIps: string[];
  allowOnlyDeployedEdges: boolean;
  enabled: boolean;
  updatedAt: number;
  effectiveWhitelistIps?: string[];
  syncState?: ManagedExitSyncState;
  lastError?: string;
  exitCapable?: boolean;
  firewallWhitelistCapable?: boolean;
};

export type OwnerInfo = {
  username: string;
  totpEnabled: boolean;
  updatedAt: number;
};

export type RouteProtocol =
  | "vless"
  | "shadowsocks"
  | "hysteria"
  | "trojan"
  | "vmess";

export type RouteTransport =
  | "tcp"
  | "xhttp"
  | "ws"
  | "grpc"
  | "httpupgrade"
  | "hysteria";

export type RouteSecurity = "none" | "tls" | "reality";

export type TLSCertMode = "" | "files" | "self_signed";

export type SSMethod =
  | "2022-blake3-aes-128-gcm"
  | "2022-blake3-aes-256-gcm"
  | "aes-128-gcm"
  | "aes-256-gcm"
  | "chacha20-ietf-poly1305"
  | "xchacha20-ietf-poly1305";

export type VlessEncPair = {
  mode: "mlkem768" | "x25519";
  decryption: string;
  encryption: string;
};

export type Endpoint = {
  version: number;
  state: string;
  nodeBusy?: boolean;
  portError?: string;
  inboundV2Capable?: boolean;
  protocol?: RouteProtocol | "";
  listen: string;
  serverPort: number;
  host: string;
  port: number;
  transport: string;
  clientFlow: string;
  xPath: string;
  xHost: string;
  xMode: string;
  sni: string;
  publicKey: string;
  shortId: string;
  vlessEncryption?: string;
  tlsCertMode?: TLSCertMode;
  tlsCertFile?: string;
  tlsKeyFile?: string;
  tlsInsecure?: boolean;
  grpcServiceName?: string;
  grpcAuthority?: string;
  grpcMultiMode?: boolean;
  ssMethod?: SSMethod | "";
  ssServerKey?: string;
  hyObfsPassword?: string;
  hyUpMbps?: number;
  hyDownMbps?: number;
  hyMasqUrl?: string;
};

export type Route = {
  id: string;
  groupId: string;
  nodeId: string;
  inboundTag: string;
  protocol?: RouteProtocol | "";
  host: string;
  port: number;
  serverPort?: number;
  transport?: string;
  clientFlow?: string;
  sni?: string;
  publicKey?: string;
  shortId?: string;
  xPath?: string;
  xHost?: string;
  xMode?: string;
  vlessEncryption?: string;
  tlsCertMode?: TLSCertMode;
  tlsInsecure?: boolean;
  grpcServiceName?: string;
  grpcAuthority?: string;
  grpcMultiMode?: boolean;
  ssMethod?: SSMethod | "";
  ssServerKey?: string;
  hyObfsPassword?: string;
  hyUpMbps?: number;
  hyDownMbps?: number;
  hyMasqUrl?: string;
};

export type RouteRelocationPhaseState =
  | "skipped"
  | "waiting"
  | "pending"
  | "applied"
  | "failed";

export type RouteRelocationStatus = {
  id: string;
  oldRouteId: string;
  newRouteId: string;
  sourceNodeId: string;
  sourceInboundTag: string;
  targetNodeId: string;
  targetInboundTag: string;
  groupId: string;
  removalRequired: boolean;
  removalVersion?: number;
  removalState: RouteRelocationPhaseState;
  syncRequired: boolean;
  syncVersion?: number;
  syncState: RouteRelocationPhaseState;
  status: "running" | "succeeded" | "failed";
  stage: "removing_old" | "syncing_new" | "done" | "failed";
  errorCode?: string;
  errorSlug?: string;
  errorDetail?: string;
  portError?: string;
  canRetrySync?: boolean;
  createdAt: number;
  updatedAt: number;
};

export type GroupRoutesResult = {
  createdSeatIds: string[];
  retiredSeatIds: string[];
};

export type Assignment = {
  id: string;
  routeId: string;
  backupRouteId: string | null;
  exitPolicy: string;
};

export type SyncState =
  | ""
  | "pending"
  | "failed"
  | "applied"
  | "revoking"
  | "resubmit";

export type QuotaAdjustment = {
  changedAt: number;
  previousBytes: number;
  newBytes: number;
};

export type UsageReviewItem = {
  assignment: string;
  period: number;
  sequence: number;
  anomalies: number;
  seatId: string;
  uploadBytes: number;
  downloadBytes: number;
  sampled: number;
  rejectedSequence: number;
  rejectedUploadBytes: number;
  rejectedDownloadBytes: number;
  rejectedSampled: number;
};

export type UsageSettlement = {
  assignment: string;
  period: number;
  sequence: number;
  anomalies: number;
  addUploadBytes: number;
  addDownloadBytes: number;
  settledAt: number;
};

export type SeatHistoryPeriod = {
  openedAt: number;
  expiresAt: number;
  startsAt: number;
  resetsAt: number;
  quotaBytes: number;
  uploadBytes: number;
  downloadBytes: number;
  carriedBytes: number;
  remainingBytes: number;
  lastSampled: number;
  review: boolean;
  changes: QuotaAdjustment[];
};

export type Seat = {
  syncState: SyncState;
  lastSampled: number;
  review: boolean;
  id: string;
  memberId: string;
  groupId: string;
  paused: boolean;
  openedAt?: number;
  startsAt: number;
  expiresAt: number;
  resetsAt: number;
  defaultQuotaBytes?: number;
  resetDay?: number | null;
  quotaBytes: number;
  remainingBytes: number;
  carriedBytes: number;
  uploadBytes: number;
  downloadBytes: number;
  ipLimit: number | null;
  ipBlockUntil?: number | null;
  reasons: string[];
  current: Assignment | null;
  pending: Assignment | null;
  effectiveRouteId: string | null;
};

export type LinkSet = {
  publicOrigin?: string;
  subscription: string;
  lookup: string;
  fetched: number;
};

export type MemberLinkSummary = {
  memberId: string;
  initialized: boolean;
  fetched: number;
  publicOrigin: string;
};

export type SubscriptionTemplateResponse = {
  yaml: string;
  isDefault: boolean;
};

export type NodeNameVariable = {
  token: string;
  name: string;
  label: string;
  description: string;
  example: string;
};

export type SubscriptionNodeNameTemplateResponse = {
  template: string;
  defaultTemplate: string;
  isDefault: boolean;
  variables: NodeNameVariable[];
};

export type TransferState =
  | "pending"
  | "revoking"
  | "lost"
  | "settled"
  | "failed"
  | "canceled";

export type Transfer = {
  request: string;
  source: string;
  route: string;
  exit?: string;
  seat: string;
  target?: string;
  created: number;
  switched: number | null;
  settled?: number | null;
  baseline: number;
  period?: number;
  state: TransferState;
};

export type StatsSummary = {
  at: number;
  members: number;
  seats: number;
  effective: number;
  expired: number;
  expiring: number;
  low: number;
  paused: number;
  review: number;
  revoking: number;
  moving: number;
  uploadBytes: number;
  downloadBytes: number;
  carriedBytes: number;
  remainingBytes: number;
};

export type StatsTrendMonth = {
  month: string;
  seats: number;
  periods: number;
  quotaBytes: number;
  uploadBytes: number;
  downloadBytes: number;
  carriedBytes: number;
};

export type AuditEvent = {
  id: number;
  at: number;
  action: string;
  target: string;
  version: number;
  result: string;
};

export type ProbeMetrics = {
  cpu: number;
  mem_used: number;
  mem_total: number;
  disk_used: number;
  disk_total: number;
  net_rx?: number;
  net_tx?: number;
};

export type ProbePingSample = {
  ts: number;
  latency_ms: number | null;
};

export type ProbePing = {
  task_id: number;
  name: string;
  latency_ms: number | null;
  loss: number;
  checked_at: number;
  history?: ProbePingSample[];
};

export type CarrierSlotKey = "ct4" | "cu4" | "cm4" | "ct6" | "cu6" | "cm6";

export type CarrierRouteTier =
  | "premium"
  | "optimized"
  | "standard"
  | "detour"
  | "unknown";

export type CarrierRouteEntry = {
  slot: CarrierSlotKey;
  line: string;
  tier: CarrierRouteTier;
  asn?: string;
  detail?: string;
  probedAt: number;
};

export type NodeCarrierRoutesView = {
  nodeId: string;
  probedAt: number;
  probePending: boolean;
  routes: CarrierRouteEntry[];
};

export type CarrierTraceTargets = {
  ct4: string;
  cu4: string;
  cm4: string;
  ct6: string;
  cu6: string;
  cm6: string;
};

export type CarrierTraceTargetsSettings = {
  targets: CarrierTraceTargets;
  defaults: CarrierTraceTargets;
  custom: boolean;
};

export type ProbeNode = {
  id: number;
  name: string;
  online: boolean;
  last_seen: number;
  month_rx: number;
  month_tx: number;
  total_rx: number;
  total_tx: number;
  metrics: ProbeMetrics | null;
  pings?: ProbePing[];
};

export type NodeDetailInbound = {
  routeId: string;
  groupId: string;
  inboundTag: string;
  protocol?: RouteProtocol | "";
  host: string;
  port: number;
  listen: string;
  serverPort: number;
  transport: string;
  clientFlow: string;
  sni: string;
  publishState: string;
  publishVersion: number;
  portError: string;
  activeSeats: number;
  backupSeats: number;
};

export type NodeDetailOutbound = {
  id: string;
  tag: string;
  name: string;
  protocol: string;
  address: string;
  port: number;
  source: "builtin" | "managed" | "external";
  managedExitId?: string;
  exitNodeId?: string;
  builtin: boolean;
  probed: boolean;
  reachable: boolean;
  latencyMs: number;
  loss?: number;
  samples?: number;
  txBps?: number;
  rxBps?: number;
  checkedAt: number;
  error?: string;
};

export type NodeDetailHostedExit = {
  id: string;
  name: string;
  tag: string;
  protocol: ManagedExitProtocol;
  listenIp?: string;
  listenPort: number;
  address: string;
  ipStrategy: ManagedExitIPStrategy;
  outboundIpv4?: string;
  outboundIpv6?: string;
  whitelistEnabled?: boolean;
  whitelistMode?: ManagedExitWhitelistMode;
  whitelistExtraIps?: string[];
  effectiveWhitelistIps?: string[];
  syncState?: ManagedExitSyncState;
  enabled: boolean;
  deployedEdgeIds: string[];
};

export type NodeDetailRouting = {
  routingCapable: boolean;
  defaultOutboundCapable?: boolean;
  syncState: "applied" | "pending" | "failed" | "dirty" | "unsupported";
  releaseVersion: number;
  reportedAt: number;
  probePending: boolean;
  lastError: string;
  defaultOutbound?: string;
  defaultOutboundActive?: boolean;
  defaultOutboundSkipReason?: string;
  rules: DesiredRuleView[];
};

export type NodeDetailMember = {
  memberId: string;
  nickname: string;
  note: string;
  seatId: string;
  groupId: string;
  routeId: string;
  inboundTag: string;
  binding: "main" | "pending" | "backup";
  exitPolicy: string;
  syncState: SyncState;
  paused: boolean;
  reasons: string[];
  quotaBytes: number;
  remainingBytes: number;
  uploadBytes: number;
  downloadBytes: number;
  expiresAt: number;
};

export type NodeDetail = {
  id: string;
  certificateId?: string;
  region: string;
  regionManual?: boolean;
  role: NodeRole;
  status: NodeStatus;
  major: number;
  minor: number;
  lastSeen: number;
  managed: boolean;
  publisher: boolean;
  routingCapable: boolean;
  coreCapable: boolean;
  telemetryCapable?: boolean;
  agentUpdateCapable?: boolean;
  exitCapable?: boolean;
  firewallWhitelistCapable?: boolean;
  publicIps?: string[];
  localIps?: string[];
  agentVersion?: string;
  agentUpdateState?: AgentUpdateState;
  agentUpdateTarget?: string;
  agentUpdateError?: string;
  agentUpdateAt?: number;
  firewall?: NodeDetailFirewall;
  inbounds: NodeDetailInbound[];
  outbounds: NodeDetailOutbound[];
  hostedExits: NodeDetailHostedExit[];
  routing: NodeDetailRouting;
  members: NodeDetailMember[];
};

export type MonitorResponse = {
  fetchedAt: number;
  nodes: ProbeNode[];
};

export type PublicOriginSource = "env" | "database" | "unset";
export type AgentMode = "disabled" | "local" | "direct" | "websocket";

export type SystemInfo = {
  revision: string;
  ownerUsername: string;
  publicOrigin: string;
  publicOriginSource?: PublicOriginSource;
  publicOriginEditable?: boolean;
  adminListen?: string;
  publicListen?: string;
  agentMode?: AgentMode;
  agentOrigin?: string;
  agentListen?: string;
  backupDir?: string;
  monitorConfigured: boolean;
  enrollmentEnabled: boolean;
  agentAutoUpdate?: boolean;
  serverTime: number;
};

export type BackupInterval = "6h" | "12h" | "daily" | "weekly";

export type BackupSettings = {
  enabled: boolean;
  interval: BackupInterval;
  hour: number;
  minute: number;
  weekday: number;
  maxKeep: number;
  includeAgentCA: boolean;
};

export type BackupStats = {
  members: number;
  seats: number;
  nodes: number;
  routes: number;
  assignments: number;
};

export type BackupItem = {
  name: string;
  size: number;
  sha256: string;
  createdAt: number;
  trigger: "manual" | "scheduled" | "external" | string;
  revision: string;
  schemaVersion: number;
  includes: string[];
  stats: BackupStats;
};

export type BackupListResponse = {
  dir: string;
  dirSource: "default" | "env" | string;
  running: boolean;
  lastRunAt: number;
  lastError: string;
  nextRunAt: number;
  hasAgentCA: boolean;
  totalBytes: number;
  settings: BackupSettings;
  settingsCorrupt?: boolean;
  items: BackupItem[];
};

export type BackupCreateResponse = {
  item: BackupItem;
  pruned: number;
};

export type BackupSettingsResponse = {
  settings: BackupSettings;
  nextRunAt: number;
};

export type Outbound = {
  id: string;
  tag: string;
  name: string;
  protocol: string;
  address: string;
  port: number;
  configJson: string;
  remark: string;
  nodeIds: string[];
  updatedAt: number;
  ruleCount: number;
  source?: "builtin" | "managed" | "external";
  managedExitId?: string;
  sortOrder?: number;
  credential?: string;
};

export type RoutingRule = {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  outboundTag: string;
  domains: string[];
  ips: string[];
  ports: string;
  network: string;
  protocols: string[];
  inboundTags: string[];
  remark: string;
  nodeIds: string[];
  memberIds: string[];
  updatedAt: number;
};

export type OutboundProbe = {
  tag: string;
  protocol: string;
  address?: string;
  port?: number;
  reachable: boolean;
  latencyMs: number;
  loss?: number;
  samples?: number;
  txBps?: number;
  rxBps?: number;
  error?: string;
  checkedAt: number;
};

export type ActiveRuleReport = {
  index: number;
  ruleTag?: string;
  outboundTag: string;
  domain?: string[];
  ip?: string[];
  port?: string;
  network?: string;
  protocol?: string[];
  inboundTag?: string[];
  user?: string[];
};

export type DesiredOutboundView = {
  id: string;
  tag: string;
  name: string;
  protocol: string;
  address: string;
  port: number;
  builtin: boolean;
};

export type DesiredRuleView = {
  id: string;
  priority: number;
  name: string;
  enabled: boolean;
  outboundTag: string;
  domains: string[];
  ips: string[];
  ports: string;
  network: string;
  protocols: string[];
  inboundTags: string[];
  memberIds: string[];
  memberNames: string[];
  resolvedUsers: string[];
  activeOnNode: boolean;
  skipReason: string;
};

export type NodeRoutingView = {
  nodeId: string;
  routingCapable: boolean;
  defaultOutboundCapable?: boolean;
  syncState: "applied" | "pending" | "failed" | "dirty" | "unsupported";
  desiredHash: string;
  appliedHash: string;
  releaseVersion: number;
  lastError: string;
  reportedAt: number;
  probePending: boolean;
  defaultOutbound?: string;
  defaultOutboundActive?: boolean;
  defaultOutboundSkipReason?: string;
  desiredOutbounds: DesiredOutboundView[];
  liveOutbounds: OutboundProbe[];
  desiredRules: DesiredRuleView[];
  liveRules: ActiveRuleReport[];
};

export type CoreStatus = {
  reportedAt: number;
  xrayVersion: string;
  xrayBinary: string;
  xrayState: string;
  xrayHealthy: boolean;
  xrayStartedAt: number;
  agentVersion: string;
  arch: string;
  geoipUpdatedAt: number;
  geoipSize: number;
  geositeUpdatedAt: number;
  geositeSize: number;
  capabilities: string[];
};

export type CoreJobView = {
  id: string;
  nodeId: string;
  action:
    | "inspect"
    | "restart_xray"
    | "upgrade_xray"
    | "update_geodata"
    | "fetch_logs"
    | "fetch_config";
  params?: Record<string, unknown>;
  state: "pending" | "running" | "succeeded" | "failed";
  message?: string;
  error?: string;
  logs?: string;
  configBody?: string;
  createdAt: number;
  updatedAt: number;
};

export type CoreNodeSummary = {
  nodeId: string;
  nodeStatus: NodeStatus;
  managed: boolean;
  publisher: boolean;
  routingCapable: boolean;
  coreCapable: boolean;
  reportedAt: number;
  status: CoreStatus | null;
  latestJob: CoreJobView | null;
};

export type XrayReleaseInfo = {
  tag: string;
  publishedAt: string;
  prerelease: boolean;
};

export type UpdateState = {
  current: string;
  latest: string;
  status: string;
  checkedAt?: number;
  releaseUrl?: string;
  releaseNotes?: string;
};

export type ToastItem = {
  id: string;
  message: string;
  tone: "info" | "success" | "warning" | "error";
};
