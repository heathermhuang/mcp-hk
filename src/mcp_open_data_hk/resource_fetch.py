"""Bounded public-source downloads with DNS-pinned connections and redirect checks."""

import asyncio
import gzip
import hashlib
import http.client
import os
import tempfile
import threading
from pathlib import Path
import ipaddress
import socket
import ssl
import time
import zlib
from urllib.parse import quote, urljoin, urlsplit

from .contracts import DomainError
from .source_relay import relay_request

MAX_BYTES = 8_000_000


def validate_url(url):
    try:
        p = urlsplit(url)
        if (
            p.scheme not in {"http", "https"}
            or not p.hostname
            or p.username is not None
            or p.password is not None
            or p.port not in {None, 80, 443}
            or p.fragment
            or any(c in url for c in "\r\n\\")
        ):
            raise ValueError()
        return p
    except ValueError:
        raise DomainError(
            "UNSAFE_SOURCE", "Source URL is not a public HTTP endpoint", 422
        ) from None


def public_addresses(host, port):
    addresses = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    if not addresses or any(
        not ipaddress.ip_address(a[4][0]).is_global for a in addresses
    ):
        raise DomainError(
            "UNSAFE_SOURCE", "Source resolves to a non-public network", 422
        )
    return addresses


class PinnedHTTP(http.client.HTTPConnection):
    def connect(self):
        # Validate ALL answers, then connect to one of exactly those addresses.
        addresses = public_addresses(self.host, self.port)
        last = None
        for family, kind, proto, _, addr in addresses:
            conn = socket.socket(family, kind, proto)
            conn.settimeout(self.timeout)
            try:
                conn.connect(addr)
                self.sock = conn
                return
            except OSError as exc:
                conn.close()
                last = exc
        raise last or OSError("No source address")


def source_tls_context(host):
    if host == "app.legco.gov.hk":
        # Use the existing locked HTTPX trust bundle for this exact origin.
        # Keep the pinned socket and SNI. No retry, proxy or verification bypass.
        import httpx

        ctx = httpx.create_ssl_context(verify=True, trust_env=False)
        # This origin presents only its leaf. Supply the one audited issuer
        # for path construction, never as a substitute for an existing root.
        ctx.verify_flags &= ~ssl.VERIFY_X509_PARTIAL_CHAIN
        pem = Path(__file__).with_name("hkpost-ssl-ca-3-17.pem").read_text("ascii")
        der = ssl.PEM_cert_to_DER_cert(pem)
        if (
            hashlib.sha256(der).hexdigest()
            != "cb730c3a5fe958b8bdc5b363892c9f530b33f98a43ce3c2578fce096b4ae233c"
        ):
            raise ssl.SSLError("Unexpected LegCo intermediate certificate")
        ctx.load_verify_locations(cadata=ssl.DER_cert_to_PEM_cert(der))
        return ctx
    return ssl.create_default_context()


def issuer_hint(sock):
    """Closed diagnostic only. Never use unverified fields as trust inputs."""
    try:
        # CPython 3.10–3.12 has no public chain accessor. Missing data or
        # runtime changes must not replace the original verification error.
        chain = sock._sslobj.get_unverified_chain()
        if not chain:
            return "unavailable"
        issuer = dict(
            field for group in chain[-1].get_info()["issuer"] for field in group
        )
        name = issuer.get("commonName", "")
        label = "other"
        for family in (
            "DigiCert",
            "GlobalSign",
            "Sectigo",
            "Entrust",
            "Go Daddy",
            "Hongkong Post",
            "Amazon",
            "GeoTrust",
            "Thawte",
            "SSL.com",
            "Google Trust Services",
            "USERTrust",
        ):
            if name.startswith(family + " "):
                label = family.lower().replace(" ", "_")
                break
        label = {
            "DigiCert TLS RSA SHA256 2020 CA1": "digicert_rsa_2020",
            "DigiCert Global G2 TLS RSA SHA256 2020 CA1": "digicert_g2_rsa_2020",
            "GeoTrust TLS RSA CA G1": "geotrust_rsa_g1",
            "Sectigo Public Server Authentication CA OV R36": "sectigo_ov_r36",
            "Sectigo RSA Organization Validation Secure Server CA": "sectigo_ov_rsa",
            "GlobalSign RSA OV SSL CA 2018": "globalsign_rsa_ov_2018",
            "Go Daddy Secure Certificate Authority - G2": "godaddy_g2",
        }.get(name, label)
        for n in range(1, 40):
            if name == f"Hongkong Post e-Cert SSL CA 3 - {n}":
                label = f"hkpost_ssl_3_{n}"
                break
        return ("single_" if len(chain) == 1 else "multiple_") + label
    except Exception:
        return "unavailable"


