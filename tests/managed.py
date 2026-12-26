"""Exercise built binaries in an isolated Linux network namespace (loopback only)."""
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


def wait_for(check):
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(0.1)
    raise TimeoutError("managed sync did not converge")


def run(work):
    if {name for _, name in socket.if_nameindex()} != {"lo"}:
        raise RuntimeError("run inside a dedicated loopback-only network namespace")
    subprocess.run(["sh", ROOT / "tests/certs.sh"], cwd=work, check=True)
    config = {
        "api": {"tag": "api", "listen": "127.0.0.1:19085",
                "services": ["StatsService", "HandlerService"]},
        "stats": {},
        "policy": {"levels": {"0": {"statsUserUplink": True, "statsUserDownlink": True,
                                    "statsUserOnline": True}}},
        "inbounds": [{"tag": "demo-in", "listen": "127.0.0.1", "port": 19086,
                      "protocol": "vless", "settings": {"clients": [], "decryption": "none"}}],
        "outbounds": [{"protocol": "blackhole"}],
    }
    (work / "core.json").write_text(json.dumps(config))
    bindings = work / "managed.json"
    bindings.write_bytes((ROOT / "configs/managed-xray.example.json").read_bytes())
    bindings.chmod(0o600)
    token = work / "local/admin.token"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def request(path, data=None, method=None):
        req = urllib.request.Request(
            "http://127.0.0.1:18080/api/" + path,
            data=None if data is None else json.dumps(data).encode(),
            method=method,
            headers={"Authorization": "Bearer " + token.read_text().strip(),
                     "Content-Type": "application/json"},
        )
        with opener.open(req, timeout=3) as response:
            return json.loads(response.read() or b"null")

    children = []

    def start(*argv):
        p = subprocess.Popen(argv, cwd=work, stdout=subprocess.DEVNULL)
        children.append(p)
        return p

    def stop(p):
        if p.poll() is None:
            p.terminate()
            p.wait(timeout=5)

    def start_agent():
        return start(ROOT / "bin/raydeck-agent", "-managed-xray", bindings)

    try:
        start(Path(os.environ["RAYDECK_XRAY_BIN"]).resolve(), "run", "-config", "core.json")
        controller = start(ROOT / "bin/raydeck-controller")
        wait_for(token.exists)
        agent = start_agent()
        wait_for(lambda: request("nodes"))
        member = request("admin/members", {"nickname": "fixture"})["id"]
        route = request("admin/routes", {"nodeId": "demo-01", "groupId": "g",
                                         "inboundTag": "demo-in"})["id"]
        seat = request("admin/seats", {"memberId": member, "groupId": "g",
                                       "quotaBytes": 100, "expiresAt": int(time.time()*1000)+3600000})["id"]
        path = "admin/seats/" + seat
        op = request(path + "/assignments", {"routeId": route, "exitPolicy": "direct"})["id"]
        wait_for(lambda: request(path)["syncState"] == "applied")
        assert request(path)["current"]["id"] == op
        request(path + "/pause", {"paused": True}, "PUT")
        wait_for(lambda: request(path)["syncState"] == "applied")
        stop(agent)
        request(path + "/pause", {"paused": False}, "PUT")
        assert request(path)["syncState"] == "pending"
        agent = start_agent()
        wait_for(lambda: request(path)["syncState"] == "applied")
        stop(controller)
        stop(agent)
        # Synthetic measurements only. No traffic enters the proxy.
        db = sqlite3.connect(work / "local/managed-agent.db")
        period = db.execute("SELECT opened FROM grants").fetchone()[0]
        db.execute("INSERT INTO totals VALUES(?,?,?,?,?,?,?,?)",
                   (op, period, 13, 30, int(time.time()*1000), 0, 1, 0))
        db.commit()
        db.close()
        start_agent()
        old = token.read_bytes()
        start(ROOT / "bin/raydeck-controller")
        wait_for(lambda: token.read_bytes() != old)
        wait_for(lambda: request(path)["remainingBytes"] == 57)
        request("admin/assignments/" + op, method="DELETE")
        wait_for(lambda: request(path)["syncState"] == "")
        assert request(path)["current"] is None
        print("managed policy, pause, offline update, restart, usage and revocation passed")
    finally:
        for child in reversed(children):
            stop(child)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp))
