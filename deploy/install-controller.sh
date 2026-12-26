#!/bin/sh
# RAYDECK_INSTALLER_VERSION=@TAG@
set -eu
umask 077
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


def download(version):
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
    if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", version):
        sys.exit("版本格式应为 vX.Y.Z")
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

def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("command", nargs="?", default="install", choices=(
        "install", "configure", "status", "uninstall", "show-setup-token", "reset-setup-token"))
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
    if not preview and os.geteuid():
        sys.exit("请用 root 执行")
    if not preview and args.command not in ("status", "show-setup-token"):
        lock = open("/run/raydeck-update.lock", "a")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("安装或更新正在进行")
        if args.command == "uninstall":
            for unit in SERVICES:
                if (SYSTEM / unit).exists():
                    run("systemctl", "disable", "--now", unit)
            for name in UNITS:
                (SYSTEM / name).unlink(missing_ok=True)
            for path in (BIN, MARKER, APP / "update.py", APP / "install-controller.sh", APP / "SHA256SUMS"):
                path.unlink(missing_ok=True)
            run("systemctl", "daemon-reload")
            if args.purge:
                for path in (DATA.parent, ENV.parent, APP):
                    if path.exists():
                        shutil.rmtree(path)
            print("已卸载并清理数据" if args.purge else "已卸载，保留数据和配置")
            return
    if (token_command or args.command == "configure") and not (MARKER.is_file() and BIN.is_file()):
        sys.exit("请先使用 install 安装主控")
    if token_command:
        if args.command == "reset-setup-token":
            result = subprocess.run(["runuser", "-u", "raydeck", "--", BIN, "--reset-setup-token"],
                                    cwd=DATA.parent, stdout=subprocess.DEVNULL)
            if result.returncode:
                sys.exit(result.returncode)
        show_token()
        return
    lines = ENV.read_text().splitlines() if ENV.exists() else []
    env = {}
    for line in lines:
        key, sep, value = line.partition("=")
        if sep and key.strip().startswith("RAYDECK_"):
            env[key.strip()] = value.strip().strip("\"'")
    if args.command == "status" and not preview and not args.json:
        for unit in SERVICES:
            print(unit, "运行中" if service_state("is-active", unit) else "未运行")
        if MARKER.exists():
            print("版本", MARKER.read_text().split()[1])
        for key in ("ADMIN_LISTEN", "PUBLIC_LISTEN", "AGENT_MODE", "AGENT_LISTEN"):
            if "RAYDECK_" + key in env:
                print(key, env["RAYDECK_" + key])
        return

    try:
        current = database(check_ca=not args.json)
    except (OSError, subprocess.CalledProcessError):
        if not args.json:
            raise
        current = None
    locked = bool(env.get("RAYDECK_PUBLIC_ORIGIN"))
    public = env.get("RAYDECK_PUBLIC_ORIGIN") or (current if current is not None else env.get("RAYDECK_DEFAULT_PUBLIC_ORIGIN", ""))
    agent = env.get("RAYDECK_AGENT_ORIGIN", "")
    monitor = env.get("RAYDECK_MONITOR_ORIGIN", "")
    if args.json:
        for name in ("ADMIN", "PUBLIC", "AGENT"):
            address = env.get(f"RAYDECK_{name}_LISTEN")
            if address and not re.fullmatch(r"[A-Za-z0-9.:%_\[\]-]*:[0-9]{1,5}", address):
                sys.exit(name + " 监听地址无效")
        mode = env.get("RAYDECK_AGENT_MODE") or agent_mode(agent, legacy=True)
        if mode not in ("disabled", "local", "direct", "websocket"):
            sys.exit("RAYDECK_AGENT_MODE 无效")
        agent_default = {"direct": ":18444", "local": "127.0.0.1:18443", "websocket": "127.0.0.1:18444"}
        print(json.dumps(dict(
            version=MARKER.read_text().split()[1] if MARKER.exists() else "",
            active=service_state("is-active", SERVICES[0]),
            updateSocketActive=service_state("is-active", SERVICES[1]),
            adminListen=env.get("RAYDECK_ADMIN_LISTEN", "127.0.0.1:18080"),
            publicListen=env.get("RAYDECK_PUBLIC_LISTEN", "127.0.0.1:18081"),
            publicOrigin=origin(public, "public"), publicOriginLocked=locked,
            agentMode=mode, agentListen=env.get("RAYDECK_AGENT_LISTEN", agent_default.get(mode, "")),
            agentOrigin=origin(agent, "agent"), monitorOrigin=origin(monitor, "monitor"),
            setupState=setup())))
        return
    tty = None
    if not preview and not args.non_interactive and sys.stdout.isatty():
        try:
            tty = open("/dev/tty")
        except OSError:
            pass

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
    public = origin(option(args.public_origin, "订阅 HTTPS 地址，- 清空", public), "public")
    agent = origin(option(args.agent_origin, "Agent HTTPS 地址，- 禁用", agent), "agent")
    monitor = origin(option(args.monitor_origin, "探针地址，- 清空", monitor), "monitor")
    mode = agent_mode(agent)
    if args.agent_origin is None and agent == env.get("RAYDECK_AGENT_ORIGIN", ""):
        mode = env.get("RAYDECK_AGENT_MODE") or agent_mode(agent, legacy=True)
    ports = {}
    specified = set()
    legacy = (DATA / "controller.db").exists()
    for name, supplied, default in (("ADMIN", args.admin_port, "18080" if legacy else "random"),
                                    ("PUBLIC", args.public_port, "18081" if legacy or preview else "random"),
                                    ("AGENT", args.agent_port, "18443" if mode == "local" else "18444")):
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
        proxy(args.print_caddy, public, agent, new["RAYDECK_PUBLIC_LISTEN"])
        return
    if specified:
        own = {int(addr.rpartition(":")[2]) for name in ports
               if (addr := env.get(f"RAYDECK_{name}_LISTEN"))}
        conflict = (specified - own) & occupied_ports()
        if conflict:
            sys.exit(f"端口已被占用 {min(conflict)}")
    new.update(RAYDECK_AGENT_MODE=mode, RAYDECK_AGENT_ORIGIN=agent, RAYDECK_MONITOR_ORIGIN=monitor)
    edit_origin = None
    if args.lock_public_origin or args.unlock_public_origin or args.public_origin is not None or public != previous_public:
        if args.lock_public_origin or (locked and not args.unlock_public_origin):
            if not public:
                sys.exit("锁定的订阅地址不能为空，请先使用 --unlock-public-origin 解锁")
            new.update(RAYDECK_PUBLIC_ORIGIN=public, RAYDECK_DEFAULT_PUBLIC_ORIGIN="")
        else:
            new.update(RAYDECK_PUBLIC_ORIGIN="", RAYDECK_DEFAULT_PUBLIC_ORIGIN=public)
            if legacy:
                edit_origin = public
    keep = [line for line in lines if line.partition("=")[0].strip() not in new]
    content = "\n".join(keep + [f"{k}={v}" for k, v in new.items() if v]) + "\n"
    if args.command == "install":
        version, changes = download(args.version or TAG)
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
    if args.quiet:
        return
    print("Raydeck", version)
    print("管理 http://" + new["RAYDECK_ADMIN_LISTEN"])
    print("订阅", new["RAYDECK_PUBLIC_LISTEN"])
    print("SSH 隧道  ssh -N -L 127.0.0.1:%d:%s root@VPS" % (ports["ADMIN"], new["RAYDECK_ADMIN_LISTEN"]))
    if (DATA / "setup.token").is_file():
        print("首次令牌", DATA / "setup.token", "（24 小时有效）")
        if tty:
            token = setup(True)
            if re.fullmatch("[A-Z2-7]{26,64}", token):
                print(token)
    print("反代模板  sh install-controller.sh --print-caddy 或 --print-nginx")


try:
    main()
except (OSError, ValueError, KeyError, IndexError, RuntimeError, subprocess.CalledProcessError) as exc:
    sys.exit(f"操作失败 {exc}")
PY
