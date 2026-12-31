"""Minimal Benten-shaped RunPod client routed through Purser.

Change GQL_URL and add X-Agent-Session — keep your own RunPod key.
"""

from __future__ import annotations

import os
import requests

# Was: "https://api.runpod.io/graphql"
GQL_URL = os.environ.get(
    "PURSER_GQL_URL",
    os.environ.get("PURSER_RUNPOD_URL", "http://127.0.0.1:8790/runpod/graphql"),
)
# Key env name is configurable; default matches README (RUNPOD_API_KEY).
_KEY_ENV = os.environ.get("PURSER_RUNPOD_KEY_ENV", "RUNPOD_API_KEY")
RUNPOD_API_KEY = os.environ[_KEY_ENV]
SESSION_ID = os.environ.get("X_AGENT_SESSION", os.environ.get("PURSER_SESSION", "sess_benten_demo"))

LAUNCH = """
mutation($input: PodFindAndDeployOnDemandInput!) {
  podFindAndDeployOnDemand(input: $input) {
    id name desiredStatus costPerHr imageName machine { gpuDisplayName }
  }
}
"""

STATUS = """
query($id: String!) {
  pod(input: { podId: $id }) {
    id name desiredStatus costPerHr
    machine { gpuDisplayName }
    runtime {
      uptimeInSeconds
      ports { ip isIpPublic privatePort publicPort type }
    }
  }
}
"""

TERMINATE = """
mutation($id: String!) {
  podTerminate(input: { podId: $id })
}
"""


def gql(query: str, variables: dict | None = None) -> dict:
    r = requests.post(
        GQL_URL,
        headers={
            "Authorization": f"Bearer {RUNPOD_API_KEY}",
            "Content-Type": "application/json",
            "User-Agent": "benten-test/1.0",
            "X-Agent-Session": SESSION_ID,
            "X-Agent-Id": "benten",
            "X-Agent-Principal": "benten_owner",
        },
        json={"query": query, "variables": variables or {}},
        timeout=60,
    )
    r.raise_for_status()
    return r.json()


def checkpoint_status() -> dict:
    base = GQL_URL.rsplit("/graphql", 1)[0]
    return requests.get(
        f"{base}/v1/runpod/status",
        params={"session_id": SESSION_ID},
        timeout=30,
    ).json()
