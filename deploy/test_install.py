"""Exercise the standalone installer without touching host services or networking."""
import gzip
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

    def test_pinned_download(self):
        ns = self.ns
        binary = "raydeck-controller-linux-amd64.gz"
        files = {name: b"unit" for name in ns["UNITS"]}
        files["update.py"] = b"python"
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
                db.write_bytes(b"migrated")
                raise RuntimeError("not healthy")

            with patch.object(ns["runpy"], "run_path", return_value={"health": fail}), \
                    patch("sys.stderr", Mock()), patch("subprocess.call"):
                with self.assertRaises(RuntimeError):
                    ns["apply"]({env: (b"new", 0o600)}, "v1.0.0", None)
            stop = ("systemctl", "stop", *ns["SERVICES"])
            self.assertIn((stop, b"migrated", b"new"), commands)
            self.assertEqual(commands[-1], (("systemctl", "start", "raydeck-update.socket"), b"old data", b"old config"))
            self.assertEqual(db.read_bytes(), b"old data")
            self.assertEqual(env.read_bytes(), b"old config")
