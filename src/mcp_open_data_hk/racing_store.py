"""Source-isolated racing state inside the service's existing SQLite/R2 checkpoint.

Public pointers advance only after the staged source state survives an actual
offsite checkpoint download and isolated restore. No licence flag is involved.
"""

import hashlib
import json
import re
import time
import os
import uuid
import urllib.request
from datetime import date, datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .curated.racing.normalize import meeting, race, result_row
from .curated.racing.policy import RacingRejected, canonical, checksum, utc
from .curated.racing.prototype_store import ResultsStore, PilotCollector, MAX_PAGE
from .curated.racing.public_results import result_url
from .racing_calendar import source_url, CalendarCollector


# One operator-approved exception for unrelated results only. Neither
# ledger's original unknown receipt or charge is ever rewritten.
HELD_DAY = "2026-11-22"
HELD_AT = 1797781036  # 2026-12-20 15:37:16 UTC
TIMEOUT_KEY = "meeting-timeout:" + HELD_DAY
LAYOUT_DAY = "2026-11-14"
LAYOUT_AT = 1798283536  # 2026-12-26 11:12:16 UTC
LAYOUT_KEY = "meeting-layout:" + LAYOUT_DAY
LAYOUT_ERROR = "PUBLIC_RESULTS_LAYOUT_DRIFT"


def result_day(url):
    query = {
        k.lower(): v[0] for k, v in parse_qs(urlsplit(result_url(url)).query).items()
    }
    return date.fromisoformat(query["racedate"].replace("/", "-")).isoformat()


def dividend_parser_hash():
    from .curated.racing import dividends, public_results

    return hashlib.sha256(
        Path(dividends.__file__).read_bytes()
        + Path(public_results.__file__).read_bytes()
    ).hexdigest()


def validate_snapshot(payload):
    if len(canonical(payload)) > 2 * 1024 * 1024:
        raise RacingRejected("RACING_OUTPUT_LIMIT")
    m = payload["meeting"]
    if (
        m["id"] != meeting(m["date"], m["venue"])
        or date.fromisoformat(m["date"]) > datetime.now(timezone.utc).date()
    ):
        raise RacingRejected("RACING_MEETING_IDENTITY")
    races = payload["races"]
    if not 1 <= len(races) <= 20 or [r["number"] for r in races] != list(
        range(1, len(races) + 1)
    ):
        raise RacingRejected("RACING_MEETING_INVENTORY")
    captures = {c["url"]: c for c in payload["provenance"]}
    for c in captures.values():
        result_url(c["url"])
        utc(c["observed"])
        if (
            not re.fullmatch("[a-f0-9]{64}", c["sha256"])
            or not 0 < c["bytes"] <= MAX_PAGE
        ):
            raise RacingRejected("RACING_CAPTURE_IDENTITY")
    rows = 0
    for r in races:
        if "dividendCandidate" in r:
            raise RacingRejected("DIVIDEND_UNRECONCILED_CANDIDATE")
        if "dividends" in r:
            from .curated.racing.dividends import validate_observation

            validate_observation(r["dividends"], r["id"])
        if (
            r["id"] != race(m["date"], m["venue"], r["number"])
            or len(r["provenance"]) != 2
        ):
            raise RacingRejected("RACING_RACE_IDENTITY")
        if any(captures.get(c["url"]) != c for c in r["provenance"]):
            raise RacingRejected("RACING_CAPTURE_LINEAGE")
        ids = set()
        ties = {}
        for f in r["results"]:
            normalized = result_row(
                {
                    "horseId": f["horse"]["sourceId"],
                    "horseNumber": f["horseNumber"],
                    "draw": f["draw"],
                    "placing": f["placingRaw"],
                    "time": f["timeRaw"],
                    "weightLb": f["weightLb"],
                    "claimLb": f["claimLb"],
                    "marginRaw": f["marginRaw"],
                },
                r["id"],
            )
            if (
                any(f[k] != v for k, v in normalized.items() if k != "revision")
                or f["participantId"] in ids
            ):
                raise RacingRejected("RACING_RESULT_SEMANTICS")
            raw = dict(f)
            digest = raw.pop("revision")
            if checksum(raw) != digest:
                raise RacingRejected("RACING_RESULT_CHECKSUM")
            ids.add(f["participantId"])
            if f["placing"] is not None:
                ties.setdefault(f["placing"], []).append(f)
            for kind in ("horse", "jockey", "trainer"):
                p = f[kind]
                if (
                    p is None
                    and kind == "jockey"
                    and f["placingRaw"] == "WV"
                    and f["status"] == "withdrawn"
                ):
                    continue
                if (
                    not isinstance(p, dict)
                    or p["id"] != "hkjc:" + kind + ":" + p["sourceId"]
                    or not p["name"]
                    or len(p["name"]) > 200
                ):
                    raise RacingRejected("RACING_PARTICIPANT_IDENTITY")
        if (
            not 1 <= len(ids) <= 30
            or (
                1 not in ties
                and not (
                    r.get("status") == "void"
                    and all(f["status"] == "race_void" for f in r["results"])
                )
            )
            or any((len(g) > 1) != all(f["deadHeat"] for f in g) for g in ties.values())
        ):
            raise RacingRejected("RACING_RESULT_GROUP")
        rows += len(ids)
    c = payload["coverage"]
    if (
        c["expectedRaces"] != len(races)
        or c["observedRaces"] != len(races)
        or c["resultRows"] != rows
        or c["resultRaceInventoryComplete"] is not True
    ):
        raise RacingRejected("RACING_COVERAGE_MISMATCH")
    return payload


