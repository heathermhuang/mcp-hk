"""LegCo metadata and Atom feeds. All data are synthetic and tests stay offline."""

import pytest

from mcp_open_data_hk.contracts import DomainError
from mcp_open_data_hk.resource_serializations import read
from mcp_open_data_hk.resource_formats import parse

DATASET = "legco-billsdb-bills-database"
URL = "https://app.legco.gov.hk/BillsDB/odata/Vbills?$filter=term%20eq%208"
XML = {"datasetId": DATASET, "url": URL + "&$format=xml", "format": "XML"}
ENTRY = """<entry><id>example</id><content type="application/xml"><m:properties>
<d:sequence m:type="Edm.Int32">001</d:sequence>
<d:subject>法案</d:subject><d:comment m:null="true"/>
</m:properties></content></entry>"""


def feed(items, count=None):
    header = "" if count is None else f"<m:count>{count}</m:count>"
    return (
        """<feed xmlns="http://www.w3.org/2005/Atom"
     xmlns:d="http://schemas.microsoft.com/ado/2007/08/dataservices"
     xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata">
     <id>test</id><title>Example</title>"""
        + header
        + items
        + "</feed>"
    ).encode()


def test_top_level_records_and_empty_feed():
    for n in [0, 1, 2]:
        body = feed(ENTRY * n, n)
        rows, meta = read(XML, body) or parse(body, "XML")
        assert rows == [{"sequence": "001", "subject": "法案", "comment": None}] * n
        assert meta["profileRowCount"] == meta["declaredCount"] == n


def test_expanded_record_is_not_an_extra_top_level_row():
    rel = '<link title="Other"><m:inline><feed>' + ENTRY + "</feed></m:inline></link>"
    payload = feed(ENTRY.replace("<id>", rel + "<id>", 1), 1)
    rows, meta = read(XML, payload)
    assert len(rows) == 1 and rows[0]["Other"][0]["subject"] == "法案"


@pytest.mark.parametrize(
    "body",
    [
        feed(ENTRY, 2),
        feed(ENTRY + '<link rel="next" href="https://example.invalid"/>'),
        feed(ENTRY.replace("</m:properties>", "<d:subject/></m:properties>")),
        feed(ENTRY.replace('m:null="true"/>', 'm:null="true">x</d:comment>')),
        feed("<entry/>"),
        b"<html/>",
        feed("<error/>"),
        feed('<entry xmlns="wrong"/>'),
    ],
)
def test_reject_partial_or_ambiguous_feed(body):
    with pytest.raises(DomainError):
        read(XML, body)


def test_do_not_change_other_xml_or_explicit_path():
    for r in (
        dict(XML, url=XML["url"].replace("gov.hk", "gov.hk.invalid")),
        dict(XML, datasetId="other"),
    ):
        assert read(r, feed(ENTRY)) is None
    assert read(XML, feed(ENTRY), record_path="other") is None


@pytest.fixture
def sources(tmp_path):
    from mcp_open_data_hk.services import Service
    from mcp_open_data_hk.storage import Store

    s = Service(Store(str(tmp_path / "source.db")))
    dataset = {
        "id": DATASET,
        "title": "Sample",
        "provider": "LegCo",
        "catalogue": "DATA.GOV.HK",
        "providerType": "government",
        "updateCadence": "Weekly",
        "sourceUrl": "https://data.gov.hk/sample",
    }
    original = dict(
        XML,
        id="a" * 32,
        catalogue="DATA.GOV.HK",
        sourceUrl=dataset["sourceUrl"],
        termsUrl="https://data.gov.hk/terms",
    )
    other = dict(original, id="b" * 32, format="JSON", url=URL)
    changed = dict(original, id="c" * 32, url=XML["url"].replace("eq%208", "eq%207"))
    s.resources.catalogue.publish([dataset], [original, other, changed], {})
    return s.resources


