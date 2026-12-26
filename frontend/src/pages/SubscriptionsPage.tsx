import type { CSSProperties } from "react";
import { useEffect, useState } from "react";
import { Check, Copy, FileCode2, Link2, RefreshCw, RotateCcw } from "lucide-react";
import type {
  LinkSet,
  Member,
  MemberLinkSummary,
  Seat,
  ToastItem,
} from "../types";
import {
  formatRelative,
  loadMemberLinks,
  loadSubscriptionTemplate,
  resetSubscriptionTemplate,
  saveSubscriptionTemplate,
} from "../api";

export function SubscriptionsPage({
  members,
  seats,
  links,
  publicOrigin,
  onRefresh,
  onToast,
}: {
  members: Member[];
  seats: Seat[];
  links: MemberLinkSummary[];
  publicOrigin: string;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const linkMap = new Map(links.map((l) => [l.memberId, l]));
  const [savedYaml, setSavedYaml] = useState<string | null>(null);
  const [draftYaml, setDraftYaml] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const [savingTpl, setSavingTpl] = useState(false);
  const [tokenCache, setTokenCache] = useState<Record<string, LinkSet>>({});
  const [busyMember, setBusyMember] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    loadSubscriptionTemplate()
      .then((res) => {
        if (!live) return;
        setSavedYaml(res.yaml);
        setDraftYaml(res.yaml);
      })
      .catch(() => {
        if (live) setLoadFailed(true);
      });
    return () => {
      live = false;
    };
  }, []);

  const dirty = savedYaml !== null && draftYaml !== savedYaml;

  const copy = (text: string, label: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    onToast(`已复制 ${label}`, "success");
  };

  const handleSaveTemplate = async () => {
    setSavingTpl(true);
    try {
      await saveSubscriptionTemplate(draftYaml);
      setSavedYaml(draftYaml);
      onToast("默认订阅模板已保存", "success");
    } catch (e) {
      onToast(e instanceof Error ? e.message : "保存模板失败", "error");
    } finally {
      setSavingTpl(false);
    }
  };

  const handleResetTemplate = async () => {
    setSavingTpl(true);
    try {
      await resetSubscriptionTemplate();
      const res = await loadSubscriptionTemplate();
      setSavedYaml(res.yaml);
      setDraftYaml(res.yaml);
      onToast("已恢复默认模板，局域网和国内流量直连", "info");
    } catch (e) {
      onToast(e instanceof Error ? e.message : "恢复默认失败", "error");
    } finally {
      setSavingTpl(false);
    }
  };

  const ensureAndCopy = async (
    m: Member,
    kind: "sub" | "mihomo" | "lookup",
  ) => {
    setBusyMember(m.id);
    try {
      let set = tokenCache[m.id];
      if (!set) {
        set = await loadMemberLinks(m.id, "");
        setTokenCache((prev) => ({ ...prev, [m.id]: set }));
      }
      const origin = (set.publicOrigin || publicOrigin || window.location.origin).replace(
        /\/$/,
        "",
      );
      if (kind === "sub") {
        copy(`${origin}/sub/${set.subscription}`, `${m.nickname} 通用订阅`);
      } else if (kind === "mihomo") {
        copy(`${origin}/mihomo/${set.subscription}`, `${m.nickname} Mihomo`);
      } else {
        copy(`${origin}/lookup/${set.lookup}`, `${m.nickname} 查询页`);
      }
    } catch (e) {
      onToast(e instanceof Error ? e.message : "读取订阅链接失败", "error");
    } finally {
      setBusyMember(null);
    }
  };

  const handleResetOrInit = async (
    m: Member,
    reset: "" | "subscription",
  ) => {
    setBusyMember(m.id);
    try {
      const set = await loadMemberLinks(m.id, reset);
      setTokenCache((prev) => ({ ...prev, [m.id]: set }));
      await onRefresh();
      onToast(
        reset === "" ? `已生成「${m.nickname}」订阅链接` : `已重置「${m.nickname}」订阅链接`,
        "success",
      );
    } catch (e) {
      onToast(e instanceof Error ? e.message : "操作失败", "error");
    } finally {
      setBusyMember(null);
    }
  };

  return (
    <div className="hw-scroll">
      <div className="hw-container">
        <section className="hw-plate">
          <div className="hw-plate-head" style={{ flexWrap: "wrap" }}>
            <div className="hw-plate-title">
              <FileCode2 size={16} /> 订阅模板（YAML）
              {dirty && <span className="spec-tag spec-tag-signal">未保存</span>}
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                className="key key-sm"
                disabled={!draftYaml}
                onClick={() => copy(draftYaml, "订阅模板 YAML")}
              >
                <Copy size={13} /> 复制 YAML
              </button>
              <button
                className="key key-sm"
                disabled={savingTpl || savedYaml === null}
                onClick={() => void handleResetTemplate()}
              >
                <RotateCcw size={13} /> 恢复默认
              </button>
              <button
                className="key key-sm key-signal"
                disabled={!dirty || savingTpl}
                onClick={() => void handleSaveTemplate()}
              >
                <Check size={13} /> {savingTpl ? "保存中…" : "保存模板"}
              </button>
            </div>
          </div>
          <div style={{ padding: 14 }}>
            <textarea
              className="yaml-editor"
              spellCheck={false}
              aria-label="默认订阅模板 YAML"
              disabled={savingTpl || savedYaml === null}
              placeholder={loadFailed ? "模板加载失败，请刷新后重试" : savedYaml === null ? "正在加载模板…" : "在此编辑 Mihomo YAML 订阅模板…"}
              value={draftYaml}
              onChange={(e) => setDraftYaml(e.target.value)}
            />
          </div>
        </section>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
          }}
        >
          <div className="hw-plate-title">
            <Link2 size={16} /> 订阅链接 ({members.length})
          </div>
          <span className="spec-tag mono">
            {publicOrigin || window.location.origin}
          </span>
        </div>

        <div className="plate-grid-3">
          {members.map((m, idx) => {
            const l = linkMap.get(m.id);
            const activeCount = seats.filter(
              (s) => s.memberId === m.id && s.effectiveRouteId,
            ).length;
            const disabled = busyMember === m.id;
            return (
              <div
                className="plate-card hw-stagger-card"
                style={{ "--stagger": idx } as CSSProperties}
                key={m.id}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <strong style={{ fontSize: 14.5 }}>{m.nickname}</strong>
                  <span className="led-status" style={{ fontSize: 12.5 }}>
                    <span
                      className={`led led-${l?.initialized ? "on" : "off"}`}
                    />
                    {l?.initialized ? `${activeCount} 个节点` : "未生成"}
                  </span>
                </div>
                <div style={{ fontSize: 12.5, color: "var(--ink-2)" }}>
                  最近拉取：{l?.fetched ? formatRelative(l.fetched) : "从未拉取"}
                </div>
                {l?.initialized ? (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      className="key key-sm key-dark"
                      disabled={disabled}
                      onClick={() => void ensureAndCopy(m, "sub")}
                    >
                      <Copy size={12} /> 通用订阅
                    </button>
                    <button
                      className="key key-sm"
                      disabled={disabled}
                      onClick={() => void ensureAndCopy(m, "mihomo")}
                    >
                      Mihomo
                    </button>
                    <button
                      className="key key-sm"
                      disabled={disabled}
                      onClick={() => void ensureAndCopy(m, "lookup")}
                    >
                      <Link2 size={12} /> 查询页
                    </button>
                    <button
                      className="key key-sm key-danger"
                      disabled={disabled}
                      onClick={() => void handleResetOrInit(m, "subscription")}
                      title="重置订阅"
                    >
                      <RefreshCw size={12} />
                    </button>
                  </div>
                ) : (
                  <button
                    className="key key-sm key-signal"
                    disabled={disabled}
                    onClick={() => void handleResetOrInit(m, "")}
                  >
                    生成订阅
                  </button>
                )}
              </div>
            );
          })}
          {members.length === 0 && (
            <div className="plate-card" style={{ color: "var(--ink-2)" }}>
              暂无车友，请先在「车友与车位」添加车友。
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
