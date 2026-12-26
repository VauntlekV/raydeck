#!/bin/sh
# RAYDECK_INSTALLER_VERSION=@TAG@
set -eu
umask 077
if [ "${0##*/}" = raydeck ] && [ "$#" = 0 ]; then set -- menu; fi
install_deps=yes
value=no
for arg do
  if [ "$value" = yes ]; then
    value=no
    continue
  fi
  case "$arg" in
    --version|--admin-port|--public-port|--public-origin|--agent-origin|--agent-port|--monitor-origin) value=yes ;;
    install|--non-interactive|--quiet|--lock-public-origin|--unlock-public-origin|--*=*) ;;
    *) install_deps=no ;;
  esac
done
if [ "$install_deps" = yes ] && { ! command -v python3 >/dev/null || ! command -v curl >/dev/null; }; then
  if [ "$(id -u)" = 0 ] && command -v apt-get >/dev/null; then
    apt-get update
    apt-get install -y python3 curl ca-certificates
  else
    echo '请先安装 python3、curl 和 ca-certificates' >&2
    exit 1
  fi
fi
exec python3 -I - "$@" <<'PY'
import argparse
from contextlib import contextmanager
import fcntl
import gzip
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import platform
import pwd
import re
import runpy
import secrets
import shutil
import subprocess
import sys
import tempfile
import unicodedata
from urllib.parse import urlsplit

REPO = "@REPO@"
TAG = "@TAG@"
if REPO.startswith("@"):
    REPO, TAG = "VauntlekV/raydeck", "latest"
APP = Path("/opt/raydeck")
DATA = Path("/var/lib/raydeck/local")
ENV = Path("/etc/raydeck/env")
SYSTEM = Path("/etc/systemd/system")
UNITS = ("raydeck.service", "raydeck-update.socket", "raydeck-update@.service")
BIN = APP / "raydeck-controller"
MARKER = APP / "installed"
SERVICES = UNITS[:2]
SHORTCUT = Path("/usr/local/bin/raydeck")
AGENT = "raydeck-agent.service"
XRAY = "raydeck-xray.service"


def ensure_shortcut():
    SHORTCUT.parent.mkdir(parents=True, exist_ok=True)
    try:
        SHORTCUT.symlink_to(APP / "install-controller.sh")
    except FileExistsError:
        pass


