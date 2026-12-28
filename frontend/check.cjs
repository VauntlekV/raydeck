const { chromium } = require("playwright-core");

function totp(key, offset = 0) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...key]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const secret = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const hash = require("node:crypto")
    .createHmac("sha1", secret)
    .update(step)
    .digest();
  return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1000000).padStart(
    6,
    "0",
  );
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || "/usr/bin/google-chrome",
    headless: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));

    const click = (name) =>
      page.getByRole("button", { name, exact: true }).first().click();
    const clickNav = (name) =>
      page.locator("nav.hw-nav-strip").getByRole("button", { name }).click();
    const fill = (key, val) =>
      page.locator('[name="' + key + '"]').fill(val);
    const wait = (text) =>
      page.getByText(text, { exact: true }).first().waitFor();

    // 1. First-time setup & 2FA bind
    const setupToken =
      process.argv[3] || process.env.RAYDECK_SETUP_TOKEN || "raydeck";
    await page.goto(process.argv[2]);
    await fill("token", "not-valid");
    await click("继续设置");
    await page.locator("[role=alert]").waitFor();
    await fill("token", setupToken);
    await click("继续设置");
    const key = (await page.getByTestId("setup-key").innerText()).trim();
    const enterCredentials = async (offset) => {
      await fill("username", "demo-owner");
      await fill("password", "synthetic-passphrase");
      await fill("code", totp(key, offset));
    };
    await enterCredentials(-1);
    await click("验证并绑定");
    await wait("当期全员已用流量");

    // 2. GitHub Releases Update Modal flow (including auto-check cached badge)
    await page.route("**/api/admin/update?cached", (route) =>
      route.fulfill({
        json: { current: "v0.1.0", latest: "v0.2.0", status: "ready", checkedAt: Date.now() },
      }),
    );
    await page.route("**/api/admin/update?check", (route) =>
      route.fulfill({
        json: { current: "v0.1.0", latest: "v0.2.0", status: "ready", checkedAt: Date.now() },
      }),
    );
    await page.reload();
    await wait("当期全员已用流量");
    await page.locator(".hw-version-badge").waitFor();
    await page.locator(".hw-version-btn").click();
    await wait("立即更新");
    await page.route("**/api/admin/update", (route) => {
      if (route.request().postDataJSON().target !== "v0.2.0")
        throw Error("wrong target");
      return route.fulfill({
        json: { current: "v0.1.0", latest: "v0.2.0", status: "stale" },
      });
    });
    await click("立即更新");
    await wait("发布版本已变化，请重新检查。");
    await click("关闭");
    await page.unroute("**/api/admin/update?cached");

    // 3. Theme persistence (light / system / dark)
    await click("暗夜");
    await page.reload();
    await wait("当期全员已用流量");
    if ((await page.locator("html").getAttribute("data-theme")) !== "dark")
      throw Error("theme persistence");
    await click("自动");
    if ((await page.evaluate(() => localStorage.getItem("raydeck-theme"))) !== "system")
      throw Error("system theme switch");
    await click("日光");
    if ((await page.locator("html").getAttribute("data-theme")) !== "light")
      throw Error("light theme switch");

    // 4. Nodes: pre-register, install command, cancel, role switch
    await clickNav("服务器");
    await click("添加服务器");
    await fill("nodeId", "test-01");
    await click("确认");
    const installInput = page.locator('input[aria-label="安装命令"]');
    await installInput.waitFor();
    const command = await installInput.inputValue();
    if (
      !command.includes("https://github.com/VauntlekV/raydeck/releases/") ||
      !command.includes("/install.sh") ||
      !command.endsWith('| sh "$f")')
    )
      throw Error("managed install command format mismatch");
    await click("复制命令");
    await click("关闭");
    await wait("等待执行安装命令");
    page.once("dialog", (d) => d.accept());
    await click("取消登记");
    await page
      .getByText("test-01", { exact: true })
      .waitFor({ state: "detached" });

    await page.route("**/api/admin/nodes/remove-me/detail", (route) =>
      route.fulfill({ status: 503, json: {} }), { times: 1 });
    await click("remove-me");
    const detailAlert = page.getByText(/详情加载失败/);
    await detailAlert.waitFor();
    await click("刷新详情");
    await detailAlert.waitFor({ state: "detached" });
    await page.locator(".node-detail-tabs-head").getByRole("button", { name: /^入站/ }).waitFor();
    await page.locator(".node-detail-tabs-head").getByRole("button", { name: /^出口/ }).click();
    await page.locator(".node-detail-tabs-head").getByRole("button", { name: /^路由/ }).click();
    await page.locator(".node-detail-tabs-head").getByRole("button", { name: /^车友/ }).click();
    await page.locator("#server-id").fill("renamed");
    // Simulate the background refresh while editing only the ID.
    await page.route("**/api/nodes", async (route) => {
      const response = await route.fetch();
      const nodes = await response.json();
      nodes.find((n) => n.id === "remove-me").region = "自动更新地区";
      await route.fulfill({ response, json: nodes });
    }, { times: 1 });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForFunction(() => document.querySelector("#server-region")?.value === "自动更新地区");
    await wait("当前服务器下暂无绑定的车友车位");
    if (await page.locator("#server-id").inputValue() !== "renamed")
      throw Error("background refresh reset ID draft");
    const rename = page.waitForRequest((r) =>
      r.method() === "PATCH" && r.url().endsWith("/admin/nodes/remove-me"));
    await click("保存");
    if ("region" in (await rename).postDataJSON())
      throw Error("rename unexpectedly locked automatic region");
    await click("删除服务器 renamed");
    await click("取消");
    await click("删除服务器 renamed");
    await wait("线路 · test-in");
    await click("移除并卸载");
    const uninstall = await page.getByLabel("卸载命令", { exact: true }).inputValue();
    if (!uninstall.includes("subject=CN=remove-me") ||
        !uninstall.includes("systemctl disable --now raydeck-agent.service raydeck-xray.service") ||
        !uninstall.includes('find "$base" -xdev -depth -delete') ||
        uninstall.includes("backup"))
      throw Error("unexpected uninstall command");
    await click("复制卸载命令");
    await click("关闭");
    await page.getByText("renamed", { exact: true }).waitFor({ state: "detached" });

    // A newly visible node can lack both monitor samples and carrier results.
    await page.route("**/api/nodes", async (route) => {
      const response = await route.fetch();
      const nodes = await response.json();
      nodes.find((n) => n.id === "managed").status = "online";
      await route.fulfill({ response, json: nodes });
    }, { times: 1 });
    await page.route("**/api/admin/carrier-routes", (route) =>
      route.fulfill({ json: [] }), { times: 1 });
    await page.route("**/api/admin/nodes/managed/carrier-routes/probe", (route) =>
      route.fulfill({ status: 204 }), { times: 1 });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await click("探测回程路由");
    await page.locator(".probe-card").filter({ hasText: "managed" })
      .getByText("探测中", { exact: true }).waitFor();

    // Verify running Agent version display, outdated highlight, and auto-update toggle.
    await page.route("**/api/admin/system", async (route) => {
      const response = await route.fetch();
      const sys = await response.json();
      sys.revision = "v0.4.0";
      await route.fulfill({ response, json: sys });
    }, { times: 1 });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await wait("1 台服务器运行旧版 Agent");
    const managedCard = page.locator(".probe-card.outdated-card").filter({ hasText: "managed" });
    await managedCard.getByText("旧版 v0.3.0", { exact: true }).waitFor();
    const toggleReq = page.waitForRequest((r) =>
      r.method() === "PUT" && r.url().endsWith("/admin/settings/agent-auto-update"));
    await click("自动更新 Agent");
    if ((await toggleReq).postDataJSON().enabled !== false)
      throw Error("expected auto-update toggle to disable");
    await wait("已关闭自动更新 Agent（仍可手动升级）");

    // Verify UFW existing rule conflict banner & admin takeover approval flow.
    await page.route("**/api/nodes", async (route) => {
      const response = await route.fetch();
      const nodes = await response.json();
      const target = nodes.find((n) => n.id === "managed");
      if (target) {
        target.firewallCapable = true;
        target.firewallState = "active";
        target.firewallConflicts = [
          {
            port: 443,
            protocol: "tcp",
            comment: "xray",
            rule: "allow 443/tcp",
            takeoverPending: false,
          },
        ];
      }
      await route.fulfill({ response, json: nodes });
    });
    await page.route("**/api/admin/nodes/managed/firewall/takeover", (route) => {
      const body = route.request().postDataJSON();
      if (
        !Array.isArray(body?.ports) ||
        body.ports.length !== 1 ||
        body.ports[0].port !== 443 ||
        body.ports[0].protocol !== "tcp" ||
        body.ports[0].rule !== "allow 443/tcp" ||
        body.ports[0].comment !== "xray"
      ) {
        throw Error("unexpected firewall takeover payload");
      }
      return route.fulfill({ status: 204 });
    }, { times: 1 });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await wait("检测到 1 条服务器已有 UFW 规则待确认接管");
    await wait("443/tcp");
    await wait("xray");
    await page.locator(".probe-card").filter({ hasText: "managed" })
      .getByRole("button", { name: "UFW 待接管 1" }).waitFor();
    const takeoverReq = page.waitForRequest((r) =>
      r.method() === "POST" && r.url().endsWith("/admin/nodes/managed/firewall/takeover"));
    await page.getByRole("button", { name: "同意接管 managed 443/tcp" }).click();
    await takeoverReq;
    await wait("接管中…");
    await page.unroute("**/api/nodes");

    // Reorder edge server cards via top-left grip handle and verify localStorage persistence.
    const edgeCards = page.locator(".nodes-zone .probe-card");
    const initialEdgeIds = (await edgeCards.locator(".probe-node-id-btn").allInnerTexts()).map((s) => s.trim());
    if (initialEdgeIds.length < 2)
      throw Error(`expected at least 2 edge server cards for reorder check, got ${initialEdgeIds.length}`);
    const fromId = initialEdgeIds[1];
    const toId = initialEdgeIds[0];
    const fromHandle = page.getByRole("button", { name: `拖动排序 ${fromId}` });
    const toCard = edgeCards.first();
    const cardTransfer = await page.evaluateHandle(() => new DataTransfer());
    await fromHandle.dispatchEvent("dragstart", { dataTransfer: cardTransfer });
    await toCard.dispatchEvent("dragover", { dataTransfer: cardTransfer });
    await page.locator(".nodes-zone .probe-card.is-drag-over").waitFor();
    await toCard.dispatchEvent("drop", { dataTransfer: cardTransfer });
    await fromHandle.dispatchEvent("dragend", { dataTransfer: cardTransfer });
    await cardTransfer.dispose();
    const reorderedIds = (await edgeCards.locator(".probe-node-id-btn").allInnerTexts()).map((s) => s.trim());
    if (reorderedIds[0] !== fromId || reorderedIds[1] !== toId)
      throw Error(`edge card reorder failed: got ${reorderedIds.join(",")}`);
    await page.reload();
    await wait("当期全员已用流量");
    await clickNav("服务器");
    await page.locator(".nodes-zone .probe-card").first().waitFor();
    const persistedIds = (await page.locator(".nodes-zone .probe-card .probe-node-id-btn").allInnerTexts()).map((s) => s.trim());
    if (persistedIds[0] !== fromId)
      throw Error(`edge card order did not persist: got ${persistedIds.join(",")}`);

    // Switch demo node role: edge -> exit -> both (so it works for both routes & exits)
    const demoCard = page.locator(".probe-card").filter({ hasText: "demo" });
    await demoCard.getByRole("button", { name: "线路机" }).click();
    await demoCard.getByRole("button", { name: "落地机" }).waitFor();
    await demoCard.getByRole("button", { name: "落地机" }).click();
    await demoCard.getByRole("button", { name: "双角色" }).waitFor();
    await click("修改地区 demo");
    await page.getByLabel("服务器地区", { exact: true }).fill("验收地区");
    await click("保存");
    await demoCard.getByText("验收地区").waitFor();

    // 5. Routes: add route, Reality keygen, XHTTP flow clear, port conflict, pending->applied
    await clickNav("线路");
    await click("添加线路");
    await page.locator(".modal-box select").selectOption("demo");
    await fill("tag", "entry");
    await fill("group", "VM");
    await click("确认");
    await wait("线路配置");
    await page.locator(".modal-head").getByText("entry", { exact: true }).waitFor();
    await click("生成密钥对");
    const field = (name) => page.locator('.modal-box [name="' + name + '"]');
    await page.locator(".nodeEditor input[type=password]").waitFor();
    if (
      (await field("publicKey").inputValue()).length !== 43 ||
      !/^[a-f0-9]{16}$/.test(await field("shortId").inputValue())
    )
      throw Error("Reality generation");
    let sniPolls = 0;
    let sniStarted = false;
    await page.route("**/nodes/demo/sni-candidates/probe", (route) => {
      sniStarted = true;
      return route.fulfill({ status: 204 });
    });
    await page.route("**/nodes/demo/sni-candidates", (route) => {
      const ready = sniStarted && ++sniPolls > 1;
      return route.fulfill({ json: {
        nodeId: "demo", capable: true, probePending: sniStarted && !ready,
        probedAt: ready ? Date.now() : 0, tested: ready ? 1 : 0, region: "", error: "",
        candidates: ready ? [{ domain: "pick.example", group: "speed", latencyMs: 8 }] : [],
      } });
    });
    await field("security").selectOption("none");
    await field("security").selectOption("reality");
    await click("自动筛选");
    await click("收起 SNI 候选面板");
    await wait("查看进度");
    await page.waitForTimeout(1400);
    if (sniPolls !== 1) throw Error("collapsed SNI polling");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.dataset.theme = "dark");
    await click("查看进度");
    await page.getByRole("option", { name: /pick.example/ }).click();
    if (await field("sni").inputValue() !== "pick.example") throw Error("SNI selection");
    if (await page.locator(".sni-picker-tray").evaluate(el => el.scrollWidth > el.clientWidth))
      throw Error("mobile SNI overflow");
    await page.evaluate(() => document.documentElement.dataset.theme = "light");
    await page.setViewportSize({ width: 1440, height: 900 });
    await click("收起 SNI 候选面板");
    await fill("sni", "demo.invalid");
    await field("clientFlow").selectOption("xtls-rprx-vision");
    await field("transport").selectOption("xhttp");
    if (
      !(await field("clientFlow").isDisabled()) ||
      (await field("clientFlow").inputValue()) !== "none"
    )
      throw Error("XHTTP flow");
    await fill("xPath", "/demo");
    await fill("host", "demo.invalid");
    await fill("port", "443");
    await click("保存并同步");
    await wait("服务器未启用入站同步。请升级 Agent 并启用本机配置发布。");

    let draft;
    let polls = 0;
    await page.route("**/routes/*/endpoint", async (route) => {
      const req = route.request();
      if (req.method() === "PUT") {
        const { privateKey, ...data } = req.postDataJSON();
        if (
          privateKey?.length !== 43 ||
          data.clientFlow !== "none" ||
          "portError" in data
        )
          throw Error("inbound payload");
        draft = data;
        return route.fulfill({ status: 204 });
      }
      if (draft.version === 0) {
        return route.fulfill({
          json: {
            ...draft,
            version: 1,
            state: "failed",
            portError: "tcp/443/xui",
          },
        });
      }
      return route.fulfill({
        json: {
          ...draft,
          version: 2,
          state: polls++ ? "applied" : "pending",
        },
      });
    });
    await click("保存并同步");
    await page.getByText("TCP 443 已被 3x-ui 占用").waitFor();
    await fill("port", "8443");
    await click("保存并同步");
    await wait("等待服务器确认，订阅暂未变更");
    await wait("服务器已同步，订阅已更新");
    await click("收起");
    await page.locator(".plate-card").filter({ hasText: "demo" }).click();
    if (
      (await field("xPath").inputValue()) !== "/demo" ||
      (await page.locator(".nodeEditor input[type=password]").count())
    )
      throw Error("endpoint persistence");
    await field("transport").selectOption("tcp");
    if ((await field("clientFlow").inputValue()) !== "none")
      throw Error("Vision restored");
    await click("收起");
    await page.unroute("**/routes/*/endpoint");

    // 5b. Multi-protocol inbound-v2 UI: real vlessenc API, SS-2022, Hysteria 2, pending draft preservation, mobile layout
    let v2SavedPayload = null;
    let v2GetAfterPut = 0;
    const v2InitialApplied = {
      version: 2,
      state: "applied",
      inboundV2Capable: true,
      protocol: "vless",
      listen: "",
      serverPort: 0,
      host: "demo.invalid",
      port: 8443,
      transport: "tcp",
      clientFlow: "none",
      xPath: "",
      xHost: "",
      xMode: "",
      sni: "demo.invalid",
      publicKey: "",
      shortId: "",
    };
    await page.route("**/routes/*/endpoint", async (route) => {
      const req = route.request();
      if (req.method() === "PUT") {
        v2SavedPayload = req.postDataJSON();
        v2GetAfterPut = 0;
        return route.fulfill({ status: 204 });
      }
      if (v2SavedPayload) {
        v2GetAfterPut += 1;
        // First GET simulates real backend: returns old applied config with state=pending.
        if (v2GetAfterPut === 1) {
          return route.fulfill({
            json: {
              ...v2InitialApplied,
              version: 3,
              state: "pending",
            },
          });
        }
        const { privateKey: _pk, vlessDecryption: _vd, ...publicApplied } = v2SavedPayload;
        return route.fulfill({
          json: {
            ...publicApplied,
            inboundV2Capable: true,
            version: 3,
            state: "applied",
          },
        });
      }
      return route.fulfill({ json: v2InitialApplied });
    });
    await page.locator(".plate-card").filter({ hasText: "demo" }).click();
    await wait("线路配置");
    // Real POST /api/admin/crypto/vlessenc round-trip (ML-KEM-768)
    await page.getByLabel(/VLESS 原生加密/).check();
    await click("生成后量子 (ML-KEM-768)");
    await page.waitForFunction(() =>
      document.querySelector('.modal-box [name="vlessEncryption"]')?.value?.startsWith("mlkem768x25519plus.native.0rtt."),
    );
    const vlessDecVal = await field("vlessDecryption").inputValue();
    if (!vlessDecVal.startsWith("mlkem768x25519plus.native.600s."))
      throw Error("vlessenc decryption format");
    // Shadowsocks 2022 auto-generated 16B key
    await page.locator(".route-proto-bar").getByRole("radio", { name: "Shadowsocks" }).click();
    const ssKey = await field("ssServerKey").inputValue();
    if (Buffer.from(ssKey, "base64").length !== 16)
      throw Error("SS-2022 auto keygen");
    // Mobile 390px layout check on protocol bar
    await page.setViewportSize({ width: 390, height: 844 });
    if (await page.locator(".route-proto-bar").evaluate((el) => el.scrollWidth > el.clientWidth))
      throw Error("mobile route-proto-bar overflow");
    await page.setViewportSize({ width: 1440, height: 900 });
    // Hysteria 2 self-signed TLS + Salamander obfs + bandwidth hints
    await page.locator(".route-proto-bar").getByRole("radio", { name: "Hysteria 2" }).click();
    await fill("sni", "hy2.example.com");
    await fill("hyObfsPassword", "salamander-test-key");
    await fill("hyUpMbps", "100");
    await fill("hyDownMbps", "300");
    await click("保存并同步");
    await wait("等待服务器确认，订阅暂未变更");
    // During pending, editor must stay locked and preserve Hysteria 2 draft instead of reverting to VLESS.
    const lockedAndPreserved = await page.evaluate(() => {
      const fs = document.querySelector(".modal-box fieldset.nodeEditor");
      const sni = document.querySelector('.modal-box [name="sni"]')?.value;
      return Boolean(fs?.disabled) && sni === "hy2.example.com";
    });
    if (!lockedAndPreserved) throw Error("pending editor must lock and preserve submitted draft");
    await wait("服务器已同步，订阅已更新");
    if (
      !v2SavedPayload ||
      v2SavedPayload.protocol !== "hysteria" ||
      v2SavedPayload.transport !== "hysteria" ||
      v2SavedPayload.tlsCertMode !== "self_signed" ||
      v2SavedPayload.tlsInsecure !== true ||
      v2SavedPayload.hyObfsPassword !== "salamander-test-key" ||
      v2SavedPayload.hyUpMbps !== 100 ||
      v2SavedPayload.hyDownMbps !== 300
    )
      throw Error(`Hysteria 2 payload mismatch: protocol=${v2SavedPayload?.protocol} transport=${v2SavedPayload?.transport}`);
    await page.locator(".modal-box").waitFor({ state: "detached" });
    await page.unroute("**/routes/*/endpoint");

    // Test auto-region button on a server with a Chinese region label
    await click("添加线路");
    await page.locator(".modal-box select").selectOption("demo");
    await page.getByRole("button", { name: /自动地区/ }).click();
    await click("取消");

    // Add managed route & test existing group dropdown, and direct relocation sync + error code handling
    await click("添加线路");
    await page.locator(".modal-box select").selectOption("managed");
    // Open existing group dropdown and pick VM, then test custom group ZZ
    await page.getByRole("button", { name: "选择已有车位分组" }).click();
    await page.getByRole("option", { name: /VM/ }).click();
    if ((await fill("group", "ZZ"), await page.locator('.modal-box [name="group"]').inputValue()) !== "ZZ")
      throw Error("group input failed");
    await fill("tag", "before-edit");
    await click("确认");
    await wait("线路配置");
    await page.locator(".modal-head").getByText("before-edit", { exact: true }).waitFor();
    await click("修改线路归属");
    await fill("tag", "managed-in");
    // Verify direct relocation loading animation, RD-RM-302 error code display, retry-sync, and auto-close after confirmation
    let relocPollCount = 0;
    let relocRetried = false;
    await page.route("**/api/admin/routes/*/relocate", (route) =>
      route.fulfill({
        status: 202,
        json: {
          id: "op-mock-1",
          oldRouteId: "old-1",
          newRouteId: "new-1",
          sourceNodeId: "managed",
          sourceInboundTag: "before-edit",
          targetNodeId: "managed",
          targetInboundTag: "managed-in",
          groupId: "ZZ",
          removalRequired: true,
          removalVersion: 1,
          removalState: "pending",
          syncRequired: true,
          syncState: "waiting",
          status: "running",
          stage: "removing_old",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      }),
    { times: 1 });
    await page.route("**/api/admin/routes/relocations/op-mock-1", (route) => {
      relocPollCount += 1;
      if (!relocRetried) {
        return route.fulfill({
          json: {
            id: "op-mock-1",
            oldRouteId: "old-1",
            newRouteId: "new-1",
            sourceNodeId: "managed",
            sourceInboundTag: "before-edit",
            targetNodeId: "managed",
            targetInboundTag: "managed-in",
            groupId: "ZZ",
            removalRequired: true,
            removalVersion: 1,
            removalState: "applied",
            syncRequired: true,
            syncVersion: 2,
            syncState: "failed",
            status: "failed",
            stage: "failed",
            errorCode: "RD-RM-302",
            errorSlug: "sync_port_conflict",
            portError: "tcp/443/other",
            canRetrySync: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        });
      }
      return route.fulfill({
        json: {
          id: "op-mock-1",
          oldRouteId: "old-1",
          newRouteId: "new-1",
          sourceNodeId: "managed",
          sourceInboundTag: "before-edit",
          targetNodeId: "managed",
          targetInboundTag: "managed-in",
          groupId: "ZZ",
          removalRequired: true,
          removalVersion: 1,
          removalState: "applied",
          syncRequired: true,
          syncVersion: 3,
          syncState: "applied",
          status: "succeeded",
          stage: "done",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      });
    });
    await page.route("**/api/admin/routes/relocations/op-mock-1/retry-sync", (route) => {
      relocRetried = true;
      return route.fulfill({
        status: 202,
        json: {
          id: "op-mock-1",
          oldRouteId: "old-1",
          newRouteId: "new-1",
          sourceNodeId: "managed",
          sourceInboundTag: "before-edit",
          targetNodeId: "managed",
          targetInboundTag: "managed-in",
          groupId: "ZZ",
          removalRequired: true,
          removalVersion: 1,
          removalState: "applied",
          syncRequired: true,
          syncVersion: 3,
          syncState: "pending",
          status: "running",
          stage: "syncing_new",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      });
    }, { times: 1 });
    await click("保存并直接同步");
    await wait("后台正在同步修改，请耐心等待…");
    await wait("错误代码 RD-RM-302");
    await page.getByText(/TCP 443 已被其他服务占用/).waitFor();
    await click("重试同步");
    await wait("后台同步已完成，正在关闭窗口…");
    await page.locator(".modal-box").waitFor({ state: "detached" });
    await page.unroute("**/api/admin/routes/*/relocate");
    await page.unroute("**/api/admin/routes/relocations/op-mock-1");
    await page.unroute("**/api/admin/routes/relocations/op-mock-1/retry-sync");

    // Now perform the real backend relocation of before-edit -> managed-in
    await page.locator(".plate-card").filter({ hasText: "before-edit" }).click();
    await wait("线路配置");
    await click("修改线路归属");
    await fill("tag", "managed-in");
    await click("保存并直接同步");
    await page.locator(".modal-box").waitFor({ state: "detached" });
    await page.getByText("managed-in", {exact:false}).first().waitFor();

    // Add a second route in group ZZ to test multi-route same-group assignment later
    await click("添加线路");
    await page.locator(".modal-box select").selectOption("managed");
    await fill("tag", "managed-in-2");
    await page.getByRole("button", { name: "选择已有车位分组" }).click();
    await page.getByRole("option", { name: /ZZ/ }).click();
    await click("确认");
    await wait("线路配置");
    await click("收起");

    // 6. Managed Exits: create exit with multi-IP & whitelist and verify sync to Routing
    await clickNav("落地");
    await click("添加落地");
    await page.locator('.modal-box input[placeholder="例如：美国 AT&T"]').fill("美国测试落地");
    await page.locator('.modal-box input[placeholder="例如：us-att"]').fill("us-test");
    await page.locator('.modal-box input[placeholder="域名或 IP"]').fill("2001:db8::10");
    await page.locator('.modal-box input[placeholder="多 IPv6 机器可指定出口 IPv6"]').fill("2001:db8::10");
    await page.locator('.modal-box textarea').fill("198.51.100.10\n2001:db8::20");
    await click("保存并同步");
    await wait("美国测试落地");
    await wait("出站 v6");
    await wait("线路机白名单 · 2 IP");
    await page.getByRole("button", { name: "拖动排序 美国测试落地" }).waitFor();

    await clickNav("服务器");
    await demoCard.getByRole("button", { name: "双角色" }).click();
    await demoCard.getByRole("button", { name: "线路机" }).waitFor();
    await clickNav("落地");
    await wait("美国测试落地");

    // 7. Outbounds & Routing: verify managed exit synced, add external outbound & rule
    await clickNav("出口与分流");
    await wait("美国测试落地");
    await click("添加出口");
    await fill("obLink", "ss://invalid");
    if (await page.getByRole("button", { name: "添加", exact: true }).isEnabled())
      throw Error("invalid link accepted");
    await fill("obLink", "ss://" + Buffer.from("aes-256-gcm:fixture").toString("base64url") + "@example.org:8443#ATT%20家宽");
    await wait("标签 · ss-example-org-8443");
    await click("添加");
    await wait("ATT 家宽");
    await click("添加规则");
    await click("常用落地");
    await click("添加");
    await wait("常用落地");
    const rule = page.locator(".rule-drop-row").filter({ hasText: "geosite:category-ai-!cn" }).first();
    const strip = rule.locator(".rule-conditions-wrap");
    await strip.evaluate((el) => { el.style.width = "100px"; });
    await strip.locator(".rule-conditions-line .rule-more-tag").filter({ hasText: /^\+4$/ }).waitFor();
    await strip.evaluate((el) => { el.style.width = ""; });
    const outbound = page.locator(".outbound-unit").filter({ hasText: "ATT 家宽" }).first();
    const transfer = await page.evaluateHandle(() => new DataTransfer());
    await outbound.dispatchEvent("dragstart", { dataTransfer: transfer });
    await rule.dispatchEvent("dragenter", { dataTransfer: transfer });
    await page.locator(".rule-drop-row.drop-active").waitFor();
    await outbound.dispatchEvent("dragend", { dataTransfer: transfer });
    await page.locator(".rule-drop-row.drop-ready").waitFor({ state: "detached" });
    await transfer.dispose();

    // Server-scoped routing view: switch tab, quick-attach undeployed outbound, drag shared rule to split
    await page.locator(".routing-node-tabs").getByRole("button", { name: /demo/ }).click();
    const scopedLandingRule = page.locator(".rule-drop-row").filter({ hasText: "geosite:category-ai-!cn" }).first();
    await scopedLandingRule.getByText("共享 · 2 台", { exact: true }).waitFor();
    const undeployedExit = page.locator(".outbound-unit.is-undeployed").filter({ hasText: "美国测试落地" }).first();
    await undeployedExit.getByRole("button", { name: "部署到本机" }).click();
    await undeployedExit.waitFor({ state: "detached" });
    const scopedOutbound = page.locator(".outbound-unit").filter({ hasText: "美国测试落地" }).first();
    const splitTransfer = await page.evaluateHandle(() => new DataTransfer());
    await scopedOutbound.dispatchEvent("dragstart", { dataTransfer: splitTransfer });
    await scopedLandingRule.dispatchEvent("dragover", { dataTransfer: splitTransfer });
    await scopedLandingRule.dispatchEvent("drop", { dataTransfer: splitTransfer });
    await scopedOutbound.dispatchEvent("dragend", { dataTransfer: splitTransfer });
    await splitTransfer.dispose();
    await wait("拆分规则 · 仅对 demo 生效");
    await wait("已启用拆分副本模式");
    await click("拆分并保存");
    await wait("已为 demo 拆分独立规则「常用落地」");
    await scopedLandingRule.getByText("仅本机", { exact: true }).waitFor();
    await scopedLandingRule.getByText("us-test", { exact: false }).waitFor();
    await page.locator(".routing-node-tabs").getByRole("button", { name: /全部/ }).click();
    const allLandingRows = page.locator(".rule-drop-row").filter({ hasText: "geosite:category-ai-!cn" });
    if ((await allLandingRows.count()) !== 0)
      throw Error(`expected 0 global rules for split landing rule, got ${await allLandingRows.count()}`);

    // Default fallback outbound: single-node set, unattached skip + quick re-attach, batch set, and reset to direct
    await page.locator(".routing-node-tabs").getByRole("button", { name: /demo/ }).click();
    const demoFallbackSelect = page.getByLabel("demo 默认出口");
    await demoFallbackSelect.selectOption("us-test");
    await wait("已将 demo 默认出口改为 us-test（同步后生效）");
    await page.locator(".fallback-bar .fallback-slot-select > span.mono").getByText("us-test", { exact: false }).waitFor();
    // Detach us-test from demo so default outbound becomes skipped, then re-attach atomically via 部署该出口
    await page.locator(".outbound-unit").filter({ hasText: "美国测试落地" }).first().click();
    await page.locator(".modal-box").getByRole("button", { name: /demo/ }).click();
    await click("保存并部署");
    await click("关闭");
    await page.locator(".fallback-bar").getByText("已跳过（同步后回退 direct）", { exact: false }).waitFor();
    await page.locator(".fallback-bar").getByRole("button", { name: "部署该出口" }).click();
    await wait("已将 demo 默认出口改为 us-test（同步后生效）");
    await page.locator(".fallback-bar").getByText("已跳过（同步后回退 direct）", { exact: false }).waitFor({ state: "detached" });
    await page.locator(".fallback-bar").getByRole("button", { name: "恢复直连" }).click();
    await wait("已将 demo 默认出口恢复为 direct（同步后生效）");
    // Batch update default outbound from global tab, then restore direct
    await page.locator(".routing-node-tabs").getByRole("button", { name: /全部/ }).click();
    const globalFallbackSelect = page.getByLabel("统一修改默认出口");
    page.once("dialog", (d) => d.accept());
    await globalFallbackSelect.selectOption("block");
    await page.getByText(/已将 \d+ 台服务器默认出口改为 block（同步后生效）/).first().waitFor();
    page.once("dialog", (d) => d.accept());
    await globalFallbackSelect.selectOption("direct");
    await page.getByText(/已将 \d+ 台服务器默认出口恢复为 direct（同步后生效）/).first().waitFor();
    await page.locator(".rule-drop-row").filter({ hasText: "禁止 BT 下载" }).first().waitFor();

    // 8. Members & Seats: full lifecycle
    await clickNav("车友与车位");
    await click("新增车友");
    await fill("name", "测试车友");
    await click("确认新增");
    await wait("测试车友");

    await click("修改昵称和备注");
    const renameForm = page.locator(".member-rename-form");
    if (await renameForm.evaluate(el => el.scrollWidth > el.clientWidth || el.clientHeight > 40))
      throw Error("desktop rename layout");
    await page.setViewportSize({ width: 390, height: 844 });
    if (await renameForm.evaluate(el => el.scrollWidth > el.clientWidth))
      throw Error("mobile rename overflow");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByLabel("车友备注", { exact: true }).fill("验收备注");
    await click("保存");
    await page.getByText(/· 验收备注/).waitFor();

    // Subscription drawer (initially unset public origin must block copying invalid link)
    await click("订阅与自助查询");
    await wait("尚未配置订阅公开域名");
    await wait("重置订阅");
    if (await page.getByRole("button", { name: "自助查询页预览" }).count())
      throw Error("lookup preview tab should be removed");
    if (await page.getByRole("button", { name: "重置查询" }).count())
      throw Error("reset lookup button should be removed");
    await click("节点预览");
    await wait("当前无已发布生效节点");
    await page.getByRole("button", { name: "关闭抽屉" }).click();

    // Open VM seat & confirm local proposal
    await click("下放线路 / 开通车位");
    await page.locator('.modal-box [name="group"]').selectOption("VM");
    await page.locator('.modal-box [name="quota"]').fill("100");
    await page.locator('.modal-box [name="days"]').fill("90");
    await click("确认开通并下发");
    await wait("模拟确认");
    await click("模拟确认");
    await wait("使用中");

    // Expand channel bay for VM seat
    const vmSeat = page.locator(".seat").filter({ hasText: "VM" });
    await vmSeat.getByRole("button", { name: "管理" }).click();
    await vmSeat.getByRole("button", { name: "暂停使用" }).click();
    await wait("已暂停");
    await vmSeat.getByRole("button", { name: "恢复使用" }).click();
    await wait("使用中");
    await vmSeat.getByRole("button", { name: "调整本期额度" }).click();
    await page.locator('.modal-box [name="quota"]').fill("150");
    await click("确认提交");
    await vmSeat.getByText(/共 150 GiB/).waitFor();
    await vmSeat.getByRole("button", { name: "调整重置日期" }).click();
    await click("每月 15 号");
    await click("确认提交");
    await vmSeat.getByText(/每月 15 号重置/).waitFor();
    await vmSeat.getByRole("button", { name: "3", exact: true }).click();
    await vmSeat.getByText("IP ≤3").waitFor();
    if (await vmSeat.getByRole("button", { name: /核对|结算/ }).count())
      throw Error("healthy seat should not expose manual reconciliation button");
    await vmSeat.getByRole("button", { name: "历史账单" }).click();
    await page.getByText(/最新期/).waitFor();
    await click("查看异常结算记录");
    await wait("当前无计数异常");
    await click("已结算记录 (0)");
    await wait("暂无人工结算记录");
    await click("关闭");

    // Open ZZ multi-route seats on managed node in one shot with unlimited quota, expiry, and IP limit -> no 模拟确认
    await click("下放线路 / 开通车位");
    await page.locator('.modal-box [name="group"]').selectOption("ZZ");
    const unlimitedBtns = page.locator('.modal-box button.hw-input-chip-text', { hasText: "无限" });
    if ((await unlimitedBtns.count()) !== 3)
      throw Error("expected 3 unlimited toggle chips in create seat modal");
    await unlimitedBtns.nth(0).click();
    await unlimitedBtns.nth(1).click();
    await unlimitedBtns.nth(2).click();
    await click("一次性下放 2 条线路");
    await page.locator(".modal-box").waitFor({ state: "detached" });
    const zzSeats = page.locator(".seat").filter({ hasText: "ZZ" });
    await zzSeats.nth(1).waitFor();
    if ((await zzSeats.count()) !== 2)
      throw Error(`expected 2 seats in group ZZ, got ${await zzSeats.count()}`);
    const zzSeat = zzSeats.first();
    await zzSeat.getByText("等待服务器确认").waitFor();
    await zzSeat.getByText("不限月额度").waitFor();
    await zzSeat.getByText("长期有效").waitFor();
    await zzSeat.getByText("IP 不限").waitFor();
    if (await zzSeat.getByText("模拟确认").count())
      throw Error("managed proposal exposed simulation");

    // Manage group ZZ routes: remove the second route in one click, leaving 1 ZZ seat for subsequent assertions
    const zzGroupSection = page.locator(".seat-group-section").filter({ hasText: "ZZ" });
    await zzGroupSection.getByRole("button", { name: "管理组内线路" }).click();
    await wait("管理分组线路 · 测试车友 / ZZ");
    await page.locator(".group-route-item").filter({ hasText: "managed-in-2" }).locator('input[type="checkbox"]').uncheck();
    await click("应用分组变更（+0 / -1）");
    await page.waitForFunction(() => document.querySelectorAll(".seat-group-section .seat").length === 2);

    // Overview filter jump
    await clickNav("概览");
    await page.getByRole("button", { name: /生效车位/ }).click();
    await wait("使用中");
    if ((await page.locator(".seat").count()) !== 1)
      throw Error("active seat filter count");

    // 9. Subscriptions page, node name template & YAML template
    await clickNav("订阅");
    await wait("节点名称模板");
    await wait("<国旗> <线路入站标识>");
    const namePlate = page.locator("section.hw-plate").filter({ hasText: "节点名称模板" });
    await namePlate.getByText("🇭🇰 hk-reality", { exact: true }).waitFor();
    await namePlate.getByRole("tab", { name: "自定义" }).click();
    await namePlate.getByText("可用变量（点击插入）").waitFor();
    for (const token of ["{flag}", "{inbound}", "{group}", "{region}", "{node}", "{protocol}", "{transport}"]) {
      await namePlate.getByRole("button", { name: new RegExp(token.replace(/[{}]/g, "\\$&")) }).waitFor();
    }
    const nameInput = namePlate.getByLabel("自定义节点名称模板");
    await nameInput.fill("{flag} {unknown}");
    await namePlate.getByRole("alert").filter({ hasText: "{unknown}" }).waitFor();
    if (!(await namePlate.getByRole("button", { name: "保存名称" }).isDisabled()))
      throw Error("invalid node name template should disable save");
    await nameInput.fill("");
    await namePlate.getByRole("button", { name: /\{flag\}/ }).click();
    await namePlate.getByRole("button", { name: /\{group\}/ }).click();
    if ((await nameInput.inputValue()) !== "{flag} {group}")
      throw Error(`unexpected inserted template: ${await nameInput.inputValue()}`);
    await namePlate.getByText("🇭🇰 HK-PRO", { exact: true }).waitFor();
    await namePlate.getByRole("button", { name: "保存名称" }).click();
    await wait("节点名称模板已保存，车友拉取订阅后立即生效");
    await namePlate.getByText("已自定义", { exact: true }).waitFor();
    await namePlate.getByRole("button", { name: "恢复默认" }).click();
    await wait("已恢复默认节点名称格式：<国旗> <线路入站标识>");
    await namePlate.getByText("默认固定", { exact: true }).waitFor();

    await wait("订阅模板（YAML）");
    const yaml = page.locator("textarea.yaml-editor");
    await page.waitForFunction(() => document.querySelector("textarea.yaml-editor")?.value.includes("GEOSITE,cn,DIRECT"));
    const defaultYaml = await yaml.inputValue();
    if (!defaultYaml.includes("allow-lan: false") || !defaultYaml.includes("{{ALL_PROXIES}}"))
      throw Error("missing default Mihomo settings");
    await yaml.fill("mode: direct");
    await click("保存模板");
    await wait("默认订阅模板已保存");
    await click("恢复默认");
    await page.waitForFunction((expected) => document.querySelector("textarea.yaml-editor")?.value === expected, defaultYaml);

    // 10. System page tabs
    await clickNav("系统");
    await wait("Xray 核心 (2)");
    await page.getByRole("button", { name: /^数据备份/ }).click();
    await wait("定时策略与保留轮转");
    await wait("本地路径与异地拉取");
    await page.locator("pre.code-box").filter({ hasText: "rsync -avz --delete" }).waitFor();
    await click("离线恢复");
    await page.locator("pre.code-box").filter({ hasText: "set -euo pipefail" }).waitFor();
    await click("rsync 同步目录");
    await click("5 份");
    await click("保存策略");
    await wait("备份策略已保存");
    await wait("最多留 5 份");
    await click("立即备份");
    await page.getByText(/备份完成：raydeck-backup-/).first().waitFor();
    await page.locator(".spec-row").filter({ hasText: "raydeck-backup-" }).first().waitFor();
    await page.locator(".spec-row").filter({ hasText: "raydeck-backup-" }).first().getByRole("button", { name: "删除" }).click();
    await wait("确认删除备份归档");
    await click("确认删除");
    await page.getByText(/已删除备份 raydeck-backup-/).first().waitFor();
    await click("管理员");
    await wait("两步验证（2FA）");
    await page.getByRole("button", { name: /^操作记录/ }).click();
    await page.locator('select[aria-label="筛选操作类型"]').waitFor();
    await click("系统信息");
    await wait("网络与访问");
    await wait("主控更新");
    await fill("publicOrigin", "https://sub.example.invalid/");
    await click("保存域名");
    await wait("确认修改订阅公开域名");
    await fill("originAuthPassword", "synthetic-passphrase");
    await fill("originAuthCode", totp(key, 0));
    await click("确认保存");
    await wait("订阅公开域名已保存并生效");
    await click("Caddy 模板");
    await page.locator("pre.code-box").filter({ hasText: "sub.example.invalid" }).waitFor();
    await click("Caddy 模板");
    await wait("三网回程探测目标");
    await click("华东 · 上海");
    if ((await page.locator("#trace-ct4").inputValue()) !== "sh-ct-v4.ip.zstaticcdn.com:80")
      throw Error("expected Shanghai preset ct4");
    await page.locator('select[aria-label="选择全国省份预设"]').selectOption("sc");
    if ((await page.locator("#trace-cm6").inputValue()) !== "sc-cm-v6.ip.zstaticcdn.com:80")
      throw Error("expected Sichuan preset cm6");
    await click("保存并重新探测");
    await wait("已保存三网探测目标，并向在线节点下发重新探测");
    await wait("已自定义 · 四川");
    await click("恢复默认");
    await wait("默认（广东）");

    // 11. Mobile 390x844 overflow check across all 8 pages
    await page.setViewportSize({ width: 390, height: 844 });
    for (const name of [
      "概览",
      "车友与车位",
      "服务器",
      "线路",
      "落地",
      "出口与分流",
      "订阅",
      "系统",
    ]) {
      await clickNav(name);
      if (await page.evaluate(() => document.body.scrollWidth > innerWidth))
        throw Error("overflow " + name);
    }

    // 12. Logout & re-login
    await page.setViewportSize({ width: 1440, height: 900 });
    await clickNav("订阅");
    await wait("https://sub.example.invalid");
    const subCard = page.locator(".plate-card").filter({ hasText: "测试车友" });
    await subCard.getByRole("button", { name: "通用订阅" }).waitFor();
    await subCard.getByRole("button", { name: "打开网页" }).waitFor();
    if (
      (await subCard.getByRole("button", { name: "Mihomo" }).count()) ||
      (await subCard.getByRole("button", { name: "查询页" }).count())
    )
      throw Error("Mihomo/lookup buttons should be removed from subscription card");
    await clickNav("车友与车位");
    await click("订阅与自助查询");
    const unifiedInput = page.getByLabel("通用订阅链接", { exact: true });
    const unifiedUrl = await unifiedInput.inputValue();
    if (!unifiedUrl.startsWith("https://sub.example.invalid/sub/"))
      throw Error("unexpected unified subscription url");
    const openLink = page.locator(".drawer-body a.key", { hasText: "打开" });
    if ((await openLink.getAttribute("href")) !== unifiedUrl)
      throw Error("subscription open link href mismatch");
    if (
      (await page.getByText("Mihomo 专用链接").count()) ||
      (await page.getByText("免登录自助查询链接").count())
    )
      throw Error("Mihomo/lookup fields should be removed from drawer");
    const sampleVless = "vless://11111111-1111-1111-1111-111111111111@demo.invalid:8443?encryption=none#VM";
    const sampleVmess = "vmess://" + Buffer.from(JSON.stringify({ v: "2", ps: "香港VMess", add: "demo.invalid", port: "443", id: "11111111-1111-1111-1111-111111111111" })).toString("base64");
    await click("节点预览");
    await page.route("**/api/admin/members/*/preview", (route) =>
      route.fulfill({ json: `${sampleVless}\n${sampleVmess}` }),
    { times: 1 });
    await page.getByRole("button", { name: "关闭抽屉" }).click();
    await page.evaluate(() => {
      window.__copiedTexts = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.__copiedTexts.push(text);
          },
        },
      });
    });
    await click("订阅与自助查询");
    await click("节点预览");
    const previewInput = page.locator(".drawer-body input.hw-input.mono").first();
    if ((await previewInput.inputValue()) !== sampleVless)
      throw Error("node preview should render input field");
    await wait("香港VMess（VMess）");
    await page.locator(".drawer-body").getByRole("button", { name: "复制", exact: true }).first().click();
    await wait("已复制 VM 节点链接");
    const copied = await page.evaluate(() => window.__copiedTexts || []);
    if (copied[copied.length - 1] !== sampleVless)
      throw Error(`clipboard write mismatch: got ${copied[copied.length - 1]}`);
    await page.getByRole("button", { name: "关闭抽屉" }).click();
    await page.getByRole("button", { name: "退出登录" }).click();
    await wait("机主登录");
    await page.reload();
    await wait("机主登录");
    await enterCredentials(1);
    await click("进入管理台");
    await wait("当期全员已用流量");

    // Removing either server must detach seats without deleting the member or quota.
    await clickNav("服务器");
    for (const [id, impact] of [["demo", "解除 1 个主线路绑定"], ["managed", "取消 1 个待生效分配"]]) {
      await click("删除服务器 " + id);
      await page.locator(".modal-box").getByText(impact, { exact: false }).waitFor();
      await click("移除并卸载");
      await page.getByLabel("卸载命令", { exact: true }).waitFor();
      await click("关闭");
    }
    await clickNav("车友与车位");
    await wait("测试车友");
    await vmSeat.getByText(/共 150 GiB/).waitFor();
    await zzSeat.getByText("未分配线路", { exact: true }).first().waitFor();

    await vmSeat.getByRole("button", { name: "管理" }).click();
    await vmSeat.getByRole("button", { name: "修改归属" }).click();
    await page.locator("#seat-group").fill("VM-new");
    await click("保存归属");
    await vmSeat.getByText("VM-new", {exact:false}).first().waitFor();
    await vmSeat.getByRole("button", { name: "删除车位" }).click();
    await click("取消");
    await vmSeat.getByRole("button", { name: "删除车位" }).click();
    await click("确认删除");
    await vmSeat.waitFor({ state: "detached" });
    await zzSeat.waitFor();
    await click("删除车友");
    await page.getByText(/名下全部 1 个车位/).waitFor();
    await click("确认删除");
    await wait("车友 (0)");

    if (errors.length) throw Error(errors.join("; "));
    console.log("browser workflow passed");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
