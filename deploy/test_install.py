"""Exercise the standalone installer without touching host services or networking."""
import contextlib
import fcntl
import gzip
import io
import os
import sqlite3
import sys
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch


SCRIPT = Path(__file__).with_name("install-controller.sh")


class InstallTest(unittest.TestCase):
    def setUp(self):
        script = SCRIPT.read_text().split("<<'PY'\n", 1)[1].split("\ntry:\n    main()", 1)[0]
        self.ns = {}
        exec(compile(script, str(SCRIPT), "exec"), self.ns)

    def test_xray_restart_burst(self):
        script = SCRIPT.with_name("install-agent.sh").read_text()
        unit = script.split("cat >xray.service <<'UNIT'\n", 1)[1].split("[Service]", 1)[0]
        self.assertIn("\nStartLimitIntervalSec=0\n", unit)

    def test_agent_sandbox(self):
        script = SCRIPT.with_name("install-agent.sh").read_text()
        unit = script.split("Description=Raydeck managed Agent", 1)[1].split("[Install]", 1)[0]
        for key in ("NoNewPrivileges", "ProtectHome", "PrivateTmp", "ProtectKernelLogs",
                    "ProtectControlGroups", "RestrictSUIDSGID"):
            self.assertIn(f"\n{key}=yes\n", unit)
        self.assertLess(script.index('chmod 711 "$tmp"'), script.index("sh ./publish --test-config"))
        hook = SCRIPT.with_name("publish-xray.sh").read_text()
        for arg in ("--pipe --wait --quiet", "DynamicUser=yes", "ProtectSystem=strict",
                    "LoadCredential=config.json:", "$CREDENTIALS_DIRECTORY/config.json",
                    "XRAY_LOCATION_ASSET=", "RuntimeMaxSec=30s"):
            self.assertIn(arg, hook)

    def test_preview(self):
        for kind in ("nginx", "caddy"):
            output = subprocess.check_output(
                ["sh", SCRIPT, "--print-" + kind, "--public-origin", "https://sub.example",
                 "--public-port", "25678", "--agent-origin", "https://sub.example/agent"],
                env={"RAYDECK_PUBLIC_PORT": "22001"}, text=True)
            for value in ("127.0.0.1:25678", "/agent", "/sub/", "/lookup/", "/mihomo/",
                          "Cookie", "Authorization", "no-store", "X-Real-IP"):
                self.assertIn(value, output)
            self.assertNotIn("/api", output)
            if kind == "nginx":
                self.assertEqual(output.count(
                    'proxy_hide_header Cache-Control;\n        add_header Cache-Control "no-store" always;'
                ), 4)

    def test_updater_sandbox(self):
        unit = SCRIPT.with_name("raydeck-update@.service").read_text()
        socket = SCRIPT.with_name("raydeck-update.socket").read_text()
        self.assertIn("ProtectSystem=strict\n", unit)
        self.assertIn("ReadWritePaths=/opt/raydeck /var/lib/raydeck -/run/raydeck-update.lock\n", unit)
        self.assertIn("RuntimeDirectory=raydeck-update\n", unit)
        self.assertIn("RuntimeDirectoryPreserve=yes\n", unit)
        self.assertIn("ExecStartPre=/usr/bin/touch /run/raydeck-update.lock\n", socket)

    def test_unpack_limit(self):
        self.ns["MAX_BINARY"] = 4
        unpack = self.ns["unpack_controller"]
        self.assertEqual(unpack(gzip.compress(b"1234")), b"1234")
        with self.assertRaisesRegex(SystemExit, "解压后超过"):
            unpack(gzip.compress(b"1234") + gzip.compress(b"5"))

    def test_pinned_download(self):
        ns = self.ns
        binary = "raydeck-controller-linux-amd64.gz"
        files = {name: b"unit" for name in ns["UNITS"]}
        files["update.py"] = b"python"
        files["install-controller.sh"] = b"installer"
        files[binary] = gzip.compress(b"controller")
        digest = lambda blob: hashlib.sha256(blob).hexdigest()
        files["release.json"] = json.dumps(dict(version="v1.0.0", publishedAt=123,
            assets={"linux-amd64": dict(file=binary, sha256=digest(files[binary]))})).encode()
        files["SHA256SUMS"] = "".join(f"{digest(blob)}  {name}\n" for name, blob in files.items()).encode()

        def fetch(*args):
            url = args[-1]
            if not url.endswith("latest/download/release.json"):
                self.assertIn("/download/v1.0.0/", url)
            return files[url.split("/")[-1]]

        ns["run"] = fetch
        with patch.object(ns["platform"], "machine", return_value="x86_64"):
            version, changes = ns["download"]("latest")
            self.assertEqual(version, "v1.0.0")
            self.assertEqual(changes[ns["BIN"]][0], b"controller")
            self.assertEqual(changes[ns["APP"] / "install-controller.sh"], (b"installer", 0o755))
            files["install-controller.sh"] = b"modified"
            with self.assertRaisesRegex(SystemExit, "SHA-256 .*install-controller.sh"):
                ns["download"]("latest")
            files["install-controller.sh"] = b"installer"
            files["update.py"] = b"modified"
            with self.assertRaises(SystemExit):
                ns["download"]("latest")

    def test_preserve_listen_hosts(self):
        addresses = self.ns["listen_addresses"]
        env = {"RAYDECK_ADMIN_LISTEN": "127.0.0.1:18080",
               "RAYDECK_PUBLIC_LISTEN": "[::1]:18081",
               "RAYDECK_AGENT_ORIGIN": "https://agent.example",
               "RAYDECK_AGENT_LISTEN": "127.0.0.1:18444"}
        ports = {"ADMIN": 24567, "PUBLIC": 18081, "AGENT": 18444}
        self.assertEqual(addresses(env, "direct", ports), {
            "RAYDECK_ADMIN_LISTEN": "127.0.0.1:24567",
            "RAYDECK_PUBLIC_LISTEN": "[::1]:18081",
            "RAYDECK_AGENT_LISTEN": "127.0.0.1:18444"})
        env["RAYDECK_AGENT_MODE"] = "direct"
        ports["AGENT"] = 24568
        for host in ("127.0.0.1", "[::1]", "192.0.2.1", ""):
            env["RAYDECK_AGENT_LISTEN"] = host + ":18444"
            self.assertEqual(addresses(env, "direct", ports)["RAYDECK_AGENT_LISTEN"], host + ":24568")
        self.assertEqual(addresses(env, "websocket", ports)["RAYDECK_AGENT_LISTEN"], "127.0.0.1:24568")
        self.assertEqual(addresses({}, "direct", ports)["RAYDECK_AGENT_LISTEN"], ":24568")

    def test_apply_rollback(self):
        ns = self.ns
        with tempfile.TemporaryDirectory() as tmp:
            ns["DATA"] = Path(tmp) / "local"
            ns["DATA"].mkdir()
            db = ns["DATA"] / "controller.db"
            env = Path(tmp) / "env"
            db.write_bytes(b"old data")
            env.write_bytes(b"old config")
            installer = Path(tmp) / "install-controller.sh"
            installer.write_bytes(b"old installer")
            ns["SYSTEM"] = Path(tmp)
            for unit in ns["SERVICES"]:
                (Path(tmp) / unit).touch()
            # Only the socket was active before installation. The failed controller
            # is in activating (auto-restart) and must be stopped before restore.
            ns["service_state"] = lambda action, unit: action == "is-active" and unit == "raydeck-update.socket"
            commands = []

            def run(*args):
                if args[0] == "cp":
                    return subprocess.check_output(args)
                commands.append((args, db.read_bytes(), env.read_bytes()))

            ns["run"] = run

            def fail(version):
                self.assertEqual(installer.read_bytes(), b"new installer")
                db.write_bytes(b"migrated")
                raise RuntimeError("not healthy")

            with patch.object(ns["runpy"], "run_path", return_value={"health": fail}), \
                    patch("sys.stderr", Mock()), patch("subprocess.call"):
                with self.assertRaises(RuntimeError):
                    ns["apply"]({env: (b"new", 0o600), installer: (b"new installer", 0o755)}, "v1.0.0", None)
            stop = ("systemctl", "stop", *ns["SERVICES"])
            self.assertIn((stop, b"migrated", b"new"), commands)
            self.assertEqual(commands[-1], (("systemctl", "start", "raydeck-update.socket"), b"old data", b"old config"))
            self.assertEqual(db.read_bytes(), b"old data")
            self.assertEqual(env.read_bytes(), b"old config")
            self.assertEqual(installer.read_bytes(), b"old installer")

    def test_shortcut_arguments(self):
        with tempfile.TemporaryDirectory() as tmp:
            python = Path(tmp) / "python3"
            python.write_text('#!/bin/sh\nshift 2\necho "$@"\n')
            python.chmod(0o755)
            link = Path(tmp) / "raydeck"
            link.symlink_to(SCRIPT.resolve())
            for path, args, expected in ((SCRIPT, [], ""), (link, [], "menu"),
                                         (link, ["status", "--json"], "status --json")):
                out = subprocess.check_output(["sh", path, *args], env={"PATH": tmp + ":/usr/bin"})
                self.assertEqual(out.decode().strip(), expected)

    def test_no_bootstrap_for_management(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in ("apt-get", "id", "python3"):
                path = Path(tmp) / name
                path.write_text("#!/bin/sh\n" + {"id": "echo 0", "apt-get": "exit 99", "python3": "exit 0"}[name])
                path.chmod(0o755)
            for cmd in ("status --json", "configure", "show-setup-token", "reset-setup-token",
                        "--print-caddy", "--print-nginx", "uninstall"):
                subprocess.check_call(["/bin/sh", SCRIPT, *cmd.split()], env={"PATH": tmp})
            self.assertEqual(subprocess.call(["/bin/sh", SCRIPT, "install"], env={"PATH": tmp}), 99)


class ManagementTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        script = SCRIPT.read_text().split("<<'PY'\n", 1)[1].split("\ntry:\n    main()", 1)[0]
        self.ns = ns = {}
        exec(compile(script.replace("/var/lib/raydeck/local", str(root / "data/local")), str(SCRIPT), "exec"), ns)
        ns.update(APP=root / "app", SHORTCUT=root / "bin/raydeck", SYSTEM=root / "system", ENV=root / "etc/env",
                  BIN=root / "app/raydeck-controller", MARKER=root / "app/installed",
                  AGENT_DIR=root / "agent",
                  NGINX_CONF=root / "nginx/conf.d/raydeck.conf",
                  CADDY_CONF=root / "caddy/conf.d/raydeck.caddy",
                  CADDYFILE=root / "caddy/Caddyfile",
                  ACME_WEBROOT=root / "www/raydeck-acme",
                  LETSENCRYPT_LIVE=root / "letsencrypt/live")
        self.env = ns["ENV"]
        for path in (ns["APP"], ns["SYSTEM"], self.env.parent, ns["DATA"]):
            path.mkdir(parents=True)
        ns["BIN"].touch()
        ns["MARKER"].write_text("linux-amd64 v1.0.0 digest 123")
        self.env.write_text("RAYDECK_ADMIN_LISTEN=127.0.0.1:22001\nRAYDECK_PUBLIC_LISTEN=[::1]:22002\n"
                            "RAYDECK_AGENT_MODE=local\nRAYDECK_AGENT_LISTEN=[::1]:18443\n"
                            "RAYDECK_DEFAULT_PUBLIC_ORIGIN=https://default.example\nRAYDECK_SECRET=hidden\n")
        self.db = ns["DATA"] / "controller.db"
        self.token = ns["DATA"] / "setup.token"
        self.sql("CREATE TABLE console_owner(id INTEGER PRIMARY KEY)")
        self.sql("CREATE TABLE public_settings(id INTEGER PRIMARY KEY, public_origin TEXT, updated_at INTEGER)")

        def run(*args):
            if args[0] == "runuser":
                self.assertEqual(args[1:4], ("-u", "raydeck", "--"))
                return subprocess.check_output(args[4:], stderr=subprocess.PIPE)
            if args[0] == "cp":
                return subprocess.check_output(args)

        self.lock = self.enterContext((root / "update.lock").open("a"))
        ns.update(run=Mock(side_effect=run), service_state=Mock(return_value=True),
                  occupied_ports=Mock(return_value=set()), open=Mock(side_effect=lambda *a: open(self.lock.name, "a")), pwd=Mock(),
                  runpy=Mock(run_path=Mock(return_value={"health": Mock()})))

    def sql(self, query):
        with contextlib.closing(sqlite3.connect(self.db)) as db, db:
            return db.execute(query).fetchone()

    def cli(self, *args, tty=False):
        out = io.StringIO()
        out.isatty = lambda: tty
        with patch.object(sys, "argv", ["installer", *args]), patch("os.geteuid", return_value=0), \
                patch.dict(os.environ, {"PATH": os.environ["PATH"]}, clear=True), contextlib.redirect_stdout(out):
            self.ns["main"]()
        return out.getvalue().strip()

    def status(self):
        return json.loads(self.cli("status", "--json"))

    def configure(self, *args):
        self.assertEqual(self.cli("configure", "--quiet", "--non-interactive", *args), "")

    def test_quiet_install(self):
        installer = self.ns["APP"] / "install-controller.sh"
        self.ns["download"] = Mock(return_value=("v1.0.0", {installer: (b"installed", 0o755)}))
        self.assertEqual(self.cli("install", "--quiet", "--non-interactive"), "")
        self.assertEqual(installer.read_bytes(), b"installed")
        self.assertEqual(installer.stat().st_mode & 0o777, 0o755)

    def menu(self, answers):
        tty = io.StringIO(answers)
        self.ns["open"].side_effect = lambda path, *a: tty if path == "/dev/tty" else open(self.lock.name, "a")
        out = self.cli("menu", tty=True)
        self.ns["open"].assert_any_call("/dev/tty")
        return out

    def strip_ansi(self, text):
        return self.ns["ANSI_RE"].sub("", text)

    def test_origin_error_messages_and_stay_in_submenu(self):
        with self.assertRaisesRegex(SystemExit, "以 https:// 开头"):
            self.ns["origin"]("my.vauntlek.cc", "public")
        with self.assertRaisesRegex(SystemExit, "不要带路径或空格"):
            self.ns["origin"]("https://my.vauntlek.cc/extra", "public")
        # 进菜单 2（域名与反代）输入非法订阅地址后报错并停留在菜单 2，随后输入裸域名、拒绝同步 Agent、跳过反代引导、回车返回并退出
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            self.menu("2\n1\nhttps://bad.example/foo\n\n1\nmy.vauntlek.cc\nn\n\n\n\n\n")
        self.assertIn("不要带路径或空格", errors.getvalue())
        self.assertEqual(self.status()["publicOrigin"], "https://my.vauntlek.cc")

    def test_menu_tty_and_status(self):
        with self.assertRaisesRegex(SystemExit, "交互终端"):
            self.cli("menu")
        self.ns["open"].side_effect = OSError()
        with self.assertRaisesRegex(SystemExit, "交互终端"):
            self.cli("menu", tty=True)
        self.ns["open"].reset_mock()
        self.sql("INSERT INTO console_owner VALUES(1)")
        # 1 查看接入信息 -> 回车返回 -> 2 域名与反代 -> 5 仅查看模板 -> 1 Caddy -> 回车继续 -> 回车返回主页 -> 0 退出
        raw = self.menu("1\n\n2\n5\n1\n\n\n0\n")
        self.assertIn("\x1b[2J\x1b[H", raw)
        out = self.strip_ansi(raw)
        self.assertIn("当前版本", out)
        self.assertIn("v1.0.0", out)
        self.assertIn("更新 socket", out)
        self.assertIn("运行中", out)
        self.assertNotIn("未锁定", out)
        self.assertIn("reverse_proxy [::1]:22002", out)
        self.assertIn("0 或回车返回主页", out)
        self.assertIn("按回车继续", out)
        self.assertNotIn("hidden", out)
        self.assertEqual(self.ns["open"].call_count, 1)

    def test_menu_configuration(self):
        # 进菜单 3 改管理端口和订阅端口（改完订阅端口跳过反代配置）-> 回车返回主页
        # 再进菜单 2 改订阅域名（裸域名），回车默认同步 Agent 为 sub.example/agent，再选 1 自动配置本机 Caddy -> 回车返回退出
        with patch.object(self.ns["shutil"], "which", return_value="/usr/bin/caddy"):
            raw = self.menu(
                "3\n"
                "1\n23001\n\n"
                "2\n23002\n\n\n"
                "\n"
                "2\n"
                "1\nsub.example\n\n1\n\n"
                "\n"
                "\n"
            )
        out = self.strip_ansi(raw)
        self.assertIn("127.0.0.1:23001:127.0.0.1:23001", out)
        self.assertIn("本机 Caddy 反代已生效", out)
        self.assertNotIn("已自动补全协议", out)
        self.assertTrue(self.ns["CADDY_CONF"].is_file())
        self.assertIn("reverse_proxy [::1]:23002", self.ns["CADDY_CONF"].read_text())
        self.assertIn("import ", self.ns["CADDYFILE"].read_text())
        # 已有托管 Caddy 后，改订阅端口自动热同步更新反代配置（无需再次选反代方式）
        with patch.object(self.ns["shutil"], "which", return_value="/usr/bin/caddy"):
            raw_sync = self.menu("3\n2\n23099\n\n\n0\n")
        self.assertIn("已自动同步更新本机 Caddy 反代并重载", self.strip_ansi(raw_sync))
        self.assertIn("reverse_proxy [::1]:23099", self.ns["CADDY_CONF"].read_text())
        state = self.status()
        self.assertEqual(state["publicOrigin"], "https://sub.example")
        self.assertEqual(state["agentMode"], "websocket")
        self.assertEqual(state["agentOrigin"], "https://sub.example/agent")
        # 菜单 2：修改探针回环地址 -> 清空订阅域名 -> 禁用 Agent（清空所有反代目标后自动清理托管 Caddy）-> 返回退出
        with patch.object(self.ns["shutil"], "which", return_value="/usr/bin/caddy"):
            self.menu(
                "2\n"
                "3\n127.0.0.1:8080\n\n"
                "1\n-\n\n"
                "2\n-\n\n"
                "\n"
                "0\n"
            )
        self.assertFalse(self.ns["CADDY_CONF"].exists())
        state = self.status()
        self.assertEqual(state["publicOrigin"], "")
        self.assertEqual(state["agentMode"], "disabled")
        self.assertEqual(state["monitorOrigin"], "http://127.0.0.1:8080")

    def test_auto_nginx_and_rollback(self):
        # 1. 自动 Nginx + Certbot 签发（模拟 certbot 签发后生成证书文件）
        live = self.ns["LETSENCRYPT_LIVE"] / "default.example"
        orig_run = self.ns["run"].side_effect

        def nginx_run(*args):
            if args[0] == "certbot":
                live.mkdir(parents=True, exist_ok=True)
                (live / "fullchain.pem").write_text("CERT")
                (live / "privkey.pem").write_text("KEY")
                return b"ok"
            return orig_run(*args)

        self.ns["run"].side_effect = nginx_run
        with patch.object(self.ns["shutil"], "which", return_value="/usr/bin/nginx"):
            self.ns["deploy_nginx"](self.status())
        conf = self.ns["NGINX_CONF"].read_text()
        self.assertIn("server_name default.example;", conf)
        self.assertIn(f"ssl_certificate {live / 'fullchain.pem'};", conf)
        self.assertIn("acme-challenge", conf)
        self.assertIn("proxy_pass http://[::1]:22002;", conf)
        # 2. nginx -t 校验失败时完整回滚原配置
        before = self.ns["NGINX_CONF"].read_bytes()

        def fail_test(*args):
            if args == ("nginx", "-t"):
                raise subprocess.CalledProcessError(1, args, b"bad config")
            return orig_run(*args)

        self.ns["run"].side_effect = fail_test
        with patch.object(self.ns["shutil"], "which", return_value="/usr/bin/nginx"):
            with self.assertRaises(subprocess.CalledProcessError):
                self.ns["deploy_nginx"](dict(self.status(), publicListen="127.0.0.1:29999"))
        self.assertEqual(self.ns["NGINX_CONF"].read_bytes(), before)
        # 3. 卸载主控时自动清理托管反代配置
        self.ns["run"].side_effect = orig_run
        self.cli("uninstall")
        self.assertFalse(self.ns["NGINX_CONF"].exists())

    def test_menu_services_and_logs(self):
        run = self.ns["run"] = Mock(return_value=b"ok\n/Sub/x\n/MIHOMO/x\n/lookup/x\nToken\nAuthorization\nINVITE\n")
        with patch("subprocess.call", return_value=1):
            self.assertIn("一次性安装命令", self.strip_ansi(self.menu("5\n\n0\n")))
        with patch("subprocess.call", return_value=0):
            # 进菜单 5（本机 Agent）连续执行 1/2/3/4 后回车返回主页，再进菜单 4（主控服务）选 4 看日志，返回并退出
            raw = self.menu("5\n1\n\n2\n\n3\n\n4\n\n\n4\n4\n\n\n0\n")
        out = self.strip_ansi(raw)
        self.assertIn("raydeck-xray.service 运行中", out)
        self.assertEqual(out.count("[敏感日志已隐藏]"), 18)
        self.assertNotIn("/Sub/", out)
        run.assert_any_call("systemctl", "restart", "raydeck-agent.service")
        for unit in ("raydeck.service", "raydeck-agent.service", "raydeck-xray.service"):
            run.assert_any_call("journalctl", "-u", unit, "-n", "50", "--no-pager")
        self.assertTrue(all(c.args == ("/dev/tty",) for c in self.ns["open"].call_args_list))
        self.menu("4\n3\n\n\n0\n")
        run.assert_any_call("systemctl", "restart", "raydeck.service")
        self.ns["open"].assert_called_with("/run/raydeck-update.lock", "a")

    def test_menu_token(self):
        # 待绑定时在接入信息（菜单 1）直接显示一次性令牌，并支持 r 重签
        self.token.write_text("A" * 32)
        self.token.chmod(0o600)
        self.assertIn("A" * 32, self.strip_ansi(self.menu("1\n\n0\n")))
        self.ns["reset_token"] = Mock()
        self.menu("1\nr\nn\nr\ny\n\n\n0\n")
        self.ns["reset_token"].assert_called_once()
        # 令牌缺失时，进菜单 1 直接默认 Y 回车签发新令牌
        self.token.unlink()
        self.ns["reset_token"].reset_mock()
        self.menu("1\n\n\nn\n0\n")
        self.ns["reset_token"].assert_called_once()
        # 已绑定后不再显示令牌
        self.sql("INSERT INTO console_owner VALUES(1)")
        self.assertNotIn("A" * 32, self.strip_ansi(self.menu("1\n\n0\n")))

    def test_menu_reinstall_and_uninstall(self):
        link = self.ns["SHORTCUT"]
        installer = self.ns["APP"] / "install-controller.sh"
        self.ns["download"] = Mock(return_value=("v1.0.0", {installer: (b"installed", 0o755)}))
        # 菜单 6 升级/重装：回车默认 latest，确认默认 Y（直接回车），跳过反代引导后退出
        self.menu("6\n\n\n\n\n0\n")
        self.ns["download"].assert_called_once_with("latest", "v1.0.0")
        self.assertEqual(link.resolve(), installer)
        # 菜单 7 卸载并保留数据
        self.menu("7\n1\ny\n\n")
        self.assertFalse(link.is_symlink())
        self.assertTrue(self.db.exists())
        link.write_text("other")
        # 未安装但有保留数据时：菜单 1 重装，默认 latest、确认默认 Y
        self.menu("1\n\n\n\n\n0\n")
        self.assertEqual(link.read_text(), "other")
        # mock download 未写入 BIN，处于未安装+保留数据状态，走菜单 3 清理保留数据：输错 YES（多空格）不删，输精确 YES 才删
        self.menu("3\n2\nYES \n\n\n0\n")
        self.assertTrue(self.db.exists())
        self.menu("3\n2\nYES\n\n")
        self.assertFalse(self.db.exists())
        self.assertEqual(link.read_text(), "other")

    def test_shortcut_ownership(self):
        link = self.ns["SHORTCUT"]
        link.parent.mkdir()
        link.symlink_to(link.parent / "unrelated")
        self.ns["ensure_shortcut"]()
        self.cli("uninstall")
        self.assertEqual(os.readlink(link), str(link.parent / "unrelated"))
        link.unlink()
        self.ns["ensure_shortcut"]()
        self.ns["ensure_shortcut"]()
        self.cli("uninstall", "--purge")
        self.assertFalse(link.is_symlink())

    def test_menu_lock_contention(self):
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        self.sql("INSERT INTO console_owner VALUES(1)")
        with contextlib.redirect_stderr(io.StringIO()) as errors:
            raw = self.menu("4\n2\n\n\n1\n\n0\n")
        out = self.strip_ansi(raw)
        self.assertIn("正在进行", errors.getvalue())
        self.assertIn("v1.0.0", out)
        self.assertFalse(any(c.args[0] == "systemctl" for c in self.ns["run"].call_args_list))

    def test_fresh_menu(self):
        self.cli("uninstall", "--purge")
        self.ns["configure"] = Mock()
        self.ns["status"] = Mock(return_value=dict(
            version="v1.0.0", active=True, updateSocketActive=True,
            adminListen="127.0.0.1:22001", publicListen="127.0.0.1:22002",
            publicOrigin="https://sub.example", publicOriginLocked=False,
            agentMode="websocket", agentListen="127.0.0.1:18444",
            agentOrigin="https://sub.example/agent", monitorOrigin="https://mon.example",
            setupState="pending"))
        self.ns["setup"] = Mock(return_value="A" * 32)
        # 菜单 1 安装 -> 版本回车(latest) -> 订阅 sub.example -> Agent 回车(默认 sub.example/agent)
        # -> 探针 mon.example -> 确认安装回车(默认 Y) -> 装完当场选 1 自动部署本机 Caddy -> 回车继续 -> 退出
        with patch.object(self.ns["shutil"], "which", return_value="/usr/bin/caddy"):
            raw = self.menu("1\n\nsub.example\n\nmon.example\n\n1\n\n0\n")
        self.ns["configure"].assert_called_once_with("install", minimum="", quiet=True, version="latest",
            admin_port="random", public_port="random", public_origin="https://sub.example",
            agent_origin="https://sub.example/agent", monitor_origin="https://mon.example")
        out = self.strip_ansi(raw)
        self.assertIn("A" * 32, out)
        self.assertIn("本机 Caddy 反代已生效", out)
        self.assertIn("reverse_proxy 127.0.0.1:22002", self.ns["CADDY_CONF"].read_text())

    def test_tunnel(self):
        for connection, expected in (("x 1 8.8.8.8 2222", "2222 root@8.8.8.8"),
                                     ("x 1 2606:4700:4700::1111 22", "22 root@2606:4700:4700::1111"),
                                     ("x 1 10.0.0.1 22", "22 root@VPS"),
                                     ("x 1 224.0.0.1 99999", "2223 root@VPS"), ("", "2223 root@VPS")):
            with patch.dict(os.environ, SSH_CONNECTION=connection), \
                    patch("subprocess.check_output", return_value="port 2223\n"), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                self.ns["tunnel"]("127.0.0.1:22001")
            self.assertIn("-p " + expected, out.getvalue())

    def test_menu_downgrade(self):
        self.ns["check_version"]("v1.10.0", "v1.9.9")
        with self.assertRaisesRegex(SystemExit, "降级"):
            self.ns["download"]("v1.9.9", "v1.10.0")
        self.ns["run"].return_value = b'{"version":"v1.9.9"}'
        self.ns["run"].side_effect = None
        with self.assertRaisesRegex(SystemExit, "降级"):
            self.ns["download"]("latest", "v1.10.0")

    def test_unlock_rollback(self):
        self.sql("INSERT INTO public_settings VALUES(1,'https://old.example',0)")
        self.configure("--lock-public-origin", "--public-origin", "https://locked.example")
        before = self.env.read_bytes()
        self.ns["runpy"].run_path.return_value["health"].side_effect = RuntimeError("not healthy")
        with contextlib.redirect_stderr(io.StringIO()) as errors, patch("subprocess.call"):
            with self.assertRaisesRegex(RuntimeError, "not healthy"):
                self.configure("--unlock-public-origin")
        self.assertIn("正在恢复", errors.getvalue())
        self.assertEqual(self.env.read_bytes(), before)
        self.assertEqual(self.ns["database"](), "https://old.example")

    def test_origins(self):
        self.assertEqual(self.status()["publicOrigin"], "https://default.example")
        self.configure("--admin-port", "22100")
        self.assertFalse(self.status()["publicOriginLocked"])
        self.assertEqual(self.status()["publicOrigin"], "https://default.example")
        self.configure("--public-origin", "https://db.example")
        self.assertEqual(self.ns["database"](), "https://db.example")
        self.configure("--lock-public-origin")
        self.assertTrue(self.status()["publicOriginLocked"])
        self.configure("--public-origin", "https://locked.example")
        self.configure("--admin-port", "22111")
        status = self.status()
        self.assertEqual(status["publicOrigin"], "https://locked.example")
        self.assertTrue(status["publicOriginLocked"])
        self.assertEqual(self.ns["database"](), "https://db.example")
        with self.assertRaisesRegex(SystemExit, "unlock-public-origin"):
            self.configure("--public-origin", "")
        with self.assertRaisesRegex(SystemExit, "不能同时"):
            self.configure("--lock-public-origin", "--unlock-public-origin")
        self.configure("--unlock-public-origin")
        self.assertEqual(self.ns["database"](), "https://locked.example")
        self.assertNotIn("RAYDECK_PUBLIC_ORIGIN=", self.env.read_text())
        self.assertIn("RAYDECK_DEFAULT_PUBLIC_ORIGIN=https://locked.example", self.env.read_text())
        self.configure("--public-origin", "")
        self.assertEqual(self.ns["database"](), "")
        self.assertNotIn("DEFAULT_PUBLIC_ORIGIN", self.env.read_text())

    def test_unlock_without_row(self):
        for value in ("https://new.example", ""):
            self.configure("--lock-public-origin", "--public-origin", "https://locked.example")
            self.sql("DELETE FROM public_settings")
            self.configure("--unlock-public-origin", "--public-origin", value)
            self.assertEqual(self.ns["database"](), value)
            self.assertFalse(self.status()["publicOriginLocked"])
        self.sql("DROP TABLE public_settings")
        self.configure("--public-origin", "https://legacy.example")
        self.assertIsNone(self.sql("SELECT 1 FROM sqlite_master WHERE name='public_settings'"))

    def test_status(self):
        self.sql("INSERT INTO public_settings VALUES(1,'',0)")
        self.token.write_text("A" * 32)
        self.token.chmod(0o600)
        before = {p: p.stat().st_mtime_ns for p in (self.db, self.env, self.token)}
        self.assertEqual(self.status(), dict(version="v1.0.0", active=True, updateSocketActive=True,
            adminListen="127.0.0.1:22001", publicListen="[::1]:22002", publicOrigin="", publicOriginLocked=False,
            agentMode="local", agentListen="[::1]:18443", agentOrigin="", monitorOrigin="", setupState="pending"))
        self.assertEqual(before, {p: p.stat().st_mtime_ns for p in before})
        self.ns["open"].assert_not_called()
        self.assertTrue(all(c.args[0] == "runuser" for c in self.ns["run"].call_args_list))
        self.assertIn("版本 v1.0.0", self.cli("status"))
        with self.assertRaisesRegex(SystemExit, "仅用于"):
            self.cli("configure", "--json")
        os.utime(self.token, (1, 1))
        self.assertEqual(self.status()["setupState"], "expired")
        with self.assertRaisesRegex(SystemExit, "过期"):
            self.cli("show-setup-token", tty=True)
        self.token.unlink()
        self.assertEqual(self.status()["setupState"], "missing")
        self.sql("INSERT INTO console_owner VALUES(1)")
        self.assertEqual(self.status()["setupState"], "initialized")
        self.db.unlink()
        self.assertEqual(self.status()["setupState"], "unknown")
        self.assertFalse(self.db.exists())

    def test_tokens(self):
        for command in ("show-setup-token", "reset-setup-token"):
            with self.assertRaisesRegex(SystemExit, "交互终端"):
                self.cli(command)
        self.token.write_text("A" * 32)
        self.token.chmod(0o600)
        self.assertEqual(self.cli("show-setup-token", tty=True), "A" * 32)
        def reset(cmd, cwd, stdout):
            self.assertEqual(cmd, ["runuser", "-u", "raydeck", "--", self.ns["BIN"], "--reset-setup-token"])
            self.assertEqual(cwd, self.db.parent.parent)
            self.assertEqual(stdout, subprocess.DEVNULL)
            if self.sql("SELECT 1 FROM console_owner"):
                return Mock(returncode=1)
            self.token.write_text("B" * 32)
            return Mock(returncode=0)
        self.ns["subprocess"] = Mock(run=reset, DEVNULL=subprocess.DEVNULL)
        self.assertEqual(self.cli("reset-setup-token", tty=True), "B" * 32)
        self.token.chmod(0o644)
        with self.assertRaisesRegex(SystemExit, "无效"):
            self.cli("show-setup-token", tty=True)
        self.token.chmod(0o600)
        self.token.write_text("bad")
        with self.assertRaisesRegex(SystemExit, "无效"):
            self.cli("show-setup-token", tty=True)
        self.token.rename(self.token.with_suffix(".old"))
        self.token.symlink_to("setup.old")
        self.assertEqual(self.status()["setupState"], "missing")
        self.sql("INSERT INTO console_owner VALUES(1)")
        with self.assertRaisesRegex(SystemExit, "已初始化"):
            self.cli("show-setup-token", tty=True)
        with self.assertRaisesRegex(SystemExit, "1"):
            self.cli("reset-setup-token", tty=True)

    def test_listeners(self):
        for flag in ("--print-nginx", "--print-caddy"):
            self.assertIn("[::1]:22002", self.cli(flag))
        for name, mode in (("ADMIN", "disabled"), ("PUBLIC", "disabled"), ("AGENT", "local"), ("AGENT", "websocket")):
            with self.assertRaisesRegex(SystemExit, "回环"):
                self.ns["listen_addresses"]({"RAYDECK_" + name + "_LISTEN": "0.0.0.0:1234",
                                             "RAYDECK_AGENT_MODE": mode}, mode, {name: 1234})
        self.ns["occupied_ports"].return_value = {22001, 22002, 23000}
        with self.assertRaisesRegex(SystemExit, "占用 23000"):
            self.configure("--admin-port", "23000")
        self.assertFalse(any(c.args[0] == "systemctl" for c in self.ns["run"].call_args_list))
        self.configure("--admin-port", "22001")
        self.configure("--public-port", "22001", "--admin-port", "22002")
        self.assertEqual(self.status()["publicListen"], "[::1]:22001")
        self.assertEqual(self.status()["agentMode"], "local")
        self.configure("--agent-origin", "https://sub.example/agent")
        self.assertEqual(self.status()["agentMode"], "websocket")

    def test_ca_and_lock(self):
        self.sql("CREATE TABLE agent_enrollment(id INTEGER)")
        self.sql("INSERT INTO agent_enrollment VALUES(1)")
        with self.assertRaises(subprocess.CalledProcessError) as error:
            self.configure()
        self.assertIn(b"agent-ca", error.exception.stderr)
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        self.assertEqual(self.status()["agentMode"], "local")
        for command in ("configure", "reset-setup-token"):
            with self.assertRaisesRegex(SystemExit, "正在进行"):
                self.cli(command, tty=True)

    def test_uninstall(self):
        installer = self.ns["APP"] / "install-controller.sh"
        installer.touch()
        out = self.cli("uninstall")
        self.assertEqual(out, "已卸载，保留数据和配置")
        self.assertFalse(installer.exists())
        self.assertTrue(self.db.exists() and self.env.exists())
        out_purge = self.cli("uninstall", "--purge")
        self.assertEqual(out_purge, "已卸载并清理数据")
        self.assertFalse(any(p.exists() for p in (self.db, self.env, self.ns["APP"])))

    def test_uninstall_warns_enrolled_nodes_and_local_agent(self):
        self.sql("CREATE TABLE nodes(id TEXT PRIMARY KEY, major INTEGER NOT NULL, minor INTEGER NOT NULL, last_seen INTEGER NOT NULL)")
        self.sql("CREATE TABLE agent_enrollment(node TEXT PRIMARY KEY, ticket BLOB, expires INTEGER NOT NULL, fingerprint BLOB)")
        # 仅预建邀请未安装的占位节点不应触发提示
        self.sql("INSERT INTO nodes VALUES('pending-only', 0, 0, 0)")
        self.sql("INSERT INTO agent_enrollment VALUES('pending-only', X'01', 999, NULL)")
        self.assertEqual(self.ns["enrolled_nodes"](), [])

        # 已报到节点 + 刚领证节点均应被检出
        self.sql("INSERT INTO nodes VALUES('hk-1', 1, 4, 1700000000)")
        self.sql("INSERT INTO nodes VALUES('jp-2', 0, 0, 0)")
        self.sql("INSERT INTO agent_enrollment VALUES('jp-2', NULL, 999, X'AA')")
        self.assertEqual(self.ns["enrolled_nodes"](), ["hk-1", "jp-2"])

        # 命令行保留数据卸载：提示已接入服务器与清理命令
        out_keep = self.cli("uninstall")
        self.assertIn("2 台已接入服务器（hk-1、jp-2）", out_keep)
        self.assertNotIn("pending-only", out_keep)
        self.assertIn("systemctl disable --now raydeck-agent.service raydeck-xray.service", out_keep)
        self.assertIn("find /opt/raydeck-agent -xdev -depth -delete", out_keep)

        # 模拟本机也装了 Agent，走交互菜单彻底清理（此时保留数据状态菜单 3 进清理界面）
        self.ns["AGENT_DIR"].mkdir()
        raw = self.menu("3\n2\nYES\n\n")
        out_menu = self.strip_ansi(raw)
        self.assertIn("检测到 2 台已接入服务器：hk-1、jp-2", out_menu)
        self.assertIn("本机检测到 raydeck-agent 或专用 Xray", out_menu)
        self.assertIn("以下 2 台已接入服务器的 Agent 不会被自动卸载：hk-1、jp-2", out_menu)
        self.assertIn("本机也检测到 raydeck-agent 或专用 Xray", out_menu)
        self.assertEqual(out_menu.count("find /opt/raydeck-agent -xdev -depth -delete"), 1)
        self.assertFalse(self.db.exists())

        # 数据库已删但本机仍装有 Agent 时，CLI 卸载仍提醒本机 Agent
        out_local = self.cli("uninstall", "--purge")
        self.assertIn("本机仍安装有 raydeck-agent 或专用 Xray", out_local)
        self.assertIn("systemctl disable --now raydeck-agent.service raydeck-xray.service", out_local)

    def test_uninstall_db_read_failure_and_xray_unit(self):
        # 损坏数据库时，enrolled_nodes 返回 None 并明确提醒无法确认，但不阻断卸载
        self.db.write_bytes(b"not a valid sqlite database")
        self.assertIsNone(self.ns["enrolled_nodes"]())
        out_corrupt = self.cli("uninstall")
        self.assertIn("未能读取主控数据库", out_corrupt)
        self.assertIn("find /opt/raydeck-agent -xdev -depth -delete", out_corrupt)

        # 仅残留 raydeck-xray.service 时也应检测到本机 Agent/Xray
        self.db.unlink()
        (self.ns["SYSTEM"] / "raydeck-xray.service").touch()
        self.assertTrue(self.ns["has_local_agent"]())
        out_xray = self.cli("uninstall", "--purge")
        self.assertIn("本机仍安装有 raydeck-agent 或专用 Xray", out_xray)