@contextmanager
def update_lock():
    with open("/run/raydeck-update.lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("安装或更新正在进行")
        yield


def run(*args):
    return subprocess.check_output(args)


def service_state(action, unit):
    return subprocess.call(["systemctl", action, "--quiet", unit], stderr=subprocess.DEVNULL) == 0


def atomic(path, content, mode):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        try:
            f.write(content)
            f.flush()
            os.fchmod(f.fileno(), mode)
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def download(version, minimum=""):
    arch = {"x86_64": "amd64", "aarch64": "arm64"}.get(platform.machine())
    if not arch:
        sys.exit("仅支持 amd64 / arm64")
    arch = "linux-" + arch
    def get(path, limit=1 << 20):
        return run("curl", "-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https",
                   "--retry", "2", "--max-time", "90", "--max-filesize", str(limit),
                   f"https://github.com/{REPO}/releases/{path}")
    if version == "latest":
        version = json.loads(get("latest/download/release.json"))["version"]
    check_version(version, minimum)
    prefix = f"download/{version}/"
    sums = {}
    for line in get(prefix + "SHA256SUMS").decode().splitlines():
        digest, name = line.split()
        if name in sums:
            sys.exit("重复的校验条目")
        sums[name] = digest
    binary = f"raydeck-controller-{arch}.gz"
    files = {}
    for name in ("release.json", "update.py", "install-controller.sh", *UNITS, binary):
        blob = get(prefix + name, 32 << 20 if name == binary else 1 << 20)
        if hashlib.sha256(blob).hexdigest() != sums.get(name):
            sys.exit("SHA-256 校验失败 " + name)
        files[name] = blob
    manifest = json.loads(files["release.json"])
    stamp = manifest["publishedAt"]
    asset = manifest["assets"][arch]
    if (manifest["version"] != version or type(stamp) is not int or stamp <= 0 or
            asset["file"] != binary or asset["sha256"] != sums[binary]):
        sys.exit("发布清单不匹配")
    marker = f"{arch} {version} {sums[binary]} {stamp}\n".encode()
    changes = {BIN: (gzip.decompress(files[binary]), 0o755), MARKER: (marker, 0o644),
               APP / "update.py": (files["update.py"], 0o644)}
    changes[APP / "install-controller.sh"] = (files["install-controller.sh"], 0o755)
    for name in UNITS:
        changes[SYSTEM / name] = files[name], 0o644
    return version, changes


def occupied_ports():
    ports = set()
    for name in ("tcp", "tcp6", "udp", "udp6"):
        path = Path("/proc/net") / name
        if path.exists():
            for line in path.read_text().splitlines()[1:]:
                ports.add(int(line.split()[1].split(":")[1], 16))
    return ports


def random_port(used):
    low, high = map(int, Path("/proc/sys/net/ipv4/ip_local_port_range").read_text().split())
    blocked = set(range(low, high + 1)) | used | occupied_ports()
    for part in Path("/proc/sys/net/ipv4/ip_local_reserved_ports").read_text().strip().split(","):
        if part:
            a, _, b = part.partition("-")
            blocked.update(range(int(a), int(b or a) + 1))
    pool = list(set(range(20000, 30000)) - blocked)
    if not pool:
        sys.exit("20000–29999 无可用端口")
    return secrets.choice(pool)


def origin(value, kind):
    if not value:
        return ""
    if "://" not in value:
        if kind == "monitor":
            sys.exit("探针地址需包含协议，例如 https://tz.example.com 或 http://127.0.0.1:端口")
        if kind == "agent":
            sys.exit("Agent 地址需以 https:// 开头，例如 https://agent.example.com 或 https://sub.example.com/agent")
        sys.exit("订阅地址需以 https:// 开头，例如 https://sub.example.com")
    if not re.fullmatch(r"https?://[A-Za-z0-9.\[\]:-]+(?:/agent|/)?", value):
        if kind == "agent":
            sys.exit("Agent 地址格式无效，请填写 https://域名 或 https://域名/agent（不要含空格或其他路径）")
        sys.exit("地址格式无效，仅填写协议与域名（例如 https://sub.example.com），不要带路径或空格")
    u = urlsplit(value)
    host = u.hostname or ""
    if (not host or u.netloc.endswith(":") or u.port == 0 or
            u.path not in (("", "/agent") if kind == "agent" else ("", "/"))):
        if kind == "agent":
            sys.exit("Agent 地址格式无效，请填写 https://域名 或 https://域名/agent")
        sys.exit("地址格式无效，请填写完整的源地址（例如 https://sub.example.com）")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
        if len(host) > 253 or re.fullmatch(r"[0-9.]+", host) or any(
                not re.fullmatch(r"[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label)
                for label in host.split(".")):
            sys.exit("域名格式无效，请检查拼写（例如 sub.example.com）")
    if u.scheme != "https" and not (kind == "monitor" and u.scheme == "http" and ip and ip.is_loopback):
        sys.exit("必须使用 HTTPS（https://），仅探针地址允许本机回环 HTTP")
    return value.rstrip("/")


def proxy(caddy, public, agent, upstream):
    sites = {}
    if public:
        sites[public] = ["/sub/*", "/mihomo/*", "/lookup/*"]
    if agent.endswith("/agent"):
        sites.setdefault(agent[:-6], []).append("/agent")
    if not sites:
        sys.exit("尚未配置订阅域名或 WebSocket Agent 地址，请先配置订阅域名或指定 --public-origin")
    for site, paths in sites.items():
        if caddy:
            print(f"""{site} {{
    log {{
        output discard
    }}
    @allowed path {' '.join(paths)}
    handle @allowed {{
        header Cache-Control "no-store"
        reverse_proxy {upstream} {{
            header_up -Cookie
            header_up -Authorization
            header_up X-Real-IP {{remote_host}}
        }}
    }}
    handle {{
        respond 404
    }}
}}""")
        else:
            u = urlsplit(site)
            print(f"""server {{
    listen {u.port or 443} ssl;
    server_name {u.hostname};
    # 在这里添加 ssl_certificate 和 ssl_certificate_key
    access_log off;
    error_log /dev/null;
    location / {{ return 404; }}""")
            for path in paths:
                match = "= /agent" if path == "/agent" else "^~ " + path[:-1]
                print(f"""    location {match} {{
        proxy_pass http://{upstream};
        proxy_http_version 1.1;
        proxy_cache off;
        add_header Cache-Control "no-store" always;
        proxy_set_header Cookie "";
        proxy_set_header Authorization "";
        proxy_set_header X-Real-IP $remote_addr;""")
                if path == "/agent":
                    print("""        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 130s;""")
                print("    }")
            print("}")


# Only the service user opens the database or reads a setup credential.
def local(script, *args):
    return run("runuser", "-u", "raydeck", "--", "python3", "-I", "-c",
               "import os,sqlite3,sys,time;os.chdir('/var/lib/raydeck/local')\n" + script, *args).decode().strip()


def database(check_ca=True):
    if not (DATA / "controller.db").exists():
        return None
    return json.loads(local("""
import json
db = sqlite3.connect('file:controller.db?mode=ro', uri=True)
tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
if sys.argv[1] == 'True' and 'agent_enrollment' in tables and db.execute('SELECT 1 FROM agent_enrollment LIMIT 1').fetchone():
    if not os.path.isfile('agent-ca') or not os.stat('agent-ca').st_size:
        sys.exit('已有 Agent 接入记录，必须先从备份恢复 local/agent-ca')
row = db.execute('SELECT public_origin FROM public_settings WHERE id=1').fetchone() if 'public_settings' in tables else None
print(json.dumps(row[0] if row else None))
""", str(check_ca)))


def setup(reveal=False):
    if not (DATA / "controller.db").is_file():
        return "unknown"
    try:
        return local("""
import stat
def inspect():
    with sqlite3.connect('file:controller.db?mode=ro', uri=True) as db:
        if db.execute('SELECT 1 FROM console_owner LIMIT 1').fetchone():
            return 'initialized'
    try:
        fd = os.open('setup.token', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600:
            return 'missing'
        if time.time() - info.st_mtime >= 86400:
            return 'expired'
        import re
        data = os.read(fd, 128)
        if len(data) == 128 or not re.fullmatch(b'[A-Z2-7]{26,64}', data.strip()):
            return 'missing'
        return data.strip().decode() if sys.argv[1] == 'show' else 'pending'
    except OSError:
        return 'missing'
try:
    print(inspect())
except sqlite3.Error:
    print('unknown')
""", "show" if reveal else "status")
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


def show_token():
    token = setup(True)
    if not re.fullmatch("[A-Z2-7]{26,64}", token):
        sys.exit({"initialized": "管理员已初始化", "expired": "首次令牌已过期",
                  "missing": "首次令牌缺失或无效"}.get(token, "无法确认管理员状态"))
    print(token)


def agent_mode(origin, legacy=False):
    if not origin:
        if legacy and (DATA / "pki/controller.crt").is_file():
            return "local"
        return "disabled"
    return "websocket" if origin.endswith("/agent") else "direct"


def listen_addresses(env, mode, ports):
    old_mode = env.get("RAYDECK_AGENT_MODE") or agent_mode(env.get("RAYDECK_AGENT_ORIGIN"), legacy=True)
    addresses = {}
    for name, port in ports.items():
        key = f"RAYDECK_{name}_LISTEN"
        host, sep, _ = env.get(key, "").rpartition(":")
        if env.get(key) and not sep:
            sys.exit(key + " 监听地址无效")
        if not sep or (name == "AGENT" and old_mode != mode):
            host = "" if name == "AGENT" and mode == "direct" else "127.0.0.1"
        if name != "AGENT" or mode in ("websocket", "local"):
            allowed = ("127.0.0.1",) if name == "ADMIN" else ("127.0.0.1", "[::1]")
            if host not in allowed:
                sys.exit(key + " 仅允许回环地址 " + " 或 ".join(allowed))
        addresses[key] = f"{host}:{port}"
    return addresses


def stop_installed():
    # A service waiting for automatic restart can report inactive.
    installed = [unit for unit in SERVICES if (SYSTEM / unit).exists()]
    if installed:
        run("systemctl", "stop", *installed)


def apply(changes, version, edit_origin):
    active = [u for u in SERVICES if service_state("is-active", u)]
    enabled = [u for u in SERVICES if service_state("is-enabled", u)]
    previous = {p: (p.read_bytes(), p.stat().st_mode & 0o777) if p.exists() else None for p in changes}
    with tempfile.TemporaryDirectory(dir=DATA.parent, prefix=".install-") as tmp:
        backup = Path(tmp) / "local"
        saved = False
        try:
            stop_installed()
            run("cp", "-a", DATA, backup)
            saved = True
            if edit_origin is not None:
                local("""
db = sqlite3.connect('file:controller.db?mode=rw', uri=True)
with db:
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='public_settings'").fetchone():
        db.execute('INSERT INTO public_settings(id,public_origin,updated_at) VALUES(1,?,?) '
                   'ON CONFLICT(id) DO UPDATE SET public_origin=excluded.public_origin,updated_at=excluded.updated_at',
                   (sys.argv[1], int(time.time()*1000)))
""", edit_origin)
            for path, (content, mode) in changes.items():
                atomic(path, content, mode)
            run("systemctl", "daemon-reload")
            run("systemctl", "enable", "--now", *reversed(SERVICES))
            runpy.run_path(str(APP / "update.py"))["health"](version)
            run("systemctl", "is-active", "--quiet", "raydeck-update.socket")
        except BaseException:
            print("启动或健康检查失败，正在恢复原配置与数据", file=sys.stderr)
            if saved:
                try:
                    stop_installed()
                    for unit in SERVICES:
                        if unit not in enabled and service_state("is-enabled", unit):
                            run("systemctl", "disable", unit)
                    DATA.rename(Path(tmp) / "failed")
                    backup.rename(DATA)
                    for path, old in previous.items():
                        if old is None:
                            path.unlink(missing_ok=True)
                        else:
                            atomic(path, *old)
                    run("systemctl", "daemon-reload")
                finally:
                    if backup.exists():
                        rescue = DATA.parent / (".recovery-" + secrets.token_hex(8))
                        backup.rename(rescue)
                        print("备份保留在", rescue, file=sys.stderr)
            if active:
                subprocess.call(["systemctl", "reset-failed", *active])
                run("systemctl", "start", *active)
            raise


def installed():
    return MARKER.is_file() and BIN.is_file()


def uninstall(purge):
    if SHORTCUT.is_symlink() and os.readlink(SHORTCUT) == str(APP / "install-controller.sh"):
        SHORTCUT.unlink()
    for unit in SERVICES:
        if (SYSTEM / unit).exists():
            run("systemctl", "disable", "--now", unit)
    for name in UNITS:
        (SYSTEM / name).unlink(missing_ok=True)
    for path in (BIN, MARKER, APP / "update.py", APP / "install-controller.sh", APP / "SHA256SUMS"):
        path.unlink(missing_ok=True)
    run("systemctl", "daemon-reload")
    if purge:
        for path in (DATA.parent, ENV.parent, APP):
            if path.exists():
                shutil.rmtree(path)
    print("已卸载并清理数据" if purge else "已卸载，保留数据和配置")


def reset_token():
    result = subprocess.run(["runuser", "-u", "raydeck", "--", BIN, "--reset-setup-token"],
                            cwd=DATA.parent, stdout=subprocess.DEVNULL)
    if result.returncode:
        sys.exit(result.returncode)
    show_token()


def environment():
    lines = ENV.read_text().splitlines() if ENV.exists() else []
    env = {}
    for line in lines:
        key, sep, value = line.partition("=")
        if sep and key.strip().startswith("RAYDECK_"):
            env[key.strip()] = value.strip().strip("\"'")
    return lines, env


def settings(env, readonly=False):
    try:
        current = database(check_ca=not readonly)
    except (OSError, subprocess.CalledProcessError):
        if not readonly:
            raise
        current = None
    locked = bool(env.get("RAYDECK_PUBLIC_ORIGIN"))
    public = env.get("RAYDECK_PUBLIC_ORIGIN") or (current if current is not None else env.get("RAYDECK_DEFAULT_PUBLIC_ORIGIN", ""))
    agent = env.get("RAYDECK_AGENT_ORIGIN", "")
    monitor = env.get("RAYDECK_MONITOR_ORIGIN", "")
    return locked, public, agent, monitor


def status():
    _, env = environment()
    locked, public, agent, monitor = settings(env, readonly=True)
    for name in ("ADMIN", "PUBLIC", "AGENT"):
        address = env.get(f"RAYDECK_{name}_LISTEN")
        if address and not re.fullmatch(r"[A-Za-z0-9.:%_\[\]-]*:[0-9]{1,5}", address):
            sys.exit(name + " 监听地址无效")
    mode = env.get("RAYDECK_AGENT_MODE") or agent_mode(agent, legacy=True)
    if mode not in ("disabled", "local", "direct", "websocket"):
        sys.exit("RAYDECK_AGENT_MODE 无效")
    agent_default = {"direct": ":18444", "local": "127.0.0.1:18443", "websocket": "127.0.0.1:18444"}
    return dict(
        version=MARKER.read_text().split()[1] if MARKER.exists() else "",
        active=service_state("is-active", SERVICES[0]),
        updateSocketActive=service_state("is-active", SERVICES[1]),
        adminListen=env.get("RAYDECK_ADMIN_LISTEN", "127.0.0.1:18080"),
        publicListen=env.get("RAYDECK_PUBLIC_LISTEN", "127.0.0.1:18081"),
        publicOrigin=origin(public, "public"), publicOriginLocked=locked,
        agentMode=mode, agentListen=env.get("RAYDECK_AGENT_LISTEN", agent_default.get(mode, "")),
        agentOrigin=origin(agent, "agent"), monitorOrigin=origin(monitor, "monitor"),
        setupState=setup())


def configure(command, *, version=None, admin_port=None, public_port=None, agent_port=None,
              public_origin=None, agent_origin=None, monitor_origin=None, lock_public_origin=False,
              unlock_public_origin=False, quiet=False, print_caddy=False, print_nginx=False, tty=None,
              minimum=""):
    preview = print_caddy or print_nginx
    lines, env = environment()
    locked, public, agent, monitor = settings(env)

    def option(value, label, default, kind=None):
        if value is not None:
            return value
        if tty:
            hint = "随机" if default == "random" else (strip_scheme(default) or "跳过")
            _, _, _, c_b, _, _, c_0 = _colors()
            print(f" {c_b}›{c_0} {label} [{hint}]: ", end="", flush=True)
            answer = tty.readline().strip()
            if answer:
                if answer == "-":
                    return ""
                return normalize_origin_input(answer, kind) if kind else answer
        return default

    previous_public = public
    public = origin(option(public_origin, "订阅域名（sub.example.com，- 清空）", public, "public"), "public")
    default_agent = agent or (f"{public}/agent" if public and agent_origin is None and tty else "")
    agent = origin(option(agent_origin, "Agent 地址（- 禁用）", default_agent, "agent"), "agent")
    monitor = origin(option(monitor_origin, "探针域名（tz.example.com，- 清空）", monitor, "monitor"), "monitor")
    mode = agent_mode(agent)
    if agent_origin is None and agent == env.get("RAYDECK_AGENT_ORIGIN", ""):
        mode = env.get("RAYDECK_AGENT_MODE") or agent_mode(agent, legacy=True)
    ports = {}
    specified = set()
    legacy = (DATA / "controller.db").exists()
    port_labels = {"ADMIN": "管理", "PUBLIC": "订阅", "AGENT": "Agent"}
    for name, supplied, default in (("ADMIN", admin_port, "18080" if legacy else "random"),
                                    ("PUBLIC", public_port, "18081" if legacy or preview else "random"),
                                    ("AGENT", agent_port, "18443" if mode == "local" else "18444")):
        old = env.get(f"RAYDECK_{name}_LISTEN", "").split(":")[-1] or default
        value = option(supplied, f"{port_labels[name]}端口", old) if name != "AGENT" or agent else supplied or old
        if value != "random" and (not re.fullmatch("[0-9]{1,5}", value) or not 1 <= int(value) <= 65535):
            sys.exit(f"{port_labels[name]}端口无效，请填写 1–65535 之间的数字")
        ports[name] = None if value == "random" else int(value)
        if ports[name] and (supplied is not None or value != old):
            specified.add(ports[name])
    used = [v for v in ports.values() if v is not None]
    if len(set(used)) != len(used):
        sys.exit("管理、订阅和 Agent 端口不能重复")
    for key, value in ports.items():
        if value is None:
            ports[key] = random_port(set(used))
            used.append(ports[key])
    new = listen_addresses(env, mode, ports)
    if preview:
        proxy(print_caddy, public, agent, new["RAYDECK_PUBLIC_LISTEN"])
        return
    if specified:
        own = {int(addr.rpartition(":")[2]) for name in ports
               if (addr := env.get(f"RAYDECK_{name}_LISTEN"))}
        conflict = (specified - own) & occupied_ports()
        if conflict:
            sys.exit(f"端口已被占用 {min(conflict)}")
    new.update(RAYDECK_AGENT_MODE=mode, RAYDECK_AGENT_ORIGIN=agent, RAYDECK_MONITOR_ORIGIN=monitor)
    edit_origin = None
    if lock_public_origin or unlock_public_origin or public_origin is not None or public != previous_public:
        if lock_public_origin or (locked and not unlock_public_origin):
            if not public:
                sys.exit("锁定的订阅地址不能为空，请先使用 --unlock-public-origin 解锁")
            new.update(RAYDECK_PUBLIC_ORIGIN=public, RAYDECK_DEFAULT_PUBLIC_ORIGIN="")
        else:
            new.update(RAYDECK_PUBLIC_ORIGIN="", RAYDECK_DEFAULT_PUBLIC_ORIGIN=public)
            if legacy:
                edit_origin = public
    keep = [line for line in lines if line.partition("=")[0].strip() not in new]
    content = "\n".join(keep + [f"{k}={v}" for k, v in new.items() if v]) + "\n"
    if command == "install":
        version, changes = download(version or TAG, minimum)
    else:
        version, changes = MARKER.read_text().split()[1], {}
    changes[ENV] = content.encode(), 0o600
    try:
        pwd.getpwnam("raydeck")
    except KeyError:
        run("useradd", "--system", "--user-group", "--no-create-home", "--home-dir", str(DATA.parent),
            "--shell", "/usr/sbin/nologin", "raydeck")
    for path, owner, group, perm in ((APP, "root", "root", "0755"), (ENV.parent, "root", "root", "0700"),
                                    (DATA.parent, "root", "raydeck", "0750"), (DATA, "raydeck", "raydeck", "0700")):
        if path.is_symlink():
            sys.exit("拒绝软链接目录 " + str(path))
        run("install", "-d", "-o", owner, "-g", group, "-m", perm, path)
    apply(changes, version, edit_origin)
    if command == "install":
        ensure_shortcut()
    if quiet:
        return
    print("Raydeck", version)
    print("订阅", new["RAYDECK_PUBLIC_LISTEN"])
    tunnel(new["RAYDECK_ADMIN_LISTEN"])
    if (DATA / "setup.token").is_file():
        print("首次令牌", DATA / "setup.token", "（24 小时有效）")
        if tty:
            token = setup(True)
            if re.fullmatch("[A-Z2-7]{26,64}", token):
                print(token)
    print("反代模板  sh install-controller.sh --print-caddy 或 --print-nginx")



def require_install():
    if not installed():
        sys.exit("请先使用 install 安装主控")


def check_version(version, minimum):
    def semver(value):
        if not isinstance(value, str) or not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", value):
            sys.exit("版本格式应为 vX.Y.Z")
        return tuple(map(int, value[1:].split(".")))

    target = semver(version)
    if minimum and target < semver(minimum):
        sys.exit("不支持降级主控")


ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")


def _colors():
    if sys.stdout.isatty() and not os.getenv("NO_COLOR"):
        return ("\x1b[31m", "\x1b[32m", "\x1b[33m", "\x1b[36m", "\x1b[1m", "\x1b[2m", "\x1b[0m")
    return ("", "", "", "", "", "", "")


def _str_width(text):
    plain = ANSI_RE.sub("", text)
    width = 0
    for ch in plain:
        width += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    return width


def _ui_width():
    cols = shutil.get_terminal_size((80, 24)).columns
    return min(max(cols - 2, 48), 64)


def ui_clear():
    if sys.stdout.isatty():
        print("\x1b[2J\x1b[H", end="", flush=True)


def ui_rule(width=None):
    _, _, _, _, _, c_d, c_0 = _colors()
    w = width or _ui_width()
    print(f" {c_d}{'─' * w}{c_0}")


def ui_title(heading, subtitle=""):
    _, _, _, c_b, c_w, c_d, c_0 = _colors()
    w = _ui_width()
    n = max(w - _str_width(heading) - 1, 3)
    print()
    print(f" {c_b}{c_w}{heading}{c_0} {c_d}{'─' * n}{c_0}")
    if subtitle:
        print(f" {c_d}{subtitle}{c_0}")


def ui_group(name):
    _, _, _, c_b, _, _, c_0 = _colors()
    print(f"\n {c_b}{name}{c_0}")


def ui_item(num, label, desc=""):
    _, _, _, _, _, c_d, c_0 = _colors()
    if desc:
        w = _str_width(label)
        pad = " " * (24 - w + 2 if w < 24 else 3)
        print(f"   {c_d}{num:>2}{c_0}  {label}{pad}{c_d}{desc}{c_0}")
    else:
        print(f"   {c_d}{num:>2}{c_0}  {label}")


def ui_info(msg):
    _, _, _, c_b, _, _, c_0 = _colors()
    print(f" {c_b}[*]{c_0} {msg}")


def ui_ok(msg):
    _, c_g, _, _, _, _, c_0 = _colors()
    print(f" {c_g}[✓]{c_0} {msg}")


def ui_warn(msg):
    _, _, c_y, _, _, _, c_0 = _colors()
    print(f" {c_y}[!]{c_0} {msg}")


def ui_err(msg):
    c_r, _, _, _, _, _, c_0 = _colors()
    print(f" {c_r}[✗]{c_0} {msg}", file=sys.stderr)


def ui_kv(label, value, width=12):
    _, _, _, _, _, c_d, c_0 = _colors()
    pad = " " * max(width - _str_width(label), 1)
    print(f"   {c_d}{label}{c_0}{pad} {value}")


def ui_state_badge(active, on="运行中", off="未运行"):
    c_r, c_g, _, _, _, _, c_0 = _colors()
    return f"{c_g}{on}{c_0}" if active else f"{c_r}{off}{c_0}"


def strip_scheme(url):
    return re.sub(r"^https?://", "", url or "")


def normalize_origin_input(raw, kind):
    value = raw.strip()
    if not value or value == "-":
        return value
    if "://" not in value and not any(ch.isspace() for ch in value):
        if kind == "monitor" and re.match(r"^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/?$", value, re.I):
            return "http://" + value
        return "https://" + value
    return value


SETUP = {"initialized": "已完成", "pending": "待绑定（24 小时内有效）", "expired": "令牌已过期",
         "missing": "令牌缺失", "unknown": "状态未知"}
AGENT_MODES = {"disabled": "未启用", "local": "本机 (local)", "direct": "直连 (direct)", "websocket": "反代 WebSocket"}


def tunnel(address, styled=False):
    if not re.fullmatch(r"127\.0\.0\.1:[0-9]{1,5}", address):
        return
    fields = os.getenv("SSH_CONNECTION", "").split()
    host, port = fields[2:] if len(fields) == 4 else ("", "")
    target = "VPS"
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_global and not ip.is_multicast and "%" not in host:
            target = str(ip)
    except ValueError:
        pass
    if not re.fullmatch("[0-9]{1,5}", port) or not 1 <= int(port) <= 65535:
        try:
            config = subprocess.check_output(["sshd", "-T"], stderr=subprocess.DEVNULL, text=True)
            port = next((p for p in re.findall(r"(?m)^port ([0-9]{1,5})$", config) if 1 <= int(p) <= 65535), "22")
        except (OSError, subprocess.CalledProcessError):
            port = "22"
    cmd = f"ssh -N -L {address}:{address} -p {port} root@{target}"
    url = "http://" + address
    if styled:
        _, _, _, _, c_w, _, c_0 = _colors()
        ui_kv("SSH 隧道", f"{c_w}{cmd}{c_0}")
        ui_kv("管理地址", f"{c_w}{url}{c_0}")
    else:
        print(f"SSH 隧道  {cmd}")
        print(f"管理地址 {url}")


def has_proxy_target(s):
    return bool(s["publicOrigin"] or s["agentOrigin"].endswith("/agent"))


def prompt_proxy(ask, pause, s=None, heading="反代配置"):
    s = s or status()
    if not has_proxy_target(s):
        return False
    print()
    ui_title(heading, f"上游监听 {s['publicListen']}")
    print()
    ui_item("1", "生成 Caddy 配置")
    ui_item("2", "生成 Nginx 配置")
    action = ask("生成反代配置（1 Caddy / 2 Nginx，回车跳过）").strip()
    if action not in ("1", "2"):
        return False
    ui_clear()
    ui_title("Caddy 反代配置" if action == "1" else "Nginx 反代配置", "复制到反代服务器并重载即可生效")
    print()
    try:
        proxy(action == "1", s["publicOrigin"], s["agentOrigin"], s["publicListen"])
    except SystemExit as exc:
        ui_err(str(exc))
    pause()
    return True


def access_info(s=None, show_setup_token=True):
    s = s or status()
    _, c_g, c_y, _, c_w, c_d, c_0 = _colors()
    ui_title("Raydeck 接入信息")
    print()
    ui_kv("当前版本", f"{c_w}{s['version'] or '未知'}{c_0}")
    ui_kv("主控服务", ui_state_badge(s["active"]))
    ui_kv("更新 socket", ui_state_badge(s["updateSocketActive"]))
    ui_kv("管理监听", s["adminListen"])
    ui_kv("订阅监听", s["publicListen"])
    if s["publicOrigin"]:
        suffix = f"  {c_y}（已锁定）{c_0}" if s["publicOriginLocked"] else ""
        ui_kv("订阅地址", f"{s['publicOrigin']}{suffix}")
    else:
        ui_kv("订阅地址", f"{c_d}未设置{c_0}")
    mode_label = AGENT_MODES.get(s["agentMode"], s["agentMode"])
    agent_text = f"{mode_label}  {s['agentOrigin']}" if s["agentOrigin"] else mode_label
    ui_kv("Agent 接入", agent_text)
    if s["agentMode"] != "disabled":
        ui_kv("Agent 监听", s["agentListen"])
    ui_kv("探针地址", s["monitorOrigin"] or f"{c_d}未设置{c_0}")
    setup_label = SETUP[s["setupState"]]
    if s["setupState"] == "initialized":
        setup_text = f"{c_g}{setup_label}{c_0}"
    elif s["setupState"] in ("pending", "expired", "missing"):
        setup_text = f"{c_y}{setup_label}{c_0}"
    else:
        setup_text = f"{c_d}{setup_label}{c_0}"
    ui_kv("首次绑定", setup_text)
    if show_setup_token and s["setupState"] == "pending":
        token = setup(True)
        if re.fullmatch("[A-Z2-7]{26,64}", token):
            ui_kv("绑定令牌", f"{c_w}{token}{c_0}")
    ui_group("管理台访问（通过本地 SSH 隧道）")
    tunnel(s["adminListen"], styled=True)
    return s


def access_menu(ask, confirm, pause):
    while True:
        ui_clear()
        s = access_info()
        state = s["setupState"]
        if state == "pending":
            action = ask("按回车返回主页，输入 r 重新签发绑定令牌").strip().lower()
            if action == "r":
                if confirm("重新签发并作废旧令牌", default=False):
                    try:
                        with update_lock():
                            print()
                            reset_token()
                            ui_ok("已重新签发首次绑定令牌（24 小时内有效）")
                        pause()
                    except SystemExit as exc:
                        ui_err(str(exc))
                        pause()
                continue
            return
        if state in ("expired", "missing"):
            if confirm("首次绑定令牌不可用，立即重新签发", default=True):
                try:
                    with update_lock():
                        print()
                        reset_token()
                        ui_ok("已重新签发首次绑定令牌（24 小时内有效）")
                    pause()
                except SystemExit as exc:
                    ui_err(str(exc))
                    pause()
                continue
            return
        pause()
        return


def logs(unit):
    ui_title(f"{unit} 最近 50 条日志", "已自动隐藏订阅路径、令牌与授权头等敏感行")
    print()
    for line in run("journalctl", "-u", unit, "-n", "50", "--no-pager").decode(errors="replace").splitlines():
        hidden = re.search(r"/sub/|/mihomo/|/lookup/|token|authorization|invite", line, re.I)
        print("  [敏感日志已隐藏]" if hidden else "  " + line)


def change(**options):
    with update_lock():
        require_install()
        configure("configure", quiet=True, **options)
    return status()


def install_menu(ask, confirm, pause, present, retained):
    ui_clear()
    current = MARKER.read_text().split()[1] if present else ""
    ui_title("升级 / 重装主控" if present else "安装 Raydeck 主控",
             "保留现有账号、配置、数据库与 Agent CA" if (present or retained) else "管理与订阅端口自动随机分配，安装后可随时修改")
    print()
    if present:
        ui_info(f"当前版本：{current}（直接回车升级到 latest，填 {current} 可重装当前版本）")
    elif retained:
        ui_info("检测到历史保留数据，本次安装将自动沿用原账号、配置与数据库")
    version = ask("目标版本 [latest]").strip() or "latest"
    options = {}
    if not (present or retained):
        options["admin_port"] = "random"
        options["public_port"] = "random"
        raw_pub = ask("订阅域名（sub.example.com，回车跳过）")
        options["public_origin"] = normalize_origin_input(raw_pub, "public")
        if options["public_origin"]:
            pub_host = strip_scheme(options["public_origin"])
            raw_agent = ask(f"Agent 地址 [{pub_host}/agent]（回车默认，- 禁用）").strip()
            if raw_agent == "-":
                options["agent_origin"] = ""
            elif raw_agent == "":
                options["agent_origin"] = f"{options['public_origin']}/agent"
            else:
                options["agent_origin"] = normalize_origin_input(raw_agent, "agent")
        else:
            raw_agent = ask("Agent 域名（node.example.com，回车跳过）").strip()
            options["agent_origin"] = "" if raw_agent in ("", "-") else normalize_origin_input(raw_agent, "agent")
        if options["agent_origin"] and not options["agent_origin"].endswith("/agent"):
            options["agent_port"] = ask("Agent 直连端口 [18444]").strip() or "18444"
        raw_mon = ask("探针域名（tz.example.com，回车跳过）").strip()
        options["monitor_origin"] = "" if raw_mon in ("", "-") else normalize_origin_input(raw_mon, "monitor")
    if not confirm(f"确认安装 Raydeck {version}", default=True):
        ui_info("已取消安装")
        pause()
        return
    with update_lock():
        configure("install", version=version, minimum=current, quiet=True, **options)
    ui_clear()
    s = status()
    ui_ok(f"Raydeck {s['version'] or version} 安装完成")
    access_info(s)
    if not prompt_proxy(ask, pause, s, heading="反代配置引导"):
        pause()


def ports_menu(ask, confirm, pause):
    while True:
        ui_clear()
        s = status()
        ui_title("修改监听端口", "管理与订阅端口仅限本机回环；改完后会自动重载服务")
        print()
        ui_item("1", "修改管理端口", f"当前 {s['adminListen']}")
        ui_item("2", "修改订阅端口", f"当前 {s['publicListen']}")
        if s["agentMode"] != "disabled":
            ui_item("3", "修改 Agent 端口", f"当前 {s['agentListen']}")
        ui_item("4", "随机更换管理与订阅端口", "避开已占用端口自动分配")
        print()
        ui_rule()
        ui_item("0", "返回 Raydeck 主页")
        choice = ask("选择（0 或回车返回主页）").strip()
        if choice in ("", "0"):
            return
        try:
            if choice == "4":
                if not confirm("确认随机更换管理端口和订阅端口", default=False):
                    continue
                s = change(admin_port="random", public_port="random")
                print()
                ui_ok("已随机更换管理与订阅端口")
                tunnel(s["adminListen"], styled=True)
                ui_warn(f"反代上游端口已变为 {s['publicListen']}")
                if not prompt_proxy(ask, pause, s, heading="更新反代配置"):
                    pause()
            elif choice in ("1", "2", "3"):
                if choice == "3":
                    if s["agentMode"] == "disabled":
                        continue
                    if s["agentMode"] == "direct":
                        ui_warn("当前为直连模式，修改端口后已接入节点可能断连，请同步节点地址和防火墙")
                label = {"1": "管理", "2": "订阅", "3": "Agent"}[choice]
                port = ask(f"新的{label}端口（1–65535，回车取消）").strip()
                if not port:
                    continue
                key = {"1": "admin_port", "2": "public_port", "3": "agent_port"}[choice]
                s = change(**{key: port})
                print()
                ui_ok(f"{label}端口已更新")
                if choice == "1":
                    tunnel(s["adminListen"], styled=True)
                    pause()
                elif choice == "2":
                    ui_warn(f"反代上游端口已变为 {s['publicListen']}")
                    if not prompt_proxy(ask, pause, s, heading="更新反代配置"):
                        pause()
                elif choice == "3":
                    ui_info(f"当前 Agent 监听：{s['agentListen']}")
                    pause()
        except SystemExit as exc:
            ui_err(str(exc))
            pause()
        except (OSError, ValueError, KeyError, IndexError, RuntimeError, subprocess.CalledProcessError):
            ui_err("修改端口失败，请检查配置和服务状态")
            pause()


def origins_menu(ask, confirm, pause):
    while True:
        ui_clear()
        s = status()
        locked = s["publicOriginLocked"]
        ui_title("域名与反代配置", f"订阅上游监听 {s['publicListen']}")
        print()
        pub_desc = s["publicOrigin"] + ("（已锁定）" if locked else "") if s["publicOrigin"] else "未设置"
        agent_desc = (f"{AGENT_MODES.get(s['agentMode'], s['agentMode'])} · {s['agentOrigin']}"
                      if s["agentOrigin"] else AGENT_MODES.get(s["agentMode"], s["agentMode"]))
        mon_desc = s["monitorOrigin"] or "未设置"
        ui_item("1", "订阅域名", pub_desc)
        ui_item("2", "Agent 接入", agent_desc)
        ui_item("3", "探针域名", mon_desc)
        ui_item("4", "生成 Caddy 反代配置", "复制到 Caddyfile 即可生效")
        ui_item("5", "生成 Nginx 反代配置", "复制到站点配置并补证书")
        if locked:
            ui_item("6", "解锁订阅域名", "允许在管理面板自由修改")
        print()
        ui_rule()
        ui_item("0", "返回 Raydeck 主页")
        choice = ask("选择（0 或回车返回主页）").strip()
        if choice in ("", "0"):
            return
        try:
            if choice == "1":
                raw = ask("订阅域名（sub.example.com，回车不改，- 清空）")
                value = normalize_origin_input(raw, "public")
                if not value:
                    continue
                opts = {"public_origin": "" if value == "-" else value}
                if locked and value == "-":
                    if not confirm("订阅域名当前已锁定，解锁并清空", default=True):
                        continue
                    opts["unlock_public_origin"] = True
                if opts["public_origin"]:
                    opts["public_origin"] = origin(opts["public_origin"], "public")
                    new_agent = f"{opts['public_origin']}/agent"
                    old_default = f"{s['publicOrigin']}/agent" if s["publicOrigin"] else ""
                    if s["agentOrigin"] in ("", old_default) and s["agentOrigin"] != new_agent:
                        if confirm(f"同时将 Agent 设为 {strip_scheme(new_agent)}", default=True):
                            opts["agent_origin"] = new_agent
                s = change(**opts)
                ui_ok("订阅域名已更新")
                if not prompt_proxy(ask, pause, s, heading="反代配置引导"):
                    pause()
            elif choice == "2":
                pub = s["publicOrigin"]
                if pub and s["agentOrigin"] != f"{pub}/agent":
                    default_host = f"{strip_scheme(pub)}/agent"
                    raw = ask(f"Agent 地址 [{default_host}]（回车默认，直连填域名，- 禁用）").strip()
                    if raw == "":
                        value = f"{pub}/agent"
                    elif raw == "-":
                        value = ""
                    else:
                        value = normalize_origin_input(raw, "agent")
                else:
                    raw = ask("Agent 地址（直连填域名，反代填 域名/agent，- 禁用，回车不改）").strip()
                    if not raw:
                        continue
                    value = "" if raw == "-" else normalize_origin_input(raw, "agent")
                s = change(agent_origin=value)
                ui_ok("Agent 接入已更新")
                if not prompt_proxy(ask, pause, s, heading="反代配置引导"):
                    pause()
            elif choice == "3":
                raw = ask("探针域名（tz.example.com，回车不改，- 清空）")
                value = normalize_origin_input(raw, "monitor")
                if not value:
                    continue
                change(monitor_origin="" if value == "-" else value)
                ui_ok("探针域名已更新")
                pause()
            elif choice in ("4", "5"):
                ui_clear()
                ui_title("Caddy 反代配置" if choice == "4" else "Nginx 反代配置", "复制到反代服务器并重载即可生效")
                print()
                proxy(choice == "4", s["publicOrigin"], s["agentOrigin"], s["publicListen"])
                pause()
            elif choice == "6" and locked:
                change(unlock_public_origin=True)
                ui_ok("已解锁订阅域名")
                pause()
        except SystemExit as exc:
            ui_err(str(exc))
            pause()
        except (OSError, ValueError, KeyError, IndexError, RuntimeError, subprocess.CalledProcessError):
            ui_err("更新配置失败，请检查输入和服务状态")
            pause()


def service_menu(ask, pause):
    while True:
        ui_clear()
        ui_title("主控服务管理")
        print()
        ui_kv("主控服务", f"{SERVICES[0]}  {ui_state_badge(service_state('is-active', SERVICES[0]))}")
        ui_kv("更新器", f"{SERVICES[1]}  {ui_state_badge(service_state('is-active', SERVICES[1]))}")
        print()
        ui_item("1", "启动主控")
        ui_item("2", "停止主控")
        ui_item("3", "重启主控")
        ui_item("4", "查看最近 50 条日志", "自动隐藏敏感路径与令牌")
        print()
        ui_rule()
        ui_item("0", "返回 Raydeck 主页")
        action = ask("选择（0 或回车返回主页）").strip()
        if action in ("", "0"):
            return
        try:
            if action == "4":
                ui_clear()
                logs(SERVICES[0])
                pause()
            elif action in ("1", "2", "3"):
                verb, label = {"1": ("start", "已启动"), "2": ("stop", "已停止"), "3": ("restart", "已重启")}[action]
                with update_lock():
                    run("systemctl", verb, SERVICES[0])
                ui_ok(f"主控服务{label}")
                pause()
        except SystemExit as exc:
            ui_err(str(exc))
            pause()
        except (OSError, ValueError, KeyError, IndexError, RuntimeError, subprocess.CalledProcessError):
            ui_err("操作主控服务失败，请检查 systemd 状态")
            pause()


def agent_menu(ask, pause):
    while True:
        ui_clear()
        units = [u for u in (AGENT, XRAY) if subprocess.call(
            ["systemctl", "cat", u], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0]
        ui_title("本机 Agent 管理")
        print()
        if AGENT not in units:
            ui_info("本机尚未安装 Raydeck Agent")
            ui_info("请在管理台生成一次性安装命令，在目标机执行")
            pause()
            return
        for unit in units:
            ui_kv(unit, ui_state_badge(service_state("is-active", unit)), width=22)
        print()
        ui_item("1", "查看 / 刷新服务状态")
        ui_item("2", "重启 Agent")
        ui_item("3", "查看 Agent 日志", "最近 50 条（已脱敏）")
        if XRAY in units:
            ui_item("4", "查看 Xray 日志", "最近 50 条（已脱敏）")
        print()
        ui_rule()
        ui_item("0", "返回 Raydeck 主页")
        choice = ask("选择（0 或回车返回主页）").strip()
        if choice in ("", "0"):
            return
        try:
            if choice == "1":
                print()
                for unit in units:
                    print(f"  {unit} {'运行中' if service_state('is-active', unit) else '未运行'}")
                pause()
            elif choice == "2":
                run("systemctl", "restart", AGENT)
                ui_ok("Agent 已重启")
                pause()
            elif choice == "3":
                ui_clear()
                logs(AGENT)
                pause()
            elif choice == "4" and XRAY in units:
                ui_clear()
                logs(XRAY)
                pause()
        except SystemExit as exc:
            ui_err(str(exc))
            pause()
        except (OSError, ValueError, KeyError, IndexError, RuntimeError, subprocess.CalledProcessError):
            ui_err("操作本机 Agent 失败，请检查 systemd 状态")
            pause()


def uninstall_menu(ask, confirm, pause, present):
    while True:
        ui_clear()
        ui_title("卸载 Raydeck 主控" if present else "清理保留数据")
        print()
        if present:
            ui_item("1", "卸载主控程序", "保留配置、数据库与 Agent CA")
        ui_item("2", "彻底删除配置与数据", "删除 /etc/raydeck、/var/lib/raydeck 与 /opt/raydeck")
        print()
        ui_rule()
        ui_item("0", "返回 Raydeck 主页")
        action = ask("选择（0 或回车返回主页）").strip()
        if action in ("", "0"):
            return False
        try:
            if present and action == "1":
                if confirm("确认卸载主控程序（保留配置和数据）", default=False):
                    with update_lock():
                        uninstall(False)
                    pause()
                    return True
            elif action == "2":
                print()
                ui_warn("此操作不可逆：所有配置、数据库与 Agent CA 将被永久删除！")
                if ask("输入 YES 确认彻底删除（回车取消）") == "YES":
                    with update_lock():
                        uninstall(True)
                    pause()
                    return True
                ui_info("已取消清理")
                pause()
        except SystemExit as exc:
            ui_err(str(exc))
            pause()
        except (OSError, ValueError, KeyError, IndexError, RuntimeError, subprocess.CalledProcessError):
            ui_err("卸载失败，请检查服务和目录状态")
            pause()


def _menu_summary(present, retained):
    _, _, c_y, _, c_w, c_d, c_0 = _colors()
    if not present:
        if retained:
            ui_warn("主控未安装（检测到历史数据，选 1 重装将自动沿用）")
        else:
            ui_info("主控未安装，请先选 1 完成部署")
        return None
    try:
        s = status()
    except (SystemExit, OSError, ValueError, KeyError, RuntimeError, subprocess.CalledProcessError):
        ui_warn("主控已安装，但读取详细状态失败（可进菜单 4 查看服务日志）")
        return None
    ver = s["version"] or "版本未知"
    upd = "" if s["updateSocketActive"] else f"  ·  {c_y}更新 socket 未运行{c_0}"
    ui_info(f"版本 {c_w}{ver}{c_0}  ·  主控 {ui_state_badge(s['active'])}{upd}")
    ui_info(f"监听  管理 {s['adminListen']}  ·  订阅 {s['publicListen']}")
    if s["publicOrigin"]:
        sub_text = s["publicOrigin"] + (f"{c_y}（已锁定）{c_0}" if s["publicOriginLocked"] else "")
    else:
        sub_text = f"{c_d}未设置{c_0}"
    agent_text = AGENT_MODES.get(s["agentMode"], s["agentMode"])
    ui_info(f"订阅  {sub_text}  ·  Agent {agent_text}")
    if s["setupState"] == "pending":
        ui_warn("管理员尚未完成首次绑定，选 1 查看接入信息与令牌")
    elif s["setupState"] in ("expired", "missing"):
        ui_warn("首次绑定令牌已过期或缺失，选 1 重新签发")
    return s


def menu():
    if not sys.stdout.isatty():
        sys.exit("菜单需要交互终端")
    try:
        tty = open("/dev/tty")
    except OSError:
        sys.exit("菜单需要交互终端")

    def ask(prompt):
        _, _, _, c_b, _, _, c_0 = _colors()
        print(f"\n {c_b}›{c_0} {prompt}: ", end="", flush=True)
        line = tty.readline()
        if not line:
            raise EOFError
        return line.rstrip("\n")

    def confirm(prompt, default=False):
        hint = "[Y/n]" if default else "[y/N]"
        ans = ask(f"{prompt}？{hint}").strip().lower()
        if not ans:
            return default
        return ans in ("y", "yes")

    def pause():
        _, _, _, _, _, c_d, c_0 = _colors()
        print(f"\n {c_d}按回车继续…{c_0}", end="", flush=True)
        tty.readline()

    with tty:
        while True:
            ui_clear()
            present = installed()
            retained = DATA.is_dir() or ENV.is_file()
            ui_title("Raydeck 主控管理")
            summary = _menu_summary(present, retained)
            if present:
                pending_bind = summary and summary["setupState"] in ("pending", "expired", "missing")
                access_desc = "SSH 隧道、配置与首次绑定令牌" if pending_bind else "SSH 隧道与当前配置"
                ui_group("常用操作")
                ui_item("1", "接入信息与令牌" if pending_bind else "查看接入信息", access_desc)
                ui_item("2", "域名与反代配置", "订阅域名、Agent、探针与 Caddy/Nginx")
                ui_item("3", "修改监听端口", "管理 / 订阅 / Agent 端口")
                ui_group("运维管理")
                ui_item("4", "主控服务管理", "启动、停止、重启与日志")
                ui_item("5", "本机 Agent", "状态、重启与日志")
                ui_item("6", "升级 / 重装主控", "默认升级到最新版，保留数据")
                ui_item("7", "卸载主控", "保留数据或彻底清理")
            else:
                print()
                ui_item("1", "安装主控", "保留历史配置与数据" if retained else "下载最新版并引导配置")
                ui_item("2", "本机 Agent", "管理本机 Agent 服务")
                if retained:
                    ui_item("3", "清理保留数据", "删除历史配置与数据库")
            print()
            ui_rule()
            ui_item("0", "退出菜单", "直接回车也可退出")
            try:
                choice = ask("请选择（0 或回车退出）").strip()
                if choice in ("", "0", "q", "Q"):
                    return
                if not present:
                    if choice == "1":
                        install_menu(ask, confirm, pause, present, retained)
                    elif choice == "2":
                        agent_menu(ask, pause)
                    elif choice == "3" and retained:
                        if uninstall_menu(ask, confirm, pause, present):
                            return
                    continue
                if choice == "1":
                    access_menu(ask, confirm, pause)
                elif choice == "2":
                    origins_menu(ask, confirm, pause)
                elif choice == "3":
                    ports_menu(ask, confirm, pause)
                elif choice == "4":
                    service_menu(ask, pause)
                elif choice == "5":
                    agent_menu(ask, pause)
                elif choice == "6":
                    install_menu(ask, confirm, pause, present, retained)
                elif choice == "7":
                    if uninstall_menu(ask, confirm, pause, present):
                        return
            except (EOFError, KeyboardInterrupt):
                return
            except SystemExit as exc:
                ui_err(str(exc))
                pause()
            except (OSError, ValueError, KeyError, IndexError, RuntimeError, subprocess.CalledProcessError):
                ui_err("操作失败，请检查配置和服务状态")
                pause()


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("command", nargs="?", default="install", choices=(
        "menu", "install", "configure", "status", "uninstall", "show-setup-token", "reset-setup-token"))
    for name in ("version", "admin-port", "public-port", "public-origin", "agent-origin", "agent-port", "monitor-origin"):
        parser.add_argument("--" + name, default=os.getenv("RAYDECK_" + name.upper().replace("-", "_")))
    for name in ("non-interactive", "lock-public-origin"):
        parser.add_argument("--" + name, action="store_true", default=os.getenv("RAYDECK_" + name.upper().replace("-", "_")) == "1")
    for name in ("purge", "unlock-public-origin", "json", "quiet"):
        parser.add_argument("--" + name, action="store_true")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--print-caddy", action="store_true")
    group.add_argument("--print-nginx", action="store_true")
    args = parser.parse_args()
    preview = args.print_caddy or args.print_nginx
    if args.lock_public_origin and args.unlock_public_origin:
        sys.exit("--lock-public-origin 与 --unlock-public-origin 不能同时使用")
    if args.json and (args.command != "status" or preview):
        sys.exit("--json 仅用于 status")
    token_command = args.command in ("show-setup-token", "reset-setup-token")
    if token_command and (preview or not sys.stdout.isatty()):
        sys.exit("首次令牌仅允许在交互终端操作")
    if args.purge and args.command != "uninstall":
        sys.exit("--purge 仅用于卸载")
    if (not preview or args.command == "menu") and os.geteuid():
        sys.exit("请用 root 执行")
    if args.command == "menu":
        menu()
        return
    if args.command == "status" and not preview:
        if args.json:
            print(json.dumps(status()))
            return
        _, env = environment()
        for unit in SERVICES:
            print(unit, "运行中" if service_state("is-active", unit) else "未运行")
        if MARKER.exists():
            print("版本", MARKER.read_text().split()[1])
        for key in ("ADMIN_LISTEN", "PUBLIC_LISTEN", "AGENT_MODE", "AGENT_LISTEN"):
            if "RAYDECK_" + key in env:
                print(key, env["RAYDECK_" + key])
        return

    if args.command == "show-setup-token":
        require_install()
        show_token()
        return
    options = vars(args).copy()
    for key in ("purge", "json", "non_interactive"):
        del options[key]
    if preview:
        configure(**options)
        return
    with update_lock():
        if args.command == "uninstall":
            uninstall(args.purge)
            return
        if args.command != "install":
            require_install()
        if args.command == "reset-setup-token":
            reset_token()
            return
        if not args.non_interactive and sys.stdout.isatty():
            try:
                options["tty"] = open("/dev/tty")
            except OSError:
                pass
        configure(**options)


try:
    main()
except (OSError, ValueError, KeyError, IndexError, RuntimeError, subprocess.CalledProcessError) as exc:
    sys.exit(f"操作失败 {exc}")
PY
