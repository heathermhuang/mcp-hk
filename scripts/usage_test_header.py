"""Purpose-specific usage labels. Never send an operations credential to a client."""

import argparse
import hashlib
import hmac
import json
from pathlib import Path
import subprocess
import time

ROOT = Path(__file__).resolve().parents[1]
FILE = Path("deploy/cloudflare/.ops-secrets.json")
ENDPOINTS = {"https://mcp.hk/mcp", "https://mcp-hk.measurable.workers.dev/mcp"}


def operator_file():
    path = ROOT / FILE
    if path.is_file():
        return path
    # A linked checkout shares the primary checkout's owner-only operations file.
    if (ROOT / ".git").is_file():
        common = subprocess.check_output(
            ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
            cwd=ROOT,
            text=True,
        ).strip()
        return Path(common).parent / FILE
    return path


def label(path, internal=False):
    secret = json.loads(path.read_text())["OPS_TOKEN"]
    purpose = "internal-agent" if internal else "usage-test"
    tag = "managed" if internal else str(int(time.time()))
    digest = hmac.new(
        secret.encode(), f"mcp.hk:{purpose}:v1:{tag}".encode(), hashlib.sha256
    ).hexdigest()
    if internal:
        return "X-Mcp-Usage-Internal", digest
    return "X-Mcp-Usage-Test", f"{tag}.{digest}"


def test_headers(url):
    if url not in ENDPOINTS:
        return {}
    path = operator_file()
    if not path.is_file():
        # Public contributors have no operator file and cannot label traffic.
        return {}
    name, value = label(path)
    return {name: value, "User-Agent": "mcp.hk-operations/0.3"}


def verification_client(origin):
    import httpx
    from fastmcp import Client
    from fastmcp.client.transports import StreamableHttpTransport

    async def sign(request):
        request.headers.update(test_headers(str(request.url)))

    def factory(**kwargs):
        kwargs["follow_redirects"] = False
        return httpx.AsyncClient(**kwargs, event_hooks={"request": [sign]})

    return Client(
        StreamableHttpTransport(origin + "/mcp", httpx_client_factory=factory),
        timeout=120,
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--secrets", type=Path)
    parser.add_argument(
        "--internal-agent",
        action="store_true",
        help="Generate a classification-only label for a managed client.",
    )
    args = parser.parse_args()
    name, value = label(args.secrets or operator_file(), args.internal_agent)
    print(f"{name}: {value}")


if __name__ == "__main__":
    main()
