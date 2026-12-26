import {
  ArrowDownToLine,
  ArrowUpFromLine,
  ChevronRight,
  Server,
} from "lucide-react";
import type { NodeInfo } from "../types";

const STATUS_LABELS: Record<NodeInfo["status"], string> = {
  online: "在线",
  offline: "离线",
  waiting: "待接入",
  incompatible: "版本不兼容",
};

export function ServerChip({
  nodeId,
  status,
  compact = false,
}: {
  nodeId: string;
  status?: NodeInfo["status"];
  compact?: boolean;
}) {
  const tone =
    status === "online" ? "on" : status === "waiting" ? "warn" : "fault";
  const statusLabel = status ? STATUS_LABELS[status] : undefined;
  return (
    <span
      className={`route-target-chip${compact ? " route-target-chip-compact" : ""}`}
      title={
        statusLabel
          ? `所属服务器：${nodeId}（${statusLabel}）`
          : `所属服务器：${nodeId}`
      }
    >
      <Server
        size={compact ? 11 : 12}
        style={{ color: "var(--ink-2)", flexShrink: 0 }}
        aria-hidden="true"
      />
      <span className="route-target-chip-kind">服务器</span>
      <span className="mono route-target-chip-name">{nodeId}</span>
      {statusLabel && (
        <span
          className={`led led-${tone}`}
          role="img"
          aria-label={statusLabel}
          style={{ width: 6, height: 6, marginLeft: 2, flexShrink: 0 }}
        />
      )}
    </span>
  );
}

function DirectionChip({
  kind,
  tag,
  compact = false,
}: {
  kind: "inbound" | "exit";
  tag: string;
  compact?: boolean;
}) {
  const Icon = kind === "inbound" ? ArrowDownToLine : ArrowUpFromLine;
  const label = kind === "inbound" ? "入站" : "出口";
  return (
    <span
      className={`route-target-chip route-target-chip-inbound${compact ? " route-target-chip-compact" : ""}`}
      title={`${label}标识：${tag}`}
    >
      <Icon
        size={compact ? 11 : 12}
        style={{ color: "var(--signal)", flexShrink: 0 }}
        aria-hidden="true"
      />
      <span className="route-target-chip-kind">{label}</span>
      <span className="mono route-target-chip-name">{tag}</span>
    </span>
  );
}

export function InboundChip({
  inboundTag,
  compact = false,
}: {
  inboundTag: string;
  compact?: boolean;
}) {
  return <DirectionChip kind="inbound" tag={inboundTag} compact={compact} />;
}

export function ExitChip({
  tag,
  compact = false,
}: {
  tag: string;
  compact?: boolean;
}) {
  return <DirectionChip kind="exit" tag={tag} compact={compact} />;
}

function TargetChain({
  nodeId,
  kind,
  tag,
  status,
  compact = false,
}: {
  nodeId: string;
  kind: "inbound" | "exit";
  tag: string;
  status?: NodeInfo["status"];
  compact?: boolean;
}) {
  return (
    <span
      className={`route-target-chain${compact ? " route-target-chain-compact" : ""}`}
    >
      <ServerChip nodeId={nodeId} status={status} compact={compact} />
      <ChevronRight
        size={compact ? 12 : 13}
        className="route-target-sep"
        aria-hidden="true"
      />
      <DirectionChip kind={kind} tag={tag} compact={compact} />
    </span>
  );
}

export function RouteTargetChain({
  nodeId,
  inboundTag,
  status,
  compact = false,
}: {
  nodeId: string;
  inboundTag: string;
  status?: NodeInfo["status"];
  compact?: boolean;
}) {
  return (
    <TargetChain
      nodeId={nodeId}
      kind="inbound"
      tag={inboundTag}
      status={status}
      compact={compact}
    />
  );
}

export function ExitTargetChain({
  nodeId,
  tag,
  status,
  compact = false,
}: {
  nodeId: string;
  tag: string;
  status?: NodeInfo["status"];
  compact?: boolean;
}) {
  return (
    <TargetChain
      nodeId={nodeId}
      kind="exit"
      tag={tag}
      status={status}
      compact={compact}
    />
  );
}
