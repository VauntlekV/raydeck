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
    if not re.fullmatch(r"https?://[A-Za-z0-9.\[\]:-]+(?:/agent|/)?", value):
        sys.exit("地址含非法字符")
    u = urlsplit(value)
    host = u.hostname or ""
    if (not host or u.netloc.endswith(":") or u.port == 0 or
            u.path not in (("", "/agent") if kind == "agent" else ("", "/"))):
        sys.exit("请填写有效源地址")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
        if len(host) > 253 or re.fullmatch(r"[0-9.]+", host) or any(
                not re.fullmatch(r"[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label)
                for label in host.split(".")):
            sys.exit("域名无效")
    if u.scheme != "https" and not (kind == "monitor" and u.scheme == "http" and ip and ip.is_loopback):
        sys.exit("要求 HTTPS，探针可使用回环 HTTP")
    return value.rstrip("/")


def proxy(caddy, public, agent, upstream):
    sites = {}
    if public:
        sites[public] = ["/sub/*", "/mihomo/*", "/lookup/*"]
    if agent.endswith("/agent"):
        sites.setdefault(agent[:-6], []).append("/agent")
    if not sites:
        sys.exit("请指定 --public-origin https://sub.example.com")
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

    def option(value, label, default):
        if value is not None:
            return value
        if tty:
            print(f"{label} [{default}] ", end="", flush=True)
            answer = tty.readline().strip()
            if answer:
                return "" if answer == "-" else answer
        return default

    previous_public = public
    public = origin(option(public_origin, "订阅 HTTPS 地址，- 清空", public), "public")
    agent = origin(option(agent_origin, "Agent HTTPS 地址，- 禁用", agent), "agent")
    monitor = origin(option(monitor_origin, "探针地址，- 清空", monitor), "monitor")
    mode = agent_mode(agent)
    if agent_origin is None and agent == env.get("RAYDECK_AGENT_ORIGIN", ""):
        mode = env.get("RAYDECK_AGENT_MODE") or agent_mode(agent, legacy=True)
    ports = {}
    specified = set()
    legacy = (DATA / "controller.db").exists()
    for name, supplied, default in (("ADMIN", admin_port, "18080" if legacy else "random"),
                                    ("PUBLIC", public_port, "18081" if legacy or preview else "random"),
                                    ("AGENT", agent_port, "18443" if mode == "local" else "18444")):
        old = env.get(f"RAYDECK_{name}_LISTEN", "").split(":")[-1] or default
        value = option(supplied, name + " 端口", old) if name != "AGENT" or agent else supplied or old
        if value != "random" and (not re.fullmatch("[0-9]{1,5}", value) or not 1 <= int(value) <= 65535):
            sys.exit("端口无效 " + name)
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


def tunnel(address):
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
    print(f"SSH 隧道  ssh -N -L {address}:{address} -p {port} root@{target}")
    print("管理地址 http://" + address)


SETUP = {"initialized": "已完成", "pending": "待绑定", "expired": "令牌已过期",
         "missing": "令牌缺失", "unknown": "状态未知"}


def access_info():
    s = status()
    print("版本", s["version"])
    print("主控", "运行中" if s["active"] else "未运行")
    print("更新 socket", "运行中" if s["updateSocketActive"] else "未运行")
    print("管理监听", s["adminListen"])
    print("订阅监听", s["publicListen"])
    print("订阅地址", s["publicOrigin"] or "未设置", "已锁定" if s["publicOriginLocked"] else "未锁定")
    print("Agent 接入", s["agentMode"], s["agentOrigin"])
    if s["agentMode"] != "disabled":
        print("Agent 监听", s["agentListen"])
    print("探针地址", s["monitorOrigin"] or "未设置")
    print("首次绑定", SETUP[s["setupState"]])
    if s["setupState"] == "pending":
        print("请从菜单 5 查看首次绑定令牌")
    tunnel(s["adminListen"])


def logs(unit):
    for line in run("journalctl", "-u", unit, "-n", "50", "--no-pager").decode(errors="replace").splitlines():
        hidden = re.search(r"/sub/|/mihomo/|/lookup/|token|authorization|invite", line, re.I)
        print("[敏感日志已隐藏]" if hidden else line)


def change(**options):
    with update_lock():
        require_install()
        configure("configure", quiet=True, **options)
    return status()


def install_menu(ask, confirm, present, retained):
    current = MARKER.read_text().split()[1] if present else ""
    default = current or "latest"
    version = ask(f"版本 [{default}]") or default
    options = {}
    if present or retained:
        print("保留账号、配置、数据库和 Agent CA")
    else:
        options["admin_port"] = ask("管理端口 [随机]") or "random"
        options["public_port"] = ask("订阅端口 [随机]") or "random"
        options["public_origin"] = ask("订阅 HTTPS 地址 [暂不设置]")
        options["agent_origin"] = ask("Agent HTTPS 地址 [暂不启用]")
        if options["agent_origin"]:
            options["agent_port"] = ask("Agent 端口 [18444]") or "18444"
        options["monitor_origin"] = ask("探针地址 [暂不设置]")
    if confirm(f"安装 Raydeck {version}"):
        with update_lock():
            configure("install", version=version, minimum=current, quiet=True, **options)
        access_info()


def ports_menu(ask, confirm):
    s = status()
    print("1 管理端口", s["adminListen"])
    print("2 订阅端口", s["publicListen"])
    if s["agentMode"] != "disabled":
        print("3 Agent 端口", s["agentListen"])
    print("4 随机更换管理和订阅端口")
    choice = ask("选择")
    if choice == "4" and confirm("随机更换两个端口"):
        s = change(admin_port="random", public_port="random")
    elif choice in ("1", "2", "3"):
        if choice == "3":
            if s["agentMode"] == "disabled":
                return
            if s["agentMode"] == "direct":
                print("直连节点可能断连，请同步节点地址和防火墙规则")
        port = ask("新端口 [回车不改]")
        if not port:
            return
        key = {"1": "admin_port", "2": "public_port", "3": "agent_port"}[choice]
        s = change(**{key: port})
    else:
        return
    if choice in ("1", "4"):
        tunnel(s["adminListen"])
    if choice in ("2", "4"):
        print("请更新反代上游", s["publicListen"])
    if choice == "3":
        print("Agent 监听", s["agentListen"])


def origins_menu(ask):
    s = status()
    locked = s["publicOriginLocked"]
    print("1 修改订阅地址", s["publicOrigin"] or "未设置")
    print("2 解锁订阅地址" if locked else "2 锁定订阅地址")
    print("3 修改 Agent 地址", s["agentOrigin"] or "未设置")
    print("4 修改探针地址", s["monitorOrigin"] or "未设置")
    choice = ask("选择")
    if choice == "2":
        change(lock_public_origin=not locked, unlock_public_origin=locked)
    elif choice in ("1", "3", "4"):
        if choice == "3":
            print("HTTPS 直连，末尾 /agent 使用 WebSocket，- 禁用")
        value = ask("新地址 [回车不改，- 清空]")
        if not value:
            return
        key = {"1": "public_origin", "3": "agent_origin", "4": "monitor_origin"}[choice]
        if choice == "1" and locked and value == "-":
            sys.exit("请先解锁订阅地址")
        change(**{key: "" if value == "-" else value})
    else:
        return
    print("已更新接入配置")


def agent_menu(ask):
    units = [u for u in (AGENT, XRAY) if subprocess.call(
        ["systemctl", "cat", u], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0]
    if AGENT not in units:
        print("请在管理台生成一次性安装命令，在目标机执行")
        return
    print("1 查看状态\n2 重启 Agent\n3 Agent 日志")
    if XRAY in units:
        print("4 Xray 日志")
    choice = ask("选择")
    if choice == "1":
        for unit in units:
            print(unit, "运行中" if service_state("is-active", unit) else "未运行")
    elif choice == "2":
        run("systemctl", "restart", AGENT)
        print("Agent 已重启")
    elif choice == "3":
        logs(AGENT)
    elif choice == "4" and XRAY in units:
        logs(XRAY)


def menu():
    if not sys.stdout.isatty():
        sys.exit("菜单需要交互终端")
    try:
        tty = open("/dev/tty")
    except OSError:
        sys.exit("菜单需要交互终端")

    def ask(prompt):
        print(prompt, end=" ", flush=True)
        line = tty.readline()
        if not line:
            raise EOFError
        return line.rstrip("\n")

    def confirm(prompt):
        return ask(prompt + "？[y/N]").lower() == "y"

    with tty:
        while True:
            present = installed()
            retained = DATA.is_dir() or ENV.is_file()
            print("\nRaydeck")
            print("1 重装主控" if present else "1 安装主控")
            if present:
                print("2 修改监听端口\n3 地址与接入配置\n4 查看接入信息\n5 首次绑定令牌\n6 反代配置\n7 主控服务")
            print("8 本机 Agent")
            if present or retained:
                print("9 卸载主控" if present else "9 清理保留数据")
            print("0 退出")
            try:
                choice = ask("选择")
                if choice == "0":
                    return
                if choice == "1":
                    install_menu(ask, confirm, present, retained)
                elif choice == "8":
                    agent_menu(ask)
                elif choice == "9" and (present or retained):
                    if present:
                        print("1 卸载并保留数据")
                    print("2 彻底清理主控配置和数据")
                    action = ask("选择")
                    if ((present and action == "1" and confirm("确认卸载主控")) or
                            (action == "2" and ask("输入 PURGE 确认删除") == "PURGE")):
                        with update_lock():
                            uninstall(action == "2")
                        return
                elif not present:
                    continue
                elif choice == "2":
                    ports_menu(ask, confirm)
                elif choice == "3":
                    origins_menu(ask)
                elif choice == "4":
                    access_info()
                elif choice == "5":
                    state = setup()
                    print("首次绑定", SETUP[state])
                    if state in ("initialized", "unknown"):
                        continue
                    if state == "pending":
                        print("1 查看令牌")
                    print("2 重新签发")
                    action = ask("选择")
                    if state == "pending" and action == "1":
                        show_token()
                    elif action == "2" and confirm("重新签发并作废旧令牌"):
                        with update_lock():
                            reset_token()
                elif choice == "6":
                    action = ask("1 Caddy\n2 Nginx\n选择")
                    if action in ("1", "2"):
                        s = status()
                        proxy(action == "1", s["publicOrigin"], s["agentOrigin"], s["publicListen"])
                elif choice == "7":
                    action = ask("1 启动\n2 停止\n3 重启\n4 最近日志\n选择")
                    if action == "4":
                        logs(SERVICES[0])
                    elif action in ("1", "2", "3"):
                        with update_lock():
                            run("systemctl", {"1": "start", "2": "stop", "3": "restart"}[action], SERVICES[0])
                        print("操作完成")
            except (EOFError, KeyboardInterrupt):
                return
            except SystemExit as exc:
                print(exc, file=sys.stderr)
            except (OSError, ValueError, KeyError, IndexError, RuntimeError, subprocess.CalledProcessError):
                print("操作失败，请检查配置和服务状态", file=sys.stderr)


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
