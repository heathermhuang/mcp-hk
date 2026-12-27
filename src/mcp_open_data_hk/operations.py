"""Consistent SQLite checkpoints and authenticated ephemeral-host recovery."""

import asyncio
import hashlib
import hmac
import io
import os
import re
import sqlite3
import tarfile
import tempfile
import time
import threading
import urllib.request
import zlib
from contextlib import closing
from pathlib import Path

from fastapi import Request
from fastapi.responses import FileResponse, Response
from starlette.background import BackgroundTask

from .contracts import DomainError

MAX_BACKUP = 150_000_000
MAX_DATABASE = 500_000_000
MAX_RESTORE = 750_000_000
FAST_COMPRESSION_TARGET = 120_000_000
LARGE_DATABASE = 350_000_000
CHECKPOINT_PACKING = "fixed-schema-v1"
refresh_lock = asyncio.Lock()
checkpoint_lock = threading.Lock()


def authorized(value: str | None):
    token = os.environ.get("MCP_HK_OPS_TOKEN", "")
    return bool(token) and hmac.compare_digest(value or "", "Bearer " + token)


def _schema_blob(payload):
    """Keep standard zlib blobs while sharing more repeated bytes across rows."""
    if isinstance(payload, bytes):
        raw = zlib.decompress(payload)
        raw.decode("utf-8")  # Preserve validation even for already packed rows.
        # Ordinary zlib header, no dictionary, one final fixed Huffman block
        # (BFINAL=1, BTYPE=01). Avoid recompressing these on every backup.
        if (payload[1] & 0x20) == 0 and (payload[2] & 0x07) == 0x03:
            return payload
    else:
        raw = payload.encode("utf-8")
    encoder = zlib.compressobj(level=6, strategy=zlib.Z_FIXED)
    return encoder.compress(raw) + encoder.flush()


def checkpoint(database: str, compresslevel=6) -> tuple[Path, str]:
    """Use SQLite's backup API, never copy a live WAL database file."""
    with checkpoint_lock:
        folder = Path(database).parent
        fd, name = tempfile.mkstemp(prefix="checkpoint-", suffix=".sqlite3", dir=folder)
        os.close(fd)
        raw, packed = Path(name), Path(name + ".tar.gz")
        try:
            with (
                closing(sqlite3.connect(database)) as source,
                closing(sqlite3.connect(raw)) as destination,
            ):
                source.backup(destination)
                # Keep schema JSON compressed for restored-DB headroom while
                # inventory JSON uses shared archive compression. Both encodings
                # are already supported; only the isolated copy is transformed.
                tables = {
                    row[0]
                    for row in destination.execute(
                        "SELECT name FROM sqlite_master WHERE type='table'"
                    )
                }
                metadata_present = False
                for table, column, compressed in (
                    ("inventory_resources", "payload", False),
                    ("resource_variants", "schema_json", True),
                ):
                    if table not in tables:
                        continue
                    # Bound memory independently of inventory size. Keyset
                    # pagination avoids mutating an open SQLite result cursor.
                    cursor = 0
                    while True:
                        rows = destination.execute(
                            f"SELECT rowid,{column} FROM {table} WHERE rowid>? AND {column} IS NOT NULL ORDER BY rowid LIMIT 256",
                            (cursor,),
                        ).fetchall()
                        if not rows:
                            break
                        cursor = rows[-1][0]
                        metadata_present = True
                        for rowid, payload in rows:
                            if compressed:
                                encoded = _schema_blob(payload)
                            elif isinstance(payload, bytes):
                                encoded = zlib.decompress(payload).decode("utf-8")
                            else:
                                continue
                            if encoded != payload:
                                destination.execute(
                                    f"UPDATE {table} SET {column}=? WHERE rowid=?",
                                    (encoded, rowid),
                                )
                if metadata_present:
                    destination.commit()
                    # Limit page fragmentation for the large metadata tables.
                    # Page size changes require rollback journal mode. Apply
                    # only to the private copy, never the live WAL database.
                    if raw.stat().st_size >= LARGE_DATABASE:
                        destination.execute("PRAGMA journal_mode=DELETE")
                        destination.execute("PRAGMA page_size=16384")
                    destination.execute("VACUUM")
                if destination.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                    raise ValueError("Checkpoint integrity check failed")
            if raw.stat().st_size > MAX_DATABASE:
                raise ValueError("Checkpoint exceeds restored database size limit")
            captures = [
                capture
                for capture in sorted((folder / "captures").glob("*.json"))
                if re.fullmatch(r"[a-f0-9]{64}\.json", capture.name)
                and not capture.is_symlink()
            ]

            def pack(level):
                with tarfile.open(packed, "w:gz", compresslevel=level) as archive:
                    archive.add(raw, arcname="database.sqlite3", recursive=False)
                    for capture in captures:
                        archive.add(
                            capture, arcname="captures/" + capture.name, recursive=False
                        )

            # Large production backups already exceed the fast-path target.
            # Avoid a full redundant tar pass on every scheduled review.
            if compresslevel == 1 and raw.stat().st_size >= LARGE_DATABASE:
                compresslevel = 6
            pack(compresslevel)
            if compresslevel == 1 and packed.stat().st_size > min(
                FAST_COMPRESSION_TARGET, MAX_BACKUP
            ):
                # Recompress this same SQLite snapshot and capture set. A second
                # backup could mix later live writes into the recovery point.
                pack(6)
            if packed.stat().st_size > MAX_BACKUP:
                raise ValueError("Checkpoint exceeds storage transfer limit")
            hasher = hashlib.sha256()
            with packed.open("rb") as archive:
                for chunk in iter(lambda: archive.read(1024 * 1024), b""):
                    hasher.update(chunk)
            digest = hasher.hexdigest()
            return packed, digest
        except Exception:
            packed.unlink(missing_ok=True)
            raise
        finally:
            raw.unlink(missing_ok=True)


