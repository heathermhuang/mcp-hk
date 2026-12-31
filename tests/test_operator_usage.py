import importlib.util
from pathlib import Path
import hashlib
import hmac


def test_managed_and_short_lived_usage_labels(tmp_path, monkeypatch):
    path = Path(__file__).parents[1] / "scripts" / "usage_test_header.py"
    spec = importlib.util.spec_from_file_location("usage_test_header", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    config = tmp_path / "config.json"
    config.write_text('{"OPS_TOKEN":"test-only"}')
    monkeypatch.setattr(module, "operator_file", lambda: config)
    monkeypatch.setattr(module.time, "time", lambda: 1800000000)
    for url in (
        "http://localhost/mcp",
        "https://mcp.hk.example/mcp",
        "https://mcp.hk/other",
    ):
        assert module.test_headers(url) == {}
    marker = module.test_headers("https://mcp.hk/mcp")["X-Mcp-Usage-Test"]
    assert (
        marker
        == "1800000000."
        + hmac.new(
            b"test-only", b"mcp.hk:usage-test:v1:1800000000", hashlib.sha256
        ).hexdigest()
    )
    assert module.label(config, True) == (
        "X-Mcp-Usage-Internal",
        hmac.new(
            b"test-only", b"mcp.hk:internal-agent:v1:managed", hashlib.sha256
        ).hexdigest(),
    )


def test_weekly_report_handles_missing_history_and_capacity():
    path = Path(__file__).parents[1] / "scripts" / "weekly_adoption.py"
    spec = importlib.util.spec_from_file_location("weekly_adoption", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    row = dict(
        registered=3,
        observedDays=7,
        traffic=[{"attempts": 3}],
        verified=None,
        declared=None,
        complete=False,
        excluded=1,
        unattributed=2,
        privacyOptOut=0,
        capped=0,
        attributionGap=0,
    )
    previous = dict(row, start="2026-12-21", through="2026-12-27")
    latest = dict(
        row,
        start="2026-12-28",
        through="2027-01-03",
        capped=1,
        verified=dict(
            active=1, repeat=1, retained=None, successful=2, failures=0, attempts=2
        ),
        unattributed=0,
    )
    text = module.render(
        dict(
            asOf="2027-01-04T01:30:00Z",
            since="2026-12-31T14:00:00Z",
            latest=latest,
            previous=previous,
        )
    )
    assert "1 active installations" in text
    assert "partial coverage" in text and "unavailable before measurement" in text
    assert "INCOMPLETE" in text and "1 capacity misses" in text


def test_external_configuration_is_scoped_and_unique():
    path = Path(__file__).parents[1] / "scripts" / "external_installation.py"
    spec = importlib.util.spec_from_file_location("external_installation", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    pair = module.settings("fixture")
    assert set(pair) == {"X-Mcp-Usage-Installation", "X-Mcp-Usage-External"}
    assert pair != module.settings("fixture")
    identifier = pair["X-Mcp-Usage-Installation"]
    assert module.uuid.UUID(identifier).version == 4
    assert (
        pair["X-Mcp-Usage-External"]
        == hmac.new(
            b"fixture", ("mcp.hk:external:v1:" + identifier).encode(), hashlib.sha256
        ).hexdigest()
    )
