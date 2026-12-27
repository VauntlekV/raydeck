import { defineConfig } from "vite";

const env =
  (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env ?? {};
const apiTarget = env.RAYDECK_API_TARGET || "http://127.0.0.1:18080";
const publicTarget = env.RAYDECK_PUBLIC_TARGET || "http://127.0.0.1:18081";
const devPort = Number(env.RAYDECK_FE_PORT || 5173);
const devHost = env.RAYDECK_FE_HOST || "0.0.0.0";
const devDemoPlaceholderOrigin = env.RAYDECK_DEV_DEMO_PLACEHOLDER_ORIGIN || "";

const PROXY_CLIENT_UA_RE =
  /clash|mihomo|stash|flclash|meta|v2ray|shadowrocket|sing-box|surge|quantumult|nekobox|hiddify|loon|karing|curl|wget/i;

function parseReqUrl(raw?: string): URL | null {
  if (!raw) return null;
  try {
    return new URL(raw, "http://127.0.0.1");
  } catch {
    return null;
  }
}

function isPortalHtmlRequest(req: {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
}): boolean {
  if (!devDemoPlaceholderOrigin || req.method !== "GET" || !req.url)
    return false;
  const accept = String(req.headers?.accept || "").toLowerCase();
  if (!accept.includes("text/html")) return false;
  const ua = String(req.headers?.["user-agent"] || "");
  if (PROXY_CLIENT_UA_RE.test(ua)) return false;
  const parsed = parseReqUrl(req.url);
  if (
    !parsed ||
    parsed.searchParams.get("raw") === "1" ||
    parsed.searchParams.get("format")
  ) {
    return false;
  }
  return /^\/(?:sub|lookup)\/[A-Za-z0-9_-]+$/.test(parsed.pathname);
}

function isOriginRewriteApiRequest(req: {
  method?: string;
  url?: string;
}): boolean {
  if (!devDemoPlaceholderOrigin || !req.url) return false;
  const parsed = parseReqUrl(req.url);
  if (!parsed) return false;
  return (
    (req.method === "GET" && parsed.pathname === "/api/admin/system") ||
    (req.method === "POST" &&
      /^\/api\/admin\/members\/[^/]+\/links$/.test(parsed.pathname))
  );
}

export default defineConfig(async () => {
  const plugins = [];
  if (devDemoPlaceholderOrigin) {
    // @ts-ignore dev-only bridge script loaded dynamically so production builds stay decoupled
    const { createDevDemoSubPlugin } = await import("./dev-sub.mjs");
    plugins.push(
      createDevDemoSubPlugin({
        apiTarget,
        publicTarget,
        placeholderOrigin: devDemoPlaceholderOrigin,
      }),
    );
  }

  return {
    plugins,
    server: {
      host: devHost,
      port: devPort,
      strictPort: true,
      proxy: {
        "/api": {
          target: apiTarget,
          changeOrigin: true,
          bypass(req) {
            if (isOriginRewriteApiRequest(req)) return req.url || "/api";
          },
          configure(proxy) {
            proxy.on("proxyReq", (proxyReq) => {
              if (proxyReq.getHeader("origin")) {
                proxyReq.setHeader("origin", apiTarget);
              }
            });
          },
        },
        "/sub": {
          target: publicTarget,
          changeOrigin: true,
          bypass(req) {
            if (isPortalHtmlRequest(req)) return req.url || "/sub";
          },
        },
        "/mihomo": { target: publicTarget, changeOrigin: true },
        "/lookup": {
          target: publicTarget,
          changeOrigin: true,
          bypass(req) {
            if (isPortalHtmlRequest(req)) return req.url || "/lookup";
          },
        },
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (
              id.includes("node_modules/react/") ||
              id.includes("node_modules/react-dom/") ||
              id.includes("node_modules/scheduler/")
            ) {
              return "react-vendor";
            }
            return undefined;
          },
        },
        onwarn(warning, warn) {
          if (
            warning.code === "MODULE_LEVEL_DIRECTIVE" &&
            warning.message.includes('"use client"')
          ) {
            return;
          }
          warn(warning);
        },
      },
    },
  };
});
