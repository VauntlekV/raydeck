export type SubscriptionUrls = {
  unified: string;
  mihomo: string;
  lookup: string;
};

const DNS_LABEL_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isValidIPv4(host: string): boolean {
  const m = IPV4_RE.exec(host);
  if (!m) return false;
  return m.slice(1).every((part) => {
    if (part.length > 1 && part.startsWith("0")) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

function isValidDNSName(host: string): boolean {
  if (!host || host.length > 253) return false;
  if (/^[0-9.]+$/.test(host)) return false;
  const labels = host.split(".");
  return labels.every((label) => DNS_LABEL_RE.test(label));
}

export function normalizePublicOrigin(raw: string | null | undefined): string {
  return (raw || "").trim().replace(/\/+$/, "");
}

/**
 * Validates and normalizes a strict HTTPS public origin matching Go admin.ParseOrigin.
 * Returns "" when empty (clearing setting), normalized origin when valid,
 * or null when invalid.
 */
export function validatePublicOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/[\s\x00-\x1f\x7f?#@]/.test(trimmed)) return null;
  if (!/^https:\/\//i.test(trimmed)) return null;

  let authority = trimmed.slice(8);
  if (authority.endsWith("/")) authority = authority.slice(0, -1);
  if (!authority || authority.includes("/") || authority.endsWith(":")) {
    return null;
  }

  let hostPart = authority;
  let portPart = "";
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close === -1) return null;
    hostPart = authority.slice(0, close + 1);
    const rest = authority.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(":")) return null;
      portPart = rest.slice(1);
    }
    if (hostPart.includes("%")) return null;
  } else {
    if (authority.includes("[") || authority.includes("]")) return null;
    const colon = authority.indexOf(":");
    if (colon !== -1) {
      if (authority.indexOf(":", colon + 1) !== -1) return null;
      hostPart = authority.slice(0, colon);
      portPart = authority.slice(colon + 1);
    }
  }

  if (portPart) {
    if (!/^\d+$/.test(portPart)) return null;
    const portNum = Number(portPart);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
  }

  if (hostPart.startsWith("[")) {
    try {
      const parsed = new URL(`https://${authority}`);
      if (!parsed.hostname.startsWith("[") || !parsed.hostname.endsWith("]")) {
        return null;
      }
      const normPort = portPart ? `:${Number(portPart)}` : "";
      return `https://${parsed.hostname}${normPort}`;
    } catch {
      return null;
    }
  }

  const lowerHost = hostPart.toLowerCase();
  if (!isValidIPv4(lowerHost) && !isValidDNSName(lowerHost)) return null;

  try {
    const parsed = new URL(`https://${lowerHost}${portPart ? `:${portPart}` : ""}`);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return null;
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    const normPort = portPart && Number(portPart) !== 443 ? `:${Number(portPart)}` : "";
    return `https://${lowerHost}${normPort}`;
  } catch {
    return null;
  }
}

/**
 * Builds member subscription and lookup URLs from an explicit public origin.
 * Never falls back to window.location.origin; returns null when unset.
 */
export function buildMemberSubscriptionUrls(
  publicOrigin: string | null | undefined,
  subscription: string,
  lookup: string,
): SubscriptionUrls | null {
  const origin = normalizePublicOrigin(publicOrigin);
  if (!origin) return null;
  return {
    unified: `${origin}/sub/${subscription}`,
    mihomo: `${origin}/mihomo/${subscription}`,
    lookup: `${origin}/lookup/${lookup}`,
  };
}

export function extractListenPort(listen: string | null | undefined): string {
  const value = (listen || "").trim();
  if (!value) return "18080";
  const lastColon = value.lastIndexOf(":");
  if (lastColon === -1) return "18080";
  const port = value.slice(lastColon + 1);
  return /^\d+$/.test(port) ? port : "18080";
}