class RacingStore(ResultsStore):
    version_prefix = "racing-results-v1-"

    def __init__(self, filename):
        super().__init__(filename)
        with self.connect() as db:
            db.executescript(
                """
              CREATE TABLE IF NOT EXISTS racing_publications(version TEXT PRIMARY KEY,state TEXT NOT NULL,proof TEXT);
              CREATE TABLE IF NOT EXISTS racing_accepted(meeting TEXT PRIMARY KEY,day TEXT NOT NULL,venue TEXT NOT NULL,version TEXT NOT NULL,observed TEXT NOT NULL,coverage TEXT NOT NULL);
              CREATE INDEX IF NOT EXISTS racing_accepted_date ON racing_accepted(day DESC,venue,version);
              CREATE TABLE IF NOT EXISTS racing_queue(day TEXT NOT NULL,venue TEXT NOT NULL,state TEXT NOT NULL,error TEXT,updated REAL NOT NULL,PRIMARY KEY(day,venue));
              CREATE TABLE IF NOT EXISTS racing_control(key TEXT PRIMARY KEY,value TEXT NOT NULL);
              CREATE TABLE IF NOT EXISTS racing_calendar(period TEXT PRIMARY KEY,observed TEXT NOT NULL,state TEXT NOT NULL,payload TEXT NOT NULL,receipt TEXT NOT NULL);
              CREATE TABLE IF NOT EXISTS racing_remote_requests(local_id INTEGER PRIMARY KEY,remote_id TEXT UNIQUE NOT NULL);
              CREATE TABLE IF NOT EXISTS racing_redirect_inspections(inspection_attempt INTEGER PRIMARY KEY,original_attempt INTEGER NOT NULL,payload TEXT NOT NULL);
            """
            )
        from .racing_profiles import Profiles

        self.profiles = Profiles(self)

    def admission(self, body):
        origin = os.environ.get("MCP_HK_BOOTSTRAP_URL", "")
        if origin not in {
            "https://mcp-hk.measurable.workers.dev/__ops/snapshot",
            "https://mcp.hk/__ops/snapshot",
        }:
            raise RacingRejected("RACING_ADMISSION_ORIGIN")

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                raise ValueError("Admission redirects rejected")

        request = urllib.request.Request(
            origin.replace("/snapshot", "/racing/admission"),
            data=canonical(body),
            method="POST",
            headers={
                "Authorization": "Bearer " + os.environ.get("MCP_HK_OPS_TOKEN", ""),
                "Content-Type": "application/json",
                "User-Agent": "mcp.hk-racing-admission/1.0",
            },
        )
        with urllib.request.build_opener(NoRedirect).open(
            request, timeout=20
        ) as response:
            return json.loads(response.read(20000))

    @staticmethod
    def timeout_receipt(db):
        row = db.execute(
            """SELECT a.id,a.url,r.remote_id FROM racing_attempts a
               JOIN racing_remote_requests r ON r.local_id=a.id
               JOIN racing_queue q ON q.day=? AND q.venue='ST'
               WHERE a.state='unknown' AND a.bytes=? AND a.error='ConnectTimeout'
                 AND a.at>=? AND a.at<? AND q.state='held'
                 AND q.error='DEVELOPMENT_REQUEST_UNKNOWN'""",
            (HELD_DAY, MAX_PAGE, HELD_AT, HELD_AT + 1),
        ).fetchall()
        if len(row) != 1:
            return None
        item = row[0]
        parts = urlsplit(result_url(item["url"]))
        query = {k.lower(): v[0] for k, v in parse_qs(parts.query).items()}
        if parts.path != "/en-us/local/information/localresults" or query != {
            "racedate": "2026/11/22",
            "racecourse": "ST",
            "raceno": "7",
        }:
            return None
        return item

    def isolated_timeout(self, db):
        flag = db.execute(
            "SELECT value FROM racing_control WHERE key=?", (TIMEOUT_KEY,)
        ).fetchone()
        if not flag:
            return None
        row = self.timeout_receipt(db)
        if not row or flag[0] != row["remote_id"]:
            raise RacingRejected("RACING_TIMEOUT_EVIDENCE_CHANGED")
        return row

    def isolate_timeout(self, attempt, day):
        if day != HELD_DAY or type(attempt) is not int:
            raise RacingRejected("RACING_TIMEOUT_NOT_APPROVED")
        with self.collector_lock(), self.connect() as db:
            row = self.timeout_receipt(db)
            if (
                not row
                or row["id"] != attempt
                or db.execute(
                    "SELECT 1 FROM racing_attempts WHERE state IN ('reserved','held','unknown') AND id<>?",
                    (attempt,),
                ).fetchone()
            ):
                raise RacingRejected("RACING_TIMEOUT_MISMATCH")
            prior = self.isolated_timeout(db)
            response = self.admission(
                {"action": "isolate_timeout", "id": row["remote_id"], "meetingDay": day}
            )
            if response != {"isolated": True}:
                raise RacingRejected("RACING_TIMEOUT_NOT_CONFIRMED")
            if prior:
                return
            db.execute("BEGIN IMMEDIATE")
            if (
                self.timeout_receipt(db) != row
                or db.execute(
                    "SELECT 1 FROM racing_attempts WHERE state IN ('reserved','held','unknown') AND id<>?",
                    (attempt,),
                ).fetchone()
            ):
                raise RacingRejected("RACING_TIMEOUT_EVIDENCE_CHANGED")
            db.execute(
                "INSERT INTO racing_control VALUES(?,?)",
                (TIMEOUT_KEY, row["remote_id"]),
            )
            db.execute(
                """UPDATE racing_queue SET state='partial',error=NULL
                         WHERE day<>? AND state='held' AND error='DEVELOPMENT_SOURCE_HELD'""",
                (day,),
            )

    @staticmethod
    def layout_receipt(db):
        rows = db.execute(
            """SELECT a.id,a.url,r.remote_id FROM racing_attempts a
               JOIN racing_remote_requests r ON r.local_id=a.id
               JOIN racing_queue q ON q.day=? AND q.venue='ST'
               WHERE a.state='held' AND a.bytes=? AND a.error=?
                 AND a.at>=? AND a.at<? AND q.state='held' AND q.error=a.error""",
            (LAYOUT_DAY, MAX_PAGE, LAYOUT_ERROR, LAYOUT_AT, LAYOUT_AT + 1),
        ).fetchall()
        if len(rows) != 1:
            return None
        parts = urlsplit(result_url(rows[0]["url"]))
        if parts.path != "/en-us/local/information/localresults" or {
            k.lower(): v
            for k, v in parse_qs(parts.query, keep_blank_values=True).items()
        } != {"racedate": ["2026/11/14"], "racecourse": ["ST"], "raceno": ["6"]}:
            return None
        return rows[0]

    def scoped_receipts(self, db):
        timeout = self.isolated_timeout(db)
        marker = db.execute(
            "SELECT value FROM racing_control WHERE key=?", (LAYOUT_KEY,)
        ).fetchone()
        if not marker:
            return timeout, None
        layout = self.layout_receipt(db)
        if not timeout or not layout or layout["remote_id"] != marker[0]:
            raise RacingRejected("RACING_LAYOUT_EVIDENCE_CHANGED")
        return timeout, layout

    @staticmethod
    def other_hold(db, timeout, layout):
        return db.execute(
            """SELECT state,error FROM racing_attempts
               WHERE state IN ('reserved','held','unknown')
                 AND id IS NOT ? AND id IS NOT ? ORDER BY id DESC LIMIT 1""",
            (timeout["id"] if timeout else None, layout["id"] if layout else None),
        ).fetchone()

    def isolate_layout(self, attempt, day):
        # A second, independently scoped exception. Neither ledger settles a
        # request or changes any meeting or publication to apply this action.
        if type(attempt) is not int or day != LAYOUT_DAY:
            raise RacingRejected("RACING_LAYOUT_NOT_APPROVED")
        with self.collector_lock(), self.connect() as db:

            def evidence():
                timeout, prior = self.scoped_receipts(db)
                layout = self.layout_receipt(db)
                if (
                    not timeout
                    or not layout
                    or layout["id"] != attempt
                    or self.other_hold(db, timeout, layout)
                ):
                    raise RacingRejected("RACING_LAYOUT_MISMATCH")
                return timeout, layout, prior

            timeout, layout, prior = evidence()
            ack = self.admission(
                {
                    "action": "isolate_layout",
                    "id": layout["remote_id"],
                    "isolationId": timeout["remote_id"],
                    "meetingDay": day,
                }
            )
            if ack != {"isolated": True}:
                raise RacingRejected("RACING_LAYOUT_NOT_CONFIRMED")
            db.execute("BEGIN IMMEDIATE")
            if evidence() != (timeout, layout, prior):
                raise RacingRejected("RACING_LAYOUT_EVIDENCE_CHANGED")
            if not prior:
                db.execute(
                    "INSERT INTO racing_control VALUES(?,?)",
                    (LAYOUT_KEY, layout["remote_id"]),
                )

    def check_source_hold(self, db, url):
        row, layout = self.scoped_receipts(db)
        if not row:
            return super().check_source_hold(db, url)
        # result_day also rejects calendar, profile and unrelated source routes.
        day = result_day(url)
        args = {k.lower(): v[0] for k, v in parse_qs(urlsplit(url).query).items()}
        if (
            day in {HELD_DAY, LAYOUT_DAY}
            or day >= datetime.now(timezone.utc).date().isoformat()
            or not db.execute(
                "SELECT 1 FROM racing_queue WHERE day=? AND venue=? AND state IN ('pending','partial','refresh')",
                (day, args.get("racecourse")),
            ).fetchone()
            or self.other_hold(db, row, layout)
        ):
            raise RacingRejected("DEVELOPMENT_SOURCE_HELD")

    def reserve(self, url):
        with self.connect() as db:
            row, layout = self.scoped_receipts(db)
            scope = (
                {"isolationId": row["remote_id"], "meetingDay": result_day(url)}
                if row
                else {}
            )
            if layout:
                scope["layoutId"] = layout["remote_id"]
        local = super().reserve(url)
        if os.environ.get("MCP_HK_EDGE_MODE") != "true":
            return local
        remote = uuid.uuid4().hex
        with self.connect() as db:
            db.execute(
                "INSERT INTO racing_remote_requests VALUES(?,?)", (local, remote)
            )
        try:
            result = self.admission({"action": "reserve", "id": remote, **scope})
        except (OSError, ValueError) as exc:
            super().settled(
                local, "unknown", MAX_PAGE, "RACING_ADMISSION_NOT_CONFIRMED"
            )
            raise RacingRejected("RACING_ADMISSION_NOT_CONFIRMED") from exc
        if result.get("allowed") is not True:
            code = result.get("code", "RACING_ADMISSION_NOT_CONFIRMED")
            super().settled(local, "admission_denied", 0, code)
            with self.connect() as db:
                if code == "RACING_DAILY_BUDGET":
                    db.execute(
                        "INSERT OR REPLACE INTO racing_control VALUES(?,?)",
                        ("budget-until", str((int(time.time() // 86400) + 1) * 86400)),
                    )
                elif code == "RACING_SOURCE_HELD":
                    db.execute(
                        "INSERT OR REPLACE INTO racing_control VALUES(?,?)",
                        ("remote-hold", "true"),
                    )
            raise RacingRejected(code)
        return local

    def settled(self, attempt, state, size, error=None, page=None):
        with self.connect() as db:
            row = db.execute(
                "SELECT remote_id FROM racing_remote_requests WHERE local_id=?",
                (attempt,),
            ).fetchone()
        if row:
            try:
                self.admission(
                    {
                        "action": "settle",
                        "id": row[0],
                        "state": state,
                        "bytes": min(size, MAX_PAGE),
                        "code": error,
                    }
                )
            except (OSError, ValueError) as exc:
                raise RacingRejected("RACING_ADMISSION_NOT_CONFIRMED") from exc
        return super().settled(attempt, state, size, error, page)

    def isolate_incomplete_meeting(self, attempt, parser_sha256):
        """Keep incomplete results held while independent meetings can progress."""
        files = Path(__file__).parent / "curated" / "racing"
        actual = hashlib.sha256(
            (files / "public_results.py").read_bytes()
            + (files / "normalize.py").read_bytes()
        ).hexdigest()
        if actual != parser_sha256:
            raise RacingRejected("DEVELOPMENT_FIX_CHECKSUM_MISMATCH")
        code = "PUBLIC_PARTICIPANT_ID_REQUIRED"
        with self.collector_lock(), self.connect() as db:
            row = db.execute(
                "SELECT a.url,a.bytes,r.remote_id FROM racing_attempts a JOIN racing_remote_requests r ON r.local_id=a.id WHERE a.id=? AND a.state='held' AND a.error=?",
                (attempt, code),
            ).fetchone()
            if (
                not row
                or row["bytes"] != MAX_PAGE
                or db.execute(
                    "SELECT 1 FROM racing_attempts WHERE state IN ('reserved','held','unknown') AND id<>?",
                    (attempt,),
                ).fetchone()
            ):
                raise RacingRejected("RACING_HOLD_NOT_ISOLATABLE")
            query = {
                k.lower(): v[0]
                for k, v in parse_qs(urlsplit(result_url(row["url"])).query).items()
            }
            day, venue = query["racedate"].replace("/", "-"), query["racecourse"]
            meeting(day, venue)
            if not db.execute(
                "SELECT 1 FROM racing_queue WHERE day=? AND venue=? AND state='held' AND error=?",
                (day, venue, code),
            ).fetchone():
                raise RacingRejected("RACING_HOLD_MEETING_MISMATCH")
            # This exact error occurs only after a complete HTML response passed
            # status, route, meeting and race checks. Retain its full byte charge.
            result = self.admission(
                {
                    "action": "isolate_incomplete_meeting",
                    "id": row["remote_id"],
                    "evidenceSha256": actual,
                }
            )
            if result.get("isolated") is not True:
                raise RacingRejected("RACING_ISOLATION_NOT_CONFIRMED")
            db.execute("BEGIN IMMEDIATE")
            if (
                db.execute(
                    "UPDATE racing_attempts SET state='meeting_held' WHERE id=? AND state='held' AND error=?",
                    (attempt, code),
                ).rowcount
                != 1
            ):
                raise RacingRejected("RACING_HOLD_CHANGED")
            resumed = db.execute(
                "UPDATE racing_queue SET state='partial',error=NULL WHERE state='held' AND error='DEVELOPMENT_SOURCE_HELD'"
            ).rowcount
            db.execute(
                "INSERT INTO racing_control VALUES(?,?)",
                (
                    f"isolated-meeting:{attempt}",
                    canonical(
                        dict(
                            day=day,
                            venue=venue,
                            parserSha256=actual,
                            code=code,
                            resumed=resumed,
                        )
                    ).decode(),
                ),
            )

    def reconcile_parser_fix(self, attempt, parser_sha256):
        with self.connect() as db:
            if db.execute(
                "SELECT 1 FROM racing_attempts WHERE id=? AND at>=? AND at<? AND error=?",
                (attempt, LAYOUT_AT, LAYOUT_AT + 1, LAYOUT_ERROR),
            ).fetchone():
                raise RacingRejected("RACING_MEETING_ON_HOLD")
            remote = db.execute(
                "SELECT r.remote_id,a.error,a.bytes,a.url,a.state FROM racing_remote_requests r JOIN racing_attempts a ON a.id=r.local_id WHERE r.local_id=?",
                (attempt,),
            ).fetchone()
        files = Path(__file__).parent / "curated" / "racing"
        if (
            parser_sha256
            != hashlib.sha256(
                (files / "public_results.py").read_bytes()
                + (files / "normalize.py").read_bytes()
            ).hexdigest()
        ):
            raise RacingRejected("DEVELOPMENT_FIX_CHECKSUM_MISMATCH")
        if remote:
            if remote["state"] != "held" or remote["error"] not in {
                "PUBLIC_RESULTS_LAYOUT_DRIFT",
                "INVALID_RACING_ID",
                "UNKNOWN_RESULT_CODE",
            }:
                raise RacingRejected("DEVELOPMENT_HOLD_NOT_RECONCILABLE")
            self.admission(
                {
                    "action": "settle",
                    "id": remote[0],
                    "state": "reviewed_parser",
                    "bytes": remote["bytes"],
                    "code": remote["error"],
                }
            )
        super().reconcile_parser_fix(attempt, parser_sha256)
        with self.connect() as db:
            original = db.execute(
                "SELECT url FROM racing_attempts WHERE id=?", (attempt,)
            ).fetchone()
            q = {
                k.lower(): v
                for k, v in parse_qs(urlsplit(original["url"]).query).items()
            }
            if "racedate" in q and "racecourse" in q:
                db.execute(
                    "UPDATE racing_queue SET state='partial',error=NULL WHERE day=? AND venue=? AND state='held'",
                    (q["racedate"][0].replace("/", "-"), q["racecourse"][0]),
                )

    def before_source(self):
        with self.connect() as db:
            # A shared stop is not a failure of the next queued meeting.
            # Leave every job intact until the owning attempt is reconciled.
            try:
                timeout, layout = self.scoped_receipts(db)
            except RacingRejected as exc:
                return {"state": "held", "code": str(exc)}
            if self.other_hold(db, timeout, layout):
                return {"state": "held", "code": "RACING_SOURCE_HELD"}
            values = dict(
                db.execute(
                    "SELECT key,value FROM racing_control WHERE key IN ('budget-until','remote-hold')"
                )
            )
        if float(values.get("budget-until", "0")) > time.time():
            return {"state": "budget_wait"}
        if values.get("remote-hold") and os.environ.get("MCP_HK_EDGE_MODE") == "true":
            status = self.admission({"action": "status"})
            if status.get("unresolved"):
                return {"state": "held", "code": "RACING_SOURCE_HELD"}
            with self.connect() as db:
                db.execute("DELETE FROM racing_control WHERE key='remote-hold'")
        return None

    def publish(self, payload):
        payload = dict(validate_snapshot(payload))
        if payload["meeting"]["date"] == LAYOUT_DAY:
            raise RacingRejected("RACING_MEETING_ON_HOLD")
        if payload["meeting"]["date"] == HELD_DAY:
            with self.connect() as db:
                if self.timeout_receipt(db):
                    raise RacingRejected("RACING_TIMEOUT_NOT_APPROVED")
        payload.pop("version", None)
        payload.pop("sourceLicence", None)
        payload.pop("publicRedistributionEnabled", None)
        payload["coverage"] = dict(
            payload["coverage"],
            unreportedStatusRows=sum(
                f["status"] == "not_reported"
                for r in payload["races"]
                for f in r["results"]
            ),
            declaredRunnerReconciliation="not_yet_verified",
            seasonComplete=False,
            profileCoverage="identity_from_results_only",
            intradayOddsHistory=False,
        )
        payload.update(
            scope="public_factual_results",
            sourceBasis="HKJC public factual results pages",
        )
        result = super().publish(payload)
        with self.connect() as db:
            db.execute(
                "INSERT OR IGNORE INTO racing_publications VALUES(?,'staged',NULL)",
                (result["version"],),
            )
        return result

    def read(self, version=None, day=None, venue=None):
        with self.connect() as db:
            if version:
                row = db.execute(
                    "SELECT 1 FROM racing_publications WHERE version=? AND state='accepted'",
                    (version,),
                ).fetchone()
                if row is None:
                    raise RacingRejected("RACING_VERSION_NOT_FOUND")
            else:
                row = db.execute(
                    "SELECT version FROM racing_accepted WHERE (? IS NULL OR day=?) AND (? IS NULL OR venue=?) ORDER BY day DESC,venue LIMIT 1",
                    (day, day, venue, venue),
                ).fetchone()
                if row is None:
                    raise RacingRejected("RACING_DATA_NOT_READY")
                version = row[0]
        return super().read(version, day, venue)

    def meetings(self, limit=100, after=None):
        if not 1 <= limit <= 100:
            raise RacingRejected("RACING_INVALID_LIMIT")
        with self.connect() as db:
            rows = db.execute(
                "SELECT * FROM racing_accepted WHERE (? IS NULL OR meeting<?) ORDER BY day DESC,venue DESC LIMIT ?",
                (after, after, limit + 1),
            ).fetchall()
        return [
            {
                "meeting": {"id": r["meeting"], "date": r["day"], "venue": r["venue"]},
                "version": r["version"],
                "coverage": json.loads(r["coverage"]),
                "observedAt": r["observed"],
            }
            for r in rows[:limit]
        ]

    def pending(self):
        with self.connect() as db:
            row = db.execute(
                "SELECT s.version FROM racing_snapshots s JOIN racing_current c USING(version) LEFT JOIN racing_publications p USING(version) WHERE s.version LIKE 'racing-results-v1-%' AND (p.state IS NULL OR p.state='staged') ORDER BY s.created LIMIT 1"
            ).fetchone()
        return row[0] if row else self.profiles.pending()

    def raw(self, version):
        return ResultsStore.read(self, version)

    def fingerprint(self):
        from .racing_profiles import TABLES as PROFILE_TABLES

        result = {}
        with self.connect() as db:
            for table in (
                "racing_pages",
                "racing_attempts",
                "racing_snapshots",
                "racing_current",
                "racing_publications",
                "racing_accepted",
                "racing_queue",
                "racing_control",
                "racing_calendar",
                "racing_remote_requests",
                "racing_redirect_inspections",
            ) + PROFILE_TABLES:
                digest = hashlib.sha256()
                count = 0
                # SQLite rows are sorted by their canonical serialization, not a sample.
                for raw in sorted(
                    canonical(dict(row)) for row in db.execute("SELECT * FROM " + table)
                ):
                    digest.update(len(raw).to_bytes(8, "big"))
                    digest.update(raw)
                    count += 1
                result[table] = {"rows": count, "sha256": digest.hexdigest()}
        return result

    def accept_restored(self, restored, version, backup_sha256):
        if version.startswith("racing-profile-v1-"):
            return self.profiles.accept(restored.profiles, version, backup_sha256)
        if self.path == restored.path or not re.fullmatch(
            "[a-f0-9]{64}", backup_sha256
        ):
            raise RacingRejected("RACING_INDEPENDENT_RESTORE_REQUIRED")
        source = self.raw(version)
        if source["meeting"]["date"] in {HELD_DAY, LAYOUT_DAY}:
            raise RacingRejected("RACING_MEETING_ON_HOLD")
        other = restored.raw(version)
        if source != other or self.fingerprint() != restored.fingerprint():
            raise RacingRejected("RACING_RESTORE_MISMATCH")
        proof = {
            "backupSha256": backup_sha256,
            "version": version,
            "sourceTables": self.fingerprint(),
            "raceCount": len(source["races"]),
            "resultRows": source["coverage"]["resultRows"],
            "verifiedAt": datetime.now(timezone.utc).isoformat(),
        }
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute(
                "SELECT version FROM racing_current WHERE meeting=?",
                (source["meeting"]["id"],),
            ).fetchone()
            if not current or current[0] != version:
                raise RacingRejected("RACING_CANDIDATE_SUPERSEDED")
            db.execute(
                "UPDATE racing_publications SET state='accepted',proof=? WHERE version=? AND state='staged'",
                (canonical(proof).decode(), version),
            )
            if (
                db.execute(
                    "SELECT state FROM racing_publications WHERE version=?", (version,)
                ).fetchone()[0]
                != "accepted"
            ):
                raise RacingRejected("RACING_CANDIDATE_NOT_STAGED")
            m = source["meeting"]
            db.execute(
                "INSERT OR REPLACE INTO racing_accepted VALUES(?,?,?,?,?,?)",
                (
                    m["id"],
                    m["date"],
                    m["venue"],
                    version,
                    source["observedAt"],
                    canonical(source["coverage"]).decode(),
                ),
            )
            db.execute(
                "UPDATE racing_queue SET state='accepted',error=NULL WHERE day=? AND venue=?",
                (m["date"], m["venue"]),
            )
        return proof

    def import_bundle(self, bundle):
        snapshot = dict(bundle["snapshot"])
        if snapshot.get("meeting", {}).get("date") in {LAYOUT_DAY, HELD_DAY}:
            raise RacingRejected("RACING_MEETING_ON_HOLD")
        version = snapshot.pop("version")
        if version != "private-results-v1-" + checksum(snapshot):
            raise RacingRejected("RACING_IMPORT_CHECKSUM")
        validate_snapshot(snapshot)
        pages = bundle.get("pages", [])
        attempts = bundle.get("attempts", [])
        if len(pages) > 200 or len(attempts) > 200:
            raise RacingRejected("RACING_IMPORT_LIMIT")
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            for a in attempts:
                if a["state"] not in {
                    "success",
                    "reviewed_parser",
                    "reviewed_layout",
                    "reviewed_input",
                }:
                    raise RacingRejected("RACING_IMPORT_UNSETTLED")
                source_url(a["url"])
                if not 0 <= a["bytes"] <= MAX_PAGE:
                    raise RacingRejected("RACING_IMPORT_LIMIT")
                if not db.execute(
                    "SELECT 1 FROM racing_attempts WHERE at=? AND url=?",
                    (a["at"], a["url"]),
                ).fetchone():
                    db.execute(
                        "INSERT INTO racing_attempts(at,url,state,bytes,error) VALUES(?,?,?,?,?)",
                        (a["at"], a["url"], a["state"], a["bytes"], a.get("error")),
                    )
            for p in pages:
                result_url(p["url"])
                utc(p["observed"])
                if (
                    not re.fullmatch("[a-f0-9]{64}", p["sha256"])
                    or not 0 < p["bytes"] <= MAX_PAGE
                ):
                    raise RacingRejected("RACING_IMPORT_CAPTURE")
                parsed = json.loads(p["payload"])
                if parsed["meeting"] != snapshot["meeting"]:
                    raise RacingRejected("RACING_IMPORT_CAPTURE")
                db.execute(
                    "INSERT OR IGNORE INTO racing_pages VALUES(?,?,?,?,?)",
                    (p["url"], p["observed"], p["sha256"], p["bytes"], p["payload"]),
                )
        return self.publish(snapshot)

    def enqueue(self, meetings, refresh=False):
        if not 1 <= len(meetings) <= 100:
            raise RacingRejected("RACING_QUEUE_LIMIT")
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            for m in meetings:
                meeting(m["date"], m["venue"])
                if refresh and (
                    m["date"] == LAYOUT_DAY
                    or (m["date"] == HELD_DAY and self.timeout_receipt(db))
                ):
                    raise RacingRejected("RACING_MEETING_ON_HOLD")
                if date.fromisoformat(m["date"]) > datetime.now(timezone.utc).date():
                    raise RacingRejected("COMPLETED_PAST_MEETING_REQUIRED")
                accepted = db.execute(
                    "SELECT 1 FROM racing_accepted WHERE meeting=?",
                    (meeting(m["date"], m["venue"]),),
                ).fetchone()
                if refresh:
                    db.execute(
                        "INSERT INTO racing_queue VALUES(?,?,'refresh',NULL,?) ON CONFLICT(day,venue) DO UPDATE SET state='refresh',error=NULL,updated=excluded.updated",
                        (m["date"], m["venue"], time.time()),
                    )
                else:
                    db.execute(
                        "INSERT OR IGNORE INTO racing_queue VALUES(?,?,?,NULL,?)",
                        (
                            m["date"],
                            m["venue"],
                            "accepted" if accepted else "pending",
                            time.time(),
                        ),
                    )
                if refresh:
                    key = "refresh:" + m["date"] + ":" + m["venue"]
                    db.execute(
                        "INSERT OR REPLACE INTO racing_control VALUES(?,?)",
                        (key, datetime.now(timezone.utc).isoformat()),
                    )

    def queue_dividend_recapture(self):
        """One checkpointed recapture per meeting/parser through the existing queue.

        No reads or accepted-pointer changes. An explicit refresh (including July
        15) or pending recovery takes precedence. Missing tables after this pass
        require changed source/parser evidence, never repeated blind recapture.
        """
        parser = dividend_parser_hash()
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if (
                db.execute(
                    "SELECT 1 FROM racing_control WHERE key LIKE 'refresh:%' LIMIT 1"
                ).fetchone()
                or db.execute(
                    "SELECT 1 FROM racing_publications p JOIN racing_current c USING(version) WHERE p.state='staged' LIMIT 1"
                ).fetchone()
                or db.execute(
                    "SELECT 1 FROM racing_profile_versions WHERE state='staged' LIMIT 1"
                ).fetchone()
                or db.execute(
                    "SELECT 1 FROM racing_attempts WHERE state IN ('unknown','reserved','held') LIMIT 1"
                ).fetchone()
            ):
                return {
                    "state": "deferred_existing_owner_or_hold",
                    "providerRequests": 0,
                }
            rows = db.execute(
                "SELECT a.meeting,a.day,a.venue,a.version FROM racing_accepted a JOIN racing_snapshots s USING(version) JOIN racing_queue q ON q.day=a.day AND q.venue=a.venue WHERE q.state='accepted' AND EXISTS(SELECT 1 FROM json_each(s.payload,'$.races') r WHERE coalesce(json_extract(r.value,'$.dividends.state'),'not_extracted')<>'observed') AND NOT EXISTS(SELECT 1 FROM racing_control c WHERE c.key='dividend-recapture:'||a.meeting AND c.value=?) ORDER BY (a.day BETWEEN '2025-09-01' AND '2026-08-31') DESC,a.day,a.venue LIMIT 1",
                (parser,),
            ).fetchall()
            if not rows:
                return {"state": "unchanged", "providerRequests": 0}
            row = rows[0]
            db.execute(
                "UPDATE racing_queue SET state='refresh',error=NULL,updated=? WHERE day=? AND venue=? AND state='accepted'",
                (time.time(), row["day"], row["venue"]),
            )
            db.execute(
                "INSERT INTO racing_control VALUES(?,?)",
                (
                    "refresh:" + row["day"] + ":" + row["venue"],
                    datetime.now(timezone.utc).isoformat(),
                ),
            )
            db.execute(
                "INSERT OR REPLACE INTO racing_control VALUES(?,?)",
                ("dividend-recapture:" + row["meeting"], parser),
            )
            return {
                "state": "queued",
                "meeting": row["meeting"],
                "baseVersion": row["version"],
                "parserSha256": parser,
                "providerRequests": 0,
                "acceptedPointerChanged": False,
            }

    def calendar(self, year, month, client=None):
        if (
            not 1970 <= year <= datetime.now(timezone.utc).year + 1
            or not 1 <= month <= 12
        ):
            raise RacingRejected("RACING_FIXTURE_PERIOD")
        period = f"{year:04d}-{month:02d}"
        parsed, receipt = CalendarCollector(self, refresh=True).month(
            year, month, client
        )
        with self.connect() as db:
            db.execute(
                "INSERT OR REPLACE INTO racing_calendar VALUES(?,?,?,?,?)",
                (
                    period,
                    receipt["observed"],
                    parsed["state"],
                    canonical(parsed).decode(),
                    canonical(receipt).decode(),
                ),
            )
        eligible = [
            m
            for m in parsed["meetings"]
            if date.fromisoformat(m["date"]) < datetime.now(timezone.utc).date()
            and m["plannedRaces"] > 0
        ]
        if eligible:
            self.enqueue(eligible)
        # Recheck only the two most recent accepted meetings within fourteen days.
        # The persisted refresh cutoff prevents mixing old and newly fetched locales.
        now = datetime.now(timezone.utc)
        for accepted in self.meetings(limit=2):
            m = accepted["meeting"]
            if (now - utc(accepted["observedAt"])).total_seconds() >= 86400 and 0 <= (
                now.date() - date.fromisoformat(m["date"])
            ).days <= 14:
                with self.connect() as db:
                    job = db.execute(
                        "SELECT state FROM racing_queue WHERE day=? AND venue=?",
                        (m["date"], m["venue"]),
                    ).fetchone()
                if not job or job["state"] in {"accepted", "staged"}:
                    self.enqueue([m], True)
        return {
            "period": period,
            "state": parsed["state"],
            "sourceMeetings": len(parsed["meetings"]),
            "eligibleMeetings": len(eligible),
        }

    def queue_retained(self, today):
        # A source hold may span month-end. Reconcile only dated fixtures
        # from retained, available calendars. Never re-open an existing
        # job (including a hold), infer a cancellation or request a page.
        with self.connect() as db:
            missing = db.execute(
                """
                SELECT json_extract(m.value,'$.date') AS day,
                       json_extract(m.value,'$.venue') AS venue
                FROM racing_calendar c, json_each(c.payload,'$.meetings') m
                WHERE c.state='available' AND json_extract(m.value,'$.date')<?
                  AND substr(json_extract(m.value,'$.date'),1,7)=c.period
                  AND json_type(m.value,'$.plannedRaces')='integer'
                  AND json_extract(m.value,'$.plannedRaces')>0
                  AND NOT EXISTS (
                    SELECT 1 FROM racing_queue q
                    WHERE q.day=json_extract(m.value,'$.date')
                      AND q.venue=json_extract(m.value,'$.venue')
                  )
                ORDER BY day DESC, venue LIMIT 16
                """,
                (today.isoformat(),),
            ).fetchall()
        if missing:
            self.enqueue([{"date": r["day"], "venue": r["venue"]} for r in missing])

    def discover_due(self, client=None):
        now = datetime.now(timezone.utc)
        period = now.strftime("%Y-%m")
        with self.connect() as db:
            previous = db.execute(
                "SELECT observed,payload FROM racing_calendar WHERE period=?", (period,)
            ).fetchone()
        if previous and (now - utc(previous["observed"])).total_seconds() < 86400:
            eligible = [
                m
                for m in json.loads(previous["payload"])["meetings"]
                if date.fromisoformat(m["date"]) < now.date() and m["plannedRaces"] > 0
            ]
            if eligible:
                self.enqueue(eligible)
            self.queue_retained(now.date())
            return {"state": "unchanged"}
        return self.calendar(now.year, now.month, client)

    def retry_isolated_meeting(self, attempt, transform, client=None):
        files = Path(__file__).parent / "curated" / "racing"
        digest = hashlib.sha256(
            (files / "public_results.py").read_bytes()
            + (files / "normalize.py").read_bytes()
        ).hexdigest()
        if digest != transform:
            raise RacingRejected("DEVELOPMENT_FIX_CHECKSUM_MISMATCH")
        with self.connect() as db:
            proof = db.execute(
                "SELECT value FROM racing_control WHERE key=?",
                (f"isolated-meeting:{attempt}",),
            ).fetchone()
            if not proof:
                raise RacingRejected("ISOLATION_RECEIPT_REQUIRED")
            record = json.loads(proof["value"])
            if (
                record["code"] != "PUBLIC_PARTICIPANT_ID_REQUIRED"
                or record["parserSha256"] == digest
            ):
                raise RacingRejected("REVISED_IDENTITY_PARSER_REQUIRED")
            target = (record["day"], record["venue"])
        return self.advance(40, client, isolated=target)

    def advance(self, max_requests=1, client=None, *, isolated=None):
        blocked = self.before_source()
        if blocked:
            return blocked
        with self.connect() as db:
            if isolated:
                job = db.execute(
                    "SELECT * FROM racing_queue WHERE day=? AND venue=? AND state='held' AND error='PUBLIC_PARTICIPANT_ID_REQUIRED'",
                    isolated,
                ).fetchone()
                if not job:
                    raise RacingRejected("ISOLATED_MEETING_NOT_HELD")
            else:
                job = db.execute(
                    "SELECT * FROM racing_queue WHERE state IN ('pending','partial','refresh') ORDER BY day DESC,venue LIMIT 1"
                ).fetchone()
        if not job:
            return {"state": "unchanged"}
        try:
            key = "refresh:" + job["day"] + ":" + job["venue"]
            with self.connect() as db:
                refresh = db.execute(
                    "SELECT value FROM racing_control WHERE key=?", (key,)
                ).fetchone()
            collector = PilotCollector(
                self,
                client,
                max_requests=max_requests,
                refresh_after=refresh[0] if refresh else None,
            )
            snapshot = collector.collect(job["day"], job["venue"])
            state, error = "staged", None
            result = {
                "state": state,
                "version": snapshot["version"],
                "requests": collector.attempts,
            }
            with self.connect() as db:
                if refresh:
                    # An existing explicit refresh already exercises this parser;
                    # do not schedule a duplicate recapture after it completes.
                    db.execute(
                        "INSERT OR REPLACE INTO racing_control VALUES(?,?)",
                        (
                            "dividend-recapture:" + meeting(job["day"], job["venue"]),
                            dividend_parser_hash(),
                        ),
                    )
                db.execute("DELETE FROM racing_control WHERE key=?", (key,))
        except RacingRejected as exc:
            error = str(exc)
            state = (
                "partial"
                if error
                in {
                    "DEVELOPMENT_RUN_BUDGET",
                    "DEVELOPMENT_DAILY_BUDGET",
                    "RACING_DAILY_BUDGET",
                    "RACING_SOURCE_HELD",
                }
                else "held"
            )
            result = {"state": state, "code": error}
        with self.connect() as db:
            db.execute(
                "UPDATE racing_queue SET state=?,error=?,updated=? WHERE day=? AND venue=?",
                (state, error, time.time(), job["day"], job["venue"]),
            )
        return result
