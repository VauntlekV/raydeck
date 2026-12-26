import { defineConfig } from "vite";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const apiTarget = env.RAYDECK_API_TARGET || "http://127.0.0.1:18080";
const publicTarget = env.RAYDECK_PUBLIC_TARGET || "http://127.0.0.1:18081";
const devPort = Number(env.RAYDECK_FE_PORT || 5173);
const devHost = env.RAYDECK_FE_HOST || "0.0.0.0";

export default defineConfig({
  server: {
    host: devHost,
    port: devPort,
    strictPort: true,
    proxy: {
      "/api": {
        target: apiTarget,
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (proxyReq) => {
            if (proxyReq.getHeader("origin")) {
              proxyReq.setHeader("origin", apiTarget);
            }
          });
        },
      },
      "/sub": { target: publicTarget, changeOrigin: true },
      "/mihomo": { target: publicTarget, changeOrigin: true },
      "/lookup": { target: publicTarget, changeOrigin: true },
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
});
