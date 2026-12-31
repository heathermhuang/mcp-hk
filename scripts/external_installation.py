"""Provision a private, classification-only configuration for one confirmed external integration."""

import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path
import uuid


def settings(secret):
    identifier = str(uuid.uuid4())
    signature = hmac.new(
        secret.encode(), ("mcp.hk:external:v1:" + identifier).encode(), hashlib.sha256
    ).hexdigest()
    return {"X-Mcp-Usage-Installation": identifier, "X-Mcp-Usage-External": signature}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--confirmed-external-opt-in", action="store_true", required=True
    )
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument(
        "--secrets", type=Path, default=Path("deploy/cloudflare/.ops-secrets.json")
    )
    args = parser.parse_args()
    if not args.out.is_absolute() or Path.cwd() in args.out.resolve().parents:
        parser.error("Choose an absolute private output path outside this checkout.")
    headers = settings(json.loads(args.secrets.read_text())["OPS_TOKEN"])
    with os.fdopen(
        os.open(args.out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w"
    ) as out:
        json.dump(headers, out)
