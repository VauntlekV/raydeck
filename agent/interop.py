"""仅在独立回环、临时 CA 和临时数据库内验证身份、续期与重启恢复。"""
import asyncio
import datetime as dt
import json
import os
from pathlib import Path
import socket
import sqlite3
import ssl
import subprocess
import tempfile
import threading
import time
import urllib.request
from contextlib import ExitStack

from cryptography import x509
from cryptography.hazmat.primitives.asymmetric import ed25519
from cryptography.hazmat.primitives.serialization import Encoding
from cryptography.x509.oid import ExtendedKeyUsageOID
from managed import wait_for

ROOT = Path.cwd()
RS = ROOT/'bin/raydeck-agent'


async def proxy(reader, writer):
    # 只终止外层 TLS，交给 Go 主控现有 /agent 处理 WebSocket。
    try:
        upstream, peer = await asyncio.open_connection('127.0.0.1', 18081)
    except ConnectionRefusedError:
        # 热续期测试会主动重启主控。
        writer.close()
        return

    async def copy(src, dst):
        try:
            while data := await src.read(65536):
                dst.write(data)
                await dst.drain()
        except (ConnectionError, ssl.SSLError):
            pass
        finally:
            dst.close()
    await asyncio.gather(copy(reader, peer), copy(upstream, writer))


def outer_tls(work):
    subprocess.run(['sh', ROOT/'tests/certs.sh'], cwd=work, check=True, stderr=subprocess.DEVNULL)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(work/'local/pki/controller.crt', work/'local/pki/controller.key')

    async def serve():
        server = await asyncio.start_server(proxy, '127.0.0.1', 19443, ssl=ctx)
        async with server:
            await server.serve_forever()
    threading.Thread(target=asyncio.run, args=(serve(),), daemon=True).start()
    return str(work/'local/pki/ca.crt')


def short_certificate(ctl, pki):
    # 使用隔离主控刚创建的测试 CA，保留领证公钥以触发真实 /v1/renew。
    ca = (ctl/'local/agent-ca').read_bytes()
    issuer = x509.load_der_x509_certificate(ca[32:])
    path = pki/'agent.crt'
    leaf = x509.load_pem_x509_certificate(path.read_bytes())
    now = dt.datetime.now(dt.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(leaf.subject).issuer_name(issuer.subject)
            .public_key(leaf.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now-dt.timedelta(minutes=5)).not_valid_after(now+dt.timedelta(seconds=10))
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.CLIENT_AUTH]), False)
            .sign(ed25519.Ed25519PrivateKey.from_private_bytes(ca[:32]), None))
    path.write_bytes(cert.public_bytes(Encoding.PEM))
    return path.read_bytes()


