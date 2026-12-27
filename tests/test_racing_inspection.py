"""Diagnostic admission does not clear controls, follow routes or publish facts."""

import hashlib
import json
import time
import io
import tarfile

import httpx
import pytest

from test_racing_public import service as base_service
from mcp_open_data_hk.api import create_app

from mcp_open_data_hk.racing_store import RacingStore
from mcp_open_data_hk.racing_inspection import (
    inspect_redirect,
    location_metadata,
    location_shape,
)
from mcp_open_data_hk.curated.racing.policy import RacingRejected

URL = "https://racing.hkjc.com/en-us/local/information/localresults?racedate=2026/07/15&Racecourse=HV"
REFERENCE = "a" * 32
service = base_service


@pytest.fixture
def model(tmp_path, monkeypatch):
    store = RacingStore(tmp_path / "racing.sqlite3")
    monkeypatch.setenv("MCP_HK_EDGE_MODE", "true")
    with store.connect() as db:
        old = db.execute(
            "INSERT INTO racing_attempts(at,url,state,error) VALUES(?,?,'held','DEVELOPMENT_HTTP_302')",
            (time.time(), URL),
        ).lastrowid
        db.execute("INSERT INTO racing_remote_requests VALUES(?,?)", (old, REFERENCE))
    calls = []

    def admission(body):
        calls.append(body)
        return (
            {"allowed": True}
            if body["action"] in {"inspect_redirect", "inspect_redirect_shape"}
            else {"settled": True}
        )

    monkeypatch.setattr(store, "admission", admission)
    return store, old, calls


def test_inspects_only_exact_recorded_url_once_without_follow_or_hold_change(model):
    store, old, calls = model
    requests = []
    target = "/racing/information/English/Racing/LocalResults.aspx?RaceDate=2026/07/15&Racecourse=HV"

    def handler(request):
        requests.append(str(request.url))
        assert "authorization" not in request.headers
        return httpx.Response(302, content=b"moved", headers={"location": target})

    result = inspect_redirect(
        store,
        old,
        httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=True),
    )
    assert (
        requests == [URL]
        and result["providerRequests"] == 1
        and result["originalHoldRetained"]
    )
    assert (
        result["responseStatus"] == 302
        and result["state"] == "received"
        and result["settlementConfirmed"]
    )
    assert result["bodySha256"] == hashlib.sha256(b"moved").hexdigest()
    assert "LocalResults.aspx" in result["location"]
    assert calls[0]["referenceId"] == REFERENCE and calls[1]["action"] == "settle"
    with store.connect() as db:
        assert (
            db.execute(
                "SELECT state,error FROM racing_attempts WHERE id=?", (old,)
            ).fetchone()["state"]
            == "held"
        )
        assert (
            json.loads(
                db.execute(
                    "SELECT payload FROM racing_redirect_inspections"
                ).fetchone()[0]
            )
            == result
        )
        assert db.execute("SELECT count(*) FROM racing_accepted").fetchone()[0] == 0
    with pytest.raises(RacingRejected, match="ALREADY_RECORDED"):
        inspect_redirect(store, old)
    assert len(requests) == 1


def test_denial_or_unknown_is_not_locally_eligible(model):
    store, old, calls = model
    for code in (
        "DEVELOPMENT_HTTP_403",
        "SOURCE_HTTP_429",
        "DEVELOPMENT_REQUEST_UNCERTAIN",
    ):
        with store.connect() as db:
            db.execute("UPDATE racing_attempts SET error=? WHERE id=?", (code, old))
        with pytest.raises(RacingRejected, match="NOT_ELIGIBLE"):
            inspect_redirect(store, old)
    assert calls == []


def test_no_durable_admission_means_zero_provider_dispatch(model, monkeypatch):
    store, old, calls = model
    monkeypatch.setattr(
        store,
        "admission",
        lambda body: {"allowed": False, "code": "RACING_DAILY_BUDGET"},
    )
    client = httpx.Client(
        transport=httpx.MockTransport(
            lambda _: pytest.fail("No source dispatch allowed")
        )
    )
    result = inspect_redirect(store, old, client)
    assert result["providerRequests"] == 0 and result["state"] == "admission_denied"
    with store.connect() as db:
        assert (
            db.execute(
                "SELECT state FROM racing_attempts WHERE id=?", (old,)
            ).fetchone()[0]
            == "held"
        )


