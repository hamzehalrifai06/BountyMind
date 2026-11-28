"""Shared builders for API tests."""

from __future__ import annotations

from conftest import T0

DRAFT_TEXT = {
    "title": "Coffee roastery landing page",
    "summary": "A responsive landing page with a contact form for a coffee roastery.",
    "scope": ["Single responsive landing page", "Contact form that emails the owner", "Two revision rounds"],
    "exclusions": ["Hosting", "Logo design"],
    "issues": [
        {"field": "milestones[1].acceptance_criteria[0]", "severity": "medium",
         "problem": "Target browsers are not specified.", "question": "Which browsers must be supported?"}
    ],
    "questions": ["Who provides the copy text?"],
}


def draft_request(client_wallet: str, freelancer_wallet: str, n: int = 3) -> dict:
    return {
        "brief": "I need a landing page for my coffee roastery with a contact form and a menu section.",
        "client_wallet": client_wallet,
        "freelancer_wallet": freelancer_wallet,
        "timing_mode": "demo",
        "milestones": [
            {"title": f"Milestone {i}", "amount": str((i + 1) * 1_000_000), "deadline": T0 + 600 * (i + 1)}
            for i in range(n)
        ],
    }


def ai_reply_for(req: dict, *, alter_amount: bool = False) -> dict:
    ms = []
    for i, m in enumerate(req["milestones"]):
        ms.append({
            "index": i,
            "amount": str(int(m["amount"]) + 1) if (alter_amount and i == 0) else m["amount"],
            "deadline": m["deadline"],
            "title": m["title"],
            "description": f"Work package {i} delivered as described in the brief.",
            "deliverables": [f"Public link for package {i}"],
            "acceptance_criteria": [
                f"Page section {i} renders correctly at 375px and 1440px widths.",
                f"Lighthouse accessibility score for section {i} is at least 90.",
            ],
        })
    return {**DRAFT_TEXT, "milestones": ms}
