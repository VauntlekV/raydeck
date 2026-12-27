import assert from "node:assert/strict";
import test from "node:test";
import {
  allowedSecurities,
  allowedTransports,
  applyProtocolSwitch,
  buildEndpointPayload,
  deriveSecurity,
  formatRouteFooterSummary,
  formatRouteSpecTag,
  generateObfsPassword,
  generateSS2022Key,
  mergeRouteDraftCarryover,
  routePortProtocols,
  validateEndpointDraft,
} from "./src/routeProtocol.ts";

const VALID_X25519_PUB = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // 32B rawurl b64
const VALID_X25519_PRIV = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE"; // 32B rawurl b64
const VALID_VLESS_ENC = `mlkem768x25519plus.native.0rtt.${VALID_X25519_PUB}`;
const VALID_VLESS_DEC = `mlkem768x25519plus.native.600s.${VALID_X25519_PRIV}`;

function baseDraft(overrides = {}) {
  return {
    version: 1,
    state: "applied",
    listen: "",
    serverPort: 0,
    host: "hk.example.com",
    port: 443,
    transport: "tcp",
    clientFlow: "xtls-rprx-vision",
    xPath: "",
    xHost: "",
    xMode: "",
    sni: "www.apple.com",
    publicKey: VALID_X25519_PUB,
    shortId: "01ab",
    protocol: "vless",
    ...overrides,
  };
}

test("routePortProtocols maps tcp/udp per protocol", () => {
  assert.deepEqual(routePortProtocols("vless"), ["tcp"]);
  assert.deepEqual(routePortProtocols("trojan"), ["tcp"]);
  assert.deepEqual(routePortProtocols("vmess"), ["tcp"]);
  assert.deepEqual(routePortProtocols("shadowsocks"), ["tcp", "udp"]);
  assert.deepEqual(routePortProtocols("hysteria"), ["udp"]);
});

test("deriveSecurity preserves plaintext Trojan and VMess round-trip", () => {
  assert.equal(deriveSecurity("trojan", { publicKey: "", sni: "", transport: "tcp" }), "none");
  assert.equal(deriveSecurity("trojan", { publicKey: "", sni: "t.example.com", transport: "tcp" }), "tls");
  assert.equal(deriveSecurity("trojan", { publicKey: VALID_X25519_PUB, sni: "t.example.com", transport: "tcp" }), "reality");
  assert.equal(deriveSecurity("vmess", { publicKey: "", sni: "", transport: "ws" }), "none");
  assert.equal(deriveSecurity("vmess", { publicKey: "", sni: "v.example.com", transport: "ws" }), "tls");
  assert.equal(deriveSecurity("hysteria", { publicKey: "", sni: "", transport: "hysteria" }), "tls");
  assert.equal(deriveSecurity("shadowsocks", { publicKey: "", sni: "", transport: "tcp" }), "none");
});

test("applyProtocolSwitch cleans incompatible fields across protocols", () => {
  const ss = applyProtocolSwitch(baseDraft(), "shadowsocks", "reality");
  assert.equal(ss.security, "none");
  assert.equal(ss.draft.transport, "tcp");
  assert.equal(ss.draft.sni, "");
  assert.equal(ss.draft.publicKey, "");
  assert.equal(ss.draft.ssMethod, "2022-blake3-aes-128-gcm");

  const hy = applyProtocolSwitch(ss.draft, "hysteria", "none");
  assert.equal(hy.security, "tls");
  assert.equal(hy.draft.transport, "hysteria");
  assert.equal(hy.draft.tlsCertMode, "self_signed");
  assert.equal(hy.draft.tlsInsecure, true);
  assert.equal(hy.draft.ssMethod, "");

  const vm = applyProtocolSwitch(baseDraft(), "vmess", "reality");
  assert.equal(vm.security, "none");
  assert.equal(vm.draft.publicKey, "");
  assert.equal(vm.draft.clientFlow, "none");
});

test("generateSS2022Key produces valid 16B and 32B standard base64 keys", () => {
  const k16 = generateSS2022Key("2022-blake3-aes-128-gcm");
  const k32 = generateSS2022Key("2022-blake3-aes-256-gcm");
  assert.equal(atob(k16).length, 16);
  assert.equal(atob(k32).length, 32);
  assert.equal(generateObfsPassword(20).length, 20);
});