def test_response_timeout_is_preserved_unknown_without_second_source_request(model):
    store, old, calls = model
    requests = []

    def handler(request):
        requests.append(str(request.url))
        raise httpx.ReadTimeout("fixture")

    result = inspect_redirect(
        store, old, httpx.Client(transport=httpx.MockTransport(handler))
    )
    assert (
        result["state"] == "unknown"
        and not result["settlementConfirmed"]
        and len(requests) == 1
    )
    with pytest.raises(RacingRejected, match="ALREADY_RECORDED"):
        inspect_redirect(store, old)
    assert len(calls) == 1


def test_shape_requires_completed_opaque_302_then_permits_only_one_instrumented_read(
    model,
):
    store, old, calls = model
    target = "http://racing.hkjc.com/racing/NoInformation.aspx?code=secret"
    with pytest.raises(RacingRejected, match="PRIOR_PROOF_REQUIRED"):
        inspect_redirect(store, old, shape=True)

    def client():
        return httpx.Client(
            transport=httpx.MockTransport(
                lambda _: httpx.Response(
                    302, content=b"moved", headers={"location": target}
                )
            )
        )

    first = inspect_redirect(store, old, client())
    assert first["location"] is None
    with pytest.raises(RacingRejected, match="PRIOR_PROOF_REQUIRED"):
        inspect_redirect(store, old, shape=True)
    # An actual pre-shape receipt had only the hash; preserve that historical form.
    legacy = dict(first)
    legacy.pop("locationShape")
    with store.connect() as db:
        db.execute(
            "UPDATE racing_redirect_inspections SET payload=? WHERE inspection_attempt=?",
            (json.dumps(legacy), first["inspectionAttempt"]),
        )
    second = inspect_redirect(store, old, client(), shape=True)
    assert (
        second["inspectionKind"] == "routing_shape"
        and second["locationShape"]["scheme"] == "http"
        and second["locationShape"]["path"] == "/racing/NoInformation.aspx"
    )
    assert (
        "secret" not in json.dumps(second)
        and calls[2]["action"] == "inspect_redirect_shape"
    )
    with pytest.raises(RacingRejected, match="ALREADY_RECORDED"):
        inspect_redirect(store, old, shape=True)
    with store.connect() as db:
        assert (
            db.execute(
                "SELECT state FROM racing_attempts WHERE id=?", (old,)
            ).fetchone()[0]
            == "held"
        )


def test_shape_masks_opaque_path_and_values_without_hiding_static_error_route():
    shape = location_shape(
        URL,
        "https://racing.hkjc.com/racing/abcdefghijklmnopqrstuvwxyz012345/InfoSecretCredential.aspx?token=secret&code=other",
    )
    assert (
        "secret" not in json.dumps(shape).lower()
        and "[redacted]" in shape["path"]
        and shape["queryKeys"] == ["code", "token"]
    )
    assert location_shape(URL, None)["present"] is False


def test_new_denial_is_an_additional_hold_not_a_successful_inspection(model):
    store, old, calls = model
    result = inspect_redirect(
        store,
        old,
        httpx.Client(
            transport=httpx.MockTransport(
                lambda _: httpx.Response(403, content=b"blocked")
            )
        ),
    )
    assert (
        result["responseStatus"] == 403
        and result["accountingState"] == "held"
        and not result["settlementConfirmed"]
    )
    with store.connect() as db:
        assert (
            db.execute(
                "SELECT count(*) FROM racing_attempts WHERE state='held'"
            ).fetchone()[0]
            == 2
        )


@pytest.mark.asyncio
async def test_operator_returns_real_checkpoint_with_separate_inspection_metadata(
    service, monkeypatch
):
    token = "inspection-test-only-credential-at-least-32-bytes"
    monkeypatch.setenv("MCP_HK_OPS_TOKEN", token)
    metadata = {
        "state": "received",
        "originalAttempt": 298,
        "originalHoldRetained": True,
        "providerRequests": 1,
    }
    monkeypatch.setattr(
        "mcp_open_data_hk.racing_inspection.inspect_redirect", lambda *_: metadata
    )
    app = create_app(service)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app), base_url="http://localhost"
    ) as c:
        assert (
            await c.post(
                "/__ops/racing", json={"action": "inspect_redirect", "attempt": 298}
            )
        ).status_code == 404
        response = await c.post(
            "/__ops/racing",
            headers={"Authorization": "Bearer " + token},
            json={"action": "inspect_redirect", "attempt": 298},
        )
    assert (
        response.status_code == 200
        and json.loads(response.headers["x-racing-inspection"]) == metadata
    )
    assert (
        hashlib.sha256(response.content).hexdigest()
        == response.headers["x-snapshot-sha256"]
    )
    with tarfile.open(fileobj=io.BytesIO(response.content), mode="r:gz") as archive:
        assert "database.sqlite3" in archive.getnames()


