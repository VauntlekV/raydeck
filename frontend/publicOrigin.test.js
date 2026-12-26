import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMemberSubscriptionUrls,
  buildReverseProxySnippet,
  buildSshTunnelCommand,
  validatePublicOrigin,
} from "./src/publicOrigin.ts";

test("validatePublicOrigin matches Go ParseOrigin strict HTTPS origin rules", () => {
  assert.equal(validatePublicOrigin(""), "");
  assert.equal(validatePublicOrigin("   "), "");
  assert.equal(
    validatePublicOrigin("https://Sub.Example.COM/"),
    "https://sub.example.com",
  );
  assert.equal(
    validatePublicOrigin("https://sub.example.com:8443/"),
    "https://sub.example.com:8443",
  );
  assert.equal(
    validatePublicOrigin("https://192.0.2.10:8443"),
    "https://192.0.2.10:8443",
  );
  assert.equal(
    validatePublicOrigin("https://[2001:db8::1]:8443"),
    "https://[2001:db8::1]:8443",
  );

  for (const invalid of [
    "http://sub.example.com",
    "https://user:pass@sub.example.com",
    "https://sub.example.com/sub",
    "https://sub.example.com?a=1",
    "https://sub.example.com#frag",
    "https://sub.example.com?",
    "sub.example.com",
    "https://sub.example:0",
    "https://sub.example:65536",
    "https://sub.example:",
    "https://bad..example",
    "https://-bad.example",
    "https://bad-.example",
    "https://999.999.999.999",
    "https://[2001:db8::1%25eth0]:8443",
  ]) {
    assert.equal(validatePublicOrigin(invalid), null, `expected invalid: ${invalid}`);
  }
});

test("buildMemberSubscriptionUrls never falls back when public origin is unset", () => {
  assert.equal(buildMemberSubscriptionUrls("", "subtok", "looktok"), null);
  assert.equal(buildMemberSubscriptionUrls("   ", "subtok", "looktok"), null);
  assert.deepEqual(
    buildMemberSubscriptionUrls("https://sub.example.com/", "subtok", "looktok"),
    {
      unified: "https://sub.example.com/sub/subtok",
      mihomo: "https://sub.example.com/mihomo/subtok",
      lookup: "https://sub.example.com/lookup/looktok",
    },
  );
});

test("buildSshTunnelCommand and reverse proxy snippets handle custom ports, real IP, error_log, and agent-only mode", () => {
  assert.equal(
    buildSshTunnelCommand("127.0.0.1:25678"),
    "ssh -N -L 25678:127.0.0.1:25678 root@<服务器IP>",
  );

  // Same-origin Caddy includes X-Real-IP and /agent
  const caddySame = buildReverseProxySnippet("caddy", {
    publicOrigin: "https://sub.example.com",
    publicListen: "127.0.0.1:29136",
    agentMode: "websocket",
    agentOrigin: "https://sub.example.com/agent",
  });
  assert.match(caddySame, /https:\/\/sub\.example\.com \{/);
  assert.match(caddySame, /@allowed path \/sub\/\* \/mihomo\/\* \/lookup\/\* \/agent/);
  assert.match(caddySame, /reverse_proxy 127\.0\.0\.1:29136/);
  assert.match(caddySame, /header_up X-Real-IP \{remote_host\}/);

  // Split custom ports in Nginx use exact listen port, clean server_name, and error_log /dev/null
  const nginxSplit = buildReverseProxySnippet("nginx", {
    publicOrigin: "https://sub.example.com:8443",
    publicListen: "127.0.0.1:29136",
    agentMode: "websocket",
    agentOrigin: "https://agent.example.com:9443/agent",
  });
  assert.match(nginxSplit, /listen 8443 ssl;\n    server_name sub\.example\.com;/);
  assert.match(nginxSplit, /listen 9443 ssl;\n    server_name agent\.example\.com;/);
  assert.doesNotMatch(nginxSplit, /server_name [^;\n]*:/);
  assert.match(nginxSplit, /access_log off;/);
  assert.match(nginxSplit, /error_log \/dev\/null;/);
  assert.match(nginxSplit, /proxy_set_header X-Real-IP \$remote_addr;/);
  assert.match(nginxSplit, /proxy_read_timeout 130s;/);

  // Unset public origin + configured WebSocket agent emits only the real agent site (no placeholder)
  const caddyAgentOnly = buildReverseProxySnippet("caddy", {
    publicOrigin: "",
    publicListen: "127.0.0.1:29136",
    agentMode: "websocket",
    agentOrigin: "https://agent.example.com:9443/agent",
  });
  assert.match(caddyAgentOnly, /https:\/\/agent\.example\.com:9443 \{/);
  assert.match(caddyAgentOnly, /@allowed path \/agent\n/);
  assert.doesNotMatch(caddyAgentOnly, /sub\.example\.com/);

  const nginxAgentOnly = buildReverseProxySnippet("nginx", {
    publicOrigin: "",
    publicListen: "127.0.0.1:29136",
    agentMode: "websocket",
    agentOrigin: "https://agent.example.com:9443/agent",
  });
  assert.match(nginxAgentOnly, /listen 9443 ssl;\n    server_name agent\.example\.com;/);
  assert.doesNotMatch(nginxAgentOnly, /sub\.example\.com/);
});
