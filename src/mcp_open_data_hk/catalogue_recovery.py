"""Bounded DATA.GOV.HK metadata recovery for the two legacy MCP readers."""

import json
import re

from .catalogue_store import unpack
from .search_ranking import normalise


def accepted_metadata(service, name, args, reason):
    """Preserve upstream errors when no trustworthy equivalent is available."""
    if args.get("language", "en") != "en" or args.get("include_tracking"):
        return None
    if name == "search_datasets":
        q = args.get("query", "*:*")
        limit, offset = args.get("limit", 10), args.get("offset", 0)
        if not (
            type(limit) is int
            and type(offset) is int
            and 1 <= limit <= 100
            and 0 <= offset <= 100000
        ):
            return None
        if q == "*:*":
            terms = []
        elif isinstance(q, str) and re.fullmatch(r"[\w\s-]{1,200}", q) and q.strip():
            terms = normalise(q).split()
            if len(terms) > 10 or any(
                t in ("and", "or", "not") or t.startswith("-") for t in terms
            ):
                return None
        else:
            return None
    elif name != "get_dataset_details" or not isinstance(args.get("dataset_id"), str):
        return None

    with service.store.connect() as db:
        db.execute("BEGIN")
        head = db.execute(
            "SELECT generation,created FROM inventory_head JOIN inventories ON inventories.id=generation WHERE inventory_head.id=1"
        ).fetchone()
        if not head:
            return None
        generation, checked = head
        scope = " FROM inventory_datasets WHERE generation=? AND json_extract(payload,'$.catalogue')='DATA.GOV.HK'"
        if name == "search_datasets":
            db.create_function("fold", 1, normalise, deterministic=True)
            fields = "||' '||".join(
                f"coalesce(json_extract(payload,'$.{field}'),'')"
                for field in ("title", "description", "provider", "id", "keywords")
            )
            clause = scope + f" AND instr(fold({fields}),?)>0" * len(terms)
            values = (generation, *terms)
            count = db.execute("SELECT count(*)" + clause, values).fetchone()[0]
            if not count or offset >= count:
                return None
            rows = db.execute(
                "SELECT payload" + clause + " ORDER BY id LIMIT ? OFFSET ?",
                (*values, limit, offset),
            )
            items = [metadata(json.loads(row[0])) for row in rows]
            result = {
                "count": count,
                "results": items,
                "has_more": offset + len(items) < count,
            }
        else:
            key = args["dataset_id"]
            rows = db.execute(
                "SELECT payload"
                + scope
                + " AND (id=? OR json_extract(payload,'$.nativeId')=?) LIMIT 2",
                (generation, key, key),
            ).fetchall()
            if len(rows) != 1:
                return None
            result = metadata(json.loads(rows[0][0]))
            resources = db.execute(
                "SELECT payload FROM inventory_resources WHERE generation=? AND dataset=? ORDER BY id LIMIT 101",
                (generation, result["name"]),
            ).fetchall()
            if not resources or len(resources) > 100:
                return None
            result["resources"] = [unpack(row[0]) for row in resources]
        result["recovery"] = {
            "source": "DATA.GOV.HK",
            "generation": generation,
            "catalogueCheckedAt": checked,
            "reason": reason,
            "notice": "Live catalogue unavailable. Accepted English metadata snapshot only. Search matches all words, ordered by dataset name. Resource IDs are MCP.HK IDs. Verify records with hk_resource_schema.",
        }
        return (
            result
            if len(json.dumps(result, ensure_ascii=False).encode()) <= 100000
            else None
        )


def metadata(row):
    return {**row, "name": row["id"], "id": row.get("nativeId") or row["id"]}
