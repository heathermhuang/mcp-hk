"""Contracts for inventory completeness, source parsing, query safety and recovery."""

import io
import json
import socket
import ssl

import pytest
from fastapi.testclient import TestClient
from fastmcp import Client
from openpyxl import Workbook

from mcp_open_data_hk.api import create_app
from mcp_open_data_hk.catalogue_store import unpack
from mcp_open_data_hk.catalogue_sync import (
    Harvester,
    normalise_resources,
    provider_type,
)
from mcp_open_data_hk.contracts import DomainError
from mcp_open_data_hk.resource_fetch import public_addresses, validate_url
from mcp_open_data_hk.resource_formats import parse
from mcp_open_data_hk.services import Service
from mcp_open_data_hk.storage import Store


@pytest.fixture
def resource_service(tmp_path):
    service = Service(Store(str(tmp_path / "data.sqlite3")))
    service.resources.catalogue.publish(
        [
            {
                "id": "sample",
                "title": "Sample",
                "catalogue": "DATA.GOV.HK",
                "provider": "Example Department",
                "providerType": "government",
                "sourceUrl": "https://data.gov.hk/en-data/dataset/sample",
                "referencePeriod": None,
            }
        ],
        [
            {
                "id": "r1",
                "datasetId": "sample",
                "format": "CSV",
                "url": "https://www.example.gov.hk/data.csv",
                "sourceUrl": "https://data.gov.hk/en-data/dataset/sample",
                "termsUrl": "https://data.gov.hk/en/terms-and-conditions",
                "catalogue": "DATA.GOV.HK",
                "aliases": [],
            }
        ],
        {},
    )
    return service


def test_csv_bilingual_big5_missing_and_identifiers():
    rows, schema = parse(
        "id,名稱,amount\r\n001,中文,\r\n002,街道,1.2\r\n".encode("big5"), "CSV"
    )
    assert rows == [
        {"id": "001", "名稱": "中文", "amount": ""},
        {"id": "002", "名稱": "街道", "amount": "1.2"},
    ]
    assert schema["encoding"] == "big5hkscs"
    assert all(f["unit"] is None for f in schema["fields"])
    duplicate, schema = parse(b"id,id\n1,2\n", "CSV")
    assert duplicate == [{"_column_1": "1", "_column_2": "2"}]
    assert [c["sourceHeader"] for c in schema["sourceColumns"]] == ["id", "id"]
    ragged, schema = parse(b"id,name\n1,x,y\n", "CSV")
    assert ragged == [{"id": "1", "name": "x", "_column_3": "y"}]


def test_json_paths_nested_units_and_geojson():
    body = json.dumps(
        {
            "units": "thousands",
            "data": [{"value": 3, "nested": {"x": [1, 2]}}],
            "other": [1, 2],
        }
    ).encode()
    rows, schema = parse(body, "JSON")
    assert rows[0]["units"] == "thousands"
    assert schema["scope"] == "source_response_object"
    rows, schema = parse(body, "JSON", "data")
    assert rows[0]["nested"] == {"x": [1, 2]}
    assert schema["availableRecordPaths"] == ["data", "data/0/nested/x", "other"]
    assert schema["sourceContext"]["units"] == "thousands"
    geo = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"id": "001"},
                "geometry": {"type": "Point", "coordinates": [114, 22]},
            }
        ],
    }
    rows, _ = parse(json.dumps(geo).encode(), "GEOJSON")
    assert rows[0]["geometry"]["coordinates"] == [114, 22]
    with pytest.raises(DomainError):
        parse(b'{"x":1,"x":2}', "JSON")
    with pytest.raises(DomainError):
        parse(b'{"x":NaN}', "JSON")


def test_excel_selects_sheet_and_preserves_formulas():
    book = Workbook()
    book.active.append(["id", "amount"])
    book.active.append(["001", "=1+1"])
    book.create_sheet("Other")
    out = io.BytesIO()
    book.save(out)
    with pytest.raises(DomainError, match="SHEET_REQUIRED"):
        parse(out.getvalue(), "XLSX")
    rows, schema = parse(out.getvalue(), "XLSX", sheet="Sheet")
    assert rows[0] == {"id": "001", "amount": "=1+1"}
    assert schema["availableSheets"] == ["Sheet", "Other"]


def test_xml_preserves_namespace_attributes_repeated_values_and_denies_entities():
    rows, _ = parse(
        b'<root xmlns:x="urn:x"><x:row id="001"><x:v>1</x:v><x:v>2</x:v></x:row></root>',
        "XML",
    )
    assert rows == [{"@id": "001", "{urn:x}v": ["1", "2"]}]
    with pytest.raises(Exception):
        parse(
            b'<!DOCTYPE x [<!ENTITY private SYSTEM "file:///etc/passwd">]><x>&private;</x>',
            "XML",
        )


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "https://user:pass@example.com/",
        "http://127.0.0.1:8080/",
        "https://example.com/\nHost:x",
        "https://example.com/a#b",
        "https://example.com\\@localhost/",
    ],
)
def test_source_url_boundary(url):
    with pytest.raises(DomainError):
        validate_url(url)


@pytest.mark.asyncio
async def test_partial_text_filters_preserve_types_and_combine_with_exact(
    resource_service, monkeypatch
):
    async def fake(url, headers=None, **kwargs):
        return (
            (
                "id,name,type\n001,Lan Kwai Fong,bus\n002,LAN KWAI FONG,school\n003,蘭桂坊,bus\n004,ＬＡＮ ＫＷＡＩ,bus\n"
            ).encode(),
            {},
            url,
            200,
        )

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", fake)
    resources = resource_service.resources
    result = await resources.query(
        "r1", contains={"name": "lan kwai"}, filters={"type": "bus"}, limit=1
    )
    assert result["meta"]["total"] == 2
    assert result["data"]["items"][0]["id"] == "001"
    page = await resources.query(
        "r1",
        contains={"name": "lan kwai"},
        filters={"type": "bus"},
        limit=1,
        offset=1,
        version=result["meta"]["version"],
    )
    assert page["data"]["items"][0]["id"] == "004"
    assert (await resources.query("r1", contains={"name": "蘭桂"}))["meta"][
        "total"
    ] == 1
    with pytest.raises(DomainError, match="UNKNOWN_FIELD"):
        await resources.query("r1", contains={"unknown": "Lan"})
    with pytest.raises(DomainError, match="INVALID_FILTER"):
        await resources.query("r1", contains={"name": " "})
    with TestClient(create_app(resource_service)) as client:
        http = client.post(
            "/api/v1/resources/r1/query",
            json={"contains": {"name": "lan kwai"}, "filters": {"type": "bus"}},
        )
    assert http.status_code == 200
    assert http.json()["meta"]["total"] == 2


