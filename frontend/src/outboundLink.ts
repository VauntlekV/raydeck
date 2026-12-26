function decode64(value: string) {
  const bytes = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder("utf-8", { fatal: true }).decode(
    Uint8Array.from(bytes, (c) => c.charCodeAt(0)),
  );
}

function streamSettings(q: URLSearchParams, trojan: boolean) {
  const network = q.get("type") || "tcp";
  const security = q.get("security") || (trojan ? "tls" : "none");
  const stream: Record<string, unknown> = { security };
  const serverName = q.get("sni") || undefined;
  const fingerprint = q.get("fp") || undefined;
  if (security === "reality") {
    const publicKey = q.get("pbk");
    const shortId = q.get("sid") || "";
    if (
      !serverName ||
      !publicKey ||
      !/^[\w-]{43}$/.test(publicKey) ||
      !/^(?:[\da-f]{2}){0,8}$/i.test(shortId)
    )
      throw Error();
    stream.realitySettings = {
      serverName,
      fingerprint: fingerprint || "chrome",
      publicKey,
      shortId,
      spiderX: q.get("spx") || undefined,
    };
  } else if (security === "tls") {
    stream.tlsSettings = {
      serverName,
      fingerprint,
      alpn: q.get("alpn")?.split(","),
    };
  } else if (security !== "none") throw Error();

  const host = q.get("host") || undefined;
  const path = q.get("path") || "/";
  if (network === "ws") stream.wsSettings = { path, host };
  else if (network === "xhttp")
    stream.xhttpSettings = { path, host, mode: q.get("mode") || "auto" };
  else if (network === "grpc")
    stream.grpcSettings = {
      serviceName: q.get("serviceName") || "",
      authority: q.get("authority") || undefined,
      multiMode: q.get("mode") === "multi",
    };
  else if (network !== "tcp" && network !== "raw") throw Error();
  if (
    q.has("extra") ||
    (q.get("headerType") || "none") !== "none" ||
    ["1", "true"].includes(q.get("allowInsecure") || "")
  )
    throw Error();
  return { ...stream, network };
}

export function parseOutboundLink(input: string, used: string[]) {
  const link = input.trim();
  if (!link || /\s/.test(link.split("#")[0]) || link.length > 16384)
    return null;
  try {
    const match = /^(ss|vless|trojan|socks5?|http):\/\/([^?#]+)(.*)$/i.exec(
      link,
    );
    if (!match) return null;
    const scheme = match[1].toLowerCase();
    const protocol =
      scheme === "ss" ? "shadowsocks" : scheme === "socks5" ? "socks" : scheme;
    let authority = match[2];
    if (scheme === "ss" && !authority.includes("@"))
      authority = decode64(decodeURIComponent(authority));
    const at = authority.lastIndexOf("@");
    let credential = at < 0 ? "" : decodeURIComponent(authority.slice(0, at));
    const url = new URL("node://" + authority.slice(at + 1) + match[3]);
    const address = url.hostname.replace(/^\[|\]$/g, "");
    const port = Number(url.port);
    if (
      !address ||
      !/^[\w.:-]+$/.test(address) ||
      !port ||
      (url.pathname && url.pathname !== "/")
    )
      return null;
    const q = url.searchParams;
    if (
      /[\r\n\x00]/.test(credential) ||
      /[\r\n\x00]/.test(decodeURIComponent(url.search))
    )
      return null;
    const name =
      decodeURIComponent(url.hash.slice(1)).trim() || `${address}:${port}`;
    if (new TextEncoder().encode(name).length > 256 || /[\x00-\x1f]/.test(name))
      return null;
    const base = `${scheme}-${address}-${port}`
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .slice(0, 40);
    let tag = base;
    for (let i = 2; used.includes(tag); i++) tag = `${base}-${i}`;

    const server = { address, port };
    let settings;
    let stream;
    if (scheme === "ss") {
      if (q.has("plugin") || q.has("obfs")) return null;
      if (!credential.includes(":")) credential = decode64(credential);
      const split = credential.indexOf(":");
      const method = credential.slice(0, split).toLowerCase();
      credential = credential.slice(split + 1);
      if (
        split < 1 ||
        !credential ||
        !/^(?:aes-(?:128|256)-gcm|chacha20-ietf-poly1305|xchacha20-ietf-poly1305|2022-blake3-(?:aes-(?:128|256)-gcm|chacha20-poly1305))$/.test(
          method,
        )
      )
        return null;
      if (method.startsWith("2022-")) {
        const keySize = method.includes("aes-128") ? 16 : 32;
        if (credential.split(":").some((key) => atob(key).length !== keySize))
          return null;
      }
      settings = { ...server, method, password: credential };
    } else if (scheme === "vless") {
      if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(credential))
        return null;
      const flow = q.get("flow") || undefined;
      if (flow && flow !== "xtls-rprx-vision") return null;
      stream = streamSettings(q, false);
      if (
        flow &&
        (!["tcp", "raw"].includes(stream.network) ||
          !["tls", "reality"].includes(q.get("security") || ""))
      )
        return null;
      settings = {
        ...server,
        id: credential,
        encryption: q.get("encryption") || "none",
        flow,
      };
    } else if (scheme === "trojan") {
      if (!credential) return null;
      settings = { ...server, password: credential };
      stream = streamSettings(q, true);
    } else {
      if (credential && !credential.includes(":") && protocol === "socks")
        credential = decode64(credential);
      const split = credential.indexOf(":");
      if (credential && split < 1) return null;
      settings = credential
        ? {
            ...server,
            user: credential.slice(0, split),
            pass: credential.slice(split + 1),
          }
        : { ...server };
    }
    const configJson = JSON.stringify({
      tag,
      protocol,
      settings,
      streamSettings: stream,
    });
    return { name, tag, protocol, address, port, credential, configJson };
  } catch {
    // Never expose the original URI or parser exceptions containing credentials.
    return null;
  }
}