@pytest.mark.parametrize(
    "location",
    [
        "https://example.invalid/private?token=secret",
        "https://racing.hkjc.com/login?token=secret",
        "https://racing.hkjc.com/session/secret",
        "https://user:secret@racing.hkjc.com/x",
        "https://racing.hkjc.com/x?RaceDate=2026/07/15&racedate=2026/07/16",
    ],
)
def test_location_does_not_leak_credentials_or_unknown_query_values(location):
    metadata = location_metadata(URL, location)
    assert metadata["location"] is None and "secret" not in json.dumps(metadata)


def test_isolation_keeps_incomplete_meeting_and_charge_and_rejects_http_hold(model):
    import hashlib
    from pathlib import Path
    from mcp_open_data_hk.curated.racing import public_results, normalize

    store, old, calls = model
    digest = hashlib.sha256(
        Path(public_results.__file__).read_bytes()
        + Path(normalize.__file__).read_bytes()
    ).hexdigest()
    with pytest.raises(RacingRejected, match="NOT_ISOLATABLE"):
        store.isolate_incomplete_meeting(old, digest)
    with store.connect() as db:
        db.execute(
            "UPDATE racing_attempts SET error='PUBLIC_PARTICIPANT_ID_REQUIRED' WHERE id=?",
            (old,),
        )
        db.execute(
            "INSERT INTO racing_queue VALUES('2026-07-15','HV','held','PUBLIC_PARTICIPANT_ID_REQUIRED',0)"
        )
        db.execute(
            "INSERT INTO racing_queue VALUES('2026-07-16','ST','held','DEVELOPMENT_SOURCE_HELD',0)"
        )
    with pytest.raises(RacingRejected, match="CHECKSUM"):
        store.isolate_incomplete_meeting(old, "a" * 64)
    assert not calls
    store.admission = lambda body: {"isolated": True}
    store.isolate_incomplete_meeting(old, digest)
    with store.connect() as db:
        assert tuple(
            db.execute("SELECT state,bytes,error FROM racing_attempts").fetchone()
        ) == ("meeting_held", 409600, "PUBLIC_PARTICIPANT_ID_REQUIRED")
        assert [
            r[0] for r in db.execute("SELECT state FROM racing_queue ORDER BY day")
        ] == ["held", "partial"]
        assert db.execute("SELECT count(*) FROM racing_accepted").fetchone()[0] == 0


def test_isolated_meeting_retry_requires_new_parser_and_targets_only_that_day(
    model, monkeypatch
):
    from pathlib import Path
    from mcp_open_data_hk.curated.racing import public_results, normalize
    from test_racing_prototype import client

    store, old, _ = model
    monkeypatch.delenv("MCP_HK_EDGE_MODE")
    monkeypatch.setattr(
        "mcp_open_data_hk.curated.racing.prototype_store.time.sleep", lambda _: None
    )
    sha = hashlib.sha256(
        Path(public_results.__file__).read_bytes()
        + Path(normalize.__file__).read_bytes()
    ).hexdigest()
    with pytest.raises(RacingRejected, match="CHECKSUM"):
        store.retry_isolated_meeting(old, "0" * 64)
    with pytest.raises(RacingRejected, match="ISOLATION_RECEIPT_REQUIRED"):
        store.retry_isolated_meeting(old, sha)
    with store.connect() as db:
        db.execute(
            "UPDATE racing_attempts SET state='meeting_held',error='PUBLIC_PARTICIPANT_ID_REQUIRED' WHERE id=?",
            (old,),
        )
        db.execute(
            "INSERT INTO racing_queue VALUES('2026-10-21','HV','held','PUBLIC_PARTICIPANT_ID_REQUIRED',0)"
        )
        db.execute(
            "INSERT INTO racing_queue VALUES('2026-11-01','ST','pending',NULL,0)"
        )
        db.execute(
            "INSERT INTO racing_control VALUES(?,?)",
            (
                f"isolated-meeting:{old}",
                json.dumps(
                    {
                        "day": "2026-10-21",
                        "venue": "HV",
                        "code": "PUBLIC_PARTICIPANT_ID_REQUIRED",
                        "parserSha256": "f" * 64,
                    }
                ),
            ),
        )
    assert store.retry_isolated_meeting(old, sha, client())["state"] == "staged"
    with store.connect() as db:
        assert (
            db.execute(
                "select state from racing_queue where day='2026-11-01'"
            ).fetchone()[0]
            == "pending"
        )
        assert db.execute("select count(*) from racing_accepted").fetchone()[0] == 0
    with pytest.raises(RacingRejected, match="ISOLATED_MEETING_NOT_HELD"):
        store.retry_isolated_meeting(old, sha, client())