@pytest.mark.asyncio
async def test_partial_text_nested_paths_do_not_coerce_nontext(
    resource_service, monkeypatch
):
    async def fake(url, headers=None, **kwargs):
        body = {
            "data": [
                {"label": {"name": "Central School"}, "number": 123},
                {"label": {"name": "North School"}, "number": None},
            ]
        }
        return json.dumps(body).encode(), {}, url, 200

    with resource_service.store.connect() as db:
        from mcp_open_data_hk.catalogue_store import unpack

        row = db.execute(
            "SELECT generation,payload FROM inventory_resources WHERE id='r1'"
        ).fetchone()
        resource = unpack(row["payload"])
        resource["format"] = "JSON"
        db.execute(
            "UPDATE inventory_resources SET format='JSON',payload=? WHERE id='r1'",
            (json.dumps(resource),),
        )
    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", fake)
    resources = resource_service.resources
    result = await resources.query(
        "r1", record_path="data", contains={"label.name": "central"}
    )
    assert result["meta"]["total"] == 1
    assert (
        await resources.query("r1", record_path="data", contains={"number": "123"})
    )["meta"]["total"] == 0
    async with Client(create_app(resource_service).state.mcp) as client:
        payload = await client.call_tool(
            "hk_resource_query",
            {
                "resourceId": "r1",
                "recordPath": "data",
                "contains": {"label.name": "SCHOOL"},
            },
        )
        assert json.loads(payload.content[0].text)["meta"]["total"] == 2


def test_dns_guard_rejects_mixed_private_answer(monkeypatch):
    monkeypatch.setattr(
        socket,
        "getaddrinfo",
        lambda *a, **k: [
            (2, 1, 6, "", ("1.1.1.1", 443)),
            (2, 1, 6, "", ("127.0.0.1", 443)),
        ],
    )
    with pytest.raises(DomainError, match="UNSAFE_SOURCE"):
        public_addresses("example.com", 443)


def test_aliases_and_provider_classification():
    resources = normalise_resources(
        {
            "name": "d",
            "resources": [
                {
                    "id": "en",
                    "url": "https://EXAMPLE.gov.hk/x.csv",
                    "format": "CSV",
                    "inLanguage": "en",
                },
                {
                    "id": "tc",
                    "url": "https://example.gov.hk/x.csv",
                    "format": "CSV",
                    "inLanguage": "tc",
                },
                {
                    "id": "other",
                    "url": "https://example.gov.hk/tc.csv",
                    "format": "CSV",
                },
            ],
        }
    )
    assert len(resources) == 2
    assert sorted(len(r["aliases"]) for r in resources) == [1, 2]
    assert provider_type("Transport Department") == "government"
    assert provider_type("MTR Corporation Limited") != "government"
    assert provider_type("Hospital Authority") == "unclassified"


def test_atomic_inventory_rejects_orphans_and_large_drop(resource_service):
    catalogue = resource_service.resources.catalogue
    old = catalogue.head()
    with pytest.raises(ValueError):
        catalogue.publish(
            [{"id": "d"}], [{"id": "r", "datasetId": "missing", "format": "CSV"}], {}
        )
    assert catalogue.head() == old
    assert catalogue.coverage()["resources"]["byStatus"] == {"pending": 1}
    assert catalogue.coverage()["allGovernmentDataConnected"] is False


@pytest.mark.asyncio
async def test_query_projection_pagination_cache_parity(resource_service, monkeypatch):
    calls = []

    async def source(url, headers=None):
        calls.append(url)
        return b"id,name\n001,one\n002,two\n003,one\n", {"etag": "v1"}, url, 200

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", source)
    resource = resource_service.resources
    result = await resource.query("r1", filters={"name": "one"}, fields=["id"], limit=1)
    assert result["data"]["items"] == [{"id": "001"}]
    assert result["meta"]["total"] == 2 and result["meta"]["nextOffset"] == 1
    later = await resource.query(
        "r1",
        filters={"name": "one"},
        offset=1,
        limit=1,
        version=result["meta"]["version"],
    )
    assert later["data"]["items"][0]["id"] == "003"
    assert len(calls) == 1
    with pytest.raises(DomainError, match="UNKNOWN_FIELD"):
        await resource.query("r1", fields=["notfield"])
    with pytest.raises(DomainError, match="RESOURCE_VERSION_CHANGED"):
        await resource.query("r1", version="old")
    app = create_app(resource_service)
    with TestClient(app) as http:
        assert (
            http.get("/api/v1/resources/r1/records?limit=1").json()["data"]["items"][0][
                "id"
            ]
            == "001"
        )
        rest = http.post(
            "/api/v1/resources/r1/query",
            json={"filters": {"name": "one"}, "fields": ["id"], "limit": 1},
        ).json()
        assert http.get("/api/v1/coverage").json()["resources"]["byStatus"] == {
            "queryable": 1
        }
        assert (
            http.post("/api/v1/resources/r1/query", json={"limit": 101}).status_code
            == 400
        )
    async with Client(app.state.mcp) as mcp:
        reply = await mcp.call_tool(
            "hk_resource_query",
            {
                "resourceId": "r1",
                "filters": {"name": "one"},
                "fields": ["id"],
                "limit": 1,
            },
        )
        assert reply.data["data"] == rest["data"]
        assert reply.data["provenance"] == rest["provenance"]


@pytest.mark.asyncio
async def test_failed_refresh_retains_accepted_data_and_exposes_staleness(
    resource_service, monkeypatch
):
    async def good(url, headers=None):
        return b"id\n001\n", {}, url, 200

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", good)
    resources = resource_service.resources
    original = await resources.query("r1")
    with resource_service.store.connect() as db:
        db.execute("UPDATE resource_variants SET validated=0")

    async def bad(url, headers=None):
        raise DomainError("SOURCE_UNAVAILABLE", "offline", 502)

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", bad)
    result = await resources.query("r1")
    assert result["data"] == original["data"] and result["warnings"]
    assert result["provenance"][0]["stale"]
    with pytest.raises(DomainError):
        await resources.query("r1", require_fresh=True)


@pytest.mark.asyncio
async def test_schema_drift_retains_previous_and_variant_isolation(
    resource_service, monkeypatch
):
    body = b'{"left":[{"a":"001"}],"right":[{"b":2}]}'

    async def source(url, headers=None):
        return body, {}, url, 200

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", source)
    with resource_service.store.connect() as db:
        r = unpack(db.execute("SELECT payload FROM inventory_resources").fetchone()[0])
        r["format"] = "JSON"
        db.execute("UPDATE inventory_resources SET payload=?", (json.dumps(r),))
    resources = resource_service.resources
    a = await resources.query("r1", record_path="left")
    b = await resources.query("r1", record_path="right")
    assert a["data"]["items"] == [{"a": "001"}] and b["data"]["items"] == [{"b": 2}]
    with resource_service.store.connect() as db:
        db.execute("UPDATE resource_variants SET validated=0")
    body = b'{"left":[{"new":"001"}],"right":[{"b":2}]}'
    result = await resources.query("r1", record_path="left")
    assert result["warnings"] and result["data"] == a["data"]
    assert resources.catalogue.check("r1")["reason"] == "SCHEMA_DRIFT"


