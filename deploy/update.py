"""One request per systemd socket instance. Never accept a URL or file path."""
from contextlib import closing
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import traceback

REPO = os.environ.get("RAYDECK_GITHUB_REPO", "vauntlek/raydeck")
APP = Path("/opt/raydeck")
BIN = APP / "raydeck-controller"
DATA = Path("/var/lib/raydeck/local")
MAX_BINARY = 128 << 20
STATE = Path(os.environ.get("RUNTIME_DIRECTORY", "/run")) / "raydeck-update.json"
INSTALLED = APP / "installed"
HEALTH = Path("/run/raydeck/health.sock")
ENV = Path("/etc/raydeck/env")

REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
SEMVER_RE = re.compile(r"^v([0-9]+)\.([0-9]+)\.([0-9]+)$")
VERSION_RE = re.compile(r"^(?:v[0-9]+\.[0-9]+\.[0-9]+|[0-9a-f]{40})$")
SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
ASSET_RE = re.compile(r"^[A-Za-z0-9._-]+$")
ARCH_MAP = {
    "x86_64": "linux-amd64",
    "amd64": "linux-amd64",
    "aarch64": "linux-arm64",
    "arm64": "linux-arm64",
}


def parse_semver(version):
    match = SEMVER_RE.fullmatch(version)
    if not match:
        return None
    return tuple(int(part) for part in match.groups())


def current_arch():
    arch = ARCH_MAP.get(platform.machine().lower())
    if not arch:
        raise ValueError(f"unsupported architecture: {platform.machine()}")
    return arch


def repo_origin():
    if not REPO_RE.fullmatch(REPO):
        raise ValueError("invalid repository")
    return f"https://github.com/{REPO}/releases/"


def release_url(version):
    if not VERSION_RE.fullmatch(version):
        raise ValueError("invalid version")
    return repo_origin() + "tag/" + version


def fetch_release_notes(version):
    try:
        release_url(version)
        raw = run(
            "curl", "-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https",
            "--max-time", "4", "--max-filesize", "65536",
            "-H", "Accept: application/vnd.github+json", "-H", "User-Agent: raydeck-updater",
            f"https://api.github.com/repos/{REPO}/releases/tags/{version}",
            timeout=5,
        )
        if len(raw) > 65536:
            return ""
        body = json.loads(raw).get("body")
        if not isinstance(body, str):
            return ""
        body = body.replace("\r\n", "\n").replace("\r", "\n")
        body = re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", "", body).strip()
        return body[:2000] + "…" if len(body) > 2000 else body
    except Exception:
        return ""


def run(*args, timeout=30):
    return subprocess.check_output(args, timeout=timeout)


def download(path, limit, seconds):
    blob = run(
        "curl",
        "-q",
        "-fsSL",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--max-time",
        str(seconds),
        "--max-filesize",
        str(limit),
        repo_origin() + path,
        timeout=seconds + 1,
    )
    if len(blob) > limit:
        raise ValueError("download exceeds limit")
    return blob


def latest():
    arch = current_arch()
    manifest = json.loads(download("latest/download/release.json", 8192, 8))
    version = manifest.get("version", "")
    stamp = manifest.get("publishedAt")
    assets = manifest.get("assets")
    if (
        not isinstance(version, str)
        or not VERSION_RE.fullmatch(version)
        or not isinstance(stamp, int)
        or stamp <= 0
        or not isinstance(assets, dict)
        or arch not in assets
        or not isinstance(assets[arch], dict)
    ):
        raise ValueError("invalid manifest")
    filename = assets[arch].get("file", "")
    digest = assets[arch].get("sha256", "")
    if (
        not isinstance(filename, str)
        or not ASSET_RE.fullmatch(filename)
        or not isinstance(digest, str)
        or not SHA256_RE.fullmatch(digest)
    ):
        raise ValueError("invalid manifest asset")
    if INSTALLED.exists():
        previous = INSTALLED.read_text().split()
        if len(previous) >= 4:
            prev_version = previous[1]
            prev_stamp = int(previous[-1])
            cur_sem, prev_sem = parse_semver(version), parse_semver(prev_version)
            if cur_sem is not None and prev_sem is not None:
                if cur_sem < prev_sem:
                    raise ValueError("older release")
            elif stamp < prev_stamp or (stamp == prev_stamp and version != prev_version):
                raise ValueError("older release")
    marker = f"{arch} {version} {digest} {stamp}"
    return version, filename, digest, marker


def verify_checksums(version, filename, expected_digest):
    text = download(f"download/{version}/SHA256SUMS", 16384, 8).decode("utf-8")
    sums = {}
    for line in text.splitlines():
        digest, name = line.split()
        if name in sums:
            raise ValueError("duplicate checksum entry")
        sums[name] = digest
    if sums.get(filename) != expected_digest:
        raise ValueError("checksum manifest mismatch")
    return sums


def legacy_admin():
    addr = "127.0.0.1:18080"
    if ENV.exists():
        for line in ENV.read_text().splitlines():
            key, _, value = line.partition("=")
            if key.strip() == "RAYDECK_ADMIN_LISTEN":
                addr = value.strip()
    if not re.fullmatch(r"127\.0\.0\.1:[1-9][0-9]{0,4}", addr) or int(addr.split(":")[1]) > 65535:
        raise ValueError("invalid admin address")
    return addr


