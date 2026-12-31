"""Start the three loopback services, in order, after every Codespaces boot."""

import fcntl
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
from urllib.error import URLError
from urllib.request import urlopen

STATE = Path.home() / ".local/share/tablet-dev"
HOST = "127.0.0.1"
BASE_ENV = {"HOME": str(Path.home()), "PATH": "/opt/tablet-dev/bin:/usr/local/bin:/usr/bin:/bin",
            "LANG": "C.UTF-8"}


def process_identity(pid):
    """Ignore stale PID files on resume and PIDs reused by unrelated processes."""
    try:
        return [pid, Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19],
                Path(f"/proc/{pid}/exe").readlink().name]
    except (FileNotFoundError, PermissionError, ProcessLookupError):
        return None


def start(name, port, command, probe, env):
    pidfile = STATE / (name + ".json")
    log = STATE / (name + ".log")
    child = None
    identity = json.loads(pidfile.read_text()) if pidfile.exists() else None
    if not identity or process_identity(identity[0]) != identity:
        with socket.socket() as check:
            check.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                check.bind((HOST, port))
            except OSError:
                sys.exit(f"{name} 포트가 사용 중입니다. 기존 프로세스를 확인하세요.")
        with log.open("a") as out:
            child = subprocess.Popen(command, env=env, start_new_session=True, stdin=subprocess.DEVNULL,
                                     stdout=out, stderr=subprocess.STDOUT)
        identity = process_identity(child.pid)
        if not identity:
            sys.exit(f"{name} 시작 실패 · {log}")
        tmp = pidfile.with_suffix(".tmp")
        tmp.write_text(json.dumps(identity))
        tmp.replace(pidfile)
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if child is not None and child.poll() is not None:
            break
        if process_identity(identity[0]) != identity:
            break
        if probe():
            print(f"{name} 준비 완료", flush=True)
            return
        time.sleep(0.35)
    sys.exit(f"{name} 준비 실패 · {log}")


def mongo_ready():
    from pymongo import MongoClient
    from pymongo.errors import PyMongoError

    try:
        with MongoClient(HOST, 27417, serverSelectionTimeoutMS=600, socketTimeoutMS=1000) as client:
            return client.admin.command("ping").get("ok") == 1
    except PyMongoError:
        return False


def collector_ready():
    import grpc

    with grpc.insecure_channel(HOST + ":4317") as channel:
        try:
            grpc.channel_ready_future(channel).result(timeout=1)
            return True
        except grpc.FutureTimeoutError:
            return False


def agent_ready():
    try:
        with urlopen("http://127.0.0.1:8765/healthz", timeout=2) as res:
            return res.status == 200 and json.load(res).get("ready") is True
    except (URLError, OSError, ValueError):
        return False


def boot(data):
    data.mkdir(mode=0o700, exist_ok=True)
    if data.is_symlink() or data.stat().st_uid != os.getuid() or data.stat().st_mode & 0o077:
        sys.exit("MongoDB 저장 폴더의 소유자와 권한을 확인하세요.")
    config = STATE / "collector.yaml"
    python = [sys.executable, "-B", "-m"]
    subprocess.run([*python, "agent_lab.codespace_store", "--config", str(config)],
                   check=True, env=BASE_ENV)
    start("mongo", 27417, ["mongod", "--bind_ip", HOST, "--port", "27417", "--dbpath", str(data),
                           "--nounixsocket", "--wiredTigerCacheSizeGB", "0.5"], mongo_ready, BASE_ENV)
    start("collector", 4317, ["otelcol-mongo", "--config=file:" + str(config)], collector_ready, BASE_ENV)
    # Only the agent gets the optional Codespaces model secret. No GitHub token.
    forwarded = {k: os.environ[k] for k in ("CODESPACE_NAME", "GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN",
                                           "CODESPACES") if os.environ.get(k)}
    key = os.environ.get("TABLET_DEV_OPENAI_API_KEY") or os.environ.get("OPENAI_API_KEY")
    if key:
        forwarded["OPENAI_API_KEY"] = key
    start("agent", 8765, [*python, "agent_lab.codespace"], agent_ready, {**BASE_ENV, **forwarded})
    print("Ports → 에이전트 실행 지도 (8765) · Private", flush=True)


if __name__ == "__main__":
    os.umask(0o077)
    STATE.mkdir(parents=True, mode=0o700, exist_ok=True)
    with (STATE / "boot.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        boot(Path(sys.argv[1]))