@pytest.mark.asyncio
async def test_arcgis_rejects_truncated_page(monkeypatch):
    from mcp_open_data_hk.resources import arcgis

    async def read(url, params=None):
        value = (
            {"objectIdField": "OBJECTID"}
            if not url.endswith("query")
            else (
                {"objectIds": [1, 2]}
                if params.get("returnIdsOnly")
                else {
                    "features": [{"attributes": {"OBJECTID": 1}}],
                    "exceededTransferLimit": True,
                }
            )
        )
        return value, b"{}", {}, url

    monkeypatch.setattr("mcp_open_data_hk.resources.read_json", read)
    with pytest.raises(DomainError, match="INCOMPLETE_SOURCE"):
        await arcgis("https://portal.csdi.gov.hk/test/FeatureServer/0", None)


@pytest.mark.asyncio
async def test_csdi_capped_or_duplicate_enumeration_is_rejected(tmp_path, monkeypatch):
    h = Harvester(tmp_path)

    async def capped(*args):
        return b'<csw:GetRecordsResponse xmlns:csw="http://www.opengis.net/cat/csw/2.0.2"><csw:SearchResults numberOfRecordsMatched="2" numberOfRecordsReturned="1"><csw:Record/></csw:SearchResults></csw:GetRecordsResponse>'

    monkeypatch.setattr(h, "read", capped)
    with pytest.raises(ValueError, match="capped"):
        await h.csdi()


def test_zip_members_are_bounded_and_keep_member_provenance():
    import zipfile

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as z:
        z.writestr("../first.csv", "id,name\n001,one\n")
        z.writestr("second.json", '[{"id":"002","name":"two"}]')
        z.writestr("notes.bin", b"ignored")
    rows, schema = parse(buffer.getvalue(), "ZIP")
    assert [r["id"] for r in rows] == ["001", "002"]
    assert rows[0]["_sourceArchiveMember"] == "../first.csv"
    assert schema["unreadMembers"] == ["notes.bin"]
    assert schema["scope"] == "supported_archive_members"


def test_pdf_pages_are_unverified_and_keep_page_numbers():
    from pypdf import PdfWriter

    out = io.BytesIO()
    writer = PdfWriter()
    writer.add_blank_page(width=300, height=300)
    writer.write(out)
    rows, schema = parse(out.getvalue(), "PDF")
    assert rows == [{"page": 1, "text": ""}]
    assert schema["structuredQueryable"] is False
    assert schema["verification"] == "unverified_text_extraction"
    assert schema["emptyPages"] == [1]


@pytest.mark.asyncio
async def test_conditional_unchanged_keeps_retrieval_timestamp(
    resource_service, monkeypatch
):
    calls = []

    async def source(url, headers=None):
        calls.append(headers)
        if len(calls) == 1:
            return b"id\n001\n", {"etag": "same"}, url, 200
        return b"", {"etag": "same"}, url, 304

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", source)
    original = await resource_service.resources.query("r1")
    with resource_service.store.connect() as db:
        db.execute("UPDATE resource_variants SET validated=0")
    updated = await resource_service.resources.query("r1")
    assert calls[1] == {"If-None-Match": "same"}
    assert (
        updated["provenance"][0]["retrievedAt"]
        == original["provenance"][0]["retrievedAt"]
    )
    assert updated["meta"]["version"] == original["meta"]["version"]


@pytest.mark.asyncio
@pytest.mark.parametrize("matched", [2, True, "unknown", "1.0", -1, None])
async def test_wfs_rejects_unproved_total(monkeypatch, matched):
    from mcp_open_data_hk.resources import wfs

    async def read(url, params=None):
        return {"features": [{}], "numberMatched": matched}, b"{}", {}, url

    monkeypatch.setattr("mcp_open_data_hk.resources.read_json", read)
    with pytest.raises(DomainError, match="INCOMPLETE_SOURCE"):
        await wfs("https://portal.csdi.gov.hk/wfs", "example:layer")


def test_catalogued_parameter_templates_keep_the_fixed_origin_and_escape_values():
    from mcp_open_data_hk.resources import template_url

    assert (
        template_url(
            "https://data.etagmb.gov.hk/stop/{stop_id}", {"stop_id": "20001234"}
        )
        == "https://data.etagmb.gov.hk/stop/20001234"
    )
    assert template_url("https://example.gov.hk/<id>", {"id": "../x?q=1"}).endswith(
        "..%2Fx%3Fq%3D1"
    )
    with pytest.raises(DomainError, match="PARAMETERS_REQUIRED"):
        template_url("https://example.gov.hk/{id}", {})
    with pytest.raises(DomainError, match="UNSAFE_SOURCE"):
        template_url("https://{host}/data", {"host": "127.0.0.1"})
    with pytest.raises(DomainError, match="ACCESS_RESTRICTED"):
        template_url("https://example.gov.hk/{api_key}", {"api_key": "secret"})


def test_streamed_json_validates_every_record_and_keeps_nested_values(tmp_path):
    from mcp_open_data_hk.resource_stream import FileRows

    path = tmp_path / "source"
    path.write_text(
        json.dumps(
            {
                "data": [
                    {"id": str(i).zfill(5), "unit": "thousands", "nested": {"x": i}}
                    for i in range(12000)
                ]
            }
        )
    )
    rows = FileRows(path, "JSON", "data")
    assert len(rows) == 12000
    assert next(iter(rows)) == {"id": "00000", "unit": "thousands", "nested": {"x": 0}}
    assert rows.schema["scope"] == "complete_streamed_file"
    assert all(f["unit"] is None for f in rows.schema["fields"])
    rows.close()
    assert not path.exists()


def test_streamed_json_rejects_truncation_duplicate_keys_and_wrong_paths(tmp_path):
    from mcp_open_data_hk.resource_stream import FileRows

    for body, path in [
        (b'[{"id":1}', ""),
        (b'[{"id":1,"id":2}]', ""),
        (b'{"data":[]}', "missing"),
    ]:
        target = tmp_path / "source"
        target.write_bytes(body)
        with pytest.raises(Exception):
            FileRows(target, "JSON", path)


def test_streamed_csv_retains_big5_and_duplicate_headers(tmp_path):
    from mcp_open_data_hk.resource_stream import FileRows

    path = tmp_path / "source"
    path.write_bytes("id,名稱,名稱\n001,中文,街道\n".encode("big5"))
    rows = FileRows(path, "CSV")
    assert list(rows) == [{"id": "001", "_column_2": "中文", "_column_3": "街道"}]
    assert rows.schema["sourceColumns"][1]["sourceHeader"] == "名稱"
    rows.close()


