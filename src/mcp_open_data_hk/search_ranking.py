"""Pure deterministic relevance; SQLite calls the same primitives as guided views.

No source I/O or volatile capability state belongs in this ordering contract.
"""

import json
import unicodedata


# Existing qualified HKO measurement shortcuts; aliases describe a task, not
# translated source metadata or a new semantic/source binding.
TASK_ALIASES = {
    "hk-td-tis_5-real-time-parking-vacancy-data": [
        "parking availability",
        "available parking",
        "car park vacancies",
        "泊車位",
        "即時車位",
        "real time parking availability",
        "parking vacancy",
        "carpark availability",
        "parking spaces available",
        "即時停車場空位",
        "停車場車位空缺",
        "停車場空位",
    ],
    "hk-dpo-datagovhk1-carpark-info-vacancy": [
        "car park vacancy",
        "parking vacancies",
        "car park availability",
        "carpark info",
        "停車場資訊",
        "停車場空位",
    ],
    "hk-td-msd_1-metered-parking-spaces-data": [
        "metered parking",
        "parking meters",
        "street parking",
        "咪錶車位",
        "路旁泊車位",
    ],
    "aahk-team1-flight-info": [
        "flight status",
        "airport departures",
        "flight information",
        "機場航班",
        "航班資訊",
        "航班狀態",
        "flight arrivals",
        "flight departures",
        "airport flights",
        "航班抵達",
        "離港航班",
    ],
    "hk-td-sm_4-traffic-data-strategic-major-roads": [
        "live road traffic",
        "traffic speed",
        "主要道路交通情況",
    ],
    "hk-hko-rss-current-weather-report": [
        "weather",
        "current weather",
        "hong kong weather",
        "weather now",
        "香港天氣",
        "即時天氣",
        "天氣",
        "現時天氣",
    ],
}

CATALOGUE_INTENT = frozenset(
    [
        "mcp:catalogue",
        "catalogue",
        "catalog",
        "data catalogue",
        "dataset catalogue",
        "government dataset catalogue",
        "數據目錄",
        "資料目錄",
        "政府數據目錄",
    ]
)


def normalise(text):
    return " ".join(unicodedata.normalize("NFKC", str(text or "")).casefold().split())


def bucket(item, query, aliases=None):
    phrase = normalise(query)
    gateway = item.get("packId") == "catalogue" or item.get("id") == "mcp:catalogue"
    if gateway:
        return -1 if phrase in CATALOGUE_INTENT else 5
    if phrase in [normalise(item.get(k)) for k in ("id", "title", "titleZhHant")]:
        return 0
    if phrase in [normalise(a) for a in (aliases or {}).get(item.get("id"), [])]:
        return 1
    terms = phrase.split()
    if any(
        all(t in normalise(item.get(k)) for t in terms)
        for k in ("title", "titleZhHant")
    ):
        return 2
    if all(t in normalise(item.get("provider")) for t in terms):
        return 3
    return 4


def relevance_key(item, query, aliases=None):
    return bucket(item, query, aliases), normalise(item.get("title")), item["id"]


def register_sql(db, query, aliases):
    # Payloads stay in SQLite; only the final bounded window is materialized.
    db.create_function("search_normalise", 1, normalise, deterministic=True)
    db.create_function(
        "relevance_bucket",
        1,
        lambda payload: bucket(json.loads(payload), query, aliases),
        deterministic=True,
    )
    db.create_function(
        "relevance_title",
        1,
        lambda payload: normalise(json.loads(payload).get("title")),
        deterministic=True,
    )


def query_guide(resource):
    """Only reviewed representations get shortcuts. Recheck fields before projection."""
    guides = {
        "5e863e49ba451fb1d2bac2c0009aafe5": (
            "hk-td-tis_5-real-time-parking-vacancy-data",
            {
                "fields": ["park_id", "vehicle_type"],
                "en": "Vacancies by vehicle type. Expand vehicle_type and check its timestamp. Match park_id to the basic information feed.",
                "zh": "按車種查看空位。展開 vehicle_type 查看更新時間，以 park_id 配對基本資料。",
            },
        ),
        "b5ed2b54b2ce9e91ac3d657992789070": (
            "hk-td-tis_5-real-time-parking-vacancy-data",
            {
                "fields": [
                    "park_id",
                    "name_en",
                    "name_tc",
                    "district_en",
                    "district_tc",
                    "latitude",
                    "longitude",
                ],
                "en": "Find a car park by name or district, then use the same park_id in the vacancy feed.",
                "zh": "按名稱或地區找停車場，再以相同的 park_id 查空位。",
            },
        ),
        "93962a58cdd448fc7907556bfdc0749b": (
            "hk-dpo-datagovhk1-carpark-info-vacancy",
            {
                "fields": [
                    "park_Id",
                    "name",
                    "district",
                    "displayAddress",
                    "opening_status",
                    "modifiedDate",
                ],
                "en": "Car park directory. Use park_Id with a capital I. For vacancies, search for parking availability.",
                "zh": "停車場目錄。欄名 park_Id 的 I 是大寫。如要查空位，請搜尋即時車位。",
            },
        ),
        "09a0ff52d3ca25dfcaef1b584bebc49c": (
            "aahk-team1-flight-info",
            {
                "parameters": ["date"],
                "recordPath": "/0/list",
                "en": "Past passenger departures only. Enter a date (YYYY-MM-DD). Select /0/list when the dated schema offers it. Check lastUpdatedTime.",
                "zh": "只涵蓋過往離港客運航班。輸入日期（YYYY-MM-DD），如該日提供 /0/list，請選取並查看 lastUpdatedTime。",
            },
        ),
    }
    match = guides.get(resource["id"])
    if match and resource["datasetId"] == match[0]:
        return match[1]
    return None
