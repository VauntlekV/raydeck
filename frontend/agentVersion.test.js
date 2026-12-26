import assert from "node:assert/strict";
import test from "node:test";
import {
  compareSemver,
  getAgentVersionView,
  isReleaseTag,
  parseSemver,
} from "./src/agentVersion.ts";

test("parseSemver and compareSemver handle release tags and non-semver strings", () => {
  assert.deepEqual(parseSemver("v0.3.0"), [0, 3, 0]);
  assert.deepEqual(parseSemver("v1.12.4"), [1, 12, 4]);
  assert.equal(parseSemver("dev"), null);
  assert.equal(parseSemver("0.3.0"), null);
  assert.equal(isReleaseTag("v0.4.0"), true);
  assert.equal(isReleaseTag("dev"), false);

  assert.equal(compareSemver("v0.3.0", "v0.4.0"), -1);
  assert.equal(compareSemver("v0.4.0", "v0.4.0"), 0);
  assert.equal(compareSemver("v0.10.0", "v0.4.9"), 1);
  assert.equal(compareSemver("dev", "v0.4.0"), null);
});

test("getAgentVersionView flags legacy and older agents against release controller", () => {
  const legacy = getAgentVersionView(
    {
      status: "online",
      managed: true,
      agentVersion: "",
      agentUpdateCapable: false,
    },
    "v0.4.0",
  );
  assert.equal(legacy.status, "outdated");
  assert.equal(legacy.outdated, true);
  assert.equal(legacy.canAutoUpgrade, false);
  assert.equal(legacy.label, "旧版 Agent");

  const olderCapable = getAgentVersionView(
    {
      status: "online",
      managed: true,
      agentVersion: "v0.3.1",
      agentUpdateCapable: true,
    },
    "v0.4.0",
  );
  assert.equal(olderCapable.status, "outdated");
  assert.equal(olderCapable.outdated, true);
  assert.equal(olderCapable.canAutoUpgrade, true);
  assert.equal(olderCapable.label, "旧版 v0.3.1");

  const current = getAgentVersionView(
    {
      status: "online",
      managed: true,
      agentVersion: "v0.4.0",
      agentUpdateCapable: true,
    },
    "v0.4.0",
  );
  assert.equal(current.status, "current");
  assert.equal(current.outdated, false);
  assert.equal(current.canAutoUpgrade, false);
  assert.equal(current.label, "v0.4.0");
});

test("getAgentVersionView tracks updating, failed, waiting, and dev states", () => {
  const updating = getAgentVersionView(
    {
      status: "online",
      managed: true,
      agentVersion: "v0.3.1",
      agentUpdateCapable: true,
      agentUpdateState: "restarting",
      agentUpdateTarget: "v0.4.0",
    },
    "v0.4.0",
  );
  assert.equal(updating.status, "updating");
  assert.equal(updating.busy, true);
  assert.equal(updating.canAutoUpgrade, false);
  assert.equal(updating.label, "重启中…");

  const failed = getAgentVersionView(
    {
      status: "online",
      managed: true,
      agentVersion: "v0.3.1",
      agentUpdateCapable: true,
      agentUpdateState: "failed",
      agentUpdateTarget: "v0.4.0",
      agentUpdateError: "SHA256 校验失败",
    },
    "v0.4.0",
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.canAutoUpgrade, true);
  assert.match(failed.tooltip, /SHA256/);

  const waiting = getAgentVersionView(
    { status: "waiting", managed: false },
    "v0.4.0",
  );
  assert.equal(waiting.status, "hidden");
  assert.equal(waiting.outdated, false);

  const devCtrl = getAgentVersionView(
    { status: "online", managed: true, agentVersion: "v0.3.0" },
    "dev",
  );
  assert.equal(devCtrl.outdated, false);
  assert.equal(devCtrl.status, "current");
});
