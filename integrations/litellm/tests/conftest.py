from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
INTEGRATION_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(INTEGRATION_ROOT))


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture
def tiny_policy(tmp_path: Path) -> Path:
    """$0.01 session budget so concurrent holds contend."""
    src = json.loads((REPO_ROOT / "examples" / "policy-default.json").read_text())
    src["policy_id"] = "pol_litellm_e2e"
    src["defaults"]["per_session_minor"] = 10_000  # $0.01
    src["defaults"]["per_payment_minor"] = 10_000
    src["defaults"]["shutdown_reserve_minor"] = 0
    src["breakers"]["velocity_minor_per_minute"] = 1_000_000_000
    path = tmp_path / "policy-tiny.json"
    path.write_text(json.dumps(src))
    return path


@pytest.fixture
def purser_server(tiny_policy: Path):
    port = free_port()
    assert port != 8790
    db = tiny_policy.parent / "e2e.sqlite"
    cmd = [
        "node",
        str(REPO_ROOT / "reference" / "authorizer.mjs"),
        "--policy",
        str(tiny_policy),
        "--port",
        str(port),
        "--db",
        str(db),
        "--operator-token",
        "test-operator",
    ]
    env = {**os.environ, "PURSER_NO_OPEN": "1"}
    proc = subprocess.Popen(
        cmd,
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    base = f"http://127.0.0.1:{port}"
    deadline = time.time() + 15
    last_err = None
    while time.time() < deadline:
        if proc.poll() is not None:
            out = proc.stdout.read() if proc.stdout else ""
            raise RuntimeError(f"Purser exited early ({proc.returncode}): {out}")
        try:
            r = httpx.get(f"{base}/health", timeout=0.5)
            if r.status_code == 200:
                break
        except Exception as exc:  # noqa: BLE001
            last_err = exc
        time.sleep(0.1)
    else:
        proc.kill()
        raise RuntimeError(f"Purser did not become ready: {last_err}")

    yield {"base_url": base, "port": port, "proc": proc}

    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