class PinnedHTTPS(PinnedHTTP):
    default_port = 443

    def connect(self):
        super().connect()
        context = source_tls_context(self.host)
        if self.host != "app.legco.gov.hk":
            self.sock = context.wrap_socket(self.sock, server_hostname=self.host)
            return
        self.sock = context.wrap_socket(
            self.sock, server_hostname=self.host, do_handshake_on_connect=False
        )
        try:
            self.sock.do_handshake()
        except ssl.SSLCertVerificationError as exc:
            if getattr(exc, "verify_code", None) in (2, 20, 21):
                exc.issuer_hint = issuer_hint(self.sock)
            raise


def fetch_sync(
    url, headers=None, maximum=MAX_BYTES, destination=None, payload=None, deadline=30
):
    started = time.monotonic()
    identity_retry = False
    for _ in range(4):
        if time.monotonic() - started > deadline:
            raise DomainError(
                "SOURCE_TIMEOUT", "Source exceeded download deadline", 504
            )
        original = validate_url(url)
        relay = relay_request(url, headers, payload)
        if relay:
            # The approved source is public too. Never turn this into a route
            # around the reader's private-address rejection.
            public_addresses(original.hostname, original.port or 443)
        p = validate_url(relay[0] if relay else url)
        connection = (PinnedHTTPS if p.scheme == "https" else PinnedHTTP)(
            p.hostname, port=p.port, timeout=30 if relay else 10
        )
        output = None
        try:
            connection.request(
                "POST" if payload is not None else "GET",
                quote(p.path or "/", safe="/%:@!$&'()*+,;=-._~")
                + (
                    "?" + quote(p.query, safe="=&;%:+,/?@!$'()*-._~") if p.query else ""
                ),
                body=payload,
                headers={
                    "User-Agent": "mcp.hk-resources/0.4 (+https://mcp.hk)",
                    "Accept-Encoding": "identity" if identity_retry else "gzip",
                    **(headers or {}),
                    **(relay[1] if relay else {}),
                },
            )
            response = connection.getresponse()
            meta = {k.lower(): v for k, v in response.getheaders()}
            if relay and meta.get("x-mcp-source-transport") != "approved-worker-relay":
                raise DomainError(
                    "SOURCE_UNAVAILABLE", "Approved source relay was unavailable", 502
                )
            meta["_mcp_source_transport"] = (
                "approved-worker-relay" if relay else "direct"
            )
            if response.status in {301, 302, 303, 307, 308}:
                if relay:
                    raise DomainError(
                        "UNSAFE_SOURCE", "Source relay redirect rejected", 422
                    )
                if payload is not None:
                    raise DomainError(
                        "UNSAFE_SOURCE", "Transport POST redirects are not allowed", 422
                    )
                redirect_url = urljoin(url, meta.get("location", ""))
                validate_url(redirect_url)
                if p.scheme == "https" and urlsplit(redirect_url).scheme != "https":
                    raise DomainError("UNSAFE_SOURCE", "HTTPS downgrade rejected", 422)
                url = redirect_url
                continue
            if response.status == 304:
                return b"", meta, url, 304
            if response.status != 200:
                code = (
                    "ACCESS_RESTRICTED"
                    if response.status in {401, 403}
                    else (
                        "SOURCE_NOT_FOUND"
                        if response.status == 404
                        else "SOURCE_HTTP_ERROR"
                    )
                )
                failure = DomainError(
                    code, f"Source returned HTTP {response.status}", 502
                )
                failure.upstream_status = response.status
                raise failure
            if int(meta.get("content-length", "0")) > maximum:
                raise DomainError(
                    "SOURCE_TOO_LARGE", "Source exceeds download budget", 422
                )
            body = bytearray()
            length = 0
            if destination:
                output = Path(destination).open("wb")
            decoder = (
                zlib.decompressobj(16 + zlib.MAX_WBITS)
                if meta.get("content-encoding") == "gzip"
                else None
            )
            while chunk := response.read1(65536):
                if time.monotonic() - started > deadline:
                    raise DomainError(
                        "SOURCE_TIMEOUT", "Source exceeded download deadline", 504
                    )
                if decoder:
                    chunk = decoder.decompress(chunk, maximum + 1 - length)
                length += len(chunk)
                if output:
                    output.write(chunk)
                else:
                    body.extend(chunk)
                if length > maximum or (decoder and decoder.unconsumed_tail):
                    raise DomainError(
                        "SOURCE_TOO_LARGE",
                        "Decoded source exceeds download budget",
                        422,
                    )
            # Some public APIs (observed HKSTP, 2026-10-18) advertise a successful
            # empty response only when gzip is requested. Retry the identical GET
            # once without compression; keep all URL, size and time guards.
            if (
                not length
                and not identity_retry
                and payload is None
                and not any(k.lower() == "accept-encoding" for k in (headers or {}))
            ):
                identity_retry = True
                continue
            if decoder and (not decoder.eof or decoder.unused_data):
                raise DomainError(
                    "INVALID_SOURCE",
                    "Incomplete or concatenated compressed response",
                    422,
                )
            return Path(destination) if destination else bytes(body), meta, url, 200
        finally:
            if output:
                output.close()
            connection.close()
    raise DomainError("SOURCE_REDIRECT_LIMIT", "Source redirected too many times", 422)


