import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { Monitor, Moon, Sun } from "lucide-react";
import type { ResolvedTheme, ThemeMode } from "../types";

export function getSavedThemeMode(): ThemeMode {
  try {
    const saved = localStorage.getItem("raydeck-theme");
    if (saved === "light" || saved === "dark" || saved === "system") {
      return saved;
    }
  } catch {
    // ignore storage failure
  }
  return "system";
}

export function resolveTheme(mode: ThemeMode): ResolvedTheme {
  if (mode === "light" || mode === "dark") return mode;
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

type ViewTransitionLike = {
  ready: Promise<void>;
  finished: Promise<void>;
};

type DocumentWithVT = Document & {
  startViewTransition?: (cb: () => void) => ViewTransitionLike;
};

let activeThemeTransitionId = 0;
let fallbackThemeTimerId: number | null = null;

/**
 * Transitions between Daylight and Midnight themes using a crisp circular
 * aperture reveal expanding from the clicked control (View Transitions API),
 * with an instant `data-theme` / localStorage commit and smooth CSS fallback.
 */
export function transitionTheme(
  next: ThemeMode,
  current: ThemeMode,
  applyState: (next: ThemeMode) => void,
  origin?: { x: number; y: number } | HTMLElement | null,
) {
  const root = document.documentElement;
  const currentAttr = root.getAttribute("data-theme");
  const prevResolved: ResolvedTheme =
    currentAttr === "dark" || currentAttr === "light"
      ? currentAttr
      : resolveTheme(current);
  const nextResolved = resolveTheme(next);

  try {
    localStorage.setItem("raydeck-theme", next);
  } catch {
    // ignore storage failure
  }

  // Visual palette unchanged (e.g. Light -> System while OS is already Light):
  // just smoothly glide the rocker thumb without a redundant full-screen iris.
  if (prevResolved === nextResolved) {
    root.removeAttribute("data-theme-hold");
    root.setAttribute("data-theme", nextResolved);
    if (next !== current) applyState(next);
    return;
  }

  const reduced =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const doc = document as DocumentWithVT;

  if (reduced || typeof doc.startViewTransition !== "function") {
    root.removeAttribute("data-theme-hold");
    root.setAttribute("data-theme", nextResolved);
    if (!reduced) {
      root.classList.add("theme-animating");
      if (fallbackThemeTimerId !== null) {
        window.clearTimeout(fallbackThemeTimerId);
      }
      fallbackThemeTimerId = window.setTimeout(() => {
        fallbackThemeTimerId = null;
        root.classList.remove("theme-animating");
      }, 340);
    }
    applyState(next);
    return;
  }

  let x = window.innerWidth - 180;
  let y = 30;
  if (origin instanceof HTMLElement) {
    const rect = origin.getBoundingClientRect();
    x = rect.left + rect.width / 2;
    y = rect.top + rect.height / 2;
  } else if (origin && typeof origin.x === "number" && typeof origin.y === "number") {
    x = origin.x;
    y = origin.y;
  } else {
    const rocker = document.querySelector<HTMLElement>(".theme-rocker");
    if (rocker) {
      const rect = rocker.getBoundingClientRect();
      x = rect.left + rect.width / 2;
      y = rect.top + rect.height / 2;
    }
  }

  const maxRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  );

  const runId = ++activeThemeTransitionId;

  // Hold visual palette on the old resolved theme for the 1-frame pre-snapshot while
  // committing `data-theme` synchronously for instant attribute consistency.
  root.setAttribute("data-theme-hold", prevResolved);
  root.setAttribute("data-theme", nextResolved);
  root.classList.add("theme-vt-active");

  try {
    const vt = doc.startViewTransition(() => {
      flushSync(() => {
        root.removeAttribute("data-theme-hold");
        applyState(next);
      });
    });

    vt.ready
      .then(() => {
        if (runId !== activeThemeTransitionId) return;
        root.animate(
          {
            clipPath: [
              `circle(0px at ${x}px ${y}px)`,
              `circle(${maxRadius}px at ${x}px ${y}px)`,
            ],
          },
          {
            duration: 460,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            pseudoElement: "::view-transition-new(root)",
          },
        );
      })
      .catch(() => {
        // ignore aborted transition
      });

    vt.finished
      .finally(() => {
        if (runId === activeThemeTransitionId) {
          root.removeAttribute("data-theme-hold");
          root.classList.remove("theme-vt-active");
        }
      })
      .catch(() => {});
  } catch {
    root.removeAttribute("data-theme-hold");
    root.classList.remove("theme-vt-active");
    applyState(next);
  }
}

/**
 * Keeps an overlay or panel mounted long enough for its CSS exit animation
 * to finish before unmounting from the DOM.
 */