def check(work, tunnel):
    ctl = work/'ctl'
    ctl.mkdir()
    pki = work/'local/pki'
    token = ctl/'local/admin.token'
    env = dict(os.environ, RAYDECK_AGENT_ORIGIN='https://127.0.0.1:19443/agent' if tunnel else 'https://127.0.0.1:18444',
               RAYDECK_AGENT_LISTEN='127.0.0.1:18444')
    if tunnel:
        outer = work/'outer'
        outer.mkdir()
        env['SSL_CERT_FILE'] = outer_tls(outer)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def request(path, body=None, method=None):
        req = urllib.request.Request('http://127.0.0.1:18080/api/admin/'+path,
                data=json.dumps(body).encode() if body is not None else None, method=method,
                headers={'Content-Type':'application/json','Authorization':'Bearer '+token.read_text().strip()})
        with opener.open(req, timeout=4) as res:
            return json.loads(res.read() or b'null')

    def stop(proc):
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=5)

    with ExitStack() as stack:
        def launch(*cmd, cwd=work, stderr=None):
            p = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.DEVNULL, stderr=stderr)
            stack.callback(stop, p)
            return p

        server = launch(ROOT/'bin/raydeck-controller', cwd=ctl)
        wait_for(token.exists)
        request('nodes', {'id':'demo-01'})
        ticket = request('nodes/demo-01/invitation', method='POST')
        subprocess.run([RS, '-enroll'], input=ticket.encode(), check=True, cwd=work, env=env, timeout=20)
        assert all((pki/f).stat().st_mode & 0o777 == 0o600 for f in ('origin','agent.key','agent.crt','ca.crt'))
        key = (pki/'agent.key').read_bytes()
        (work/'core.json').write_text(json.dumps({
            'api':{'tag':'api','listen':'127.0.0.1:19085','services':['StatsService','HandlerService']},
            'stats':{}, 'policy':{'levels':{'0':{'statsUserUplink':True,'statsUserDownlink':True,'statsUserOnline':True}}},
            'inbounds':[{'tag':'demo-in','listen':'127.0.0.1','port':19086,'protocol':'vless',
                         'settings':{'clients':[],'decryption':'none'}}], 'outbounds':[{'protocol':'blackhole'}]}))
        def start_core():
            return launch(env['RAYDECK_XRAY_BIN'], 'run', '-config', 'core.json')

        def rpc_socket():
            return next((row[9] for line in Path('/proc/net/tcp').read_text().splitlines()[1:]
                         if (row := line.split())[2] == f'0100007F:{19085:04X}' and row[3] == '01'), None)

        core = start_core()
        cfg = work/'managed.json'
        cfg.write_bytes((ROOT/'configs/managed-xray.example.json').read_bytes())
        cfg.chmod(0o600)
        connected = work/'local/connected'

        def start(verify_hot=False):
            nonlocal server
            connected.unlink(missing_ok=True)
            short = short_certificate(ctl, pki) if verify_hot else None
            proc = launch(RS, '-managed-xray='+str(cfg))
            wait_for(connected.exists)
            if short:
                wait_for(lambda: (pki/'agent.crt').read_bytes() != short)
                assert (pki/'agent.crt').stat().st_mode & 0o777 == 0o600
                subprocess.run(['openssl','x509','-in',pki/'agent.crt','-noout','-checkend',str(80*86400)], check=True)
            assert key == (pki/'agent.key').read_bytes()
            if verify_hot:
                # 待旧证书确实过期，强制同一 Agent 进程重新握手。
                time.sleep(11)
                old_token = token.read_bytes()
                stop(server)
                restart = int(time.time()*1000)
                server = launch(ROOT/'bin/raydeck-controller', cwd=ctl)
                wait_for(lambda: token.exists() and token.read_bytes() != old_token)
                with sqlite3.connect(work/'local/managed-agent.db') as check_db:
                    wait_for(lambda: check_db.execute('SELECT last_ack FROM registration').fetchone()[0] > restart)
                assert proc.poll() is None
            return proc

        a = start(verify_hot=True)
        member = request('members',{'nickname':'fixture'})['id']
        route = request('routes',{'nodeId':'demo-01','groupId':'g','inboundTag':'demo-in'})['id']
        seat = request('seats',{'memberId':member,'groupId':'g','quotaBytes':100,'expiresAt':int(time.time()*1000)+3600000})['id']
        path = 'seats/'+seat
        op = request(path+'/assignments',{'routeId':route,'exitPolicy':'direct'})['id']
        wait_for(lambda: request(path)['syncState']=='applied')
        stop(a)
        db = stack.enter_context(sqlite3.connect(work/'local/managed-agent.db'))
        assert db.execute('pragma user_version').fetchone()==(6,)
        identity = db.execute('SELECT uuid FROM managed_clients').fetchone()
        assert identity
        at = int(time.time()*1000)
        db.execute('INSERT INTO totals SELECT assignment,opened,4,5,?,0,1,0 FROM grants',(at,))
        db.commit()
        b = start()
        wait_for(lambda: request(path)['remainingBytes']==91)
        for paused in (True, False):
            request(path+'/pause', {'paused':paused}, 'PUT')
            wait_for(lambda: request(path)['syncState']=='applied')
        assert identity == db.execute('SELECT uuid FROM managed_clients').fetchone()
        assert db.execute('SELECT ack FROM totals').fetchone()==(1,)
        wait_for(rpc_socket)
        previous = rpc_socket()
        time.sleep(6)
        assert previous == rpc_socket()
        stop(core)
        start_core()
        wait_for(lambda: rpc_socket() not in (None, previous))
        controller = stack.enter_context(sqlite3.connect(ctl/'local/controller.db'))
        until = int(time.time()*1000)+300000
        db.execute('UPDATE grants SET blocked_until=?',(until,))
        db.commit()
        wait_for(lambda: controller.execute('SELECT ip_block_until FROM seats').fetchone()==(until,))
        stop(b)
        ack = db.execute('SELECT last_ack FROM registration').fetchone()
        bad = launch(RS, '-managed-xray', cfg, '-major=2', stderr=subprocess.PIPE)
        time.sleep(1)
        assert bad.poll() is None and ack == db.execute('SELECT last_ack FROM registration').fetchone()
        stop(bad)
        assert "协议不兼容，请升级至主版本 1" in bad.stderr.read().decode()
        start()
        request('assignments/'+op, method='DELETE')
        wait_for(lambda: request(path)['syncState']=='')
        print('WSS' if tunnel else 'direct',
              'renewal, PKI, UUID, usage, blocks, incompatible major, revocation passed')


if __name__ == '__main__':
    assert socket.if_nameindex() == [(1,'lo')]
    for tunnel in (False, True):
        with tempfile.TemporaryDirectory() as tmp:
            check(Path(tmp), tunnel)
