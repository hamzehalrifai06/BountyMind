"""SSRF protections of the evidence fetcher (no real network: fake DNS + httpx.MockTransport)."""

import httpx
import pytest

from app.evidence.collect import collect_evidence
from app.evidence.fetch import EvidenceError, html_to_text, safe_get, validate_url


def public_dns(host):
    return ["93.184.216.34"]


@pytest.mark.parametrize("url", [
    "http://example.com/",
    "ftp://example.com/",
    "https://user:pw@example.com/",
    "https://example.com:8443/",
    "https://localhost/",
    "https://127.0.0.1/",
    "https://10.0.0.5/",
    "https://192.168.1.1/",
    "https://172.16.0.1/",
    "https://169.254.169.254/latest/meta-data/",
    "https://100.64.0.1/",
    "https://0.0.0.0/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[fd00::1]/",
    "https://metadata.google.internal/",
    "https://printer.local/",
    "https://intranet/",
])
def test_disallowed_urls(url):
    with pytest.raises(EvidenceError):
        validate_url(url)


@pytest.mark.parametrize("ips", [["127.0.0.1"], ["10.1.2.3"], ["93.184.216.34", "169.254.169.254"], ["::1"], []])
def test_dns_answers_must_all_be_public(ips):
    with pytest.raises(EvidenceError):
        safe_get("https://evil.example/", resolver=lambda h: ips,
                 transport=httpx.MockTransport(lambda r: httpx.Response(200, text="x")))


def test_request_is_pinned_to_validated_ip_with_host_header():
    seen = {}

    def handler(request: httpx.Request):
        seen["url"] = str(request.url)
        seen["host"] = request.headers["host"]
        seen["sni"] = request.extensions.get("sni_hostname")
        return httpx.Response(200, headers={"content-type": "text/html"}, text="<title>Hi</title><p>ok</p>")

    res = safe_get("https://example.com/page?q=1", resolver=public_dns, transport=httpx.MockTransport(handler))
    assert seen == {"url": "https://93.184.216.34/page?q=1", "host": "example.com", "sni": "example.com"}
    assert res.status == 200


def test_redirect_to_internal_address_is_blocked():
    def handler(request):
        return httpx.Response(302, headers={"location": "https://169.254.169.254/latest/meta-data/"})

    with pytest.raises(EvidenceError):
        safe_get("https://example.com/", resolver=public_dns, transport=httpx.MockTransport(handler))


def test_redirect_to_http_is_blocked_and_loops_are_limited():
    with pytest.raises(EvidenceError):
        safe_get("https://example.com/", resolver=public_dns,
                 transport=httpx.MockTransport(lambda r: httpx.Response(301, headers={"location": "http://example.com/"})))
    with pytest.raises(EvidenceError, match="too many redirects"):
        safe_get("https://example.com/", resolver=public_dns,
                 transport=httpx.MockTransport(lambda r: httpx.Response(302, headers={"location": "/again"})))


def test_content_type_and_size_limits():
    with pytest.raises(EvidenceError, match="content type"):
        safe_get("https://example.com/a.exe", resolver=public_dns,
                 transport=httpx.MockTransport(
                     lambda r: httpx.Response(200, headers={"content-type": "application/octet-stream"}, content=b"MZ")))
    big = safe_get("https://example.com/", resolver=public_dns, max_bytes=1000,
                   transport=httpx.MockTransport(
                       lambda r: httpx.Response(200, headers={"content-type": "text/plain"}, content=b"a" * 50_000)))
    assert big.truncated and len(big.text) == 1000


def test_html_is_reduced_to_plain_text():
    title, text = html_to_text("<title>T</title><script>alert(1)</script><style>x{}</style><p>Hello <b>world</b></p>")
    assert title == "T" and text == "Hello world" and "alert" not in text


def test_collect_marks_failures_without_crashing():
    def fetch(url, **kw):
        raise EvidenceError("URL resolves to a non-public address")

    ev = collect_evidence(["https://github.com/octo/repo", "https://example.com/"], fetch=fetch)
    assert [e.fetched for e in ev] == [False, False]
    assert ev[0].kind == "github_repo" and ev[1].kind == "web_page"
