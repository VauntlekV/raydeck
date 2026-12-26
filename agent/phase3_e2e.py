"""隔离回环内用发布二进制、本地 HTTPS 镜像和真实主控验证 core-v1。"""
from contextlib import ExitStack
import hashlib
import http.server
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import threading
import time
import urllib.error
import zipfile

from phase2_e2e import AGENT, NODE, XR, run, script, stop, wait_for


class Mirror(http.server.BaseHTTPRequestHandler):
    bad = ''
    seen = set()

    def do_GET(self):
        self.seen.add(self.path)
        name = self.path.split('/')[-1]
        if self.bad in ('downgrade', 'loop'):
            self.send_response(302)
            self.send_header('Location', 'http://github.com/archive' if self.bad == 'downgrade' else self.path)
            self.end_headers()
            return
        if self.bad == 'oversize':
            body = bytes(65537)
        elif self.path == '/repos/XTLS/Xray-core/releases/latest':
            body = b'{"tag_name":"v26.12.22"}'
        elif name == 'Xray-linux-64.zip':
            self.send_response(302)
            self.send_header('Location', 'https://github.com/archive')
            self.end_headers()
            return
        elif name == 'archive':
            body = Path(os.environ['XR_ZIP']).read_bytes()
        elif name == 'Xray-linux-64.zip.dgst':
            digest = hashlib.sha256(Path(os.environ['XR_ZIP']).read_bytes()).hexdigest()
            body = ('SHA2-256(Xray-linux-64.zip)= '+('0'*64 if self.bad == name else digest)).encode()
        elif name.removesuffix('.sha256sum') in ('geoip.dat', 'geosite.dat'):
            asset = name.removesuffix('.sha256sum')
            with zipfile.ZipFile(os.environ['XR_ZIP']) as z:
                body = z.read(asset)
            if name != asset:
                digest = hashlib.sha256(body).hexdigest()
                body = (('0'*64 if self.bad == name else digest)+'  '+asset).encode()
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def exercise(api, config, full, receipt, controller, launch):
    def status():
        return next(n['status'] for n in api('core/nodes') if n['nodeId'] == 'demo-01')

    def submit(action, **params):
        return api(NODE+'core/jobs', dict(action=action, **params))['id']

    def finish(job, expected='succeeded'):
        path = 'core/jobs/'+job
        wait_for(lambda: api(path)['state'] in ('succeeded', 'failed'))
        res = api(path)
        assert res['state'] == expected, (res['action'], res['state'], res['error'])
        return res

    wait_for(status)
    s = status()
    assert s['xrayBinary'] == XR and s['xrayVersion'] == '26.12.22' and s['xrayHealthy']
    assert s['arch'] == 'amd64' and s['agentVersion'] == subprocess.check_output([AGENT, '-version'], text=True).strip() and s['reportedAt'] > 0
    assert s['xrayStartedAt'] == 1704067200000 and s['xrayState'] == 'active'
    expected = {'heartbeat', 'managed-v1', 'core-v1', 'routing-v1', 'inbound-v1', 'inbound-remove-v1', 'config-v1', 'telemetry-v1', 'sni-probe-v1'}
    if os.environ.get('RAYDECK_AGENT_SELF_UPDATE') != '0':
        expected.add('agent-update-v1')
    if os.environ.get('RAYDECK_UFW_DISABLE') != '1':
        expected.add('firewall-v1')
    assert set(s['capabilities']) == expected, s['capabilities']
    for name in ('geoip', 'geosite'):
        stat = Path(name+'.dat').stat()
        assert s[name+'UpdatedAt'] == stat.st_mtime_ns//1000000 and s[name+'Size'] == stat.st_size > 0
    if os.environ.get('CHECK_CORE_TIMER') == '1':
        time.sleep(115)
        assert status()['reportedAt'] == s['reportedAt']
        wait_for(lambda: status()['reportedAt'] > s['reportedAt'])
        delta = status()['reportedAt'] - s['reportedAt']
        assert 117000 <= delta <= 125000, delta
        print('periodic status passed, interval ms', delta, flush=True)
    finish(submit('inspect'))
    assert status()['reportedAt'] > s['reportedAt']
    assert json.loads(finish(submit('fetch_config'))['configBody']) == config
    logs = finish(submit('fetch_logs', service='agent', lines=123))['logs']
    assert len(logs.encode()) == 32768 and 'raydeck-agent.service -n 123' in logs
    print('status, UTC fallback, inspect, config and journal tail passed', flush=True)

    # 主控在日志任务执行中退出，回执应在重连后补交一次。
    previous = status()['reportedAt']
    script('journalctl', '''#!/bin/sh
echo once >>journal.calls
while ! test -e journal.release; do sleep 0.05; done
echo recovered
''')
    job = submit('fetch_logs')
    wait_for(Path('journal.calls').exists)
    stop(controller)
    Path('journal.release').touch()
    time.sleep(0.5)
    launch('bin/raydeck-controller')
    def reconnected():
        try:
            return status()['reportedAt'] > previous
        except urllib.error.URLError:
            return False

    wait_for(reconnected)
    assert finish(job)['logs'].strip() == 'recovered'
    assert Path('journal.calls').read_text() == 'once\n'
    print('controller disconnect, immediate status and single journal execution passed', flush=True)

    hook = Path('reload')
    hook.rename('real-reload')
    script('reload', '''#!/bin/sh
set -eu
echo called >>calls
if test -e fail-once; then mv fail-once failed; exit 1; fi
exec ./real-reload
''')
    pid = Path('core.pid').read_text()
    restart = submit('restart_xray')
    config['inbounds'][0]['port'] = 19088
    full(0, config)
    finish(restart)
    receipt(1)
    assert pid != Path('core.pid').read_text() and json.loads(Path('config.json').read_text()) == config
    member = api('members', {'nickname': 'fixture'})['id']
    route = api('routes', {'nodeId': 'demo-01', 'groupId': 'g', 'inboundTag': 'demo-in'})['id']
    seat = api('seats', {'memberId': member, 'groupId': 'g', 'quotaBytes': 100,
                         'expiresAt': int(time.time()*1000)+3600000})['id']
    api('seats/'+seat+'/assignments', {'routeId': route, 'exitPolicy': 'direct'})
    wait_for(lambda: api('seats/'+seat)['syncState'] == 'applied')
    print('restart, publish and managed policy passed', flush=True)

    binary = Path(XR)
    old = binary.stat().st_ino
    ip = Path('geoip.dat').stat().st_ino
    for Mirror.bad, error in [('downgrade', 'HTTPS'), ('loop', '重定向'), ('oversize', '大小限制')]:
        result = finish(submit('upgrade_xray', version='v26.12.22'), 'failed')
        assert error in result['error'] and binary.stat().st_ino == old, result['error']
    Mirror.bad = 'geosite.dat.sha256sum'
    assert 'SHA256' in finish(submit('update_geodata'), 'failed')['error']
    assert Path('geoip.dat').stat().st_ino == ip
    Mirror.bad = 'Xray-linux-64.zip.dgst'
    assert 'SHA256' in finish(submit('upgrade_xray', version='latest'), 'failed')['error']
    assert binary.stat().st_ino == old
    Mirror.bad = ''
    job = submit('update_geodata')
    api('seats/'+seat+'/pause', {'paused': True}, 'PUT')
    finish(job)
    wait_for(lambda: api('seats/'+seat)['syncState'] == 'applied')
    assert Path('geoip.dat').stat().st_ino != ip and status()['xrayHealthy']
    api('seats/'+seat+'/pause', {'paused': False}, 'PUT')
    wait_for(lambda: api('seats/'+seat)['syncState'] == 'applied')
    Path('fail-once').touch()
    before = Path('calls').read_text().count('called')
    err = finish(submit('upgrade_xray', version='v26.12.22'), 'failed')['error']
    assert '已回滚并重载' in err and binary.stat().st_ino == old, err
    assert Path('calls').read_text().count('called') == before+2
    finish(submit('upgrade_xray', version='latest'))
    assert binary.stat().st_ino != old and status()['xrayHealthy'] and status()['xrayVersion'] == '26.12.22'
    assert not list(Path().glob('*.bak')) and not list(Path().glob('.core-*'))
    assert '/archive' in Mirror.seen and '/repos/XTLS/Xray-core/releases/latest' in Mirror.seen
    users = subprocess.check_output([XR, 'api', 'inbounduser', '--server=127.0.0.1:19085', '-tag=demo-in'])
    assert b'"id"' in users
    print('digest rejection, GeoData, policy, upgrade rollback and successful replacement passed')


if __name__ == '__main__':
    assert socket.if_nameindex() == [(1, 'lo')]
    assert all(socket.gethostbyname(h) == '127.0.0.1' for h in ('github.com', 'api.github.com'))
    script('systemctl', '''#!/bin/sh
case "$*" in
  *USec*) echo active; echo 0;;
  *) echo 'Mon 2024-01-01 00:00:00 UTC';;
esac
''')
    script('journalctl', '#!/bin/sh\nhead -c 40000 /dev/zero | tr "\\000" a\necho "$@"\n')
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-subj', '/CN=github.com', '-addext', 'basicConstraints=critical,CA:FALSE',
                    '-addext', 'subjectAltName=DNS:github.com,DNS:api.github.com',
                    '-keyout', 'mirror.key', '-out', 'mirror.crt'], check=True, stderr=subprocess.DEVNULL)
    os.environ['SSL_CERT_FILE'] = str(Path('mirror.crt').resolve())
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain('mirror.crt', 'mirror.key')
    with ExitStack() as stack:
        server = stack.enter_context(http.server.ThreadingHTTPServer(('127.0.0.1', 443), Mirror))
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        stack.callback(server.shutdown)
        run(stack, exercise)