@pytest.mark.asyncio
async def test_large_resource_queries_scan_all_matches_and_pin_selected_records(
    resource_service, tmp_path, monkeypatch
):
    async def small(url, headers=None):
        raise DomainError("SOURCE_TOO_LARGE", "use stream", 422)

    async def large(url):
        path = tmp_path / "stream.source"
        path.write_text("id,name\n" + "".join(f"{i:05},same\n" for i in range(5000)))
        return path, {}, url, 200

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", small)
    monkeypatch.setattr("mcp_open_data_hk.resources.fetch_file", large)
    first = await resource_service.resources.query(
        "r1", filters={"name": "same"}, fields=["id"], limit=1
    )
    second = await resource_service.resources.query(
        "r1",
        filters={"name": "same"},
        fields=["id"],
        limit=1,
        offset=1,
        version=first["meta"]["version"],
    )
    assert first["meta"]["total"] == 5000
    assert first["data"]["items"] == [{"id": "00000"}] and second["data"]["items"] == [
        {"id": "00001"}
    ]
    assert resource_service.resources.catalogue.coverage()["cache"]["bytes"] == 0


@pytest.mark.asyncio
async def test_census_download_page_adapter_requires_complete_count(monkeypatch):
    from mcp_open_data_hk.resources import census_table

    seen = []

    async def good(url, params=None):
        seen.append(url)
        value = {
            "header": {"status": {"code": 0}, "count": {"noOfRecords": 2}},
            "dataSet": [
                {"figure": 1, "svDesc": "HK$ million"},
                {"figure": 2, "svDesc": "HK$ million"},
            ],
        }
        return value, json.dumps(value).encode(), {}, url

    monkeypatch.setattr("mcp_open_data_hk.resources.read_json", good)
    _, _, _, schema = await census_table(
        "https://www.censtatd.gov.hk/tc/web_table.html?id=645-75013&download_csv=1"
    )
    assert "lang=tc" in seen[0] and "full_series=1" in seen[0]
    assert (
        schema["sourceMatched"] == 2
        and schema["accessMethod"] == "official_json_equivalent_for_download_page"
    )

    async def bad(url, params=None):
        return (
            {
                "header": {"status": {"code": 0}, "count": {"noOfRecords": 3}},
                "dataSet": [{}],
            },
            b"{}",
            {},
            url,
        )

    monkeypatch.setattr("mcp_open_data_hk.resources.read_json", bad)
    with pytest.raises(DomainError, match="INCOMPLETE_SOURCE"):
        await census_table("https://www.censtatd.gov.hk/en/web_table.html?id=645-75013")


def test_streamed_fetch_redirect_keeps_private_temp_destination(tmp_path, monkeypatch):
    from mcp_open_data_hk import resource_fetch as fetcher

    responses = []

    class Reply:
        def __init__(self, status, headers, body=b""):
            self.status = status
            self.headers = headers
            self.body = body

        def getheaders(self):
            return list(self.headers.items())

        def read1(self, n):
            result, self.body = self.body, b""
            return result

    replies = iter(
        [
            Reply(302, {"location": "/data.csv"}),
            Reply(200, {"content-length": "3"}, b"abc"),
        ]
    )

    class Connection:
        def __init__(self, *a, **k):
            pass

        def request(self, *a, **k):
            responses.append(a[1])

        def getresponse(self):
            return next(replies)

        def close(self):
            pass

    monkeypatch.setattr(fetcher, "PinnedHTTPS", Connection)
    target = tmp_path / "private.source"
    path, _, url, status = fetcher.fetch_sync(
        "https://example.gov.hk/start", destination=target
    )
    assert path == target and target.read_bytes() == b"abc"
    assert url == "https://example.gov.hk/data.csv" and status == 200
    assert responses == ["/start", "/data.csv"]


@pytest.mark.parametrize("streamed", [False, True])
def test_empty_gzip_negotiation_retries_identity_once_without_changing_source(
    tmp_path, monkeypatch, streamed
):
    from mcp_open_data_hk import resource_fetch as fetcher

    requests = []

    class Reply:
        status = 200

        def __init__(self, body):
            self.body = body

        def getheaders(self):
            return [("content-length", str(len(self.body)))]

        def read1(self, n):
            data, self.body = self.body, b""
            return data

    class Connection:
        def __init__(self, *args, **kwargs):
            pass

        def request(self, method, path, body, headers):
            requests.append((method, path, headers["Accept-Encoding"]))
            self.encoding = headers["Accept-Encoding"]

        def getresponse(self):
            return Reply(b'{"value":[]}' if self.encoding == "identity" else b"")

        def close(self):
            pass

    monkeypatch.setattr(fetcher, "PinnedHTTPS", Connection)
    destination = tmp_path / "data.json" if streamed else None
    body, _, url, status = fetcher.fetch_sync(
        "https://example.gov.hk/data.json", destination=destination
    )
    assert (body.read_bytes() if streamed else body) == b'{"value":[]}'
    assert url == "https://example.gov.hk/data.json" and status == 200
    assert requests == [
        ("GET", "/data.json", "gzip"),
        ("GET", "/data.json", "identity"),
    ]

    requests.clear()
    body, _, _, _ = fetcher.fetch_sync(
        "https://example.gov.hk/data.json", payload=b"{}"
    )
    assert body == b"" and requests == [("POST", "/data.json", "gzip")]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure,expected",
    [
        (ssl.SSLCertVerificationError(1, "private-detail"), "certificate"),
        (ssl.SSLError(1, "private-detail"), "negotiation"),
        (socket.gaierror(1, "private-detail"), "DNS"),
        (TimeoutError("private-detail"), "timed out"),
    ],
)
async def test_source_connection_diagnostics_keep_code_and_do_not_expose_raw_errors(
    monkeypatch, failure, expected
):
    from mcp_open_data_hk import resource_fetch as fetcher

    def fail(*args, **kwargs):
        raise failure

    monkeypatch.setattr(fetcher, "fetch_sync", fail)
    with pytest.raises(DomainError) as caught:
        await fetcher.fetch("https://example.gov.hk/data.json")
    assert caught.value.code == "SOURCE_UNAVAILABLE"
    assert expected in str(caught.value) and "private-detail" not in str(caught.value)


@pytest.mark.asyncio
async def test_hkma_family_reconciles_pages_and_rejects_repeated_pages(monkeypatch):
    from mcp_open_data_hk.resources import hkma_records
    from urllib.parse import parse_qs, urlsplit

    offsets = []

    async def read(url, params=None):
        offset = int(parse_qs(urlsplit(url).query)["offset"][0])
        offsets.append(offset)
        records = [{"id": i} for i in range(offset, min(offset + 1000, 1002))]
        value = {
            "header": {"success": True},
            "result": {"datasize": len(records), "records": records},
        }
        return value, json.dumps(value).encode(), {}, url

    monkeypatch.setattr("mcp_open_data_hk.resources.read_json", read)
    body, _, _, info = await hkma_records(
        "https://api.hkma.gov.hk/public/example?lang=en"
    )
    assert len(json.loads(body)) == 1002 and offsets == [0, 1000, 1002, 0, 1000]
    assert info["scope"] == "complete_api_pages_live"

    async def repeated(url, params=None):
        value = {
            "header": {"success": True},
            "result": {"datasize": 1000, "records": [{"id": i} for i in range(1000)]},
        }
        return value, json.dumps(value).encode(), {}, url

    monkeypatch.setattr("mcp_open_data_hk.resources.read_json", repeated)
    with pytest.raises(DomainError, match="repeated page"):
        await hkma_records("https://api.hkma.gov.hk/public/example")


