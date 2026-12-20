"""Apply the local logical dump retention policy under the maintenance lock.

Never touch retrieved offsite copies, failed dump attempts or the active pointer.
Only remove checksum-verified pairs after two newer copies have been verified.
"""

import argparse
import hashlib
import json
import re
import time
from pathlib import Path


def verified(path):
    sidecar = path.with_suffix(".dump.sha256")
    if (
        path.is_symlink()
        or sidecar.is_symlink()
        or not sidecar.is_file()
        or not path.is_file()
        or not path.stat().st_size
        or sidecar.stat().st_size > 1024
    ):
        return None
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    sha = digest.hexdigest()
    if sidecar.read_bytes() == f"{sha}  {path}\n".encode():
        return sha
    return None


def expire(folder, apply=False, now=None):
    cutoff = (time.time() if now is None else now) - 31 * 86400
    report = dict(verifiedNewer=0, eligible=0, bytes=0, removed=0, held=0)
    pointer = folder / "latest-local.sha256"
    if not pointer.is_file() or pointer.is_symlink():
        return report
    latest = pointer.read_text().strip()
    if not re.fullmatch("[0-9a-f]{64}", latest):
        return report
    matched = False
    for path in sorted(folder.glob("official-*.dump"), reverse=True):
        if not re.fullmatch(r"official-[0-9]{8}T[0-9]{6}Z\.dump", path.name):
            continue
        sidecar = path.with_suffix(".dump.sha256")
        if not matched or report["verifiedNewer"] < 2:
            sha = verified(path)
            if sha:
                matched |= sha == latest
                report["verifiedNewer"] += 1
            continue
        if path.is_symlink() or not path.is_file() or path.stat().st_mtime > cutoff:
            continue
        if (
            not sidecar.is_file()
            or sidecar.stat().st_mtime > cutoff
            or not verified(path)
        ):
            report["held"] += 1
            continue
        report["eligible"] += 1
        report["bytes"] += path.stat().st_size
        if apply:
            path.unlink()
            sidecar.unlink()
            report["removed"] += 1
        if report["eligible"] >= 16:
            break
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    print(json.dumps(expire(Path("/srv/mcp-hk-curated/official-backups"), args.apply)))