export function buildSshTunnelCommand(adminListen: string | null | undefined): string {
  const listen = (adminListen || "").trim() || "127.0.0.1:18080";
  const port = extractListenPort(listen);
  const host = listen.slice(0, listen.lastIndexOf(":")) || "127.0.0.1";
  const targetHost =
    host === "" || host === "0.0.0.0" || host === "::" || host === "[::]"
      ? "127.0.0.1"
      : host;
  return `ssh -N -L ${port}:${targetHost}:${port} root@<服务器IP>`;
}

function parseSiteKey(origin: string): string | null {
  const norm = validatePublicOrigin(origin);
  if (!norm) return null;
  return norm;
}

export function buildReverseProxySnippet(
  kind: "caddy" | "nginx",
  opts: {
    publicOrigin?: string;
    publicListen?: string;
    agentMode?: string;
    agentOrigin?: string;
  },
): string {
  const upstream = (opts.publicListen || "").trim() || "127.0.0.1:18081";
  const sites = new Map<string, string[]>();

  const publicSite = opts.publicOrigin ? parseSiteKey(opts.publicOrigin) : null;
  if (publicSite) {
    sites.set(publicSite, ["/sub/*", "/mihomo/*", "/lookup/*"]);
  }

  if (opts.agentMode === "websocket") {
    const rawAgent = normalizePublicOrigin(opts.agentOrigin);
    if (rawAgent.endsWith("/agent")) {
      const agentSite = parseSiteKey(rawAgent.slice(0, -6));
      if (agentSite) {
        const paths = sites.get(agentSite) ?? [];
        paths.push("/agent");
        sites.set(agentSite, paths);
      }
    }
  }

  if (sites.size === 0) {
    const fallbackPaths = ["/sub/*", "/mihomo/*", "/lookup/*"];
    if (opts.agentMode === "websocket") fallbackPaths.push("/agent");
    sites.set("https://sub.example.com", fallbackPaths);
  }

  const blocks: string[] = [];
  for (const [site, paths] of sites.entries()) {
    if (kind === "caddy") {
      blocks.push(
        [
          `${site} {`,
          `    log {`,
          `        output discard`,
          `    }`,
          `    @allowed path ${paths.join(" ")}`,
          `    handle @allowed {`,
          `        header Cache-Control "no-store"`,
          `        reverse_proxy ${upstream} {`,
          `            header_up -Cookie`,
          `            header_up -Authorization`,
          `            header_up X-Real-IP {remote_host}`,
          `        }`,
          `    }`,
          `    handle {`,
          `        respond 404`,
          `    }`,
          `}`,
        ].join("\n"),
      );
      continue;
    }

    const u = new URL(site);
    const listenPort = u.port || "443";
    const serverName = u.hostname.replace(/^\[|\]$/g, "");
    const lines = [
      `server {`,
      `    listen ${listenPort} ssl;`,
      `    server_name ${serverName};`,
      `    # ssl_certificate /path/to/fullchain.pem;`,
      `    # ssl_certificate_key /path/to/privkey.pem;`,
      `    access_log off;`,
      `    error_log /dev/null;`,
      `    location / { return 404; }`,
    ];
    for (const p of paths) {
      const match = p === "/agent" ? "= /agent" : `^~ ${p.slice(0, -1)}`;
      lines.push(
        `    location ${match} {`,
        `        proxy_pass http://${upstream};`,
        `        proxy_http_version 1.1;`,
        `        proxy_buffering off;`,
        `        proxy_cache off;`,
        `        proxy_hide_header Cache-Control;`,
        `        add_header Cache-Control "no-store" always;`,
        `        proxy_set_header Host $host;`,
        `        proxy_set_header Cookie "";`,
        `        proxy_set_header Authorization "";`,
        `        proxy_set_header X-Real-IP $remote_addr;`,
      );
      if (p === "/agent") {
        lines.push(
          `        proxy_set_header Upgrade $http_upgrade;`,
          `        proxy_set_header Connection "upgrade";`,
          `        proxy_read_timeout 130s;`,
        );
      }
      lines.push(`    }`);
    }
    lines.push(`}`);
    blocks.push(lines.join("\n"));
  }

  return blocks.join("\n\n");
}