@pytest.mark.asyncio
async def test_schema_selection_failure_always_records_checked_receipt(
    resource_service, monkeypatch
):
    with resource_service.store.connect() as db:
        row = unpack(
            db.execute("SELECT payload FROM inventory_resources").fetchone()[0]
        )
        row.update(format="ARCGIS", url="https://portal.csdi.gov.hk/test/FeatureServer")
        db.execute(
            "UPDATE inventory_resources SET payload=?,format='ARCGIS'",
            (json.dumps(row),),
        )

    async def denied(*args, **kwargs):
        raise DomainError("ACCESS_RESTRICTED", "upstream HTTP 403", 502)

    monkeypatch.setattr("mcp_open_data_hk.resources.read_json", denied)
    with pytest.raises(DomainError, match="ACCESS_RESTRICTED"):
        await resource_service.resources.schema("r1")
    check = resource_service.resources.catalogue.check("r1")
    assert (
        check["checked"]
        and check["status"] == "restricted"
        and check["reason"] == "ACCESS_RESTRICTED"
    )


def test_nested_selectors_preserve_direct_dotted_keys_and_missing_values():
    from mcp_open_data_hk.resource_fields import selected, inspect_nested, MISSING

    row = {"attributes": {"id": "001", "population": 2.2}, "attributes.id": "literal"}
    assert selected(row, "attributes.id") == "literal"
    assert selected(row, "attributes.population") == 2.2
    assert selected(row, "attributes.absent") is MISSING
    assert "attributes.population" in {f["name"] for f in inspect_nested([row])}


@pytest.mark.asyncio
async def test_generic_geojson_filters_actual_nested_properties(
    resource_service, monkeypatch
):
    with resource_service.store.connect() as db:
        row = unpack(
            db.execute("SELECT payload FROM inventory_resources").fetchone()[0]
        )
        row["format"] = "GEOJSON"
        db.execute("UPDATE inventory_resources SET payload=?", (json.dumps(row),))

    async def source(url, headers=None):
        value = {
            "type": "FeatureCollection",
            "features": [
                {"properties": {"district": "Central", "id": "001"}, "geometry": None},
                {"properties": {"district": "Eastern", "id": "002"}, "geometry": None},
            ],
        }
        return json.dumps(value).encode(), {}, url, 200

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", source)
    result = await resource_service.resources.query(
        "r1", filters={"properties.district": "Central"}, fields=["properties.id"]
    )
    assert (
        result["data"]["items"] == [{"properties.id": "001"}]
        and result["meta"]["total"] == 1
    )


@pytest.mark.asyncio
async def test_parser_error_codes_are_not_reported_as_external_outages(
    resource_service, monkeypatch
):
    with resource_service.store.connect() as db:
        row = unpack(
            db.execute("SELECT payload FROM inventory_resources").fetchone()[0]
        )
        row["format"] = "XML"
        db.execute("UPDATE inventory_resources SET payload=?", (json.dumps(row),))

    async def source(url, headers=None):
        return b"<root><bad></root>", {}, url, 200

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", source)
    with pytest.raises(DomainError, match="SOURCE_PARSE_ERROR"):
        await resource_service.resources.query("r1")
    check = resource_service.resources.catalogue.check("r1")
    assert (
        check["reason"] == "SOURCE_PARSE_ERROR" and check["status"] == "needs_adapter"
    )


@pytest.mark.asyncio
async def test_http_schema_parameters_match_mcp_without_query_only_fields(
    resource_service, monkeypatch
):
    with resource_service.store.connect() as db:
        row = unpack(
            db.execute("SELECT payload FROM inventory_resources").fetchone()[0]
        )
        row.update(format="JSON", url="https://example.gov.hk/stop/{id}")
        db.execute("UPDATE inventory_resources SET payload=?", (json.dumps(row),))
    seen = []

    async def source(url, headers=None):
        seen.append(url)
        return b'[{"id":"001","name":"One"}]', {}, url, 200

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", source)
    app = create_app(resource_service)
    body = {"parameters": {"id": "001"}}
    with TestClient(app) as http:
        response = http.post("/api/v1/resources/r1/schema", json=body)
        assert response.status_code == 200
        assert response.json()["recordCount"] == 1
        assert (
            http.post(
                "/api/v1/resources/r1/schema", json={**body, "filters": {}}
            ).status_code
            == 400
        )
    async with Client(app.state.mcp) as mcp:
        result = (
            await mcp.call_tool("hk_resource_schema", {"resourceId": "r1", **body})
        ).data
    assert result["schema"] == response.json()["schema"]
    assert seen == ["https://example.gov.hk/stop/001"]


@pytest.mark.asyncio
async def test_failed_harvest_cancels_and_drains_other_source_reads():
    import asyncio
    from mcp_open_data_hk.catalogue_sync import complete_harvest

    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def blocked():
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    async def failed():
        await started.wait()
        raise ValueError("source schema failed")

    with pytest.raises(ValueError, match="source schema failed"):
        await complete_harvest([blocked(), failed()])
    assert cancelled.is_set()


def test_bracket_query_format_hints_use_names_and_preserve_independent_dates():
    from mcp_open_data_hk.resources import source_parameters, template_url

    url = "https://data.weather.gov.hk/weatherAPI/opendata/lunardate.php?date=[YYYY-MM-DD]"
    assert source_parameters(url) == ["date"]
    assert template_url(url, {"date": "2026-10-16"}).endswith("date=2026-10-16")
    two = (
        "https://example.gov.hk/data?start=[YYYY-MM-DD]&end=%5BYYYY-MM-DD%5D&ids=[1,2]"
    )
    result = template_url(two, {"start": "2026-10-15", "end": "2026-10-16"})
    assert result.endswith("start=2026-10-15&end=2026-10-16&ids=[1,2]")
    with pytest.raises(DomainError, match="ACCESS_RESTRICTED"):
        template_url(
            "https://example.gov.hk/data?api-key=[key]", {"api-key": "not-sent"}
        )


