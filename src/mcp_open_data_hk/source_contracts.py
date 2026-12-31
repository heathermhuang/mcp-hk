"""Narrow provider-declared type variations; source values are never rewritten."""

from urllib.parse import parse_qs, urlsplit
from datetime import date

from .contracts import DomainError
from . import wind_csv

TD_PARKING = "td-parking-basic-1"
HKO_WARNING = "hko-rhrread-warning-1"
HKO_CURRENT = "hko-rhrread-2"
CSV_DATE_PREAMBLE = "csv-date-preamble-1"


def date_only_header(values):
    values = [str(v).strip() for v in values if v is not None and str(v).strip()]
    if len(values) != 1:
        return False
    try:
        return date.fromisoformat(values[0]).isoformat() == values[0]
    except ValueError:
        return False


HKO_DICTIONARY = (
    "https://www.hko.gov.hk/tc/weatherAPI/doc/files/HKO_Open_Data_API_Documentation.pdf"
)


def typed_bindings(schema):
    """Inherit only a locally qualified source contract, never a matching field name."""
    result = dict(schema.get("typedFieldBindings", {}))
    if (schema.get("sourceContract") or {}).get("id") == HKO_CURRENT and any(
        f["name"] == "updateTime" and set(f.get("types", [])) == {"string"}
        for f in schema.get("fields", [])
    ):
        result.setdefault(
            "updateTime",
            {
                "kind": "datetime",
                "conversion": "iso8601_timezone_required",
                "evidence": HKO_DICTIONARY,
                "revision": HKO_CURRENT,
            },
        )
    return result


def annotate(resource, rows, schema):
    wind_csv.annotate(resource, rows, schema)
    if (
        resource.get("datasetId") == "hk-td-tis_5-real-time-parking-vacancy-data"
        and resource.get("url")
        == "https://resource.data.one.gov.hk/td/carpark/basic_info_all.json"
        and resource.get("format") == "JSON"
        and any(f["name"] == "park_id" for f in schema.get("fields", []))
    ):
        if any(
            "is_auto_park" in row and not isinstance(row["is_auto_park"], str)
            for row in rows
        ):
            raise DomainError(
                "SOURCE_SCHEMA_CHANGED",
                "Unexpected is_auto_park type in TD parking data",
                409,
            )
        schema["sourceContract"] = {
            "id": TD_PARKING,
            "scope": "Optional is_auto_park string in TD basic parking information. Source values are preserved.",
        }
        return
    url = urlsplit(resource["url"])
    if (
        resource.get("datasetId") != "hk-hko-rss-current-weather-report"
        or url.hostname != "data.weather.gov.hk"
        or url.path != "/weatherAPI/opendata/weather.php"
        or parse_qs(url.query).get("dataType") != ["rhrread"]
        or not any(f["name"] == "warningMessage" for f in schema.get("fields", []))
    ):
        return
    for row in rows:
        if "specialWxTips" in row and not isinstance(row["specialWxTips"], list):
            raise DomainError(
                "SOURCE_SCHEMA_CHANGED",
                "Expected an array of HKO special weather tips",
                409,
            )
        value = row.get("warningMessage")
        if value != "" and not (
            isinstance(value, list) and all(isinstance(x, str) for x in value)
        ):
            raise DomainError(
                "SOURCE_SCHEMA_CHANGED",
                "HKO warningMessage violates its declared array-or-empty-string contract",
                409,
            )
        if (
            "uvindex" in row
            and row["uvindex"] != ""
            and not isinstance(row["uvindex"], dict)
        ):
            raise DomainError(
                "SOURCE_SCHEMA_CHANGED",
                "HKO uvindex violates its object-or-empty-string contract",
                409,
            )
    if any(f["name"] == "updateTime" for f in schema.get("fields", [])):
        schema["typedFieldBindings"] = {
            "updateTime": {
                "kind": "datetime",
                "conversion": "iso8601_timezone_required",
                "evidence": HKO_DICTIONARY,
                "revision": HKO_CURRENT,
            }
        }
    schema["sourceContract"] = {
        "id": HKO_CURRENT,
        "dictionaryUrl": HKO_DICTIONARY,
        "scope": "Optional specialWxTips array, warningMessage array/empty-string and uvindex object/empty-string variations. Other inferred field changes remain subject to drift checks. Raw source values are retained.",
    }


def comparable_fields(schema, contract=None):
    fields = []
    columns = schema.get("sourceColumns", [])
    aliases = (
        {c["name"]: "_column_" + str(c["columnIndex"]) for c in columns}
        if contract == CSV_DATE_PREAMBLE
        and date_only_header(c.get("sourceHeader") for c in columns)
        else {}
    )
    for field in schema.get("fields", []):
        if (
            contract == TD_PARKING
            and field["name"] == "is_auto_park"
            and field["types"] == ["string"]
        ):
            continue
        if (
            contract == HKO_CURRENT
            and field["name"] == "specialWxTips"
            and field["types"] == ["array"]
        ):
            continue
        if contract == wind_csv.REVISION and wind_csv.legacy_overflow(schema, field):
            continue
        types = [t for t in field["types"] if t != "null"]
        if (
            contract in {HKO_WARNING, HKO_CURRENT}
            and field["name"] == "warningMessage"
            and types
            and set(types) <= {"array", "string"}
        ):
            types = ["array", "string"]
        if (
            contract == HKO_CURRENT
            and field["name"] == "uvindex"
            and types
            and set(types) <= {"object", "string"}
        ):
            types = ["object", "string"]
        fields.append(
            {"name": aliases.get(field["name"], field["name"]), "types": types}
        )
    return sorted(fields, key=lambda field: field["name"])
