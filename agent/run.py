"""在临时目录用指定 Agent 运行未修改的仓库测试。"""
import gzip
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def run(out, agent, case, archive=None):
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        for name in ['bin', 'tests', 'local/release']:
            (work/name).mkdir(parents=True)
        (work/'configs').symlink_to(ROOT/'configs')
        (work/'bin/raydeck-agent').symlink_to(agent)
        (work/'bin/raydeck-controller').symlink_to(out/'controller')
        for name in ['managed.py', 'enrollment.py', 'sync_cost.py', 'certs.sh']:
            shutil.copy(ROOT/'tests'/name, work/'tests')
        env = dict(os.environ, RAYDECK_GEO_DISABLE='1', PYTHONPATH=str(work/'tests'))
        cmd = ['python3', '-B', 'tests/'+case+'.py']
        if case == 'sync_cost':
            cmd.extend(['--seconds', '100'])
        else:
            digest = hashlib.sha256(archive.read_bytes()).hexdigest()
            script = (ROOT/'deploy/install-agent.sh').read_text()
            if 'checksum='+digest not in script:
                raise ValueError('unexpected Xray archive')
            with zipfile.ZipFile(archive) as z:
                z.extract('xray', work)
                if case in ('phase2_e2e', 'phase3_e2e'):
                    for asset in ('geoip.dat', 'geosite.dat'):
                        z.extract(asset, work)
            (work/'xray').chmod(0o700)
            env.update(XR_ZIP=str(archive), RAYDECK_XRAY_BIN=str(work/'xray'))
            if case == 'enrollment':
                release = work/'local/release'
                pkg = gzip.compress(agent.read_bytes(), mtime=0)
                (release/'agent-amd64.gz').write_bytes(pkg)
                (release/'install.sh').write_text(script.replace('@AMD64@', hashlib.sha256(pkg).hexdigest())
                    .replace('@REPO@', 'local/test').replace('@TAG@', 'latest')
                    .replace('@PUBLISH@', (ROOT/'deploy/publish-xray.sh').read_text().rstrip()))
        if case in ('interop', 'phase2_e2e', 'phase3_e2e'):
            cmd = ['python3', '-B', str(ROOT/'agent'/f'{case}.py')]
        flags, setup = '-Urn', 'ip link set lo up; '
        if case == 'phase3_e2e':
            flags = '-Urnm'
            (work/'hosts').write_text('127.0.0.1 localhost github.com api.github.com\n')
            setup += 'mount --bind hosts /etc/hosts; '
        subprocess.run(['unshare',flags,'sh','-ec',setup+'exec "$@"','sh',*cmd],
                       cwd=work, env=env, check=True)


if __name__ == '__main__':
    out, agent, case, *archive = sys.argv[1:]
    run(Path(out).resolve(), Path(agent).resolve(), case, Path(archive[0]).resolve() if archive else None)