def restore(data: bytes, digest: str, database: str):
    if len(data) > MAX_BACKUP or not hmac.compare_digest(
        hashlib.sha256(data).hexdigest(), digest
    ):
        raise ValueError("Backup checksum mismatch")
    path = Path(database)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="restore-", dir=path.parent) as name:
        folder = Path(name)
        candidate = folder / "database.sqlite3"
        total = 0
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            names = set()
            for member in archive:
                if (
                    not member.isfile()
                    or member.name in names
                    or not (
                        member.name == "database.sqlite3"
                        or re.fullmatch(r"captures/[a-f0-9]{64}\.json", member.name)
                    )
                ):
                    raise ValueError("Backup contains an unexpected path or file type")
                names.add(member.name)
                total += member.size
                if total > MAX_RESTORE or (
                    member.name == "database.sqlite3" and member.size > MAX_DATABASE
                ):
                    raise ValueError("Restored data exceeds size limit")
                target = folder / member.name
                target.parent.mkdir(exist_ok=True)
                source = archive.extractfile(member)
                if source is None:
                    raise ValueError("Backup member cannot be read")
                with source, target.open("wb") as output:
                    while chunk := source.read(1024 * 1024):
                        output.write(chunk)
                if (
                    member.name.startswith("captures/")
                    and hashlib.sha256(target.read_bytes()).hexdigest() != target.stem
                ):
                    raise ValueError("Source capture checksum mismatch")
        if not candidate.exists():
            raise ValueError("Backup lacks its database")
        with closing(sqlite3.connect(candidate)) as db:
            if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("Restored database integrity check failed")
            packs = {row[0] for row in db.execute("SELECT pack FROM active_packs")}
            if not {"restaurants", "population"} <= packs:
                raise ValueError("Backup lacks required data packs")
            for pack in ("restaurants", "population"):
                count = db.execute(
                    "SELECT count(*) FROM records WHERE snapshot=(SELECT snapshot FROM active_packs WHERE pack=?)",
                    (pack,),
                ).fetchone()[0]
                if count < (18 if pack == "population" else 1):
                    raise ValueError("Backup data pack is incomplete")
        # Restore is startup/operator-only, before opening service connections.
        if Path(str(path) + "-wal").exists():
            raise ValueError("Refusing to overwrite a database with a live WAL")
        os.replace(candidate, path)
        captures = path.parent / "captures"
        captures.mkdir(exist_ok=True)
        for capture in (folder / "captures").glob("*.json"):
            os.replace(capture, captures / capture.name)


def bootstrap():
    url = os.environ.get("MCP_HK_BOOTSTRAP_URL")
    if not url:
        return
    if not url.startswith("https://"):
        raise ValueError("Bootstrap requires HTTPS")
    token = os.environ.get("MCP_HK_OPS_TOKEN", "")
    if not token:
        raise ValueError("Bootstrap authentication is missing")
    request = urllib.request.Request(
        url,
        headers={
            "Authorization": "Bearer " + token,
            "User-Agent": "mcp.hk-operations/0.3",
        },
    )

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            raise ValueError("Bootstrap redirects are not allowed")

    with urllib.request.build_opener(NoRedirect).open(request, timeout=30) as response:
        data = response.read(MAX_BACKUP + 1)
        digest = response.headers.get("X-Snapshot-SHA256", "")
    restore(data, digest, os.environ.get("MCP_HK_DATABASE", ".data/mcp-hk.sqlite3"))