test("validateEndpointDraft and buildEndpointPayload handle all 5 protocols", () => {
  const ssKey = generateSS2022Key("2022-blake3-aes-128-gcm");
  const ssDraft = baseDraft({
    protocol: "shadowsocks",
    transport: "tcp",
    sni: "",
    publicKey: "",
    shortId: "",
    ssMethod: "2022-blake3-aes-128-gcm",
    ssServerKey: ssKey,
  });
  assert.equal(
    validateEndpointDraft({
      draft: ssDraft,
      security: "none",
      vlessEncEnabled: false,
      vlessDecryption: "",
      initialVlessEncryption: "",
      secureContext: true,
    }),
    null,
  );
  const ssPayload = buildEndpointPayload({
    draft: ssDraft,
    security: "none",
    realitySecret: "",
    vlessEncEnabled: false,
    vlessDecryption: "",
  });
  assert.equal(ssPayload.protocol, "shadowsocks");
  assert.equal(ssPayload.ssServerKey, ssKey);
  assert.equal(ssPayload.clientFlow, "none");

  const hyDraft = baseDraft({
    protocol: "hysteria",
    transport: "hysteria",
    host: "[2001:db8::1]",
    sni: "hy.example.com",
    publicKey: "",
    shortId: "",
    tlsCertMode: "self_signed",
    tlsInsecure: true,
    hyObfsPassword: " secret-obfs ",
    hyUpMbps: 100,
    hyDownMbps: 300,
    hyMasqUrl: "https://example.com",
  });
  assert.equal(
    validateEndpointDraft({
      draft: hyDraft,
      security: "tls",
      vlessEncEnabled: false,
      vlessDecryption: "",
      initialVlessEncryption: "",
      secureContext: true,
    }),
    null,
  );
  const hyPayload = buildEndpointPayload({
    draft: hyDraft,
    security: "tls",
    realitySecret: "",
    vlessEncEnabled: false,
    vlessDecryption: "",
  });
  assert.equal(hyPayload.protocol, "hysteria");
  assert.equal(hyPayload.host, "2001:db8::1");
  assert.equal(hyPayload.transport, "hysteria");
  assert.equal(hyPayload.tlsCertMode, "self_signed");
  assert.equal(hyPayload.tlsInsecure, true);
  assert.equal(hyPayload.hyObfsPassword, " secret-obfs ");
  assert.equal(hyPayload.hyUpMbps, 100);
  assert.equal(hyPayload.hyDownMbps, 300);
  assert.equal(hyPayload.hyMasqUrl, "https://example.com");

  // Trojan plaintext & VMess WS TLS round-trip
  const trojanPlain = baseDraft({
    protocol: "trojan",
    transport: "tcp",
    sni: "",
    publicKey: "",
    shortId: "",
  });
  assert.equal(
    validateEndpointDraft({
      draft: trojanPlain,
      security: deriveSecurity("trojan", trojanPlain),
      vlessEncEnabled: false,
      vlessDecryption: "",
      initialVlessEncryption: "",
      secureContext: true,
    }),
    null,
  );

  const vmessWs = baseDraft({
    protocol: "vmess",
    transport: "ws",
    xPath: "/ws",
    xHost: "cdn.example.com",
    sni: "cdn.example.com",
    publicKey: "",
    shortId: "",
    tlsCertMode: "self_signed",
    tlsInsecure: true,
  });
  assert.equal(
    validateEndpointDraft({
      draft: vmessWs,
      security: deriveSecurity("vmess", vmessWs),
      vlessEncEnabled: false,
      vlessDecryption: "",
      initialVlessEncryption: "",
      secureContext: true,
    }),
    null,
  );
  const vmessPayload = buildEndpointPayload({
    draft: vmessWs,
    security: "tls",
    realitySecret: "",
    vlessEncEnabled: false,
    vlessDecryption: "",
  });
  assert.equal(vmessPayload.protocol, "vmess");
  assert.equal(vmessPayload.transport, "ws");
  assert.equal(vmessPayload.xPath, "/ws");
  assert.equal(vmessPayload.tlsCertMode, "self_signed");

  // VLESS encryption: unchanged allows empty decryption, changed requires decryption
  assert.equal(
    validateEndpointDraft({
      draft: baseDraft({ vlessEncryption: VALID_VLESS_ENC }),
      security: "reality",
      vlessEncEnabled: true,
      vlessDecryption: "",
      initialVlessEncryption: VALID_VLESS_ENC,
      secureContext: true,
    }),
    null,
  );
  const changedEncErr = validateEndpointDraft({
    draft: baseDraft({ vlessEncryption: `mlkem768x25519plus.native.1rtt.${VALID_X25519_PUB}` }),
    security: "reality",
    vlessEncEnabled: true,
    vlessDecryption: "",
    initialVlessEncryption: VALID_VLESS_ENC,
    secureContext: true,
  });
  assert.match(changedEncErr || "", /decryption/);

  const firstEncErr = validateEndpointDraft({
    draft: baseDraft({ vlessEncryption: VALID_VLESS_ENC }),
    security: "reality",
    vlessEncEnabled: true,
    vlessDecryption: "",
    initialVlessEncryption: "",
    secureContext: true,
  });
  assert.match(firstEncErr || "", /decryption/);

  assert.equal(
    validateEndpointDraft({
      draft: baseDraft({ vlessEncryption: VALID_VLESS_ENC }),
      security: "reality",
      vlessEncEnabled: true,
      vlessDecryption: VALID_VLESS_DEC,
      initialVlessEncryption: "",
      secureContext: true,
    }),
    null,
  );
});