def timeout_fixture(store, attempt):
    url = "https://racing.hkjc.com/en-us/local/information/localresults?racedate=2026/11/22&Racecourse=ST&RaceNo=7"
    with store.connect() as db:
        db.execute(
            "UPDATE racing_attempts SET at=1797781036.28,url=?,state='unknown',error='ConnectTimeout' WHERE id=?",
            (url, attempt),
        )
        db.execute(
            "INSERT INTO racing_queue VALUES('2026-11-22','ST','held','DEVELOPMENT_REQUEST_UNKNOWN',0)"
        )
        db.execute(
            "INSERT INTO racing_queue VALUES('2026-11-18','HV','held','DEVELOPMENT_SOURCE_HELD',0)"
        )
        db.execute(
            "INSERT INTO racing_queue VALUES('2026-11-14','ST','held','HTTP_403',0)"
        )
    return url


def test_transport_isolation_keeps_full_charge_day_and_other_holds(model):
    store, attempt, calls = model
    url = timeout_fixture(store, attempt)

    def approved(body):
        calls.append(body)
        return (
            {"isolated": True}
            if body["action"] == "isolate_timeout"
            else {"allowed": True}
        )

    store.admission = approved
    with pytest.raises(RacingRejected):
        store.isolate_timeout(attempt, "2026-11-18")
    assert not calls
    for _ in range(2):
        store.isolate_timeout(attempt, "2026-11-22")
    assert store.before_source() is None
    with store.connect() as db:
        assert list(
            map(
                tuple,
                db.execute("SELECT day,state,error FROM racing_queue ORDER BY day"),
            )
        ) == [
            ("2026-11-14", "held", "HTTP_403"),
            ("2026-11-18", "partial", None),
            ("2026-11-22", "held", "DEVELOPMENT_REQUEST_UNKNOWN"),
        ]
        assert tuple(
            db.execute("SELECT state,error,bytes FROM racing_attempts").fetchone()
        ) == ("unknown", "ConnectTimeout", 409600)
    for bad in [
        url,
        url.replace("RaceNo=7", "RaceNo=8"),
        url.replace("en-us", "zh-hk"),
        url.replace("localresults", "archive/localresults"),
        "https://racing.hkjc.com/en-us/local/information/fixture",
    ]:
        with pytest.raises(RacingRejected):
            store.reserve(bad)
    with pytest.raises(RacingRejected):
        store.enqueue([{"date": "2026-11-22", "venue": "ST"}], refresh=True)
    assert len(calls) == 2
    with pytest.raises(RacingRejected):
        store.reserve(url.replace("/11/22", "/11/14"))
    other = store.reserve(url.replace("/11/22", "/11/18").replace("ST", "HV"))
    assert (
        calls[-1]["meetingDay"] == "2026-11-18"
        and calls[-1]["isolationId"] == REFERENCE
    )
    assert store.before_source()["state"] == "held"
    store.settled(other, "unknown", 409600, "ReadTimeout")
    assert store.before_source()["state"] == "held"
    with pytest.raises(RacingRejected):
        store.isolate_timeout(attempt, "2026-11-22")


def test_remote_timeout_isolation_interrupted_or_unconfirmed_stays_held(model):
    store, attempt, calls = model
    timeout_fixture(store, attempt)
    prior = store.fingerprint()
    with pytest.raises(RacingRejected):
        store.isolate_timeout(attempt, "2026-11-22")
    assert prior == store.fingerprint() and store.before_source()["state"] == "held"

    def fail(body):
        raise TimeoutError()

    store.admission = fail
    with pytest.raises(TimeoutError):
        store.isolate_timeout(attempt, "2026-11-22")
    assert prior == store.fingerprint() and store.before_source()["state"] == "held"