def register_operations(app, service):
    # One in-memory acknowledgement per backend instance. A replacement must
    # not checkpoint the old restored state on behalf of a completed review.
    pending_review = None
    ticket_header = "X-Mcp-Review-Ticket"

    def failed_phase(exc, progress):
        # Operator-only, closed categories. Never reflect an exception,
        # source response, file path, URL or request argument.
        kind = "internal"
        if isinstance(exc, sqlite3.Error):
            kind = "sqlite"
        elif isinstance(exc, OSError):
            kind = "io"
        elif isinstance(exc, ValueError):
            kind = (
                "limit"
                if str(exc)
                in {
                    "Checkpoint exceeds storage transfer limit",
                    "Checkpoint exceeds restored database size limit",
                }
                else "validation"
            )
        return Response(
            status_code=500,
            headers={"X-Mcp-Maintenance-Failure": progress["stage"] + "/" + kind},
        )

    async def send_checkpoint(compresslevel=6, progress=None):
        if progress is not None:
            progress["stage"] = "prune"
        await asyncio.to_thread(service.store.prune)
        if progress is not None:
            progress["stage"] = "checkpoint"
        path, digest = await asyncio.to_thread(
            checkpoint, service.store.path, compresslevel
        )
        candidate = await asyncio.to_thread(service.racing.store.pending)
        return FileResponse(
            path,
            media_type="application/gzip",
            headers={
                "X-Snapshot-SHA256": digest,
                **({"X-Racing-Candidate": candidate} if candidate else {}),
            },
            background=BackgroundTask(path.unlink, missing_ok=True),
        )

    @app.post("/__ops/backup", include_in_schema=False)
    async def backup(request: Request):
        nonlocal pending_review
        if not authorized(request.headers.get("authorization")):
            raise DomainError("NOT_FOUND", "Not found", 404)
        ticket = request.headers.get(ticket_header)
        if ticket is None:
            return await send_checkpoint()
        async with refresh_lock:
            if (
                not pending_review
                or ticket != pending_review[0]
                or time.monotonic() >= pending_review[1]
            ):
                return Response(status_code=409)
            pending_review = None
            progress = {"stage": "prune"}
            try:
                return await send_checkpoint(compresslevel=1, progress=progress)
            except DomainError:
                raise
            except Exception as exc:
                return failed_phase(exc, progress)

    @app.post("/__ops/racing", include_in_schema=False)
    async def racing_operator(request: Request):
        if not authorized(request.headers.get("authorization")):
            raise DomainError("NOT_FOUND", "Not found", 404)
        if refresh_lock.locked():
            raise DomainError("REFRESH_IN_PROGRESS", "Another refresh is running", 409)
        raw = bytearray()
        async for chunk in request.stream():
            raw.extend(chunk)
            if len(raw) > 16 * 1024 * 1024:
                raise DomainError("BODY_LIMIT", "Racing import exceeds bound", 413)
        import json
        from .curated.racing.policy import RacingRejected

        try:
            body = json.loads(raw)
            async with refresh_lock:
                inspection = None
                if body.get("action") == "import":
                    await asyncio.to_thread(
                        service.racing.store.import_bundle, body["bundle"]
                    )
                elif body.get("action") == "profile_import":
                    await asyncio.to_thread(
                        service.racing.store.profiles.stage,
                        body["observations"],
                        body["captures"],
                    )
                elif body.get("action") == "profile_advance":
                    await asyncio.to_thread(service.racing.store.profiles.collect, 2)
                elif body.get("action") == "profile_policy":
                    await asyncio.to_thread(
                        service.racing.store.profiles.install_policy,
                        body["record"],
                        body["sha256"],
                    )
                elif body.get("action") in {
                    "inspect_redirect",
                    "inspect_redirect_shape",
                }:
                    from .racing_inspection import inspect_redirect

                    inspection = await asyncio.to_thread(
                        inspect_redirect,
                        service.racing.store,
                        body["attempt"],
                        None,
                        body["action"] == "inspect_redirect_shape",
                    )
                elif body.get("action") == "enqueue":
                    await asyncio.to_thread(
                        service.racing.store.enqueue,
                        body["meetings"],
                        body.get("refresh", False),
                    )
                elif body.get("action") == "advance":
                    await asyncio.to_thread(service.racing.advance, 40)
                elif body.get("action") == "calendar":
                    await asyncio.to_thread(
                        service.racing.store.calendar, body["year"], body["month"]
                    )
                elif body.get("action") == "isolate_layout":
                    await asyncio.to_thread(
                        service.racing.store.isolate_layout,
                        body["attempt"],
                        body["meetingDay"],
                    )
                elif body.get("action") == "isolate_timeout":
                    await asyncio.to_thread(
                        service.racing.store.isolate_timeout,
                        body["attempt"],
                        body["meetingDay"],
                    )
                elif body.get("action") == "isolate_incomplete_meeting":
                    await asyncio.to_thread(
                        service.racing.store.isolate_incomplete_meeting,
                        body["attempt"],
                        body["transformSha256"],
                    )
                elif body.get("action") == "retry_isolated_meeting":
                    await asyncio.to_thread(
                        service.racing.store.retry_isolated_meeting,
                        body["attempt"],
                        body["transformSha256"],
                    )
                elif body.get("action") == "reconcile_parser":
                    await asyncio.to_thread(
                        service.racing.store.reconcile_parser_fix,
                        body["attempt"],
                        body["transformSha256"],
                    )
                elif body.get("action") == "reconcile_archive_redirect":
                    from .racing_redirect import reconcile_archive_redirect

                    await asyncio.to_thread(
                        reconcile_archive_redirect,
                        service.racing.store,
                        body["attempt"],
                    )
                else:
                    raise DomainError(
                        "INVALID_QUERY", "Unknown racing operator action", 400
                    )
                response = await send_checkpoint(compresslevel=1)
                if inspection is not None:
                    response.headers["X-Racing-Inspection"] = json.dumps(
                        inspection, ensure_ascii=True, separators=(",", ":")
                    )
                return response
        except (ValueError, KeyError, TypeError, RacingRejected) as exc:
            raise DomainError(
                "RACING_INGEST_REJECTED",
                "Racing import/collection was not accepted; inspect the preserved source receipt",
                400,
            ) from exc

    @app.post("/__ops/racing/qualify", include_in_schema=False)
    async def racing_qualify(request: Request):
        if not authorized(request.headers.get("authorization")):
            raise DomainError("NOT_FOUND", "Not found", 404)
        raw = await request.body()
        if len(raw) > 1024:
            raise DomainError("BODY_LIMIT", "Qualification body exceeds bound", 413)
        import json

        body = json.loads(raw)
        async with refresh_lock:
            await asyncio.to_thread(
                service.racing.qualify_checkpoint, body["version"], body["backupSha256"]
            )
            return await send_checkpoint(compresslevel=1)

    @app.post("/__ops/refresh", include_in_schema=False)
    async def refresh_data(request: Request, pack: str):
        nonlocal pending_review
        if not authorized(request.headers.get("authorization")):
            raise DomainError("NOT_FOUND", "Not found", 404)
        if pack not in {
            "restaurants",
            "population",
            "all",
            "catalogue",
            "resources",
            "resources-recovery",
            "racing",
        }:
            raise DomainError("INVALID_PACK", "Unknown pack", 400)
        if refresh_lock.locked():
            raise DomainError("REFRESH_IN_PROGRESS", "Another refresh is running", 409)
        from .ingest import refresh

        ticket = request.headers.get(ticket_header)
        if ticket is not None and (
            pack != "resources" or not re.fullmatch("[a-f0-9]{32}", ticket)
        ):
            return Response(status_code=400)
        async with refresh_lock:
            pending_review = None
            if pack == "racing":
                await asyncio.to_thread(service.racing.advance, 40)
                return await send_checkpoint(compresslevel=1)
            if pack == "catalogue":
                from .catalogue_sync import sync

                await sync(service.store)
                return await send_checkpoint()
            if pack in {"resources", "resources-recovery"}:
                from .review_config import (
                    BATCH_SIZE,
                    RUN_SECONDS,
                    RECOVERY_BATCH_SIZE,
                    RECOVERY_SECONDS,
                )

                recovery = pack == "resources-recovery"
                progress = {"stage": "racing"}
                try:
                    await asyncio.to_thread(service.racing.advance, 1)
                    progress["stage"] = "review"
                    await service.resources.audit(
                        RECOVERY_BATCH_SIZE if recovery else BATCH_SIZE,
                        max_seconds=RECOVERY_SECONDS if recovery else RUN_SECONDS,
                    )
                    if ticket is not None:
                        pending_review = (ticket, time.monotonic() + 900)
                        return Response(
                            status_code=204, headers={"Cache-Control": "no-store"}
                        )
                    return await send_checkpoint(compresslevel=1, progress=progress)
                except DomainError:
                    raise
                except Exception as exc:
                    return failed_phase(exc, progress)
            for name in (["population", "restaurants"] if pack == "all" else [pack]):
                await refresh(service.store, name)
            return await send_checkpoint()


def main():
    bootstrap()
    from .api import main as serve

    serve()
