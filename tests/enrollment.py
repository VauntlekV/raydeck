"""Exercise real controller, installer, Xray and Agent offline. Stub downloads and systemd."""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request
from managed import ROOT, wait_for

def run(work):
    if {name for _, name in socket.if_nameindex()} != {"lo"} or os.getuid() != 0:
        raise RuntimeError("use unshare -Urn with loopback only")
    ctl = work / "ctl"
    ctl.mkdir()
    agent = work / "agent"
    token = ctl / "local/admin.token"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    def request(path, data=None, method=None):
        req = urllib.request.Request(
            "http://127.0.0.1:18080/api/" + path,
            data=None if data is None else json.dumps(data).encode(),
            method=method, headers={"Authorization": "Bearer " + token.read_text().strip(),
                                    "Content-Type": "application/json"})
        with opener.open(req, timeout=4) as res:
            return json.loads(res.read() or b'null')

    def controller():
        return subprocess.Popen([ROOT/"bin/raydeck-controller"], cwd=ctl,
            env=dict(os.environ, RAYDECK_AGENT_ORIGIN="https://127.0.0.1:18444", RAYDECK_AGENT_LISTEN="127.0.0.1:18444"))
    mock = work/"mock"
    mock.mkdir()
    (mock/"curl").write_text("""#!/bin/sh
case "$*" in
  *agent-amd64.gz*) cp "$ASSETS/agent-amd64.gz" pkg.gz ;;
  *Xray-linux-64.zip*) cp "$XR_ZIP" xr.zip ;;
  *) exit 1 ;;
esac
""")
    # The mock service has no systemd cgroup. Mark only its real sockets as owned.
    (mock/"ss").write_text("""#!/bin/sh
set -eu
listing=$("$REAL_SS" -p "$@")
printf '%s\\n' "$listing" | awk -v pid="$(cat "$ASSET_AGENT/xray.pid")" '
  index($0, "pid=" pid ",") { $0 = $0 " cgroup:/system.slice/raydeck-xray.service" }
  { print }'
""")
    (mock/"systemctl").write_text("""#!/bin/sh
case "$1" in
 show) echo not-found ;;
 enable|restart)
   cd "$ASSET_AGENT"
   if [ "$1" = restart ]; then
     kill "$(cat xray.pid)"
     for i in $(seq 1 40); do
       "$REAL_SS" -Hltn 'sport = :19085' | grep -q . || break
       sleep 0.05
     done
   fi
   if [ "$1" = restart ] || [ "$3" = raydeck-xray.service ]; then
     ./xray run -config core/config.json </dev/null >xr.log 2>&1 9>&- &
     echo $! >xray.pid
   else
     export RAYDECK_UFW_DISABLE=1 RAYDECK_CONFIG_DIR="$PWD/core" RAYDECK_XRAY_BIN="$PWD/xray" RAYDECK_RELOAD="$PWD/reload"
     ./raydeck-agent -managed-xray local/managed.json -config-publisher "$PWD/publish" </dev/null >agent.log 2>&1 9>&- &
   fi
   echo $! >>pids ;;
esac
""")
    for f in mock.iterdir():
        f.chmod(0o700)
    assets = ROOT/'local/release'
    script = (assets/'install.sh').read_text().replace('/opt/raydeck-agent',str(agent)).replace('/opt/.raydeck-',str(work/'stage-')).replace('/etc/systemd/system',str(work)).replace('/run/raydeck-install.lock',str(work/'lock')).replace('/run/systemd/system',str(work))
    installer = work/'install.sh'
    installer.write_text(script)
    proc = controller()
    try:
        wait_for(token.exists)
        request("admin/nodes",{"id":"demo-01"})
        def invite():
            return request("admin/nodes/demo-01/invitation",method="POST")
        first, current = invite(),invite()
        def reject(code):
            with tempfile.TemporaryDirectory(dir=work) as tmp:
                result = subprocess.run([ROOT/"bin/raydeck-agent","-enroll"],input=code.encode(),cwd=tmp,stderr=subprocess.DEVNULL)
                assert result.returncode != 0
        reject(first)
        subprocess.run(["sh", installer], input=(current+"\n").encode(),check=True,timeout=48,
            env=dict(os.environ,PATH=str(mock)+":"+os.environ["PATH"],ASSETS=str(assets),ASSET_AGENT=str(agent),REAL_SS=shutil.which("ss")))
        reject(current)
        assert request("nodes")[0]["managed"]
        config = agent/"core/config.json"
        assert json.loads(config.read_text())["inbounds"] == []
        member=request("admin/members",{"nickname":"fixture"})["id"]
        route=request("admin/routes",{"nodeId":"demo-01","groupId":"g","inboundTag":"raydeck-in"})["id"]
        endpoint = "admin/routes/"+route+"/endpoint"
        request(endpoint, {"version": request(endpoint)["version"], "host": "127.0.0.1",
                           "port": 19087, "listen": "127.0.0.1", "serverPort": 19087}, "PUT")
        wait_for(lambda: request(endpoint)["state"] == "applied")
        inbound, = json.loads(config.read_text())["inbounds"]
        assert inbound["tag"] == "raydeck-in" and inbound["port"] == 19087
        seat=request("admin/seats",{"memberId":member,"groupId":"g","quotaBytes":100,"expiresAt":int(time.time()*1000)+3600000})["id"]
        path="admin/seats/"+seat
        op=request(path+"/assignments",{"routeId":route,"exitPolicy":"direct"})["id"]
        wait_for(lambda:request(path)["syncState"]=="applied")
        request(path+"/pause",{"paused":True},"PUT")
        wait_for(lambda:request(path)["syncState"]=="applied")
        proc.terminate()
        proc.wait(timeout=5)
        last=token.read_bytes()
        proc=controller()
        wait_for(lambda:token.read_bytes()!=last)
        request(path+"/pause",{"paused":False},"PUT")
        wait_for(lambda:request(path)["syncState"]=="applied")
        request("admin/assignments/"+op,method="DELETE")
        wait_for(lambda:request(path)["syncState"]=="")
        print("enrollment, replay rejection, Xray, pause, restart, resume and revocation passed")
    finally:
        if (agent/"pids").exists():
            for pid in (agent/"pids").read_text().splitlines():
                try:
                    os.kill(int(pid),15)
                except ProcessLookupError:
                    pass
        proc.terminate()
        proc.wait(timeout=5)

if __name__=="__main__":
    with tempfile.TemporaryDirectory() as d:
        run(Path(d))
