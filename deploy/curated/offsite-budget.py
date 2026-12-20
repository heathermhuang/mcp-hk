"""Conservative host preflight. The independent gateway remains authoritative."""

import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

MAX_WRITES = 16
FULL_UPLOAD = 6  # Four immutable parts, source proof, then manifest.


def accounted(folder, now):
    day = now.strftime("%Y%m%d")
    writes = 0
    for path in folder.glob("receipt-*.json"):
        match = re.fullmatch("receipt-([0-9a-f]{32})[.]json", path.name)
        if not match or path.is_symlink() or not path.is_file():
            continue
        modified = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)
        if modified.date() != now.date():
            continue
        # Incomplete or failed transfers may still consume all six admissions.
        try:
            if path.stat().st_size > 65536:
                raise ValueError
            data = json.loads(path.read_bytes())
            if data["jobId"] != match[1] or not data["prefix"].startswith(
                "curated/official/daily/" + day + "T"
            ):
                raise ValueError
            parts = data["artifacts"]["official.dump"].get("parts")
            if parts is None:
                writes += 3
            elif isinstance(parts, list) and 1 <= len(parts) <= 4:
                writes += len(parts) + 2
            else:
                raise ValueError
        except (ValueError, KeyError, TypeError, AttributeError):
            writes += FULL_UPLOAD
    return writes


if __name__ == "__main__":
    used = accounted(
        Path("/srv/mcp-hk-curated/official-offsite"), datetime.now(timezone.utc)
    )
    print(
        json.dumps(
            dict(
                estimatedWrites=used, requiredReserve=FULL_UPLOAD, dailyLimit=MAX_WRITES
            )
        )
    )
    sys.exit(75 if used + FULL_UPLOAD > MAX_WRITES else 0)
