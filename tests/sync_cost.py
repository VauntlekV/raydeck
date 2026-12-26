"""Measure idle controller/Agent traffic in a fresh loopback-only namespace."""
import argparse
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]


def counters():
    # Each direction traverses lo once. Adding RX would double the result.
    for line in Path("/proc/net/dev").read_text().splitlines():
        if line.strip().startswith("lo:"):
            fields = line.split(":")[1].split()
            return int(fields[8]), int(fields[9])
    raise RuntimeError("missing loopback counters")


def measure(work, seconds):
    if {name for _, name in socket.if_nameindex()} != {"lo"} or counters() != (0, 0):
        raise RuntimeError("requires a fresh network namespace with only lo")
    subprocess.run(["sh", ROOT / "tests/certs.sh"], cwd=work, check=True)
    config = work / "managed.json"
    config.write_bytes((ROOT / "configs/managed-xray.example.json").read_bytes())
    config.chmod(0o600)
    children = []
    try:
        def start(name, *args):
            children.append(subprocess.Popen([ROOT / "bin" / name, *args], cwd=work))

        start("raydeck-controller")
        for _ in range(100):
            if (work / "local/admin.token").exists():
                break
            time.sleep(0.05)
        start("raydeck-agent", "-managed-xray", config)
        time.sleep(5)
        db = sqlite3.connect(f"file:{work}/local/controller.db?mode=ro", uri=True)
        try:
            def last_seen():
                row = db.execute("SELECT last_seen FROM nodes JOIN managed_nodes "
                                 "ON nodes.id=managed_nodes.node_id WHERE ready=1").fetchone()
                if not row or abs(time.time()*1000-row[0]) > 55000:
                    raise RuntimeError("managed heartbeat unavailable")
                return row[0]
            first = last_seen()
            start_time = time.monotonic()
            before, packets = counters()
            time.sleep(seconds)
            after, end_packets = counters()
            elapsed = time.monotonic()-start_time
            progress = last_seen() - first
            if (progress < max(45000, seconds*1000-55000) or after <= before
                    or any(p.poll() is not None for p in children)):
                raise RuntimeError("invalid measurement window")
            monthly = (after-before)*30*86400/elapsed/2**20
            print(f"idle {elapsed:.3f}s, {after-before} bytes, {end_packets-packets} packets, "
                  f"30-day projection {monthly:.2f} MiB")
        finally:
            db.close()
    finally:
        for child in reversed(children):
            child.terminate()
            child.wait(timeout=5)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=int, default=60)
    args = parser.parse_args()
    if args.seconds < 60:
        parser.error("measurement requires at least 60 seconds")
    with tempfile.TemporaryDirectory() as tmp:
        measure(Path(tmp), args.seconds)
