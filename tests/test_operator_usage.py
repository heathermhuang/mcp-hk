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