def health(rev):
    for _ in range(15):
        time.sleep(1)
        try:
            pid = run("systemctl", "show", "raydeck", "-p", "MainPID", "--value").strip()
            if not pid.isdigit() or int(pid) == 0:
                continue
            curl = ("curl", "-q", "--noproxy", "*", "-fsS", "--max-time", "2", "--max-filesize", "4096")
            if HEALTH.is_socket():
                body = json.loads(run(*curl, "--unix-socket", str(HEALTH), "http://localhost/healthz"))
                if not isinstance(body, dict) or body.get("ready") is not True or not body.get("revision"):
                    continue
                if rev and body["revision"] != rev:
                    continue
            elif rev is None:
                headers = run("nsenter", "-t", pid, "-n", *curl, "-I", f"http://{legacy_admin()}/")
                if not re.search(rb"(?im)^x-raydeck-revision: \S+", headers):
                    continue
            else:
                continue
            time.sleep(1)
            if run("systemctl", "show", "raydeck", "-p", "MainPID", "--value").strip() == pid:
                return
        except (subprocess.SubprocessError, json.JSONDecodeError):
            pass
    raise RuntimeError("controller health check failed")


def replace(candidates, rev):
    backup = Path(tempfile.mkdtemp(prefix="backup-", dir=APP))
    for path in candidates:
        if path.exists():
            shutil.copy2(path, backup / path.name)
    # Keep the data backup on the same filesystem for rollback.
    data_backup = Path(tempfile.mkdtemp(prefix=".raydeck-backup-", dir=DATA.parent))
    run("systemctl", "stop", "raydeck")
    try:
        run("cp", "-a", DATA, data_backup / "local")
        uri = (data_backup / "local/controller.db").as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=15)) as db:
            if db.execute("pragma integrity_check").fetchall() != [("ok",)]:
                raise RuntimeError("invalid database backup")
    except Exception:
        run("systemctl", "start", "raydeck")
        raise
    replaced = []
    try:
        for path, candidate in candidates.items():
            if path == INSTALLED:
                continue
            candidate.replace(path)
            replaced.append(path)
        run("systemctl", "start", "raydeck")
        health(rev)
        candidates[INSTALLED].replace(INSTALLED)
        return "ready"
    except Exception:
        traceback.print_exc()
        run("systemctl", "stop", "raydeck")
        for path in reversed(replaced):
            old = backup / path.name
            if old.exists():
                old.replace(path)
            else:
                path.unlink(missing_ok=True)
        if DATA.exists():
            DATA.rename(data_backup / "failed")
        run("cp", "-a", data_backup / "local", DATA)
        run("systemctl", "reset-failed", "raydeck")
        run("systemctl", "start", "raydeck")
        health(None)
        return "rollback"


def install(version):
    current, filename, digest, marker = latest()
    if current != version:
        return "stale"
    if INSTALLED.exists():
        parts = INSTALLED.read_text().split()
        if len(parts) >= 2 and parts[1] == version:
            return "ready"
    sums = verify_checksums(version, filename, digest)
    deadline = time.monotonic() + 60
    for attempt in range(4):
        try:
            blob = download(
                f"download/{version}/{filename}",
                32 << 20,
                min(45, max(1, int(deadline - time.monotonic()))),
            )
            break
        except subprocess.CalledProcessError as exc:
            if exc.returncode != 22 or attempt == 3 or time.monotonic() + 5 >= deadline:
                raise
            time.sleep(5)
    if hashlib.sha256(blob).hexdigest() != digest:
        raise ValueError("checksum mismatch")
    with tempfile.TemporaryDirectory(dir=APP) as tmp:
        candidates = {}

        def stage(path, content, mode):
            candidate = Path(tmp) / path.name
            candidate.write_bytes(content)
            candidate.chmod(mode)
            candidates[path] = candidate

        binary = Path(tmp) / BIN.name
        with gzip.GzipFile(fileobj=io.BytesIO(blob)) as src, binary.open("wb") as dst:
            remaining = MAX_BINARY
            while chunk := src.read(min(1 << 20, remaining + 1)):
                remaining -= len(chunk)
                if remaining < 0:
                    raise ValueError("主控程序解压后超过 128 MiB 限制")
                dst.write(chunk)
        binary.chmod(0o755)
        candidates[BIN] = binary
        for name, mode in (("install-controller.sh", 0o755), ("update.py", 0o644)):
            content = download(f"download/{version}/{name}", 1 << 20, 15)
            if hashlib.sha256(content).hexdigest() != sums.get(name):
                raise ValueError("checksum mismatch: " + name)
            if name == "install-controller.sh":
                headers = [line for line in content.splitlines()[:10] if line.startswith(b"# RAYDECK_INSTALLER_VERSION=")]
                if headers != [f"# RAYDECK_INSTALLER_VERSION={version}".encode()]:
                    raise ValueError("installer version mismatch")
            stage(APP / name, content, mode)
        stage(INSTALLED, marker.encode(), 0o644)
        return replace(candidates, version)


def save(status, rev):
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(dict(status=status, latest=rev)))
    tmp.replace(STATE)


def main():
    command = sys.stdin.readline(96).strip()
    if command == "check":
        try:
            rev, _, _, _ = latest()
            result = dict(status="ready", latest=rev, releaseUrl=release_url(rev))
            notes = fetch_release_notes(rev)
            if notes:
                result["releaseNotes"] = notes
            print(json.dumps(result))
        except Exception:
            traceback.print_exc()
            print('{"status":"unavailable"}')
        return
    lock = open("/run/raydeck-update.lock", "a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print('{"status":"running"}', flush=True)
        return
    if command == "status":
        state = json.loads(STATE.read_text()) if STATE.exists() else {}
        if state.get("status") in (None, "running"):
            state["status"] = "failed"
        print(json.dumps(state))
    elif command.startswith("install "):
        rev = command[len("install "):]
        if not VERSION_RE.fullmatch(rev):
            print('{"status":"failed"}', flush=True)
            return
        save("running", rev)
        print(STATE.read_text(), flush=True)
        try:
            save(install(rev), rev)
        except Exception:
            traceback.print_exc()
            save("failed", rev)


if __name__ == "__main__":
    main()