@pytest.mark.asyncio
async def test_records_use_new_version_and_keep_raw_history(sources, monkeypatch):
    import hashlib
    import json

    body = feed(ENTRY + ENTRY.replace("001", "002"), 2)
    rid = "a" * 32
    key = hashlib.sha256(
        json.dumps(["structured-reader-3", rid, "", "", None]).encode()
    ).hexdigest()
    rows, meta = parse(body, "XML")
    prior = hashlib.sha256(body).hexdigest()
    sources.catalogue.accept(rid, key, rows, meta, prior, {"etag": "old"})
    listed = sources.catalogue.resources(DATASET, status="queryable")["items"][0][
        "validation"
    ]
    assert listed["recordCount"] is None and listed["recordScope"] == "feed_only"
    calls = []

    async def mock(url, headers):
        assert "If-None-Match" not in headers
        calls.append(1)
        return body, {}, url, 200

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", mock)
    result = await sources.query(rid, limit=1)
    assert (
        result["meta"]["total"] == 2 and result["data"]["items"][0]["sequence"] == "001"
    )
    page = await sources.query(
        rid, limit=1, offset=1, version=result["meta"]["version"]
    )
    assert page["data"]["items"][0]["sequence"] == "002"
    assert len(calls) == 1
    assert sources.catalogue.check(rid, key)["hash"] == prior
    listing = sources.catalogue.resources(DATASET, status="queryable")["items"][0][
        "validation"
    ]
    assert listing["recordScope"] == "atom_entries" and listing["recordCount"] == 2


@pytest.mark.asyncio
async def test_one_json_transfer_and_exact_same_filter_alternate(sources, monkeypatch):
    from mcp_open_data_hk import resource_fetch

    paths = []

    def fake(url, headers, maximum, destination, deadline):
        paths.append(destination)
        assert maximum == 128_000_000 and deadline == 60
        destination.write_bytes(b'{"value":[{"bill":"003"}]}')
        return destination, {}, url, 200

    monkeypatch.setattr(resource_fetch, "fetch_sync", fake)
    monkeypatch.setattr(resource_fetch, "MAX_BYTES", 8)
    assert (await sources.query("b" * 32, limit=1))["data"]["items"] == [
        {"bill": "003"}
    ]
    assert len(paths) == 1 and not paths[0].exists()
    for k in ["a", "c"]:
        sources.catalogue.failure(k * 32, "SOURCE_TOO_LARGE", "capacity_limited")
    listed = {
        r["id"]: r for r in sources.catalogue.resources(DATASET, fmt="XML")["items"]
    }
    assert listed["a" * 32]["alternateFormat"]["resourceId"] == "b" * 32
    assert listed["a" * 32]["alternateFormat"]["paginationChecked"] is True
    assert listed["a" * 32]["validation"]["status"] == "capacity_limited"
    assert "alternateFormat" not in listed["c" * 32]
    sources.catalogue.failure("b" * 32, "SOURCE_HTTP_ERROR")
    assert all(
        "alternateFormat" not in item
        for item in sources.catalogue.resources(DATASET)["items"]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["small", "limit", "conditional"])
async def test_json_no_repeat_or_orphan_temp_file(sources, monkeypatch, mode):
    from mcp_open_data_hk import resource_fetch

    paths = []

    def fake(url, headers, maximum, destination, deadline):
        paths.append(destination)
        if mode == "limit":
            raise DomainError("SOURCE_TOO_LARGE", "budget", 422)
        if mode == "conditional":
            assert headers == {"If-None-Match": "test"}
            return b"", {}, url, 304
        destination.write_bytes(b'{"value":[]}')
        return destination, {}, url, 200

    monkeypatch.setattr(resource_fetch, "fetch_sync", fake)
    if mode == "limit":
        with pytest.raises(DomainError, match="SOURCE_TOO_LARGE"):
            await sources.query("b" * 32)
    elif mode == "conditional":
        assert (
            await resource_fetch.fetch_file(
                URL, headers={"If-None-Match": "test"}, inline_small=True
            )
        )[3] == 304
    else:
        assert (await sources.query("b" * 32))["meta"]["total"] == 0
    assert len(paths) == 1 and not paths[0].exists()