@pytest.mark.asyncio
async def test_bracket_schema_choice_and_citation_match_resolved_request(
    resource_service, monkeypatch
):
    with resource_service.store.connect() as db:
        row = unpack(
            db.execute("SELECT payload FROM inventory_resources").fetchone()[0]
        )
        row.update(
            format="JSON", url="https://example.gov.hk/calendar?date=[YYYY-MM-DD]"
        )
        db.execute("UPDATE inventory_resources SET payload=?", (json.dumps(row),))
    choice = await resource_service.resources.schema("r1")
    assert choice["parameters"] == ["date"] and choice["recordCount"] is None

    async def source(url, headers=None):
        return b'{"LunarYear":"2026","LunarDate":"09-07"}', {}, url, 200

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", source)
    result = await resource_service.resources.query(
        "r1", parameters={"date": "2026-10-16"}
    )
    assert (
        result["provenance"][0]["sourceUrl"]
        == "https://example.gov.hk/calendar?date=2026-10-16"
    )
    assert result["provenance"][0]["originalResourceUrl"].endswith("[YYYY-MM-DD]")


@pytest.mark.asyncio
async def test_resource_format_filters_match_http_and_mcp(resource_service):
    catalogue = resource_service.resources.catalogue
    dataset = catalogue.dataset("sample")
    old = catalogue.resource("r1")
    other = {
        **old,
        "id": "r2",
        "format": "JSON",
        "url": "https://example.gov.hk/second.json",
    }
    catalogue.publish([dataset], [old, other], {})
    app = create_app(resource_service)
    with TestClient(app) as http:
        result = http.get(
            "/api/v1/catalogue/datasets/sample/resources?format=JSON"
        ).json()
        assert result["total"] == 1 and result["items"][0]["id"] == "r2"
    async with Client(app.state.mcp) as client:
        mcp = (
            await client.call_tool(
                "hk_dataset_resources", {"datasetId": "sample", "format": "JSON"}
            )
        ).data
    assert mcp["items"] == result["items"] and mcp["total"] == 1


@pytest.mark.asyncio
async def test_connected_catalogue_discovery_and_access_parity(resource_service):
    app = create_app(resource_service)
    with TestClient(app) as http:
        for term in ["plate.hk", "Plate HK", "車牌", "拍賣", "auction history"]:
            result = http.get("/api/v1/catalogue/datasets", params={"q": term}).json()
            assert result["items"][0]["id"] == "mcp:platehk"
            assert result["items"][0]["providerType"] == "independent"
            assert result["items"][0]["action"]["url"] == "/plates"
        http_access = http.get(
            "/api/v1/catalogue/datasets/mcp:platehk/resources"
        ).json()
    async with Client(app.state.mcp) as client:
        found = (await client.call_tool("hk_catalogue_search", {"q": "車牌"})).data
        access = (
            await client.call_tool("hk_dataset_resources", {"datasetId": "mcp:platehk"})
        ).data
    assert found["items"][0]["id"] == "mcp:platehk"
    assert "hk_plate_search" in access["access"]["tools"]
    assert access["connected"]["provider"] == "Plate.hk" and access["items"] == []
    assert http_access == access


def test_connected_views_keep_native_denominators_and_pagination(resource_service):
    from mcp_open_data_hk.connected import entries
    from mcp_open_data_hk.sources import PACKS

    c = resource_service.resources.catalogue
    before = c.coverage()
    assert {e["packId"] for e in entries()} == {p["id"] for p in PACKS}
    assert c.search(access="sources")["total"] == 1
    assert c.search(access="connected")["total"] == 8
    pages = [c.search(limit=1, offset=i) for i in range(9)]
    assert len({p["items"][0]["id"] for p in pages}) == 9
    assert pages[-1]["nextOffset"] is None and pages[0]["total"] == 9
    assert c.coverage()["datasets"] == before["datasets"]
    assert c.search(q="%")["total"] == 0
    assert c.search(q="_")["total"] == 0
    with pytest.raises(DomainError):
        c.search(access="made-up")


def test_calendar_preview_selects_source_events_and_retains_metadata():
    calendar = {
        "prodid": "government-calendar",
        "version": "2.0",
        "x-wr-timezone": "Asia/Hong_Kong",
        "vevent": [
            {
                "summary": "Holiday",
                "dtstart": ["20260101", {"value": "DATE"}],
                "uid": "one",
            },
            {
                "summary": "Another holiday",
                "dtstart": ["20260217", {"value": "DATE"}],
                "uid": "two",
            },
        ],
    }
    body = json.dumps({"vcalendar": [calendar]}).encode()
    rows, schema = parse(body, "JSON")
    assert rows == calendar["vevent"] and schema["scope"] == "calendar_events"
    assert schema["recordPath"] == "vcalendar/0/vevent"
    assert schema["calendarMetadata"]["x-wr-timezone"] == "Asia/Hong_Kong"
    wrapper, _ = parse(body, "JSON", record_path="vcalendar")
    assert wrapper == [calendar]


@pytest.mark.asyncio
async def test_large_weather_geometry_requires_projection_without_relaxing_byte_cap(
    resource_service, monkeypatch
):
    # A single geometry can exceed the item cap: reducing only row count fails.
    rows = [
        {
            "geometry": {"type": "MultiPolygon", "coordinates": ["x" * 520000]},
            "properties": {
                "location": "Central",
                "url": "https://example.gov.hk/rainfall",
            },
        }
    ]
    value = {
        "rows": rows,
        "schema": {
            "fields": [
                {"name": "geometry", "types": ["object"]},
                {"name": "properties", "types": ["object"]},
            ],
            "scope": "complete_file",
        },
    }
    resource = {
        "id": "r1",
        "url": "https://example.gov.hk/rainfall",
        "format": "GEOJSON",
        "catalogue": "CSDI",
        "datasetId": "sample",
    }

    async def load(*args, **kwargs):
        return resource, value, {"hash": "fixture-weather-version"}, False

    monkeypatch.setattr(resource_service.resources, "load", load)
    monkeypatch.setattr(
        resource_service.resources,
        "envelope",
        lambda *args: {"schema": value["schema"], "provenance": [], "warnings": []},
    )
    with pytest.raises(DomainError) as error:
        await resource_service.resources.query("r1", limit=1)
    assert error.value.code == "RESPONSE_TOO_LARGE"
    result = await resource_service.resources.query(
        "r1", limit=5, fields=["properties.location", "properties.url"]
    )
    assert result["data"]["items"] == [
        {
            "properties.location": "Central",
            "properties.url": "https://example.gov.hk/rainfall",
        }
    ]
    assert result["meta"]["version"] == "fixture-weather-version"
    assert len(rows[0]["geometry"]["coordinates"][0]) == 520000


@pytest.mark.asyncio
async def test_schema_exposes_bounded_workbook_choices_without_querying_records(
    resource_service, monkeypatch
):
    book = Workbook()
    book.active.title = "English"
    book.active.append(["value"])
    book.active.append(["English row"])
    chinese = book.create_sheet("中文")
    chinese.append(["value"])
    chinese.append(["中文紀錄"])
    data = io.BytesIO()
    book.save(data)
    with pytest.raises(DomainError) as error:
        parse(data.getvalue(), "XLSX")
    assert error.value.code == "SHEET_REQUIRED"
    assert error.value.sheets == ["English", "中文"]
    calls = []

    async def load(*args, **kwargs):
        calls.append(args)
        raise error.value

    monkeypatch.setattr(resource_service.resources, "load", load)
    result = await resource_service.resources.schema("r1")
    assert len(calls) == 1
    assert result["selectionRequired"] == "sheet"
    assert result["sheets"] == ["English", "中文"]
    assert result["sheetCount"] == 2 and result["recordCount"] is None
    rows, schema = parse(data.getvalue(), "XLSX", sheet="中文")
    assert schema["sheet"] == "中文" and rows == [{"value": "中文紀錄"}]


