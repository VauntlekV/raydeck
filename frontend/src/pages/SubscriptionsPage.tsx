import type { CSSProperties } from "react";
import { useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  ExternalLink,
  FileCode2,
  Link2,
  RefreshCw,
  RotateCcw,
  Tag,
} from "lucide-react";
import type {
  Member,
  MemberLinkSummary,
  NodeNameVariable,
  Seat,
  ToastItem,
} from "../types";
import {
  formatRelative,
  loadMemberLinks,
  loadSubscriptionNodeNameTemplate,
  loadSubscriptionTemplate,
  resetSubscriptionNodeNameTemplate,
  resetSubscriptionTemplate,
  saveSubscriptionNodeNameTemplate,
  saveSubscriptionTemplate,
} from "../api";
import {
  buildMemberSubscriptionUrls,
  normalizePublicOrigin,
} from "../publicOrigin";
import { copyToClipboard } from "../clipboard";
import {
  DEFAULT_NODE_NAME_TEMPLATE,
  DEFAULT_NODE_NAME_VARIABLES,
  NODE_NAME_PREVIEW_SAMPLES,
  formatNodeName,
  insertVariableToken,
  validateNodeNameTemplate,
} from "../nodeNameTemplate";

export function SubscriptionsPage({
  members,
  seats,
  links,
  publicOrigin,
  onOpenPublicOriginSettings,
  onRefresh,
  onToast,
}: {
  members: Member[];
  seats: Seat[];
  links: MemberLinkSummary[];
  publicOrigin: string;
  onOpenPublicOriginSettings?: () => void;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, tone?: ToastItem["tone"]) => void;
}) {
  const linkMap = new Map(links.map((l) => [l.memberId, l]));
  const effectiveOrigin = normalizePublicOrigin(publicOrigin);

  // Node name template state
  const [nameTplLoaded, setNameTplLoaded] = useState(false);
  const [nameTplLoadFailed, setNameTplLoadFailed] = useState(false);
  const [nameTplDefault, setNameTplDefault] = useState(
    DEFAULT_NODE_NAME_TEMPLATE,
  );
  const [nameTplSaved, setNameTplSaved] = useState(DEFAULT_NODE_NAME_TEMPLATE);
  const [nameTplSavedIsDefault, setNameTplSavedIsDefault] = useState(true);
  const [nameTplMode, setNameTplMode] = useState<"default" | "custom">(
    "default",
  );
  const [nameTplDraft, setNameTplDraft] = useState(DEFAULT_NODE_NAME_TEMPLATE);
  const [nameTplVars, setNameTplVars] = useState<readonly NodeNameVariable[]>(
    DEFAULT_NODE_NAME_VARIABLES,
  );
  const [savingNameTpl, setSavingNameTpl] = useState(false);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  // Mihomo YAML template state
  const [savedYaml, setSavedYaml] = useState<string | null>(null);
  const [draftYaml, setDraftYaml] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const [savingTpl, setSavingTpl] = useState(false);
  const [busyMembers, setBusyMembers] = useState<Record<string, boolean>>({});
  const reqSeqByMemberRef = useRef<Record<string, number>>({});

  const setMemberBusy = (memberId: string, busy: boolean) => {
    setBusyMembers((prev) => {
      if (busy) return { ...prev, [memberId]: true };
      const next = { ...prev };
      delete next[memberId];
      return next;
    });
  };

  useEffect(() => {
    let live = true;
    loadSubscriptionNodeNameTemplate()
      .then((res) => {
        if (!live) return;
        const def = res.defaultTemplate || DEFAULT_NODE_NAME_TEMPLATE;
        const tpl = res.template || def;
        setNameTplDefault(def);
        setNameTplSaved(tpl);
        setNameTplSavedIsDefault(res.isDefault);
        setNameTplMode(res.isDefault ? "default" : "custom");
        setNameTplDraft(tpl);
        if (Array.isArray(res.variables) && res.variables.length > 0) {
          setNameTplVars(res.variables);
        }
        setNameTplLoaded(true);
      })
      .catch(() => {
        if (live) setNameTplLoadFailed(true);
      });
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

  const nameValidation = validateNodeNameTemplate(nameTplDraft);
  const effectiveNameSaved = nameTplSavedIsDefault
    ? nameTplDefault
    : nameTplSaved;
  const effectiveNameDraft =
    nameTplMode === "default"
      ? nameTplDefault
      : nameValidation.normalized || nameTplDefault;
  const nameTplDirty = nameTplLoaded && effectiveNameDraft !== effectiveNameSaved;
  const nameTplInvalid = nameTplMode === "custom" && !nameValidation.valid;
  const canResetNameTpl =
    nameTplLoaded &&
    (!nameTplSavedIsDefault ||
      (nameTplMode === "custom" && nameTplDraft.trim() !== nameTplDefault));
  const previewTemplate =
    nameTplMode === "default"
      ? nameTplDefault
      : nameValidation.valid && nameValidation.normalized
        ? nameValidation.normalized
        : nameTplDefault;

  const dirty = savedYaml !== null && draftYaml !== savedYaml;

  const copy = async (text: string, label: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      onToast(`已复制 ${label}`, "success");
    } else {
      onToast(`复制 ${label} 失败，请手动复制`, "warning");
    }
  };

  const handleSwitchNameMode = (nextMode: "default" | "custom") => {
    setNameTplMode(nextMode);
    if (nextMode === "custom") {
      if (!nameTplDraft.trim()) {
        setNameTplDraft(nameTplDefault);
      }
      requestAnimationFrame(() => {
        const el = nameInputRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
    }
  };

  const handleInsertVariable = (token: string) => {
    const el = nameInputRef.current;
    const { value, cursor } = insertVariableToken(
      nameTplDraft,
      token,
      el?.selectionStart,
      el?.selectionEnd,
    );
    setNameTplDraft(value);
    requestAnimationFrame(() => {
      if (nameInputRef.current) {
        nameInputRef.current.focus();
        nameInputRef.current.setSelectionRange(cursor, cursor);
      }
    });
  };

  const handleSaveNameTemplate = async () => {
    if (nameTplInvalid) {
      onToast(nameValidation.error || "模板格式不正确", "warning");
      return;
    }
    setSavingNameTpl(true);
    try {
      if (nameTplMode === "default" || effectiveNameDraft === nameTplDefault) {
        await resetSubscriptionNodeNameTemplate();
        setNameTplSaved(nameTplDefault);
        setNameTplSavedIsDefault(true);
        setNameTplMode("default");
        setNameTplDraft(nameTplDefault);
        onToast("已恢复默认节点名称格式：<国旗> <线路入站标识>", "success");
      } else {
        const res = await saveSubscriptionNodeNameTemplate(
          nameValidation.normalized,
        );
        const def = res.defaultTemplate || DEFAULT_NODE_NAME_TEMPLATE;
        const tpl = res.template || def;
        setNameTplDefault(def);
        setNameTplSaved(tpl);
        setNameTplSavedIsDefault(res.isDefault);
        setNameTplMode(res.isDefault ? "default" : "custom");
        setNameTplDraft(tpl);
        onToast("节点名称模板已保存，车友拉取订阅后立即生效", "success");
      }
    } catch (e) {
      onToast(
        e instanceof Error ? e.message : "保存节点名称模板失败",
        "error",
      );
    } finally {
      setSavingNameTpl(false);
    }
  };

  const handleResetNameTemplate = async () => {
    if (nameTplSavedIsDefault) {
      setNameTplDraft(nameTplDefault);
      setNameTplMode("default");
      return;
    }
    setSavingNameTpl(true);
    try {
      await resetSubscriptionNodeNameTemplate();
      setNameTplSaved(nameTplDefault);
      setNameTplSavedIsDefault(true);
      setNameTplMode("default");
      setNameTplDraft(nameTplDefault);
      onToast("已恢复默认节点名称格式：<国旗> <线路入站标识>", "info");
    } catch (e) {
      onToast(
        e instanceof Error ? e.message : "恢复默认节点名称模板失败",
        "error",
      );
    } finally {
      setSavingNameTpl(false);
    }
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

  const fetchLatestUnifiedUrl = async (m: Member): Promise<string | null> => {
    if (!effectiveOrigin) {
      onToast("请先在「系统 → 系统信息」配置 HTTPS 订阅域名", "warning");
      return null;
    }
    const res = await loadMemberLinks(m.id, "");
    const urls = buildMemberSubscriptionUrls(
      effectiveOrigin,
      res.subscription,
      res.lookup,
    );
    if (!urls) {
      onToast("请先在「系统 → 系统信息」配置 HTTPS 订阅域名", "warning");
      return null;
    }
    return urls.unified;
  };

  const handleCopySubscription = async (m: Member) => {
    if (!effectiveOrigin) {
      onToast("请先在「系统 → 系统信息」配置 HTTPS 订阅域名", "warning");
      return;
    }
    const seq = (reqSeqByMemberRef.current[m.id] ?? 0) + 1;
    reqSeqByMemberRef.current[m.id] = seq;
    setMemberBusy(m.id, true);
    try {
      const url = await fetchLatestUnifiedUrl(m);
      if (reqSeqByMemberRef.current[m.id] !== seq) return;
      if (url) {
        await copy(url, `${m.nickname} 通用订阅`);
      }
    } catch (e) {
      if (reqSeqByMemberRef.current[m.id] !== seq) return;
      onToast(e instanceof Error ? e.message : "读取订阅链接失败", "error");
    } finally {
      if (reqSeqByMemberRef.current[m.id] === seq) {
        setMemberBusy(m.id, false);
      }
    }
  };

  const handleOpenSubscription = async (m: Member) => {
    if (!effectiveOrigin) {
      onToast("请先在「系统 → 系统信息」配置 HTTPS 订阅域名", "warning");
      return;
    }
    const popup = window.open("about:blank", "_blank");
    if (popup) popup.opener = null;
    const seq = (reqSeqByMemberRef.current[m.id] ?? 0) + 1;
    reqSeqByMemberRef.current[m.id] = seq;
    setMemberBusy(m.id, true);
    try {
      const url = await fetchLatestUnifiedUrl(m);
      if (!url || reqSeqByMemberRef.current[m.id] !== seq) {
        popup?.close();
        return;
      }
      if (popup && !popup.closed) {
        popup.location.replace(url);
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    } catch (e) {
      popup?.close();
      if (reqSeqByMemberRef.current[m.id] !== seq) return;
      onToast(e instanceof Error ? e.message : "打开订阅网页失败", "error");
    } finally {
      if (reqSeqByMemberRef.current[m.id] === seq) {
        setMemberBusy(m.id, false);
      }
    }
  };

  const handleResetOrInit = async (
    m: Member,
    reset: "" | "subscription",
  ) => {
    const seq = (reqSeqByMemberRef.current[m.id] ?? 0) + 1;
    reqSeqByMemberRef.current[m.id] = seq;
    setMemberBusy(m.id, true);
    try {
      await loadMemberLinks(m.id, reset);
      await onRefresh();
      if (reqSeqByMemberRef.current[m.id] !== seq) return;
      onToast(
        reset === "" ? `已生成「${m.nickname}」订阅链接` : `已重置「${m.nickname}」订阅链接`,
        "success",
      );
    } catch (e) {
      if (reqSeqByMemberRef.current[m.id] !== seq) return;
      onToast(e instanceof Error ? e.message : "操作失败", "error");
    } finally {
      if (reqSeqByMemberRef.current[m.id] === seq) {
        setMemberBusy(m.id, false);
      }
    }
  };

  return (
    <div className="hw-scroll">
      <div className="hw-container">
        <section className="hw-plate">
          <div className="hw-plate-head" style={{ flexWrap: "wrap" }}>
            <div className="hw-plate-title">
              <Tag size={16} /> <span>节点名称模板</span>
              {nameTplDirty ? (
                <span className="spec-tag spec-tag-signal">未保存</span>
              ) : nameTplLoaded ? (
                <span className="spec-tag">
                  {nameTplSavedIsDefault ? "默认固定" : "已自定义"}
                </span>
              ) : null}
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                flexWrap: "wrap",
              }}
            >
              <div
                className="seg-switch"
                role="tablist"
                aria-label="节点名称模板模式"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={nameTplMode === "default"}
                  className={`seg-switch-btn${nameTplMode === "default" ? " active" : ""}`}
                  disabled={savingNameTpl || !nameTplLoaded}
                  onClick={() => handleSwitchNameMode("default")}
                >
                  默认
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={nameTplMode === "custom"}
                  className={`seg-switch-btn${nameTplMode === "custom" ? " active" : ""}`}
                  disabled={savingNameTpl || !nameTplLoaded}
                  onClick={() => handleSwitchNameMode("custom")}
                >
                  自定义
                </button>
              </div>
              {canResetNameTpl && (
                <button
                  type="button"
                  className="key key-sm"
                  disabled={savingNameTpl}
                  onClick={() => void handleResetNameTemplate()}
                >
                  <RotateCcw size={13} /> 恢复默认
                </button>
              )}
              <button
                type="button"
                className="key key-sm key-signal"
                disabled={!nameTplDirty || nameTplInvalid || savingNameTpl}
                onClick={() => void handleSaveNameTemplate()}
              >
                <Check size={13} /> {savingNameTpl ? "保存中…" : "保存名称"}
              </button>
            </div>
          </div>

          <div className="node-name-tpl-body">
            {nameTplLoadFailed ? (
              <div className="route-field-hint" style={{ color: "var(--fault)" }}>
                节点名称模板加载失败，请刷新页面后重试。
              </div>
            ) : nameTplMode === "default" ? (
              <div className="node-name-default-banner">
                <div className="node-name-default-rule">
                  <span>默认固定格式：</span>
                  <span className="spec-tag">&lt;国旗&gt; &lt;线路入站标识&gt;</span>
                  <span className="spec-tag mono">{nameTplDefault}</span>
                </div>
                <span className="route-field-hint">
                  无地区或无法识别国旗时自动省略国旗；同订阅重名节点自动追加车位组名消歧
                </span>
              </div>
            ) : (
              <>
                <div className="node-name-input-row">
                  <div className="node-name-input-label">
                    <label htmlFor="node-name-template-input">自定义名称模板</label>
                    <span className="mono" style={{ color: "var(--ink-3)" }}>
                      {Array.from(nameTplDraft.trim()).length} / 128
                    </span>
                  </div>
                  <input
                    ref={nameInputRef}
                    id="node-name-template-input"
                    type="text"
                    className="hw-input mono"
                    spellCheck={false}
                    aria-label="自定义节点名称模板"
                    disabled={savingNameTpl || !nameTplLoaded}
                    placeholder={nameTplDefault}
                    value={nameTplDraft}
                    onChange={(e) => setNameTplDraft(e.target.value)}
                  />
                  {nameTplInvalid ? (
                    <div className="node-name-input-error" role="alert">
                      {nameValidation.error}
                    </div>
                  ) : !nameTplDraft.trim() ? (
                    <div className="route-field-hint">
                      留空保存将恢复默认格式：&lt;国旗&gt; &lt;线路入站标识&gt;（{nameTplDefault}）
                    </div>
                  ) : (
                    <div className="route-field-hint">
                      空变量相邻的多余分隔符与空括号会自动清理；结果为空时回退入站标识，同订阅重名自动追加车位组名消歧。
                    </div>
                  )}
                </div>

                <div className="node-name-vars-box">
                  <div className="node-name-vars-head">
                    <span>可用变量（点击插入）</span>
                    <span className="route-field-hint">
                      作用于通用订阅、Mihomo YAML 与单节点导出
                    </span>
                  </div>
                  <div className="node-name-var-grid">
                    {nameTplVars.map((v) => (
                      <button
                        key={v.name}
                        type="button"
                        className="node-name-var-chip"
                        disabled={savingNameTpl || !nameTplLoaded}
                        title={`${v.token} — ${v.description}（示例：${v.example}）`}
                        onClick={() => handleInsertVariable(v.token)}
                      >
                        <div className="node-name-var-top">
                          <span className="node-name-var-token mono">
                            {v.token}
                          </span>
                          <span className="node-name-var-label">{v.label}</span>
                        </div>
                        <div className="node-name-var-desc">
                          {v.description} · 例 <span className="mono">{v.example}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}

            <div className="node-name-preview-strip" aria-label="节点名称实时预览">
              <span className="route-field-hint" style={{ fontWeight: 700 }}>
                示例预览：
              </span>
              {NODE_NAME_PREVIEW_SAMPLES.map((item) => (
                <span className="node-name-preview-item" key={item.label}>
                  <span className="node-name-preview-kind">{item.label}</span>
                  <span className="node-name-preview-val mono">
                    {formatNodeName(previewTemplate, item.sample)}
                  </span>
                </span>
              ))}
            </div>
          </div>
        </section>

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
                onClick={() => void copy(draftYaml, "订阅模板 YAML")}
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
          <span
            className={`spec-tag mono${effectiveOrigin ? "" : " spec-tag-signal"}`}
          >
            {effectiveOrigin || "未配置订阅域名"}
          </span>
        </div>

        {!effectiveOrigin && (
          <div
            className="plate-card"
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 10,
              borderColor: "var(--signal)",
            }}
          >
            <div style={{ fontSize: 13, color: "var(--ink-2)" }}>
              尚未配置订阅公开地址。请先在「系统 → 系统信息」填写可访问的 HTTPS 域名，再复制分享给车友。
            </div>
            {onOpenPublicOriginSettings && (
              <button
                type="button"
                className="key key-sm key-signal"
                onClick={onOpenPublicOriginSettings}
              >
                前往配置域名
              </button>
            )}
          </div>
        )}

        <div className="plate-grid-3">
          {members.map((m, idx) => {
            const l = linkMap.get(m.id);
            const activeCount = seats.filter(
              (s) => s.memberId === m.id && s.effectiveRouteId,
            ).length;
            const disabled = Boolean(busyMembers[m.id]);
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
                      disabled={disabled || !effectiveOrigin}
                      title={!effectiveOrigin ? "请先配置订阅域名" : undefined}
                      onClick={() => void handleCopySubscription(m)}
                    >
                      <Copy size={12} /> 通用订阅
                    </button>
                    <button
                      className="key key-sm"
                      disabled={disabled || !effectiveOrigin}
                      title={
                        !effectiveOrigin
                          ? "请先配置订阅域名"
                          : "在新标签页打开订阅网页"
                      }
                      onClick={() => void handleOpenSubscription(m)}
                    >
                      <ExternalLink size={12} /> 打开网页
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
