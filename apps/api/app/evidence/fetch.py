"""SSRF-safe HTTPS fetching of public evidence URLs.

Defences:
- https only, port 443 only, no credentials in the URL, no internal-looking hostnames
- DNS is resolved here and EVERY resolved address must be globally routable (rejects loopback,
  private, link-local incl. 169.254.169.254 metadata, CGNAT, multicast, reserved, unspecified,
  IPv4-mapped IPv6 of those)
- the connection is pinned to the validated IP (TLS SNI + certificate check use the hostname),
  so a DNS answer cannot change between the check and the request (DNS rebinding)
- redirects are followed manually (max 3) and every hop is re-validated
- short timeouts, response size cap, content-type allow-list
- content is returned as plain text only; nothing is executed or rendered
"""

from __future__ import annotations

import html.parser
import ipaddress
import re
import socket
from dataclasses import dataclass
from typing import Callable
from urllib.parse import urljoin, urlsplit

import httpx

MAX_REDIRECTS = 3
MAX_BYTES = 512 * 1024
TIMEOUT = httpx.Timeout(5.0, connect=5.0)
TEXT_TYPES = ("text/html", "text/plain", "text/markdown", "application/json", "application/vnd.github")
BLOCKED_HOST_SUFFIXES = (".local", ".internal", ".localhost", ".localdomain", ".home.arpa", ".lan")
BLOCKED_HOSTS = ("localhost", "metadata", "metadata.google.internal")
USER_AGENT = "BountyMind-evidence-fetcher/0.1 (+advisory; public data only)"

Resolver = Callable[[str], list[str]]


class EvidenceError(Exception):
    pass


@dataclass
class FetchResult:
    url: str
    final_url: str
    status: int
    content_type: str
    text: str
    truncated: bool


def default_resolver(host: str) -> list[str]:
    try:
        infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise EvidenceError("DNS resolution failed") from exc
    return sorted({info[4][0] for info in infos})


def check_ip(addr: str) -> None:
    ip = ipaddress.ip_address(addr.split("%")[0])
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if (
        not ip.is_global
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_private
        or ip.is_unspecified
    ):
        raise EvidenceError("URL resolves to a non-public address")


def validate_url(url: str) -> tuple[str, str]:
    """Return (hostname, path_and_query). Raises EvidenceError for anything not allowed."""
    if len(url) > 2048:
        raise EvidenceError("URL too long")
    parts = urlsplit(url)
    if parts.scheme != "https":
        raise EvidenceError("only https URLs are allowed")
    if parts.username or parts.password:
        raise EvidenceError("credentials in URLs are not allowed")
    host = (parts.hostname or "").lower().rstrip(".")
    if not host:
        raise EvidenceError("URL has no host")
    try:
        port = parts.port
    except ValueError as exc:
        raise EvidenceError("invalid port") from exc
    if port not in (None, 443):
        raise EvidenceError("only port 443 is allowed")
    if host in BLOCKED_HOSTS or host.endswith(BLOCKED_HOST_SUFFIXES) or "." not in host.strip("[]"):
        if not _is_ip_literal(host):
            raise EvidenceError("internal hostnames are not allowed")
    if _is_ip_literal(host):
        check_ip(host)
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    return host, path


def _is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host.strip("[]"))
        return True
    except ValueError:
        return False


def safe_get(
    url: str,
    *,
    headers: dict[str, str] | None = None,
    resolver: Resolver = default_resolver,
    transport: httpx.BaseTransport | None = None,
    max_bytes: int = MAX_BYTES,
) -> FetchResult:
    current = url
    with httpx.Client(transport=transport, timeout=TIMEOUT, follow_redirects=False, verify=True) as client:
        for _hop in range(MAX_REDIRECTS + 1):
            host, path = validate_url(current)
            addrs = [host.strip("[]")] if _is_ip_literal(host) else resolver(host)
            if not addrs:
                raise EvidenceError("DNS returned no addresses")
            for addr in addrs:
                check_ip(addr)
            ip = addrs[0]
            ip_host = f"[{ip}]" if ":" in ip else ip
            req_headers = {"User-Agent": USER_AGENT, "Accept": "text/html, text/plain, application/json;q=0.9"}
            req_headers.update(headers or {})
            req_headers["Host"] = host
            request = client.build_request(
                "GET", f"https://{ip_host}{path}", headers=req_headers, extensions={"sni_hostname": host}
            )
            try:
                resp = client.send(request, stream=True)
            except httpx.HTTPError as exc:
                raise EvidenceError(f"request failed: {type(exc).__name__}") from exc
            try:
                if resp.status_code in (301, 302, 303, 307, 308):
                    location = resp.headers.get("location")
                    if not location:
                        raise EvidenceError("redirect without location")
                    current = urljoin(current, location)
                    continue
                content_type = resp.headers.get("content-type", "").split(";")[0].strip().lower()
                if not content_type.startswith(TEXT_TYPES):
                    raise EvidenceError(f"unsupported content type '{content_type or 'unknown'}'")
                body = bytearray()
                truncated = False
                for chunk in resp.iter_bytes():
                    body.extend(chunk)
                    if len(body) > max_bytes:
                        truncated = True
                        del body[max_bytes:]
                        break
                text = body.decode(resp.encoding or "utf-8", errors="replace")
                return FetchResult(url, current, resp.status_code, content_type, text, truncated)
            finally:
                resp.close()
    raise EvidenceError("too many redirects")


class _TextExtractor(html.parser.HTMLParser):
    SKIP = {"script", "style", "noscript", "svg", "template", "iframe"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.title = ""
        self._skip = 0
        self._in_title = False

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self._skip += 1
        if tag == "title":
            self._in_title = True

    def handle_endtag(self, tag):
        if tag in self.SKIP and self._skip:
            self._skip -= 1
        if tag == "title":
            self._in_title = False

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif not self._skip:
            self.parts.append(data)


def html_to_text(markup: str, limit: int = 6000) -> tuple[str, str]:
    """Return (title, visible text) of untrusted HTML as plain text."""
    parser = _TextExtractor()
    try:
        parser.feed(markup)
    except Exception:  # malformed HTML must never crash evidence collection
        pass
    text = re.sub(r"\s+", " ", " ".join(parser.parts)).strip()
    return parser.title.strip()[:200], text[:limit]
