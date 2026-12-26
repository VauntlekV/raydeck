"""Run with python3 -B -m unittest discover -s deploy."""
import gzip
import io
import hashlib
import json
from pathlib import Path
import sqlite3
import socket
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import update


class UpdateTest(unittest.TestCase):
    def setUp(self):
        app_tmp = tempfile.TemporaryDirectory()
        data_tmp = tempfile.TemporaryDirectory()
        self.addCleanup(app_tmp.cleanup)
        self.addCleanup(data_tmp.cleanup)
        self.app_root = Path(app_tmp.name)
        self.data_root = Path(data_tmp.name)
        paths = patch.multiple(
            update,
            APP=self.app_root,
            HEALTH=self.app_root / "health.sock",
            ENV=self.app_root / "env",
            BIN=self.app_root / "controller",
            DATA=self.data_root / "local",
            INSTALLED=self.app_root / "installed",
        )
        paths.start()
        self.addCleanup(paths.stop)
        self.version = "v0.2.0"
        self.blob = gzip.compress(b"next")
        self.digest = hashlib.sha256(self.blob).hexdigest()
        self.filename = "raydeck-controller-linux-arm64.gz"
        self.stamp = 1800000000
        self.marker = f"linux-arm64 {self.version} {self.digest} {self.stamp}"
        self.manifest = {
            "version": self.version,
            "commit": "a" * 40,
            "publishedAt": self.stamp,
            "assets": {
                "linux-arm64": {"file": self.filename, "sha256": self.digest},
                "linux-amd64": {
                    "file": "raydeck-controller-linux-amd64.gz",
                    "sha256": self.digest,
                },
            },
        }
        self.sums = f"{self.digest}  {self.filename}\n".encode()
        arch_patch = patch.object(update.platform, "machine", return_value="aarch64")
        arch_patch.start()
        self.addCleanup(arch_patch.stop)

    def check(self):
        with patch.object(update, "download", return_value=json.dumps(self.manifest)), \
             patch("sys.stdin", io.StringIO("check\n")), patch("sys.stdout", new_callable=io.StringIO) as output:
            update.main()
            return json.loads(output.getvalue())

    def test_release_notes(self):
        body = " \r\nA\r\nB\rC\t\x00\x1f\x7f" + "文" * 2000
        with patch.object(update, "run", return_value=json.dumps({"body": body}).encode()) as run:
            result = self.check()
        self.assertEqual(result, dict(status="ready", latest=self.version,
            releaseUrl=f"https://github.com/{update.REPO}/releases/tag/{self.version}",
            releaseNotes="A\nB\nC\t" + "文" * 1994 + "…"))
        self.assertEqual(run.call_args.args[-1],
                         f"https://api.github.com/repos/{update.REPO}/releases/tags/{self.version}")

    def test_release_notes_optional(self):
        for failure in [subprocess.TimeoutExpired("curl", 4), subprocess.CalledProcessError(22, "curl"),
                        b"invalid", b'{"body":null}', b'{"body":"  "}']:
            with patch.object(update, "run", side_effect=[failure]):
                self.assertEqual(self.check(), dict(status="ready", latest=self.version,
                                                   releaseUrl=update.release_url(self.version)))

    @patch.object(update.time, "sleep")
    def test_socket_upgrade(self, sleep):
        update.ENV.write_text("RAYDECK_ADMIN_LISTEN=127.0.0.1:23456\n")
        with socket.socket(socket.AF_UNIX) as sock:
            sock.bind(str(update.HEALTH))
            def run(*args):
                if args[0] == "systemctl":
                    return b"123"
                self.assertEqual(args[-3:], ("--unix-socket", str(update.HEALTH), "http://localhost/healthz"))
                return json.dumps({"ready": True, "revision": self.version})
            with patch.object(update, "run", run):
                update.health(self.version)
                with self.assertRaises(RuntimeError):
                    update.health("v0.1.0")

    @patch.object(update.time, "sleep")
    def test_legacy_rollback(self, sleep):
        self.assertEqual(update.legacy_admin(), "127.0.0.1:18080")
        update.ENV.write_text("RAYDECK_ADMIN_LISTEN=127.0.0.1:28765\n")
        with patch.object(update, "run", side_effect=[b"123", b"X-Raydeck-Revision: old", b"123"]) as run:
            update.health(None)
            self.assertEqual(run.call_args_list[1].args[-1], "http://127.0.0.1:28765/")
        for bad in ("0.0.0.0:18080", "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:80/path"):
            update.ENV.write_text("RAYDECK_ADMIN_LISTEN=" + bad)
            with self.assertRaises(ValueError):
                update.legacy_admin()

    def test_arch_detection(self):
        with patch.object(update.platform, "machine", return_value="x86_64"):
            self.assertEqual(update.current_arch(), "linux-amd64")
        with patch.object(update.platform, "machine", return_value="aarch64"):
            self.assertEqual(update.current_arch(), "linux-arm64")

    def test_reject_and_semver_downgrade(self):
        payload = json.dumps(self.manifest).encode()
        with patch.object(update, "download", return_value=payload):
            self.assertEqual(update.install("v0.1.0"), "stale")
            # Even with an older timestamp on v0.3.0, downgrading to v0.2.0 must be rejected.
            update.INSTALLED.write_text(f"linux-arm64 v0.3.0 {self.digest} {self.stamp - 100}")
            with self.assertRaisesRegex(ValueError, "older"):
                update.latest()
            # Upgrading from v0.1.9 to v0.2.0 must be allowed even if timestamp skew occurs.
            update.INSTALLED.write_text(f"linux-arm64 v0.1.9 {self.digest} {self.stamp + 100}")
            ver, _, _, _ = update.latest()
            self.assertEqual(ver, "v0.2.0")
        for bad_ver in ("../bad", "v0.2.0-rc.1"):
            bad = dict(self.manifest, version=bad_ver)
            with patch.object(update, "download", return_value=json.dumps(bad).encode()):
                with self.assertRaisesRegex(ValueError, "invalid manifest"):
                    update.latest()

    def test_checksum_manifest_mismatch(self):
        payload = json.dumps(self.manifest).encode()
        bad_sums = f"{'0' * 64}  {self.filename}\n".encode()
        with patch.object(update, "download", side_effect=[payload, bad_sums]):
            with self.assertRaisesRegex(ValueError, "checksum manifest mismatch"):
                update.install(self.version)

    def test_transient_retry(self):
        missing = subprocess.CalledProcessError(22, "curl")
        payload = json.dumps(self.manifest).encode()
        with patch.object(
            update,
            "download",
            side_effect=[payload, self.sums, missing, self.blob],
        ), patch.object(update.time, "sleep") as sleep, patch.object(
            update, "replace", return_value="ready"
        ):
            self.assertEqual(update.install(self.version), "ready")
            sleep.assert_called_once_with(5)

    def test_checksum(self):
        payload = json.dumps(self.manifest).encode()
        with patch.object(
            update, "download", side_effect=[payload, self.sums, b"bad"]
        ):
            with self.assertRaisesRegex(ValueError, "checksum"):
                update.install(self.version)

    def test_rollback_separate_data_dir_and_retry(self):
        update.DATA.mkdir()
        db = update.DATA / "controller.db"
        sqlite3.connect(db).close()
        update.BIN.write_bytes(b"old")
        (update.APP / "SHA256SUMS").write_text("0  raydeck-controller\n")
        original = update.run
        payload = json.dumps(self.manifest).encode()

        def command(*args, **kwargs):
            if args[0] != "systemctl":
                return original(*args, **kwargs)

        def fail(rev):
            if rev:
                db.write_bytes(b"changed")
                raise RuntimeError("health")

        with patch.object(update, "run", command), patch.object(
            update,
            "download",
            side_effect=[payload, self.sums, self.blob] * 2,
        ), patch.object(update.traceback, "print_exc"):
            with patch.object(update, "health", fail):
                self.assertEqual(update.install(self.version), "rollback")
            # Failed data dir must be moved inside DATA.parent (same filesystem as DATA), not APP.
            data_backups = list(self.data_root.glob(".raydeck-backup-*"))
            self.assertEqual(len(data_backups), 1)
            self.assertTrue((data_backups[0] / "failed").exists())
            self.assertEqual(update.BIN.read_bytes(), b"old")
            self.assertEqual(db.read_bytes(), b"")
            self.assertFalse(update.INSTALLED.exists())
            with patch.object(update, "health"):
                self.assertEqual(update.install(self.version), "ready")
            self.assertEqual(update.BIN.read_bytes(), b"next")
            self.assertEqual(update.INSTALLED.read_text(), self.marker)