@pytest.mark.asyncio
async def test_shared_id_cache_uses_canonical_id_and_rejects_ambiguity(
    resource_service, monkeypatch
):
    resources = resource_service.resources
    catalogue = resources.catalogue
    alias = "a" * 32
    row = dict(catalogue.resource("r1"), aliases=[{"shared_id": alias}])
    dataset = catalogue.dataset("sample")
    catalogue.publish([dataset], [row], {})

    async def fetch(url, headers=None):
        return b"id,name\n1,first\n2,second\n", {}, url, 200

    monkeypatch.setattr("mcp_open_data_hk.resources.fetch", fetch)
    first = await resources.query(alias, limit=1)
    assert first["resource"]["id"] == "r1"
    assert (await resources.schema(alias))["resource"]["id"] == "r1"
    assert catalogue.check("r1")["status"] == "queryable"
    assert not catalogue.check(alias).get("validated")
    assert (await resources.query("r1", offset=1, version=first["meta"]["version"]))[
        "data"
    ]["items"][0]["name"] == "second"
    catalogue.publish([dataset], [row, dict(row, id="r2")], {})
    with pytest.raises(DomainError, match="AMBIGUOUS_RESOURCE_ID"):
        await resources.query(alias)
    catalogue.publish([dataset], [row, dict(row, id=alias, aliases=[])], {})
    assert catalogue.resource(alias)["id"] == alias


def test_td_parking_optional_field_is_exactly_scoped():
    from mcp_open_data_hk.source_contracts import annotate, comparable_fields

    resource = dict(
        datasetId="hk-td-tis_5-real-time-parking-vacancy-data",
        url="https://resource.data.one.gov.hk/td/carpark/basic_info_all.json",
        format="JSON",
    )
    rows = [dict(park_id="001", is_auto_park="Y")]
    schema = {"fields": [{"name": key, "types": ["string"]} for key in rows[0]]}
    other = dict(schema)
    annotate(dict(resource, url=resource["url"] + "?other"), rows, other)
    assert "sourceContract" not in other
    annotate(resource, rows, schema)
    contract = schema["sourceContract"]["id"]
    assert comparable_fields(schema, contract) == [schema["fields"][0]]
    assert rows[0]["is_auto_park"] == "Y"
    with pytest.raises(DomainError, match="SOURCE_SCHEMA_CHANGED"):
        annotate(resource, [dict(park_id="001", is_auto_park=1)], schema)
    schema["fields"].append({"name": "unexpected", "types": ["number"]})
    assert len(comparable_fields(schema, contract)) == 2


def test_advertised_singleton_flight_list_preserves_parent_and_empty_state():
    from mcp_open_data_hk.resource_formats import parse
    from mcp_open_data_hk.search_ranking import query_guide

    guide = query_guide(
        dict(id="09a0ff52d3ca25dfcaef1b584bebc49c", datasetId="aahk-team1-flight-info")
    )
    for flights in ([], [{"time": "11:05", "destination": ["SIN"]}]):
        day = {
            "date": "2026-12-18",
            "arrival": False,
            "cargo": False,
            "lastUpdatedTime": "12:05",
        }
        body = json.dumps([{**day, "list": flights}]).encode()
        _, schema = parse(body, "JSON")
        assert guide["recordPath"] in schema["availableRecordPaths"]
        rows, chosen = parse(body, "JSON", guide["recordPath"])
        assert rows == flights and chosen["parentFields"] == day
    with pytest.raises(DomainError):
        parse(b'[{"list":[]},{"list":[]}]', "JSON", guide["recordPath"])


def test_legco_trust_bundle_is_exact_and_verification_remains_mandatory(monkeypatch):
    from mcp_open_data_hk.resource_fetch import source_tls_context, source_failure
    import httpx

    calls = []
    make = httpx.create_ssl_context

    def tracked(**kw):
        calls.append(kw)
        return make(**kw)

    monkeypatch.setattr(httpx, "create_ssl_context", tracked)
    for host in ("app.legco.gov.hk", "app.legco.gov.hk.example.com", "example.com"):
        ctx = source_tls_context(host)
        assert ctx.verify_mode == ssl.CERT_REQUIRED and ctx.check_hostname
    assert calls == [dict(verify=True, trust_env=False)]
    err = ssl.SSLCertVerificationError(1, "redacted test value")
    for code, expected in (
        (20, "issuer"),
        (10, "expired"),
        (62, "hostname"),
        (999, "other"),
    ):
        err.verify_code = code
        failure = source_failure(err)
        assert failure.certificate_reason == expected
        assert "redacted test value" not in str(failure)


def test_legco_issuer_hint_never_accepts_a_failed_chain(monkeypatch):
    import ssl
    from types import SimpleNamespace
    from mcp_open_data_hk import resource_fetch as fetcher

    calls = []

    class Certificate:
        def get_info(self):
            return {"issuer": ((("commonName", "DigiCert private detail"),),)}

    class Socket:
        def __init__(self):
            self._sslobj = SimpleNamespace(get_unverified_chain=lambda: [Certificate()])

        def do_handshake(self):
            calls.append("handshake")
            e = ssl.SSLCertVerificationError(1, "not trusted")
            e.verify_code = 20
            raise e

    sock = Socket()

    def wrap(raw, **options):
        assert options == dict(
            server_hostname="app.legco.gov.hk", do_handshake_on_connect=False
        )
        calls.append("wrap")
        return sock

    monkeypatch.setattr(
        fetcher.PinnedHTTP, "connect", lambda self: calls.append("connect")
    )
    monkeypatch.setattr(
        fetcher, "source_tls_context", lambda host: SimpleNamespace(wrap_socket=wrap)
    )
    with pytest.raises(ssl.SSLCertVerificationError) as result:
        fetcher.PinnedHTTPS("app.legco.gov.hk").connect()
    failure = fetcher.source_failure(result.value)
    assert failure.issuer_hint == "single_digicert"
    assert failure.certificate_reason == "issuer"
    assert calls == ["connect", "wrap", "handshake"]
    assert fetcher.issuer_hint(None) == "unavailable"
    sock._sslobj.get_unverified_chain = lambda: [Certificate(), Certificate()]
    assert fetcher.issuer_hint(sock) == "multiple_digicert"