@pytest.mark.parametrize(
    "field,value",
    [("error", "ReadTimeout"), ("bytes", 1), ("at", 0), ("state", "held")],
)
def test_changed_timeout_evidence_cannot_be_isolated(model, field, value):
    store, attempt, calls = model
    timeout_fixture(store, attempt)
    with store.connect() as db:
        db.execute(
            "UPDATE racing_attempts SET " + field + "=? WHERE id=?", (value, attempt)
        )
    with pytest.raises(RacingRejected):
        store.isolate_timeout(attempt, "2026-11-22")
    assert not calls


def paired_fixture(model):
    store, attempt, calls = model
    url = timeout_fixture(store, attempt)
    store.admission = lambda _: {"isolated": True}
    store.isolate_timeout(attempt, "2026-11-22")
    other = url.replace("11/22", "11/14").replace("RaceNo=7", "RaceNo=6")
    with store.connect() as db:
        db.execute(
            "UPDATE racing_queue SET error='PUBLIC_RESULTS_LAYOUT_DRIFT' WHERE day='2026-11-14'"
        )
        num = db.execute(
            "INSERT INTO racing_attempts(at,url,state,error) VALUES(?,?,'held','PUBLIC_RESULTS_LAYOUT_DRIFT')",
            (1798283536.3181016, other),
        ).lastrowid
        db.execute("INSERT INTO racing_remote_requests VALUES(?,?)", (num, "b" * 32))

    def admit(body):
        calls.append(body)
        return (
            {"isolated": True}
            if body["action"] == "isolate_layout"
            else {"allowed": True}
        )

    store.admission = admit
    return store, num, url, other, calls


def test_paired_scope_blocks_both_meetings_and_any_new_hold(model):
    store, num, url, other, calls = paired_fixture(model)
    assert store.before_source()["state"] == "held"
    before = store.fingerprint()
    for bad in [(num + 1, "2026-11-14"), (num, "2026-11-22"), (True, "2026-11-14")]:
        with pytest.raises(RacingRejected):
            store.isolate_layout(*bad)
    assert not calls
    for _ in range(2):
        store.isolate_layout(num, "2026-11-14")
    assert store.before_source() is None
    after = store.fingerprint()
    assert [k for k, v in before.items() if v != after[k]] == ["racing_control"]
    for held in [
        url,
        other,
        other.replace("en-us", "zh-hk"),
        other.replace("RaceNo=6", "RaceNo=1"),
    ]:
        with pytest.raises(RacingRejected):
            store.reserve(held)
    with pytest.raises(RacingRejected):
        store.enqueue([{"date": "2026-11-14", "venue": "ST"}], refresh=True)
    with pytest.raises(RacingRejected, match="MEETING_ON_HOLD"):
        store.reconcile_parser_fix(num, "0" * 64)
    assert len(calls) == 2
    k = store.reserve(url.replace("11/22", "11/18").replace("ST", "HV"))
    assert calls[-1]["layoutId"] == "b" * 32 and calls[-1]["isolationId"] == REFERENCE
    assert store.before_source()["state"] == "held"
    store.settled(k, "held", 409600, "HTTP_403")
    assert store.before_source()["state"] == "held"
    with pytest.raises(RacingRejected):
        store.isolate_layout(num, "2026-11-14")


@pytest.mark.parametrize(
    "change",
    [
        "bytes=1",
        "at=0",
        "error='HTTP_400'",
        "url=replace(url,'RaceNo=6','RaceNo=7')",
        "url=replace(url,'en-us','zh-hk')",
    ],
)
def test_layout_refuses_other_evidence(model, change):
    store, num, _, _, calls = paired_fixture(model)
    with store.connect() as db:
        db.execute("UPDATE racing_attempts SET " + change + " WHERE id=?", (num,))
    with pytest.raises(RacingRejected):
        store.isolate_layout(num, "2026-11-14")
    assert not calls and store.before_source()["state"] == "held"


def test_layout_loss_or_later_divergence_stops_admission(model):
    store, num, _, _, _ = paired_fixture(model)
    valid = store.admission
    store.admission = lambda _: {"isolated": False}
    with pytest.raises(RacingRejected):
        store.isolate_layout(num, "2026-11-14")
    assert store.before_source()["state"] == "held"
    store.admission = valid
    store.isolate_layout(num, "2026-11-14")
    with store.connect() as db:
        db.execute("UPDATE racing_attempts SET bytes=1 WHERE id=?", (num,))
    assert store.before_source()["state"] == "held"
