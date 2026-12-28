"""Read only the inventoried LegCo OData feeds. No link traversal."""

import io
import json
import re
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit
from xml.etree.ElementTree import ParseError

import ijson
from defusedxml import ElementTree
from defusedxml.common import DefusedXmlException

from .resource_formats import MAX_ROWS, invalid, parse

REVISION = "legco-atom-1"
JSON_REVISION = "legco-json-1"
ATOM = "{http://www.w3.org/2005/Atom}"
DATA = "{http://schemas.microsoft.com/ado/2007/08/dataservices}"
META = "{http://schemas.microsoft.com/ado/2007/08/dataservices/metadata}"
ROUTES = {
    "legco-billsdb-bills-database": ("/BillsDB/odata/Vbills",),
    "legco-questiondb-questions-database": tuple(
        f"/QuestionsDB/odata/View{kind}Questions{lang}"
        for kind in ("Oral", "Written")
        for lang in ("Eng", "Chi")
    ),
    "legco-refdb-reference-database": tuple(
        "/ScheduleDB/odata/" + entity
        for entity in ("Tmember_term", "Tmembership", "Tcommittee", "Tsession", "Tterm")
    ),
    "legco-scheduledb-schedule-database": ("/ScheduleDB/odata/Tmeeting",),
    "legco-vrdb-voting-results": ("/vrdb/odata/vVotingResult",),
    "legco-webcastdb-webcast-database": tuple(
        "/wcod/odata/" + entity
        for entity in ("VArchiveMeeting", "VMeetingInfo", "VLiveMeeting")
    ),
}


def selection(resource):
    """Match only a different serialization of the very same canonical query."""
    dataset = resource.get("datasetId")
    if dataset not in ROUTES or resource.get("format") not in {"XML", "JSON"}:
        return None
    try:
        u = urlsplit(resource["url"])
        if (
            u.scheme != "https"
            or u.netloc != "app.legco.gov.hk"
            or u.path not in ROUTES[dataset]
            or u.fragment
        ):
            return None
        pairs = parse_qsl(
            # Four membership feeds start with an empty separator. Leave the
            # requested URL and the distinction between expand and $expand intact.
            u.query.removeprefix("&"),
            keep_blank_values=True,
            strict_parsing=True,
            errors="strict",
            max_num_fields=16,
        )
    except ValueError:
        return None
    params = dict(pairs)
    if len(params) != len(pairs):
        return None
    fmt = params.pop("$format", "json")
    if fmt != resource["format"].lower():
        return None
    return dataset, u.path, tuple(sorted(params.items()))


def atom(resource):
    return resource.get("format") == "XML" and selection(resource) is not None


def check_json(body):
    """Inspect the complete local transfer without retaining rows or following links."""
    count = 0
    declared = None
    found = False
    with body.open("rb") if isinstance(body, Path) else io.BytesIO(body) as stream:
        if stream.read(3) != b"\xef\xbb\xbf":
            stream.seek(0)
        keys = []
        for prefix, event, value in ijson.parse(stream):
            if not keys and event != "start_map":
                invalid("Expected LegCo envelope", "INCOMPLETE_SOURCE")
            if event == "map_key":
                if (
                    value in keys[-1]
                    or value in {"odata.nextLink", "@nextLink", "__next"}
                    or value.endswith("@nextLink")
                    or value.endswith("@odata.nextLink")
                ):
                    invalid(
                        "Ambiguous or paginated LegCo response", "INCOMPLETE_SOURCE"
                    )
                keys[-1].add(value)
                if len(keys[-1]) > 1000:
                    invalid("LegCo field budget exceeded", "SOURCE_TOO_COMPLEX")
            elif event in {"start_map", "start_array"}:
                keys.append(set())
                if len(keys) > 30:
                    invalid("LegCo nesting budget exceeded", "SOURCE_TOO_COMPLEX")
            elif event in {"end_map", "end_array"}:
                keys.pop()
                continue
            if prefix == "value" and event == "start_array" and len(keys) == 2:
                found = True
            elif prefix == "value.item" and event != "map_key":
                if event != "start_map":
                    invalid("Expected LegCo record", "INCOMPLETE_SOURCE")
                count += 1
            elif prefix in {"@odata.count", "odata.count", "@count"}:
                if declared is not None or not re.fullmatch("[0-9]{1,15}", str(value)):
                    invalid("Ambiguous LegCo count", "INCOMPLETE_SOURCE")
                declared = int(value)
    if not found or (declared is not None and declared != count):
        invalid("LegCo record count mismatch", "INCOMPLETE_SOURCE")
    return count


def _one(e, tag):
    nodes = e.findall(tag)
    if len(nodes) != 1:
        invalid("Expected one LegCo Atom element")
    return nodes[0]


