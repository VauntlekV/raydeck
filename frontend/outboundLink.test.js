import assert from "node:assert/strict";
import test from "node:test";
import { parseOutboundLink } from "./src/outboundLink.ts";
import { buildOutboundConfigJson } from "./src/api.ts";

const uuid = "00000000-1111-2222-3333-444444444444";
const peer = `vless://${uuid}@[2001:db8::1]:443`;
const encode = (s) => Buffer.from(s).toString("base64url");

test("SS SIP002 and legacy links preserve cipher, UTF-8 password and remark", () => {
  const user = "aes-128-gcm:p:密钥";
  for (const uri of [
    `ss://${encode(user)}@example.org:1234`,
    `ss://${encode(user + "@example.org:1234")}`,
  ]) {
    const ob = parseOutboundLink(uri + "#%E6%B5%8B%E8%AF%95", [
      "ss-example-org-1234",
    ]);
    assert.equal(ob.name, "测试");
    assert.equal(ob.tag, "ss-example-org-1234-2");
    const edited = buildOutboundConfigJson(
      { ...ob, tag: "new" },
      ob.configJson,
    );
    assert.deepEqual(JSON.parse(edited).settings, {
      address: "example.org",
      port: 1234,
      method: "aes-128-gcm",
      password: "p:密钥",
    });
  }
  const key = btoa("x".repeat(32));
  assert.equal(
    parseOutboundLink(
      `ss://2022-blake3-aes-256-gcm:${encodeURIComponent(key)}@example.org:443`,
      [],
    ).credential,
    key,
  );
});

test("VLESS Reality, Vision and IPv6 survive edits", () => {
  const key = "A".repeat(43);
  const ob = parseOutboundLink(
    `${peer}?security=reality&pbk=${key}&sid=ab12&fp=chrome&sni=example.org&flow=xtls-rprx-vision`,
    [],
  );
  const config = JSON.parse(
    buildOutboundConfigJson({ ...ob, port: 8443 }, ob.configJson),
  );
  assert.deepEqual(config.settings, {
    address: "2001:db8::1",
    port: 8443,
    id: uuid,
    encryption: "none",
    flow: "xtls-rprx-vision",
  });
  assert.deepEqual(config.streamSettings.realitySettings, {
    publicKey: key,
    shortId: "ab12",
    fingerprint: "chrome",
    serverName: "example.org",
  });
});

test("XHTTP, WebSocket, gRPC and proxy credentials", () => {
  const stream = (q) =>
    JSON.parse(parseOutboundLink(`${peer}?security=tls&${q}`, []).configJson)
      .streamSettings;
  assert.deepEqual(
    stream("type=xhttp&mode=packet-up&path=%2Fx&host=example.org")
      .xhttpSettings,
    { mode: "packet-up", path: "/x", host: "example.org" },
  );
  assert.equal(stream("type=ws&path=%2Fws").wsSettings.path, "/ws");
  assert.equal(
    stream("type=grpc&serviceName=test").grpcSettings.serviceName,
    "test",
  );
  for (const scheme of ["socks5", "http", "trojan"]) {
    const ob = parseOutboundLink(`${scheme}://test:p%40ss@example.org:8080`, []);
    assert.equal(ob.credential, "test:p@ss");
    const parsed = JSON.parse(ob.configJson);
    if (scheme === "trojan") {
      assert.deepEqual(parsed.settings, {
        address: "example.org",
        port: 8080,
        password: "test:p@ss",
      });
    } else {
      assert.deepEqual(parsed.settings, {
        address: "example.org",
        port: 8080,
        user: "test",
        pass: "p@ss",
      });
    }
  }
});

test("legacy nested outbound JSON migrates to flat settings on edit", () => {
  const legacyVless = JSON.stringify({
    tag: "old-vless",
    protocol: "vless",
    settings: {
      vnext: [
        {
          address: "198.51.100.1",
          port: 443,
          users: [{ id: uuid, encryption: "none", flow: "xtls-rprx-vision" }],
        },
      ],
    },
    streamSettings: { network: "tcp", security: "reality" },
  });
  const migratedVless = JSON.parse(
    buildOutboundConfigJson(
      {
        tag: "new-vless",
        protocol: "vless",
        address: "198.51.100.2",
        port: 8443,
        credential: uuid,
      },
      legacyVless,
    ),
  );
  assert.deepEqual(migratedVless, {
    tag: "new-vless",
    protocol: "vless",
    settings: {
      address: "198.51.100.2",
      port: 8443,
      id: uuid,
      encryption: "none",
      flow: "xtls-rprx-vision",
    },
    streamSettings: { network: "tcp", security: "reality" },
  });

  const legacySocks = JSON.stringify({
    tag: "old-socks",
    protocol: "socks",
    settings: {
      servers: [
        {
          address: "127.0.0.1",
          port: 1080,
          users: [{ user: "alice", pass: "secret" }],
        },
      ],
    },
  });
  const migratedSocks = JSON.parse(
    buildOutboundConfigJson(
      {
        tag: "new-socks",
        protocol: "socks",
        address: "127.0.0.1",
        port: 1081,
        credential: "",
      },
      legacySocks,
    ),
  );
  assert.deepEqual(migratedSocks, {
    tag: "new-socks",
    protocol: "socks",
    settings: { address: "127.0.0.1", port: 1081 },
  });

  const legacySS = JSON.stringify({
    tag: "old-ss",
    protocol: "shadowsocks",
    settings: {
      servers: [
        {
          address: "example.org",
          port: 9000,
          method: "aes-128-gcm",
          password: "old",
        },
      ],
    },
  });
  const migratedSS = JSON.parse(
    buildOutboundConfigJson(
      {
        tag: "new-ss",
        protocol: "shadowsocks",
        address: "example.org",
        port: 9001,
        credential: "new-pass",
      },
      legacySS,
    ),
  );
  assert.deepEqual(migratedSS.settings, {
    address: "example.org",
    port: 9001,
    method: "aes-128-gcm",
    password: "new-pass",
  });
});

test("invalid or unsupported inputs cannot be submitted", () => {
  for (const link of [
    "",
    "https://example.org/sub",
    "ss://invalid",
    "ss://aes-128-gcm:test@host:1234?plugin=obfs",
    "vless://bad@example.org:443",
    peer + "?type=unsupported",
    peer + "?security=reality",
    peer + "\n" + peer,
  ]) {
    assert.equal(parseOutboundLink(link, []), null);
  }
});
