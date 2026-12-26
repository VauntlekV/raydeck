import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { useAnimatedPresence } from "./Motion";

function useEscapeClose(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
}

export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  wide,
  tabs,
  activeTab,
  onTabChange,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  wide?: boolean;
  tabs?: { id: string; label: string; count?: number }[];
  activeTab?: string;
  onTabChange?: (id: string) => void;
  children: React.ReactNode;
}) {
  useEscapeClose(open, onClose);
  const { mounted, state } = useAnimatedPresence(open, 170);
  const snapRef = useRef({ title, subtitle, wide, tabs, activeTab, children });
  if (open) {
    snapRef.current = { title, subtitle, wide, tabs, activeTab, children };
  }

  if (!mounted) return null;

  const view = open ? { title, subtitle, wide, tabs, activeTab, children } : snapRef.current;

  return (
    <div
      className="drawer-backdrop"
      data-state={state}
      aria-hidden={state === "closing" || undefined}
      onMouseDown={(e) => e.target === e.currentTarget && state === "open" && onClose()}
    >
      <aside
        className={`${state === "closing" ? "drawer-panel-closing" : "drawer-panel"}${view.wide ? " wide" : ""}`}
        data-state={state}
      >
        <div className="drawer-head">
          <div>
            <div className="drawer-title">{view.title}</div>
            {view.subtitle && <div className="drawer-sub">{view.subtitle}</div>}
          </div>
          <button
            className="key key-icon"
            onClick={onClose}
            title="关闭"
            aria-label="关闭抽屉"
          >
            <X size={16} />
          </button>
        </div>
        {view.tabs && view.tabs.length > 0 && (
          <div className="drawer-tabs">
            {view.tabs.map((t) => (
              <button
                key={t.id}
                className={`drawer-tab${view.activeTab === t.id ? " active" : ""}`}
                onClick={() => onTabChange?.(t.id)}
              >
                {t.label}
                {t.count !== undefined && (
                  <span className="mono" style={{ marginLeft: 6 }}>
                    ({t.count})
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        <div className="drawer-body">
          <div key={view.activeTab ?? "body"} className="subview-stage">
            {view.children}
          </div>
        </div>
      </aside>
    </div>
  );
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  wide,
  footer,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  wide?: boolean;
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  useEscapeClose(open, onClose);
  const { mounted, state } = useAnimatedPresence(open, 150);
  const snapRef = useRef({ title, subtitle, wide, footer, children });
  if (open) {
    snapRef.current = { title, subtitle, wide, footer, children };
  }

  if (!mounted) return null;

  const view = open
    ? { title, subtitle, wide, footer, children }
    : snapRef.current;

  return (
    <div
      className="modal-backdrop"
      data-state={state}
      aria-hidden={state === "closing" || undefined}
      onMouseDown={(e) => e.target === e.currentTarget && state === "open" && onClose()}
    >
      <div
        className={`${state === "closing" ? "modal-box-closing" : "modal-box"}${view.wide ? " wide" : ""}`}
        data-state={state}
      >
        <div className="modal-head">
          <div>
            <div>{view.title}</div>
            {view.subtitle && (
              <div
                style={{
                  fontSize: 13,
                  fontWeight: 500,
                  color: "var(--ink-2)",
                  marginTop: 4,
                }}
              >
                {view.subtitle}
              </div>
            )}
          </div>
          <button
            className="key key-icon"
            onClick={onClose}
            title="关闭"
            aria-label="关闭弹窗"
          >
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">{view.children}</div>
        {view.footer && <div className="modal-foot">{view.footer}</div>}
      </div>
    </div>
  );
}