test("card badge and footer summaries format cleanly", () => {
  assert.equal(
    formatRouteSpecTag({
      protocol: "shadowsocks",
      ssMethod: "2022-blake3-aes-128-gcm",
    }),
    "SS-2022 · AES-128",
  );
  assert.equal(
    formatRouteSpecTag({ protocol: "hysteria" }),
    "HY2 · QUIC · TLS",
  );
  assert.equal(
    formatRouteSpecTag({
      protocol: "vless",
      transport: "xhttp",
      sni: "a.example",
      publicKey: "k",
      vlessEncryption: VALID_VLESS_ENC,
    }),
    "VLESS · XHTTP · Reality · Enc",
  );
  assert.deepEqual(
    formatRouteFooterSummary({
      protocol: "shadowsocks",
      ssMethod: "2022-blake3-aes-256-gcm",
    }),
    { label: "加密", value: "2022-blake3-aes-256-gcm" },
  );
});

test("protocol transport/security restrictions and strict validation match backend", () => {
  assert.equal(allowedTransports("trojan", true).includes("xhttp"), false);
  assert.equal(allowedTransports("vmess", true).includes("xhttp"), false);
  assert.equal(allowedTransports("vless", true).includes("xhttp"), true);
  assert.equal(allowedSecurities("vless", "ws").includes("reality"), false);
  assert.equal(allowedSecurities("trojan", "httpupgrade").includes("reality"), false);
  assert.equal(allowedSecurities("trojan", "grpc").includes("reality"), true);

  const check = (overrides, security = "tls") =>
    validateEndpointDraft({
      draft: baseDraft(overrides),
      security,
      vlessEncEnabled: false,
      vlessDecryption: "",
      initialVlessEncryption: "",
      secureContext: true,
    });

  assert.ok(check({ port: 65536 }));
  assert.ok(check({ port: 1.5 }));
  assert.ok(check({ serverPort: -1 }));
  assert.ok(check({ listen: "not-an-ip" }));
  assert.ok(check({ sni: "bad..domain" }));
  assert.ok(check({ transport: "ws" }, "reality"));
  assert.ok(check({ tlsCertMode: "files", tlsCertFile: "/etc/../tmp/a.crt", tlsKeyFile: "/etc/a.key" }, "tls"));
  assert.ok(check({ transport: "ws", xPath: "/ws#frag" }, "tls"));
  assert.ok(check({ protocol: "shadowsocks", transport: "tcp", sni: "", publicKey: "", shortId: "", ssMethod: "2022-blake3-aes-128-gcm", ssServerKey: "AAAAAAAAAAAAAAAAAAAAAA" }, "none"));
  assert.ok(check({ protocol: "hysteria", transport: "hysteria", publicKey: "", shortId: "", hyMasqUrl: "https://example.com:99999" }, "tls"));
  assert.ok(check({ protocol: "hysteria", transport: "hysteria", publicKey: "", shortId: "", hyMasqUrl: "https://example.com:" }, "tls"));
  assert.ok(check({ transport: "grpc", grpcServiceName: "bad name" }, "tls"));
  assert.ok(
    validateEndpointDraft({
      draft: baseDraft({ vlessEncryption: "mlkem768x25519plus.unknown.0rtt." + VALID_X25519_PUB }),
      security: "reality",
      vlessEncEnabled: true,
      vlessDecryption: VALID_VLESS_DEC,
      initialVlessEncryption: "",
      secureContext: true,
    }),
  );
});