@pytest.mark.asyncio
async def test_existing_http_errors_also_rotate_and_do_not_disclose_details(sources):
    from mcp_open_data_hk.refresh_queue import RefreshQueue
    import time

    queue = RefreshQueue(sources.catalogue)
    queue.prepare()
    for k in ("a", "b", "c"):
        sources.catalogue.failure(k * 32, "SOURCE_HTTP_ERROR")
    with sources.catalogue.store.connect() as db:
        db.execute("UPDATE resource_review_policy SET failures=66,next_due=0")
    selection = queue.due(3, time.time())
    assert len(selection) == 1

    async def fail(*a, **kw):
        e = DomainError("SOURCE_HTTP_ERROR", "private detail", 502)
        e.upstream_status = 502
        raise e

    sources.schema = fail
    result = await queue.run(sources, 3, 10)
    assert result["lastLegcoReview"]["failureKinds"] == {"http_502": 1}
    assert "private detail" not in str(result)
    assert selection[0]["id"] != queue.due(3, time.time())[0]["id"]


def test_membership_leading_separator_keeps_distinct_expansion_parameters():
    from mcp_open_data_hk.legco import selection

    url = "https://app.legco.gov.hk/ScheduleDB/odata/Tmembership?&expand=Tcommittee&$filter=Tcommittee/term_id+eq+5&$format=xml"
    source = dict(XML, datasetId="legco-refdb-reference-database", url=url)
    assert selection(source)
    assert selection(source) != selection(
        dict(source, url=url.replace("expand=", "$expand="))
    )
    assert source["url"] == url
    assert selection(dict(source, url=url + "&$format=xml")) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("spool", [False, True])
@pytest.mark.parametrize(
    "body",
    [
        b'{"value":[{"x":1}],"odata.nextLink":"unread"}',
        b'{"@odata.nextLink":"unread","value":[]}',
        b'{"@odata.count":2,"value":[{"x":1}]}',
        b'{"odata.count":"1","value":[]}',
        b'{"value":[],"value":[{"x":1}]}',
        b'{"value":[{"x":1,"other@odata.nextLink":"unread"}]}',
    ],
)
async def test_json_rejects_incomplete_legco_without_following(
    sources, monkeypatch, spool, body
):
    from mcp_open_data_hk import resource_fetch

    paths = []

    def fake(url, headers, maximum, destination, deadline):
        paths.append(destination)
        destination.write_bytes(body)
        return destination, {}, url, 200

    monkeypatch.setattr(resource_fetch, "fetch_sync", fake)
    if spool:
        monkeypatch.setattr(resource_fetch, "MAX_BYTES", 1)
    with pytest.raises(DomainError, match="INCOMPLETE_SOURCE"):
        await sources.query("b" * 32)
    assert len(paths) == 1 and not paths[0].exists()
    check = sources.catalogue.check("b" * 32)
    assert check["status"] == "unavailable" and check["validated"] is None


def test_legco_json_count_checks_and_old_response_metadata(sources):
    from mcp_open_data_hk import legco

    assert legco.check_json(b'{"value":[],"@odata.count":0}') == 0
    assert legco.check_json(b'{"odata.count":"1","value":[{"links":[{"id":1}]}]}') == 1
    rid = "b" * 32
    rows, schema = parse(b'{"value":[{"x":1}]}', "JSON")
    sources.catalogue.accept(rid, "old", rows, schema, "before", {"etag": "old"})
    (item,) = sources.catalogue.resources(DATASET, fmt="JSON")["items"]
    assert item["validation"]["paginationChecked"] is False
    assert item["validation"]["recordCount"] == 1
