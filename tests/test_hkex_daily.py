import asyncio
from datetime import date
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hkex_daily_support import DAY, menu, report
from mcp_open_data_hk.curated.hkex_daily.parser import (
    parse_menu,
    parse_report,
    Document,
    MAX_BODY,
)
from mcp_open_data_hk.hkex_daily import DailyQuery, DailySummaries, SOURCE


@pytest.mark.parametrize("category", [1, 2, 3, 4])
def test_summary_categories_preserve_precision_dates_and_scope(category):
    r = parse_report(report(category), DAY, category)
    row = r["rows"][0]
    assert row["stock_code"] == "00005" and row["issuer_id"] == "hkex:issuer:100"
    assert row["interests"][0]["shares"] == "9007199254740993.00000001"
    assert (
        row["interests"][1]["position"] == "short"
        and row["interests"][1]["shares"] == "0"
    )
    assert row["event_date"] == row["summary_date"] == "2026-10-23"
    assert row["filed_date"] is row["published_timestamp"] is None
    assert row["detail_scope"] == "published_daily_summary_only"
    assert row["associated_corporation"] == (
        "Synthetic associated corporation" if category >= 3 else None
    )


def test_amendment_reference_does_not_become_a_second_disclosure():
    r = parse_report(report(2, amendment=True), DAY, 2)
    assert r["count"] == 1 and r["rows"][0]["revision"]["amends"] == "DA20261022E00001"


@pytest.mark.parametrize("category", [1, 2, 3, 4])
def test_structured_empty_report_is_distinct_from_error_or_login(category):
    assert parse_report(report(category, empty=True), DAY, category)["count"] == 0
    with pytest.raises(ValueError):
        parse_report(
            b"<html><body>Temporarily unavailable</body></html>", DAY, category
        )
    with pytest.raises(ValueError):
        parse_report(
            b"<html><body>Sign in Date: 23/10/2026</body></html>", DAY, category
        )


def test_source_date_identity_schema_and_complete_body_fail_closed():
    with pytest.raises(ValueError, match="DATE_MISMATCH"):
        parse_report(report(), date(2026, 10, 22), 1)
    with pytest.raises(ValueError, match="STOCK_IDENTITY"):
        parse_report(report().replace(b">00005<", b">00006<"), DAY, 1)
    with pytest.raises(ValueError, match="UNRECOGNIZED"):
        parse_report(
            report().replace(
                b'<a href="/di/NSForm2.aspx', b'<a href="/wrong/NSForm2.aspx'
            ),
            DAY,
            1,
        )
    with pytest.raises(ValueError, match="INCOMPLETE"):
        parse_report(report()[:-7], DAY, 1)
    with pytest.raises(ValueError, match="BODY_LIMIT"):
        Document(b"x" * (MAX_BODY + 1))
    with pytest.raises(ValueError, match="SERIAL"):
        parse_report(report().replace(b"CS20261023E00001", b"XX20261023E00001"), DAY, 1)


def test_menu_requires_all_four_categories_for_one_real_date():
    assert parse_menu(menu()) == DAY
    with pytest.raises(ValueError):
        parse_menu(menu().replace(b"C4.htm", b"C2.htm"))
    with pytest.raises(ValueError):
        parse_menu(menu().replace(b"20261023C4", b"20261022C4"))


def test_public_query_bounds():
    from pydantic import ValidationError

    assert DailyQuery(stockCode="5").stockCode == "5"
    for fields in (
        {"stockCode": "000005"},
        {"start": "2026-10-01"},
        {"start": "2026-10-01", "end": "2026-12-01"},
        {"limit": 101},
    ):
        with pytest.raises(ValidationError):
            DailyQuery(**fields)


def scalar_report(category=4, before="0", after="9,007,199,254,740,993.00000001"):
    import re

    cells = iter([before, after])
    return re.sub(
        rb"<table><tr><td>9,007,.*?</table>",
        lambda _: next(cells).encode(),
        report(category),
    )


@pytest.mark.parametrize("form", ["3C", "3D"])
def test_debenture_scalar_balances_preserve_currency_phase_and_precision(form):
    body = scalar_report().replace(b"Form3C", ("Form" + form).encode())
    row = parse_report(body, DAY, 4)["rows"][0]
    assert row["form"] == form and row["currency_as_disclosed"] == "USD"
    assert row["interests"] == []
    assert row["debenture_balances_as_disclosed"] == {
        "before": "0",
        "after": "9,007,199,254,740,993.00000001",
    }
    assert (
        "debenture_balances_as_disclosed"
        not in parse_report(report(4), DAY, 4)["rows"][0]
    )


