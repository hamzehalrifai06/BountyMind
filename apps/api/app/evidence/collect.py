"""Collect public evidence for a submission: public GitHub repository data and public web pages.

GitHub: README, top-level file tree, latest commit and public CI status via the public REST
API (an optional token with no repository permissions only raises the rate limit). No private
repository access. Nothing is cloned, built or executed.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Callable

from app.config import settings
from app.evidence.fetch import EvidenceError, FetchResult, html_to_text, safe_get

GITHUB_REPO_RE = re.compile(r"^https://github\.com/([A-Za-z0-9-]{1,39})/([A-Za-z0-9._-]{1,100})(?:/.*)?$")
MAX_SECTION = 4000

Fetcher = Callable[..., FetchResult]


@dataclass
class Evidence:
    url: str
    kind: str  # "github_repo" | "web_page"
    fetched: bool
    error: str | None = None
    content: dict[str, Any] = field(default_factory=dict)

    def public(self) -> dict[str, Any]:
        return {"url": self.url, "kind": self.kind, "fetched": self.fetched, "error": self.error}


def _gh_headers() -> dict[str, str]:
    h = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"}
    if settings.github_token:
        h["Authorization"] = f"Bearer {settings.github_token}"
    return h


def _gh_json(fetch: Fetcher, path: str) -> Any:
    res = fetch(f"https://api.github.com{path}", headers=_gh_headers())
    if res.status == 404:
        raise EvidenceError("repository not found or not public")
    if res.status in (403, 429):
        raise EvidenceError("GitHub rate limit reached")
    if res.status != 200:
        raise EvidenceError(f"GitHub API returned HTTP {res.status}")
    try:
        return json.loads(res.text)
    except ValueError as exc:
        raise EvidenceError("GitHub API returned invalid JSON") from exc


def collect_github(url: str, owner: str, repo: str, fetch: Fetcher) -> Evidence:
    ev = Evidence(url=url, kind="github_repo", fetched=False)
    repo = repo.removesuffix(".git")
    try:
        meta = _gh_json(fetch, f"/repos/{owner}/{repo}")
        if meta.get("private"):
            raise EvidenceError("repository is private")
        branch = meta.get("default_branch") or "main"
        ev.content["repository"] = {
            "full_name": meta.get("full_name"),
            "description": meta.get("description"),
            "default_branch": branch,
            "pushed_at": meta.get("pushed_at"),
            "language": meta.get("language"),
        }
        ev.fetched = True
    except EvidenceError as exc:
        ev.error = str(exc)
        return ev

    # Optional sections: failures are recorded, not fatal.
    try:
        res = fetch(
            f"https://api.github.com/repos/{owner}/{repo}/readme",
            headers={**_gh_headers(), "Accept": "application/vnd.github.raw+json"},
        )
        if res.status == 200:
            ev.content["readme"] = res.text[:MAX_SECTION]
    except EvidenceError as exc:
        ev.content["readme_error"] = str(exc)
    try:
        tree = _gh_json(fetch, f"/repos/{owner}/{repo}/git/trees/{branch}?recursive=1")
        paths = [t["path"] for t in tree.get("tree", []) if isinstance(t, dict) and "path" in t]
        ev.content["file_tree"] = paths[:300]
        ev.content["file_count"] = len(paths)
    except EvidenceError as exc:
        ev.content["tree_error"] = str(exc)
    try:
        commits = _gh_json(fetch, f"/repos/{owner}/{repo}/commits?per_page=1")
        if commits:
            c = commits[0]
            sha = c.get("sha", "")
            ev.content["latest_commit"] = {
                "sha": sha,
                "message": (c.get("commit", {}).get("message") or "")[:500],
                "date": c.get("commit", {}).get("committer", {}).get("date"),
            }
            runs = _gh_json(fetch, f"/repos/{owner}/{repo}/commits/{sha}/check-runs?per_page=20")
            ev.content["ci_check_runs"] = [
                {"name": r.get("name"), "status": r.get("status"), "conclusion": r.get("conclusion")}
                for r in runs.get("check_runs", [])[:20]
            ]
    except EvidenceError as exc:
        ev.content["commit_error"] = str(exc)
    return ev


def collect_web(url: str, fetch: Fetcher) -> Evidence:
    ev = Evidence(url=url, kind="web_page", fetched=False)
    try:
        res = fetch(url)
    except EvidenceError as exc:
        ev.error = str(exc)
        return ev
    ev.content["http_status"] = res.status
    ev.content["final_url"] = res.final_url
    if res.content_type == "text/html":
        title, text = html_to_text(res.text, MAX_SECTION)
        ev.content["title"] = title
        ev.content["text"] = text
    else:
        ev.content["text"] = res.text[:MAX_SECTION]
    ev.fetched = 200 <= res.status < 300
    if not ev.fetched:
        ev.error = f"HTTP {res.status}"
    return ev


def collect_evidence(links: list[str], fetch: Fetcher = safe_get) -> list[Evidence]:
    out = []
    for url in links[:10]:
        m = GITHUB_REPO_RE.match(url)
        out.append(collect_github(url, m.group(1), m.group(2), fetch) if m else collect_web(url, fetch))
    return out
