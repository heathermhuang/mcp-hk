import hashlib
import os
import runpy
from pathlib import Path

expire = runpy.run_path(
    str(Path(__file__).parents[1] / "deploy/curated/expire-local.py")
)["expire"]
NOW = 50 * 86400


def dump(folder, index, age=32):
    path = folder / f"official-20261010T0000{index:02}Z.dump"
    path.write_bytes(str(index).encode())
    sha = hashlib.sha256(path.read_bytes()).hexdigest()
    sidecar = path.with_suffix(".dump.sha256")
    sidecar.write_text(f"{sha}  {path}\n")
    for file in [path, sidecar]:
        os.utime(file, (0, NOW - age * 86400))
    (folder / "latest-local.sha256").write_text(sha)
    return path


def test_expiry_preserves_recent_dumps_failed_work_and_verified_pair(tmp_path):
    eligible = dump(tmp_path, 1)
    corrupt = dump(tmp_path, 2)
    corrupt.write_bytes(b"broken")
    os.utime(corrupt, (0, 0))
    recent = dump(tmp_path, 3, 30)
    backup = dump(tmp_path, 4)
    latest = dump(tmp_path, 5)
    failed = tmp_path / "official-20261010T000006Z.dump"
    failed.write_bytes(b"failed")
    assert expire(tmp_path, now=NOW)["eligible"] == 1
    assert eligible.exists()
    assert expire(tmp_path, True, NOW)["removed"] == 1
    assert not eligible.exists()
    assert all(p.exists() for p in (corrupt, recent, backup, latest, failed))
    assert expire(tmp_path, True, NOW)["removed"] == 0


def test_expiry_bounded_and_requires_verified_pointer(tmp_path):
    copies = [dump(tmp_path, n) for n in range(22)]
    assert expire(tmp_path, True, NOW)["removed"] == 16
    copies[-1].write_bytes(b"corrupt")
    assert expire(tmp_path, True, NOW)["removed"] == 0