def test_legco_single_leaf_requires_full_chain_to_existing_root():
    import hashlib
    import httpx
    from mcp_open_data_hk.resource_fetch import source_tls_context

    def fingerprints(ctx):
        return {
            hashlib.sha256(der).hexdigest()
            for der in ctx.get_ca_certs(binary_form=True)
        }

    approved = "cb730c3a5fe958b8bdc5b363892c9f530b33f98a43ce3c2578fce096b4ae233c"
    roots = fingerprints(httpx.create_ssl_context(verify=True, trust_env=False))
    ctx = source_tls_context("app.legco.gov.hk")
    assert fingerprints(ctx) - roots == {approved}
    assert roots.issubset(fingerprints(ctx))
    assert not ctx.verify_flags & ssl.VERIFY_X509_PARTIAL_CHAIN
    assert ctx.verify_mode == ssl.CERT_REQUIRED and ctx.check_hostname
    assert approved not in fingerprints(source_tls_context("app.legco.gov.hk.invalid"))


def test_legco_leaf_only_handshake_keeps_root_and_hostname_checks(
    monkeypatch, tmp_path
):
    """One in-memory handshake per case. No external provider or test listener."""
    import datetime
    import httpx
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from mcp_open_data_hk.resource_fetch import source_tls_context

    name = "app.legco.gov.hk"
    pem = serialization.Encoding.PEM
    now = datetime.datetime.now(datetime.timezone.utc)

    def issue(subject, ca=None, is_ca=True):
        key = ec.generate_private_key(ec.SECP256R1())
        dn = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, subject)])
        template = (
            x509.CertificateBuilder()
            .subject_name(dn)
            .issuer_name(ca[0].subject if ca else dn)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(hours=1))
            .not_valid_after(now + datetime.timedelta(hours=1))
            .add_extension(
                x509.BasicConstraints(ca=is_ca, path_length=None), critical=True
            )
            .add_extension(
                x509.SubjectKeyIdentifier.from_public_key(key.public_key()),
                critical=False,
            )
            .add_extension(
                x509.AuthorityKeyIdentifier.from_issuer_public_key(
                    (ca[1] if ca else key).public_key()
                ),
                critical=False,
            )
            .add_extension(
                x509.KeyUsage(
                    True, False, False, False, False, is_ca, is_ca, None, None
                ),
                critical=True,
            )
        )
        if not is_ca:
            template = template.add_extension(
                x509.SubjectAlternativeName([x509.DNSName(subject)]), critical=False
            )
        return template.sign(ca[1] if ca else key, hashes.SHA256()), key

    root = issue("Test root")
    issuer = issue("Test issuer", root)
    leaf, key = issue(name, issuer, False)
    bundle = tmp_path / "leaf.pem"
    bundle.write_bytes(
        leaf.public_bytes(pem)
        + key.private_bytes(
            pem, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
    )
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(bundle)

    def handshake(extra, host=name):
        base = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        base.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
        for cert in extra:
            base.load_verify_locations(cadata=cert[0].public_bytes(pem).decode("ascii"))
        monkeypatch.setattr(httpx, "create_ssl_context", lambda **kw: base)
        ctx = source_tls_context(name)
        incoming, outgoing = ssl.MemoryBIO(), ssl.MemoryBIO()
        received, sent = ssl.MemoryBIO(), ssl.MemoryBIO()
        client = ctx.wrap_bio(incoming, outgoing, server_hostname=host)
        peer = server.wrap_bio(received, sent, server_side=True)
        for _ in range(16):
            try:
                client.do_handshake()
                return
            except ssl.SSLWantReadError:
                pass
            received.write(outgoing.read())
            try:
                peer.do_handshake()
            except ssl.SSLWantReadError:
                pass
            incoming.write(sent.read())
        pytest.fail("incomplete handshake")

    for authorities in ([root], [issuer]):
        with pytest.raises(ssl.SSLCertVerificationError):
            handshake(authorities)
    with pytest.raises(ssl.SSLCertVerificationError):
        handshake([root, issuer], "wrong.invalid")
    handshake([root, issuer])


@pytest.mark.asyncio
async def test_legacy_metadata_recovery_is_explicit_and_bounded(
    resource_service, monkeypatch
):
    async def unavailable(*args, **kwargs):
        raise DomainError("UPSTREAM_UNAVAILABLE", "Unavailable")

    monkeypatch.setattr("mcp_open_data_hk.server.make_api_request", unavailable)
    async with Client(create_app(resource_service).state.mcp) as client:
        hit = await client.call_tool("search_datasets", {"query": "Sample", "limit": 1})
        assert hit.data["results"][0]["name"] == "sample"
        assert hit.data["count"] == 1 and not hit.data["has_more"]
        info = await client.call_tool("get_dataset_details", {"dataset_id": "sample"})
        assert info.data["resources"][0]["id"] == "r1"
        assert info.data["recovery"]["reason"] == "UPSTREAM_UNAVAILABLE"
        for name, args in [
            ("search_datasets", {"query": "missing"}),
            ("search_datasets", {"query": "title:sample"}),
            ("search_datasets", {"query": "sample", "language": "tc"}),
            ("search_datasets", {"limit": 101}),
            ("get_dataset_details", {"dataset_id": "sample", "include_tracking": True}),
            ("get_dataset_details", {"dataset_id": "absent"}),
        ]:
            failure = await client.call_tool(name, args, raise_on_error=False)
            assert (
                failure.is_error and "UPSTREAM_UNAVAILABLE" in failure.content[0].text
            )
        for name, args, hint in [
            (
                "hk_transport_journey",
                {"origin": "Central", "destination": "Admiralty", "limit": 10},
                "1 to 5",
            ),
            ("hk_transport_stop_search", {}, "Use q"),
            ("hk_catalogue_search", {"limit": 101}, "1 to 100"),
            ("hk_dataset_resources", {"datasetId": "missing"}, "hk_catalogue_search"),
        ]:
            failure = await client.call_tool(name, args, raise_on_error=False)
            assert failure.is_error and hint in failure.content[0].text


def test_native_identifiers_resolve_only_unambiguous_records(resource_service):
    catalogue = resource_service.resources.catalogue
    uid = "923a02ae-4a14-4a28-8a2b-1215d3dff08f"
    native = "e81b9d35-ac4c-4860-a05d-97ca97862442"
    d = dict(catalogue.dataset("sample"), nativeId=native)
    r = dict(catalogue.resource("r1"), aliases=[{"id": uid}])
    catalogue.publish([d], [r], {})
    assert catalogue.resource(uid)["id"] == "r1"
    with TestClient(create_app(resource_service)) as http:
        assert (
            http.get(f"/api/v1/catalogue/datasets/{native}/resources").json()["items"][
                0
            ]["id"]
            == "r1"
        )
    catalogue.publish([d, dict(d, id="other")], [r, dict(r, id="r2")], {})
    with pytest.raises(DomainError, match="AMBIGUOUS_RESOURCE_ID"):
        catalogue.resource(uid)
    with pytest.raises(DomainError, match="DATASET_NOT_FOUND"):
        catalogue.dataset(native)