async def fetch(url, headers=None, maximum=MAX_BYTES, payload=None):
    try:
        return await asyncio.to_thread(
            fetch_sync, url, headers, maximum, payload=payload
        )
    except DomainError:
        raise
    except (
        OSError,
        ValueError,
        http.client.HTTPException,
        gzip.BadGzipFile,
        zlib.error,
    ) as exc:
        raise source_failure(exc) from None


def source_failure(exc):
    if isinstance(exc, ssl.SSLCertVerificationError):
        message = "Source TLS certificate could not be verified"
        category = "tls_certificate"
    elif isinstance(exc, ssl.SSLError):
        message = "Source TLS negotiation failed"
        category = "tls"
    elif isinstance(exc, socket.gaierror):
        message = "Source DNS lookup failed"
        category = "dns"
    elif isinstance(exc, TimeoutError):
        message = "Source connection timed out"
        category = "timeout"
    else:
        message = "Source download failed"
        category = "download"
    failure = DomainError("SOURCE_UNAVAILABLE", message, 502)
    failure.transport_category = (
        "connection" if isinstance(exc, ConnectionError) else category
    )
    if isinstance(exc, ssl.SSLCertVerificationError):
        failure.issuer_hint = getattr(exc, "issuer_hint", None)
        failure.certificate_reason = {
            2: "issuer",
            9: "not_yet_valid",
            10: "expired",
            18: "self_signed",
            19: "self_signed",
            20: "issuer",
            21: "incomplete_chain",
            62: "hostname",
        }.get(getattr(exc, "verify_code", None), "other")
    return failure


async def fetch_file(url, maximum=128_000_000, *, headers=None, inline_small=False):
    fd, name = tempfile.mkstemp(prefix="mcp-hk-resource-", suffix=".source")
    os.close(fd)
    path = Path(name)
    cancelled = threading.Event()

    def download():
        try:
            result = fetch_sync(url, headers, maximum, path, deadline=60)
            if inline_small:
                body, meta, final, status = result
                if status == 304 or path.stat().st_size <= MAX_BYTES:
                    data = path.read_bytes() if status != 304 else b""
                    path.unlink(missing_ok=True)
                    return data, meta, final, status
            return result
        finally:
            if cancelled.is_set():
                path.unlink(missing_ok=True)

    try:
        return await asyncio.to_thread(download)
    except BaseException as exc:
        cancelled.set()
        path.unlink(missing_ok=True)
        if not isinstance(exc, Exception):
            raise
        if isinstance(exc, DomainError):
            raise
        raise source_failure(exc) from None