def _entry(e, depth):
    if depth > 6:
        invalid("Nested LegCo expansion exceeds budget", "SOURCE_TOO_COMPLEX")
    props = _one(_one(e, ATOM + "content"), META + "properties")
    row = {}
    for field in props:
        if not field.tag.startswith(DATA) or len(field):
            invalid("Unexpected LegCo property structure")
        key = field.tag[len(DATA) :]
        null = field.get(META + "null", "false")
        if (
            key in row
            or null not in {"true", "false"}
            or (null == "true" and field.text)
        ):
            invalid("Ambiguous LegCo field")
        row[key] = None if null == "true" else field.text or ""
    if not row:
        invalid("Missing LegCo properties")
    for link in e.findall(ATOM + "link"):
        if link.find(META + "inline") is None:
            continue
        inline = _one(link, META + "inline")
        key = link.get("title")
        if not key or key in row or len(inline) > 1 or (inline.text or "").strip():
            invalid("Ambiguous LegCo relationship")
        if not len(inline):
            row[key] = None
        elif inline[0].tag == ATOM + "feed":
            row[key] = _feed(inline[0], depth + 1)[0]
        elif inline[0].tag == ATOM + "entry":
            row[key] = _entry(inline[0], depth + 1)
        else:
            invalid("Unexpected LegCo relationship")
    return row


def _feed(root, depth=0):
    if root.tag != ATOM + "feed" or any(
        el.tag not in {META + "count"}
        and (not el.tag.startswith(ATOM) or el.tag == ATOM + "error")
        for el in root
    ):
        invalid("Expected LegCo Atom feed")
    if any(
        (link.get("rel") or "").rsplit("/", 1)[-1].lower() == "next"
        for link in root.findall(ATOM + "link")
    ):
        invalid("LegCo feed has another page", "INCOMPLETE_SOURCE")
    entries = root.findall(ATOM + "entry")
    if len(entries) > MAX_ROWS:
        invalid("Too many LegCo rows", "SOURCE_TOO_LARGE")
    counts = root.findall(META + "count")
    declared = None
    if counts:
        value = (_one(root, META + "count").text or "").strip()
        if not re.fullmatch("[0-9]{1,15}", value) or int(value) != len(entries):
            invalid("LegCo entry count mismatch", "INCOMPLETE_SOURCE")
        declared = int(value)
    if not entries and (
        not root.findtext(ATOM + "id") or root.find(ATOM + "title") is None
    ):
        invalid("Incomplete LegCo feed metadata")
    return [_entry(e, depth) for e in entries], declared


def read(body):
    try:
        root = ElementTree.fromstring(body, forbid_dtd=True)
    except (ParseError, DefusedXmlException, ValueError):
        invalid("Invalid LegCo Atom response")
    entries, count = _feed(root)
    rows, schema = parse(json.dumps(entries, ensure_ascii=False).encode(), "JSON")
    schema.update(
        format="XML",
        readerContract=REVISION,
        rootTag=ATOM + "feed",
        scope="source_response",
        declaredCount=count,
        rowMeaning="One top-level Atom entry. Inline relationships remain nested. Non-null scalar values retain their source text.",
    )
    return rows, schema


def annotate(db, generation, items, unpack, now):
    """Only suggest another verified format for the same dated selection."""
    datasets = {item["datasetId"] for item in items if selection(item)}
    for dataset in datasets:
        candidates = {}
        entries = set()
        checked_json = set()
        # Include formats outside this page. Never treat the old feed-level
        # check or a selected subpath as a verified count of default entries.
        for row in db.execute(
            """
            SELECT r.id,r.payload,c.rows,c.validated,v.schema_json
              FROM inventory_resources r JOIN resource_checks c ON r.id=c.id
              JOIN resource_variants v ON v.resource=c.id AND v.validated=c.validated AND v.hash=c.hash
              WHERE r.generation=? AND r.dataset=? AND c.status='queryable'
                AND v.status='queryable' AND v.schema_json IS NOT NULL
        """,
            (generation, dataset),
        ):
            resource = unpack(row["payload"])
            key = selection(resource)
            if not key:
                continue
            schema = unpack(row["schema_json"])
            if not isinstance(row["rows"], int) or row["rows"] < 0:
                continue
            if any((schema.get("sourceSelection") or {}).values()):
                continue
            if resource["format"] == "XML":
                if schema.get("readerContract") != REVISION:
                    continue
                entries.add(row["id"])
            elif schema.get("recordPath") != "value":
                continue
            elif schema.get("legcoEnvelope") == JSON_REVISION:
                checked_json.add(row["id"])
            candidates.setdefault(key, []).append(
                (row["id"], resource["format"], row["validated"], row["rows"])
            )
        for item in items:
            if item.get("datasetId") != dataset:
                continue
            key = selection(item)
            if not key:
                continue
            check = item["validation"]
            legacy = (
                atom(item)
                and check["status"] == "queryable"
                and item["id"] not in entries
            )
            if legacy:
                check["recordCount"] = None
                check["recordScope"] = "feed_only"
            elif atom(item) and item["id"] in entries:
                check["recordScope"] = "atom_entries"
            elif item["format"] == "JSON" and check["status"] == "queryable":
                check["recordScope"] = "json_response"
                check["paginationChecked"] = item["id"] in checked_json
            if not legacy and check["status"] not in (
                "capacity_limited",
                "unavailable",
            ):
                continue
            others = [
                c
                for c in candidates.get(key, [])
                if c[1] != item["format"]
                and c[2] + check["freshness"]["reviewIntervalSeconds"] > now
            ]
            if len(others) == 1:
                rid, fmt, at, n = others[0]
                item["alternateFormat"] = {
                    "resourceId": rid,
                    "format": fmt,
                    "lastValidatedAt": at,
                    "recordCount": n,
                    "scope": "same_dataset_endpoint_and_query_except_format",
                    "paginationChecked": fmt == "XML" or rid in checked_json,
                }
