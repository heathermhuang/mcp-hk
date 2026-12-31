"""Read the private MCP.HK weekly report. No public probes or user data."""

import argparse
from datetime import datetime, timezone, timedelta
import json
from pathlib import Path
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("Unexpected redirect from private report")


def read(path):
    secret = json.loads(path.read_text())["OPS_TOKEN"]
    request = urllib.request.Request(
        "https://mcp.hk/__ops/adoption",
        headers={
            "Authorization": "Bearer " + secret,
            "User-Agent": "mcp.hk-operations/0.3",
        },
    )
    with urllib.request.build_opener(NoRedirect).open(request, timeout=45) as response:
        data = json.loads(response.read(65536))
    if data.get("version") != 1 or data.get("timeZone") != "UTC":
        raise ValueError("Report unavailable or unsupported")
    if abs((utc(data["asOf"]) - datetime.now(timezone.utc)).total_seconds()) > 300:
        raise ValueError("Stale report")
    return data


def utc(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def render(data):
    monday = utc(data["asOf"]).date()
    monday -= timedelta(days=monday.weekday())
    lines = ["MCP.HK · completed UTC weeks", "Measurement began " + data["since"]]
    for index, key in enumerate(("latest", "previous"), 1):
        week = data[key]
        if week["start"] != str(monday - timedelta(days=7 * index)) or week[
            "through"
        ] != str(monday - timedelta(days=7 * index - 6)):
            raise ValueError("Report calendar mismatch")
        if week["registered"] != sum(row["attempts"] for row in week["traffic"]):
            raise ValueError("Report totals do not reconcile")
        lines.append(
            week["start"]
            + " to "
            + week["through"]
            + (" · partial coverage" if not week["complete"] else "")
        )
        for field, title in [
            ("verified", "Confirmed external"),
            ("declared", "Self-declared only"),
        ]:
            item = week[field]
            if item is None:
                lines.append(title + " · unavailable before measurement")
                continue
            prior = data["previous"][field] if index == 1 else None
            retained = item["retained"]
            retention = "unavailable" if retained is None else str(retained)
            if (
                prior
                and prior["active"]
                and retained is not None
                and week["complete"]
                and data["previous"]["complete"]
                and all(
                    data[k]["observedDays"] == 7
                    and not data[k]["capped"]
                    and not data[k]["attributionGap"]
                    for k in ("latest", "previous")
                )
            ):
                retention += " of {} ({:.1%})".format(
                    prior["active"], retained / prior["active"]
                )
            lines.append(
                f"{title} · {item['active']} active installations, {item['repeat']} on multiple days, {retention} retained from the preceding week, {item['successful']} successful calls, {item['failures']} errors in {item['attempts']} attempts"
            )
        lines.append(
            f"Excluded · {week['excluded']} internal/test, {week['privacyOptOut']} opted out, {week['unattributed']} unattributed"
        )
        if week["observedDays"] < 7:
            lines.append(
                f"INCOMPLETE · MCP observations on {week['observedDays']} of 7 days"
            )
        if week["attributionGap"] or week["capped"]:
            lines.append(
                f"INCOMPLETE · {week['attributionGap']} count discrepancy, {week['capped']} capacity misses"
            )
    lines.append(
        "Only successful registered MCP results qualify. Counts are observed installations, not people. No linked use does not establish zero demand."
    )
    return "\n".join(lines)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--secrets", type=Path, default=Path("deploy/cloudflare/.ops-secrets.json")
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    report = read(args.secrets)
    print(json.dumps(report, indent=2) if args.json else render(report))