@pytest.mark.parametrize("category", [1, 2, 3])
def test_untyped_share_balances_remain_rejected(category):
    with pytest.raises(ValueError, match="SUMMARY_UNTYPED_BALANCE"):
        parse_report(scalar_report(category), DAY, category)


@pytest.mark.parametrize(
    "invalid",
    [
        "1,23",
        "-",
        "1,000(L)",
        "12/34",
        "1.0%",
        "1e5",
        "12<br>34",
        "<span>12</span><span>34</span>",
        "1<script>hidden</script>",
        "1" * 41,
        "text",
        "=SUM(1)",
    ],
)
def test_debenture_invalid_amount_never_becomes_a_position_or_zero(invalid):
    with pytest.raises(ValueError, match="SUMMARY_UNTYPED_BALANCE"):
        parse_report(scalar_report(after=invalid), DAY, 4)


def test_scalar_debenture_requires_identified_header():
    with pytest.raises(ValueError):
        parse_report(scalar_report().replace(b"Serial No", b"unrecognized"), DAY, 4)


def test_wrapped_debenture_amount_cannot_absorb_other_text():
    value = parse_report(scalar_report(before="<span>1,234.50</span>"), DAY, 4)
    assert value["rows"][0]["debenture_balances_as_disclosed"]["before"] == "1,234.50"
    with pytest.raises(ValueError, match="^SUMMARY_UNTYPED_BALANCE_OTHER$"):
        parse_report(scalar_report(after="unknown private text"), DAY, 4)


def _summary_backend(coverage, query_coverage=None):
    payload = {
        "source": SOURCE,
        "state": "available",
        "version": "hkex-daily-" + "a" * 32,
        "coverage": coverage,
        "queryCoverage": query_coverage,
        "data": [],
    }
    return DailySummaries(
        SimpleNamespace(
            configured=True,
            slots=asyncio.Semaphore(1),
            fetch=AsyncMock(return_value=payload),
        )
    )


@pytest.mark.asyncio
async def test_public_status_distinguishes_closures_and_preserves_observed_reports(
    monkeypatch,
):
    monkeypatch.setenv("MCP_HK_HKEX_DAILY_ENABLED", "true")
    paths = [
        "/di/summary/DSM20261018C1.htm",
        "/di/summary/DSM20261019C4.htm",
        "/di/summary/DSM20261020C4.htm",
        "/di/summary/DSM20261224C4.htm",
        "/di/summary/DSM20261226C4.htm",
        "/di/summary/DSM20270208C2.htm",
        "/di/summary/DSM20280103C2.htm",
    ]
    observed = [{"day": "2026-12-26", "category": 1}]
    raw = {"unavailableRecheckDates": paths, "reports": observed}
    result = await _summary_backend(raw).query("status")

    assert result["coverage"]["noReportScheduledDates"] == [
        "2026-10-18",
        "2026-10-19",
        "2027-02-08",
    ]
    assert result["coverage"]["unavailableRecheckDates"] == [
        paths[2],
        paths[3],
        paths[4],
        paths[6],
    ]
    assert result["coverage"]["reports"] == observed
    assert len(raw["unavailableRecheckDates"]) == 7


@pytest.mark.asyncio
@pytest.mark.parametrize("include_trading_gap", [False, True])
async def test_public_query_warns_only_about_unobserved_scheduled_reports(
    monkeypatch, include_trading_gap
):
    monkeypatch.setenv("MCP_HK_HKEX_DAILY_ENABLED", "true")
    trading_gap = {"summaryDate": "2026-10-20", "category": 4}
    unobserved = [
        {"summaryDate": day, "category": category}
        for day in ("2026-10-18", "2026-10-19")
        for category in (1, 2, 3, 4)
    ]
    if include_trading_gap:
        unobserved.append(trading_gap)
    coverage = {
        "start": "2026-10-18",
        "endExclusive": "2026-10-21" if include_trading_gap else "2026-10-20",
        "completeRequestedReports": False,
        "unobservedReports": unobserved,
    }
    result = await _summary_backend({"reports": []}, coverage).query("disclosures")
    actual = result["meta"]["queryCoverage"]
    assert result["data"]["items"] == []
    assert actual["noReportScheduledDates"] == ["2026-10-18", "2026-10-19"]
    assert actual["unobservedReports"] == ([trading_gap] if include_trading_gap else [])
    assert actual["completeRequestedReports"] is not include_trading_gap
    gap_warning = any(
        w["code"] == "UNOBSERVED_REPORT_DATES" for w in result["warnings"]
    )
    assert gap_warning is include_trading_gap
    assert coverage["unobservedReports"] == unobserved
