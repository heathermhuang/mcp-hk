"""Known closures for HKEX Disclosure of Interests daily reports."""

import re
from datetime import date

# HKEX Securities Market holiday circulars CT/075/25 and CT/077/26.
# Half-days are report days. For years without a circular here, only known
# weekends qualify. A validated report takes precedence over the calendar.
HOLIDAYS = {
    "2026-01-01",
    "2026-02-17",
    "2026-02-18",
    "2026-02-19",
    "2026-04-03",
    "2026-04-06",
    "2026-04-07",
    "2026-05-01",
    "2026-05-25",
    "2026-06-19",
    "2026-07-01",
    "2026-10-01",
    "2026-10-19",
    "2026-12-25",
    "2027-01-01",
    "2027-02-08",
    "2027-02-09",
    "2027-03-26",
    "2027-03-29",
    "2027-04-05",
    "2027-05-13",
    "2027-06-09",
    "2027-07-01",
    "2027-09-16",
    "2027-10-01",
    "2027-10-08",
    "2027-12-27",
}
REPORT_PATH = re.compile(r"/di/summary/DSM([0-9]{4})([0-9]{2})([0-9]{2})C[1-4]\.htm")


def _closed(day, observed_days):
    if day in observed_days:
        return False
    try:
        return day in HOLIDAYS or date.fromisoformat(day).weekday() >= 5
    except (TypeError, ValueError):
        return False


def public_coverage(coverage, query_coverage=None):
    """Separate closures from coverage gaps without changing accepted reports."""
    if coverage is None:
        return coverage, query_coverage

    observed_days = {report["day"] for report in coverage.get("reports", [])}
    closure_dates, gaps = set(), []
    for path in coverage.get("unavailableRecheckDates", []):
        match = REPORT_PATH.fullmatch(path)
        day = "-".join(match.groups()) if match else None
        if day and _closed(day, observed_days):
            closure_dates.add(day)
        else:
            gaps.append(path)
    coverage = {
        **coverage,
        "unavailableRecheckDates": gaps,
        "noReportScheduledDates": sorted(closure_dates),
    }

    if query_coverage is not None and "unobservedReports" in query_coverage:
        closure_dates, missing = set(), []
        for entry in query_coverage["unobservedReports"]:
            day = entry["summaryDate"]
            if _closed(day, observed_days):
                closure_dates.add(day)
            else:
                missing.append(entry)
        query_coverage = {
            **query_coverage,
            "completeRequestedReports": not missing,
            "unobservedReports": missing,
            "noReportScheduledDates": sorted(closure_dates),
        }
    return coverage, query_coverage