export function useAnimatedPresence(open: boolean, exitMs = 190) {
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    const timer = window.setTimeout(() => {
      setMounted(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, mounted, exitMs]);

  return {
    mounted: open || mounted,
    state: (open ? "open" : mounted ? "closing" : "closed") as
      | "open"
      | "closing"
      | "closed",
  };
}

/**
 * Hardware sliding-keycap navigation strip.
 * Measures the `.hw-nav-key.active` button and glides a raised keycap plate
 * underneath it on every tab switch.
 */
export function NavStrip({
  as = "div",
  activeKey,
  className = "",
  style,
  ariaLabel,
  children,
}: {
  as?: "nav" | "div";
  activeKey: string;
  className?: string;
  style?: React.CSSProperties;
  ariaLabel?: string;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLElement | null>(null);
  const readyRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const [slider, setSlider] = useState<{
    left: number;
    width: number;
    height: number;
    top: number;
    visible: boolean;
    animated: boolean;
  }>({
    left: 0,
    width: 0,
    height: 0,
    top: 4,
    visible: false,
    animated: false,
  });

  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const activeBtn = el.querySelector<HTMLElement>(".hw-nav-key.active");
    if (!activeBtn) {
      setSlider((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const next = {
      left: activeBtn.offsetLeft,
      top: activeBtn.offsetTop,
      width: activeBtn.offsetWidth,
      height: activeBtn.offsetHeight,
      visible: true,
      animated: readyRef.current,
    };
    setSlider((prev) =>
      prev.left === next.left &&
      prev.top === next.top &&
      prev.width === next.width &&
      prev.height === next.height &&
      prev.visible === next.visible &&
      prev.animated === next.animated
        ? prev
        : next,
    );
    if (!readyRef.current) {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        readyRef.current = true;
      });
    }
  }, []);

  useLayoutEffect(() => {
    measure();
  }, [activeKey, measure, children]);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [measure]);

  const setRef = useCallback((node: HTMLElement | null) => {
    ref.current = node;
  }, []);

  const content = (
    <>
      {slider.visible && (
        <span
          className={`hw-nav-slider${slider.animated ? " is-animated" : ""}`}
          aria-hidden="true"
          style={{
            width: slider.width,
            height: slider.height,
            transform: `translate3d(${slider.left}px, ${slider.top}px, 0)`,
          }}
        />
      )}
      {children}
    </>
  );

  const sharedProps = {
    className: `hw-nav-strip${className ? ` ${className}` : ""}`,
    "data-has-slider": slider.visible ? "true" : undefined,
    "aria-label": ariaLabel,
    style,
  };

  if (as === "nav") {
    return (
      <nav ref={setRef} {...sharedProps}>
        {content}
      </nav>
    );
  }
  return (
    <div ref={setRef} {...sharedProps}>
      {content}
    </div>
  );
}

/**
 * Physical Day / Night rocker switch with sliding plate thumb & icon micro-tilt.
 */
export function ThemeRocker({
  theme,
  onChange,
  compact = false,
}: {
  theme: ThemeMode;
  onChange: (next: ThemeMode) => void;
  compact?: boolean;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const readyRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const [thumb, setThumb] = useState({
    left: 3,
    width: 0,
    visible: false,
    animated: false,
  });

  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const active = el.querySelector<HTMLElement>(".theme-rocker-btn.active");
    if (!active) return;
    const next = {
      left: active.offsetLeft,
      width: active.offsetWidth,
      visible: true,
      animated: readyRef.current,
    };
    setThumb((prev) =>
      prev.left === next.left &&
      prev.width === next.width &&
      prev.visible === next.visible &&
      prev.animated === next.animated
        ? prev
        : next,
    );
    if (!readyRef.current) {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        readyRef.current = true;
      });
    }
  }, []);

  useLayoutEffect(() => {
    measure();
  }, [theme, measure]);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [measure]);

  const handleSwitch = (
    next: ThemeMode,
    e: React.MouseEvent<HTMLButtonElement>,
  ) => {
    if (next === theme) return;
    const origin =
      e.clientX > 0 || e.clientY > 0
        ? { x: e.clientX, y: e.clientY }
        : e.currentTarget;
    transitionTheme(next, theme, onChange, origin);
  };

  const iconSize = compact ? 13 : 14;

  return (
    <div
      ref={ref}
      className="theme-rocker"
      data-has-thumb={thumb.visible ? "true" : undefined}
      role="group"
      aria-label="主题切换"
    >
      {thumb.visible && (
        <span
          className={`theme-rocker-thumb${thumb.animated ? " is-animated" : ""}`}
          aria-hidden="true"
          style={{
            width: thumb.width,
            transform: `translate3d(${thumb.left}px, 0, 0)`,
          }}
        />
      )}
      <button
        type="button"
        className={`theme-rocker-btn${theme === "light" ? " active" : ""}`}
        onClick={(e) => handleSwitch("light", e)}
        title="日光模式"
      >
        <Sun size={iconSize} className="theme-icon-sun" /> 日光
      </button>
      <button
        type="button"
        className={`theme-rocker-btn${theme === "system" ? " active" : ""}`}
        onClick={(e) => handleSwitch("system", e)}
        title="跟随系统主题"
      >
        <Monitor size={iconSize} className="theme-icon-sys" /> 自动
      </button>
      <button
        type="button"
        className={`theme-rocker-btn${theme === "dark" ? " active" : ""}`}
        onClick={(e) => handleSwitch("dark", e)}
        title="暗夜模式"
      >
        <Moon size={iconSize} className="theme-icon-moon" /> 暗夜
      </button>
    </div>
  );
}

/**
 * Smooth hardware compartment expand/collapse using CSS grid-template-rows.
 * Unmounts children after the collapse transition completes so hidden controls
 * never linger in the accessibility tree.
 */
export function ExpandCollapse({
  open,
  children,
}: {
  open: boolean;
  children: React.ReactNode;
}) {
  const { mounted, state } = useAnimatedPresence(open, 230);
  const snapshotRef = useRef<React.ReactNode>(children);
  if (open) {
    snapshotRef.current = children;
  }

  if (!mounted) return null;

  return (
    <div
      className="hw-collapse"
      data-state={state}
      aria-hidden={state === "closing" || undefined}
    >
      <div className="hw-collapse-inner">
        {open ? children : snapshotRef.current}
      </div>
    </div>
  );
}