test("mergeRouteDraftCarryover preserves form fields and handles secret keys across inbound tag change", () => {
  const fresh = {
    version: 5,
    state: "",
    nodeBusy: true,
    inboundV2Capable: true,
    listen: "",
    serverPort: 0,
    host: "",
    port: 0,
    transport: "",
    clientFlow: "",
    xPath: "",
    xHost: "",
    xMode: "",
    sni: "",
    publicKey: "",
    shortId: "",
    protocol: "vless",
  };
  const previous = baseDraft({
    host: "168.110.99.197",
    port: 443,
    listen: "0.0.0.0",
    serverPort: 30200,
    transport: "xhttp",
    clientFlow: "none",
    xPath: "/ray",
    xMode: "auto",
    sni: "lg.tok.hosthatch.com",
    publicKey: VALID_X25519_PUB,
    shortId: "a1b2",
    vlessEncryption: VALID_VLESS_ENC,
  });

  // Case 1: In-session unsaved Reality secret & VLESS decryption are preserved intact
  const withSecrets = mergeRouteDraftCarryover({
    fresh,
    carryover: {
      draft: previous,
      security: "reality",
      realitySecret: VALID_X25519_PRIV,
      vlessEncEnabled: true,
      vlessDecryption: VALID_VLESS_DEC,
    },
  });
  assert.equal(withSecrets.draft.version, 5);
  assert.equal(withSecrets.draft.nodeBusy, true);
  assert.equal(withSecrets.draft.host, "168.110.99.197");
  assert.equal(withSecrets.draft.serverPort, 30200);
  assert.equal(withSecrets.draft.listen, "0.0.0.0");
  assert.equal(withSecrets.draft.transport, "xhttp");
  assert.equal(withSecrets.draft.sni, "lg.tok.hosthatch.com");
  assert.equal(withSecrets.draft.publicKey, VALID_X25519_PUB);
  assert.equal(withSecrets.draft.shortId, "a1b2");
  assert.equal(withSecrets.realitySecret, VALID_X25519_PRIV);
  assert.equal(withSecrets.vlessDecryption, VALID_VLESS_DEC);
  assert.equal(withSecrets.draft.vlessEncryption, VALID_VLESS_ENC);
  assert.equal(withSecrets.autoGeneratedReality, false);
  assert.equal(withSecrets.needsRealityRegen, false);
  assert.equal(withSecrets.needsVlessEncRegen, false);

  // Case 2: Already-saved route (empty secret/decryption) auto-rotates Reality pair and flags VLESS enc regen
  const newPub = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
  const newPriv = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI";
  const fromSaved = mergeRouteDraftCarryover({
    fresh,
    carryover: {
      draft: previous,
      security: "reality",
      realitySecret: "",
      vlessEncEnabled: true,
      vlessDecryption: "",
    },
    freshRealityPair: { publicKey: newPub, privateKey: newPriv, shortId: "ccdd" },
  });
  assert.equal(fromSaved.draft.host, "168.110.99.197");
  assert.equal(fromSaved.draft.serverPort, 30200);
  assert.equal(fromSaved.draft.publicKey, newPub);
  assert.equal(fromSaved.draft.shortId, "a1b2");
  assert.equal(fromSaved.realitySecret, newPriv);
  assert.equal(fromSaved.autoGeneratedReality, true);
  assert.equal(fromSaved.needsRealityRegen, false);
  assert.equal(fromSaved.vlessEncEnabled, true);
  assert.equal(fromSaved.draft.vlessEncryption, "");
  assert.equal(fromSaved.needsVlessEncRegen, true);

  // Case 3: Already-saved Reality route without WebCrypto fallback clears stale publicKey
  const noCrypto = mergeRouteDraftCarryover({
    fresh,
    carryover: {
      draft: previous,
      security: "reality",
      realitySecret: "",
      vlessEncEnabled: false,
      vlessDecryption: "",
    },
    freshRealityPair: null,
  });
  assert.equal(noCrypto.draft.publicKey, "");
  assert.equal(noCrypto.needsRealityRegen, true);
  assert.equal(noCrypto.autoGeneratedReality, false);
});
