"""由 run.py 在仅有 lo 的命名空间运行真实发布脚本。"""
import base64
from contextlib import ExitStack
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import threading
import time
import urllib.request

from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from managed import wait_for

ROOT = Path(__file__).resolve().parents[1]
WORK = Path.cwd()
XR = os.environ['RAYDECK_XRAY_BIN']
AGENT = WORK/'bin/raydeck-agent'
NODE = 'nodes/demo-01/'


def script(name, body):
    path = WORK/name
    path.write_text(body)
    path.chmod(0o700)
    return str(path)


def stop(p):
    if p and p.poll() is None:
        p.terminate()
        p.wait(timeout=5)


def run(stack, core_test=None):
    assert socket.if_nameindex() == [(1, 'lo')]
    subprocess.run(['sh', 'tests/certs.sh'], check=True, stderr=subprocess.DEVNULL)
    cfg = Path('config.json')
    config = {
        'api': {'tag': 'api', 'listen': '127.0.0.1:19085', 'services': ['StatsService', 'HandlerService']},
        'stats': {}, 'policy': {'levels': {'0': {'statsUserUplink': True, 'statsUserDownlink': True, 'statsUserOnline': True}}},
        'inbounds': [{'tag': 'demo-in', 'listen': '127.0.0.1', 'port': 19086, 'protocol': 'vless',
                      'settings': {'clients': [], 'decryption': 'none'}}],
        'outbounds': [{'tag': 'local', 'protocol': 'freedom'}],
        'routing': {'rules': [{'type': 'field', 'ruleTag': 'local-rule', 'port': '8888', 'outboundTag': 'local'}]},
    }
    cfg.write_text(json.dumps(config))
    bindings = Path('managed.json')
    bindings.write_bytes(Path('configs/managed-xray.example.json').read_bytes())
    bindings.chmod(0o600)
    # 无 systemd，只为测试 Xray 持有的 socket 添加服务 cgroup，其他行原样保留。
    script('ss', '''#!/usr/bin/python3
import os, pathlib, subprocess, sys
pid = pathlib.Path('core.pid').read_text()
owned = set()
for fd in pathlib.Path('/proc',pid,'fd').iterdir():
    try:
        owned.add(os.readlink(fd))
    except FileNotFoundError:
        pass
for line in subprocess.check_output(['/usr/bin/ss', *sys.argv[1:]],text=True).splitlines():
    if any('socket:['+f[4:]+']' in owned for f in line.split() if f.startswith('ino:')):
        line += ' cgroup:/system.slice/raydeck-xray.service'
    print(line)
''')
    reload = script('reload', '''#!/bin/sh
set -eu
touch reload.request
while test -e reload.request; do sleep 0.05; done
test -f reload.ok
''')
    env = dict(os.environ, RAYDECK_GEO_DISABLE='1', PATH=str(WORK)+':'+os.environ['PATH'], RAYDECK_RELOAD=reload, RAYDECK_CONFIG_DIR=str(WORK))
    core = None

    def restart():
        nonlocal core
        stop(core)
        core = subprocess.Popen([XR, 'run', '-config', cfg], stdout=subprocess.DEVNULL)
        Path('core.pid').write_text(str(core.pid))
        wait_for(lambda: subprocess.run([AGENT, '-managed-xray', bindings, '-check-xray'],
                                        capture_output=True, env=env).returncode == 0)

    restart()
    stack.callback(lambda: stop(core))
    done = threading.Event()

    def serve():
        while not done.wait(.02):
            request = Path('reload.request')
            if request.exists():
                Path('reload.ok').unlink(missing_ok=True)
                try:
                    restart()
                    Path('reload.ok').touch()
                finally:
                    request.unlink()

    worker = threading.Thread(target=serve, daemon=True)
    worker.start()
    stack.callback(worker.join)
    stack.callback(done.set)
    token = Path('local/admin.token')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def api(path, data=None, method=None):
        req = urllib.request.Request('http://127.0.0.1:18080/api/admin/'+path, method=method,
                data=None if data is None else json.dumps(data).encode(),
                headers={'Authorization': 'Bearer '+token.read_text().strip(), 'Content-Type': 'application/json'})
        with opener.open(req, timeout=4) as res:
            return json.loads(res.read() or b'null')

    def launch(*args):
        proc = subprocess.Popen(args, env=env, stdout=subprocess.DEVNULL)
        stack.callback(stop, proc)
        return proc

    controller = launch('bin/raydeck-controller')
    wait_for(token.exists)
    publisher = script('publisher', f'''#!/bin/sh
set -eu
if test "$1" = 6 && ! test -e timeout.pid; then
    echo "$$" >timeout.pid
    exec sleep 90
fi
exec "{ROOT}/deploy/publish-xray.sh" "$@"
''')
    cmd = [AGENT, '-managed-xray', bindings, '-config-publisher', publisher]
    agent = launch(*cmd)
    ctl = stack.enter_context(sqlite3.connect('local/controller.db'))

    def report():
        row = ctl.execute('SELECT payload_json FROM node_routing_status WHERE node_id=?', ('demo-01',)).fetchone()
        return json.loads(row[0]) if row else {}

    wait_for(report)
    db = stack.enter_context(sqlite3.connect('local/managed-agent.db'))
    previous = report()['reportedAt']

    def receipt(version, state='applied'):
        wait_for(lambda: api(NODE+'config')['state'] != 'pending')
        res = api(NODE+'config')
        assert (res['version'], res['state']) == (version, state), (version, res['state'], res.get('portError'))
        return res

    def full(version, body):
        api(NODE+'config', {'version': version, 'body': json.dumps(body)})

    if core_test:
        core_test(api, config, full, receipt, controller, launch)
        return

    with socket.socket() as busy:
        busy.bind(('127.0.0.1', 0))
        busy.listen()
        port = busy.getsockname()[1]
        config['inbounds'][0]['port'] = port
        full(0, config)
        assert receipt(1, 'failed')['portError'] == f'tcp/{port}/other'
        assert report()['reportedAt'] == previous and not Path('applied').exists()
    config['inbounds'][0]['port'] = 19087
    full(1, config)
    receipt(2)
    wait_for(lambda: report()['reportedAt'] > previous)
    assert json.loads(cfg.read_text()) == config
    print('port conflict, full publish and hook callback passed', flush=True)
    member = api('members', {'nickname': 'fixture'})['id']
    route = api('routes', {'nodeId': 'demo-01', 'groupId': 'g', 'inboundTag': 'demo-in'})['id']
    seat = api('seats', {'memberId': member, 'groupId': 'g', 'quotaBytes': 100,
                         'expiresAt': int(time.time()*1000)+3600000})['id']
    path = 'seats/'+seat
    api(path+'/assignments', {'routeId': route, 'exitPolicy': 'direct'})
    wait_for(lambda: api(path)['syncState'] == 'applied')
    key = X25519PrivateKey.generate()

    def encode(b):
        return base64.urlsafe_b64encode(b).decode().rstrip('=')

    edit = dict(version=2, host='demo.invalid', port=443, serverPort=19088, sni='demo.invalid',
                clientFlow='xtls-rprx-vision', transport='tcp', shortId='12af',
                privateKey=encode(key.private_bytes_raw()), publicKey=encode(key.public_key().public_bytes_raw()))
    api('routes/'+route+'/endpoint', edit, 'PUT')
    receipt(3)
    inbound = json.loads(cfg.read_text())['inbounds'][0]
    assert inbound['port'] == 19088 and inbound['streamSettings']['security'] == 'reality'
    assert inbound['streamSettings']['realitySettings']['shortIds'] == ['12af']

    def users():
        return subprocess.check_output([XR, 'api', 'inbounduser', '--server=127.0.0.1:19085', '-tag=demo-in'], text=True)

    uuid, flow = db.execute("SELECT uuid,json_extract(inbound,'$.flow') FROM managed_clients").fetchone()
    assert flow == edit['clientFlow'] == db.execute('SELECT flow FROM inbound_flows').fetchone()[0]
    assert flow in users() and uuid in users()
    print('Reality, Vision, live Xray account and SQLite passed', flush=True)
    with socket.socket() as peer:
        peer.bind(('127.0.0.1', 0))
        peer.listen()
        peer.settimeout(2)
        api('outbounds', dict(tag='proxy', name='fixture', protocol='socks', address='127.0.0.1',
                              port=peer.getsockname()[1], nodeIds=['demo-01']))
        api('routing-rules', dict(name='fixture', outboundTag='proxy', enabled=True,
                                  nodeIds=['demo-01'], ports='9999', protocols=['tls']))
        api(NODE+'routing/sync', {})
        receipt(4)
        tags, digest = db.execute('SELECT outbound_tags,applied_hash FROM managed_routing').fetchone()
        assert json.loads(tags) == ['proxy'] and digest
        wait_for(lambda: report().get('appliedHash') == digest)
        peer.accept()[0].close()
        status = report()
        assert any(o['tag'] == 'proxy' and o['reachable'] for o in status['outbounds'])
        assert any(r.get('ruleTag') == 'local-rule' for r in status['rules'])
        assert any(r['outboundTag'] == 'proxy' and r['ruleTag'].startswith('raydeck:') for r in status['rules'])
        assert json.loads(cfg.read_text())['inbounds'][0]['sniffing']['routeOnly']
        # 唤醒长轮询执行两轮普通策略同步，不能附带探测。
        for pause in (True, False):
            api(path+'/pause', {'paused': pause}, 'PUT')
            wait_for(lambda: api(path)['syncState'] == 'applied')
        assert report()['reportedAt'] == status['reportedAt']
        api(NODE+'routing/probe', {})
        wait_for(lambda: report()['reportedAt'] > status['reportedAt'])
        peer.accept()[0].close()
        previous = report()['reportedAt']
        stop(controller)
        launch('bin/raydeck-controller')
        wait_for(lambda: report()['reportedAt'] > previous)
        peer.accept()[0].close()
        previous = report()['reportedAt']
        stop(agent)
        restart()
        agent = launch(*cmd)
        wait_for(lambda: report()['reportedAt'] > previous)
        peer.accept()[0].close()
        wait_for(lambda: flow in users())
        print('routing hash, local rules, idle, manual probe, reconnect and restart passed', flush=True)
    edit.pop('privateKey')
    edit.update(version=4, clientFlow='none')
    api('routes/'+route+'/endpoint', edit, 'PUT')
    receipt(5)
    assert uuid in users() and flow not in users()
    assert db.execute('SELECT flow FROM inbound_flows').fetchone() == ('',)
    # 首次执行阻塞，超时后仍应为 pending。唤醒长轮询，交由真实脚本恢复旧配置。
    Path('rollback.json').write_bytes(cfg.read_bytes())
    full(5, config)
    wait_for(Path('timeout.pid').exists)
    pid = int(Path('timeout.pid').read_text())
    time.sleep(30)
    wait_for(lambda: not Path(f'/proc/{pid}').exists())
    pending = api(NODE+'config')
    assert (pending['version'], pending['state']) == (6, 'pending')
    api(path+'/pause', {'paused': True}, 'PUT')
    receipt(6)
    assert not Path('rollback.json').exists() and Path('applied').read_text().strip() == '6'
    wait_for(lambda: report().get('appliedHash') == '')
    assert db.execute('SELECT count(*) FROM managed_routing').fetchone() == (0,)
    print('flow reset, timeout, child reaping, rollback retry and full replacement cleanup passed')
    stop(agent)
    api('routes/'+route, method='DELETE')
    agent = launch(*cmd)
    receipt(7)
    assert json.loads(cfg.read_text())['inbounds'] == []
    with socket.socket() as released:
        released.bind(('127.0.0.1', 19087))
    wait_for(lambda: ctl.execute("SELECT revoked,state FROM policies").fetchone() == (1, 'applied'))
    stop(agent)
    previous = report()['reportedAt']
    agent = launch(*cmd)
    wait_for(lambda: report()['reportedAt'] > previous)
    print('offline removal, released port, late revocation and restart passed')

    route = api('routes', {'nodeId': 'demo-01', 'groupId': 'g', 'inboundTag': 'demo-in'})['id']
    edit.update(version=7, privateKey=encode(key.private_bytes_raw()))
    api('routes/'+route+'/endpoint', edit, 'PUT')
    receipt(8)
    assert uuid not in users()
    stop(agent)
    # Simulate disk drift without reloading the live listener.
    cfg.write_text(json.dumps({**config, 'inbounds': []}))
    api('routes/'+route, method='DELETE')
    launch(*cmd)
    receipt(9)
    with socket.socket() as released:
        released.bind(('127.0.0.1', 19088))
    print('approved recreation and live removal after disk drift passed')


if __name__ == '__main__':
    with ExitStack() as stack:
        run(stack)
