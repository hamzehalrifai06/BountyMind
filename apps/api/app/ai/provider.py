"""AI provider abstraction.

Real provider: Architect Inference (OpenAI-compatible router, https://liquidinference.ai/docs).
  POST {ARCHITECT_BASE_URL}/chat/completions, Bearer auth, `response_format`, and an
  `exchange.cap_usd` spending cap per HTTP request.

Spending: every user operation (one draft, one ambiguity check, one advisory report) gets ONE
shared `OperationBudget` (ARCHITECT_CAP_USD, default $0.02).

What BountyMind enforces locally (tested):
- at most ONE provider HTTP attempt per user operation (`max_attempts=1`): no automatic retry
  after a provider error, a timeout, an invalid or malformed reply, or an uncertain charge;
- that attempt is sent with `exchange.cap_usd` set to the unspent budget (never more than
  ARCHITECT_CAP_USD), and the reported charge is recorded;
- deterministic problems (request data, configuration such as the mint) are rejected before any
  provider call.

What depends on the provider (NOT verified by us): that Architect actually enforces
`exchange.cap_usd` and never charges more than it. Architect's documentation says it does; this
has not been confirmed against a real invoice.

The API key never leaves the backend and is never logged, returned or put into error messages.
Provider error bodies are never echoed; only the documented error `code` is inspected.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass, field
from decimal import ROUND_CEILING, ROUND_DOWN, Decimal, InvalidOperation
from typing import Any, Protocol

import httpx

from app.config import ArchitectConfig, ai_provider_name, architect_config, local_demo_enabled, real_ai_allowed_in_demo
from app.errors import not_configured

log = logging.getLogger("bountymind.ai")
# The app configures no logging, and uvicorn only configures its own loggers, so INFO records
# from this logger were silently dropped. Give it one stderr handler (records still propagate,
# so test capture keeps working). Only sanitized metadata is ever logged here.
if not log.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(levelname)s:     [%(name)s] %(message)s"))
    log.addHandler(_handler)
    log.setLevel(logging.INFO)

NANOS_PER_USD = 1_000_000_000


# ---------------------------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------------------------


class AIProviderError(Exception):
    """A provider failure. `message` is safe to show to users (no secrets, no provider body)."""

    def __init__(
        self,
        message: str,
        *,
        status: int = 502,
        code: str = "ai_provider_error",
        retry_after: int | None = None,
        provider_code: str | None = None,
        exclusion_reasons: tuple[str, ...] = (),
    ):
        super().__init__(message)
        self.status = status
        self.code = code  # BountyMind's own label (returned to the client)
        self.retry_after = retry_after
        # Diagnostics only (server log): the router's own error code and sanitized exclusion
        # reason codes. Both are validated identifiers, never free text from the provider.
        self.provider_code = provider_code
        self.exclusion_reasons = exclusion_reasons


# ---------------------------------------------------------------------------------------------
# Task description and operation budget
# ---------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class AITask:
    """What a call is for: a schema name, its JSON schema, and the output token limit."""

    name: str
    schema: dict[str, Any]
    max_tokens: int


@dataclass
class OperationBudget:
    """Shared spending budget for one user operation (all attempts together).

    `limit_nanos=None` means unmetered (offline demo and test providers that never spend).
    `max_attempts` caps provider HTTP attempts per operation (None = unlimited, unmetered only).
    """

    limit_nanos: int | None
    min_attempt_nanos: int = 0
    max_attempts: int | None = None
    spent_nanos: int = 0
    reliable: bool = True
    attempts: int = 0
    charges: list[int | None] = field(default_factory=list)
    # An attempt that has been started (and counted) but not yet settled, with its reserved cap.
    pending: bool = False
    pending_cap_nanos: int = 0

    @property
    def remaining_nanos(self) -> int | None:
        if self.limit_nanos is None:
            return None
        return max(0, self.limit_nanos - self.spent_nanos)

    def can_attempt(self) -> bool:
        """Whether another provider attempt is allowed for this operation."""
        if self.max_attempts is not None and self.attempts >= self.max_attempts:
            return False
        if self.limit_nanos is None:
            return True
        if not self.reliable:
            return False
        remaining = self.remaining_nanos or 0
        return remaining > 0 and remaining >= self.min_attempt_nanos

    def begin(self, cap_nanos: int) -> None:
        """Count an attempt BEFORE it is sent and reserve its whole cap.

        If anything goes wrong before `settle()` (including unexpected exceptions), the attempt
        stays counted and the reservation stays spent: the budget is never handed back.
        """
        self.attempts += 1
        self.pending = True
        self.pending_cap_nanos = cap_nanos
        self.spent_nanos += cap_nanos
        self.reliable = False  # until settled with a known charge

    def settle(self, charged_nanos: int | None) -> None:
        """Replace the pending reservation with the reported charge. No-op if nothing is pending,
        so an attempt can never be settled (or counted) twice."""
        if not self.pending:
            return
        cap = self.pending_cap_nanos
        self.pending = False
        self.pending_cap_nanos = 0
        self.charges.append(charged_nanos)
        if charged_nanos is None:
            return  # unknown charge: keep the full reservation and stay unreliable
        self.spent_nanos += charged_nanos - cap
        self.reliable = charged_nanos <= cap  # a charge above the cap is never trusted again

    def record(self, charged_nanos: int | None, cap_nanos: int) -> None:
        """Begin and settle one attempt in a single step (used where nothing is sent in between)."""
        self.begin(cap_nanos)
        self.settle(charged_nanos)

    @property
    def spent_usd(self) -> float:
        return self.spent_nanos / NANOS_PER_USD


class AIProvider(Protocol):
    model: str

    def new_budget(self) -> OperationBudget:
        """A fresh budget for one user operation."""
        ...

    def complete_json(
        self, system: str, user: str, *, task: AITask | None = None, budget: OperationBudget | None = None
    ) -> dict[str, Any]:
        """Return the model's reply parsed as a JSON object (raises AIProviderError)."""
        ...


def new_operation_budget(provider: Any) -> OperationBudget:
    """Budget for one operation; providers without metering get an unmetered budget."""
    make = getattr(provider, "new_budget", None)
    return make() if callable(make) else OperationBudget(limit_nanos=None)


# ---------------------------------------------------------------------------------------------
# Architect Inference
# ---------------------------------------------------------------------------------------------


def _usd_to_nanos(value: Any) -> int | None:
    """Parse a USD amount from the router into nano-USD, rounding UP (conservative)."""
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        d = Decimal(str(value))
    except InvalidOperation:
        return None
    if not d.is_finite() or d < 0:
        return None
    return int((d * NANOS_PER_USD).to_integral_value(rounding=ROUND_CEILING))


def _nanos_to_cap_usd(nanos: int) -> float:
    """Nano-USD to a cap value in USD, rounded DOWN to 6 decimals (never above the budget)."""
    d = (Decimal(nanos) / NANOS_PER_USD).quantize(Decimal("0.000001"), rounding=ROUND_DOWN)
    return float(d)


def _read_charge_nanos(body: dict[str, Any]) -> int | None:
    """The settled charge of a response, or None when it cannot be determined reliably."""
    ex = body.get("exchange")
    if not isinstance(ex, dict):
        return None
    if ex.get("status") not in ("settled", "credited"):
        return None
    charge = ex.get("charge")
    if not isinstance(charge, dict):
        return None
    total = _usd_to_nanos(charge.get("total_usd"))
    if total is None:
        return None
    held = _usd_to_nanos(charge.get("cap_held_usd")) if "cap_held_usd" in charge else None
    return max(total, held or 0)


# Documented router error codes -> (HTTP status we return, our code, user-safe message).
_ERROR_MAP: dict[str, tuple[int, str, str]] = {
    "invalid_api_key": (503, "ai_not_configured", "The AI provider rejected the configured API key."),
    "insufficient_permission": (503, "ai_not_configured", "The AI API key lacks the required permission."),
    "key_policy_violation": (503, "ai_not_configured", "The request is not allowed by the AI key's policy."),
    "model_not_found": (503, "ai_not_configured", "The configured AI model was not found."),
    "insufficient_balance": (402, "ai_insufficient_balance", "The AI account balance is too low for this request."),
    "insufficient_available_balance": (402, "ai_insufficient_balance", "The AI account balance is temporarily held by other requests."),
    "budget_exhausted": (402, "ai_budget_exhausted", "The AI key's spending limit has been reached."),
    "deposit_required": (402, "ai_insufficient_balance", "The AI account needs a deposit."),
    "rate_limited": (429, "ai_rate_limited", "The AI provider is rate limiting requests."),
    "free_limit_reached": (429, "ai_rate_limited", "The AI provider's daily free limit has been reached."),
    # Not necessarily the cap: any request setting can exclude every offer. Reasons are logged.
    "no_eligible_offer": (502, "ai_no_eligible_offer", "No AI provider offer is eligible for this request."),
    "overloaded": (503, "ai_unavailable", "The AI provider is overloaded. Try again shortly."),
    "model_unavailable": (503, "ai_unavailable", "The AI model is temporarily unavailable."),
    "provider_failed": (502, "ai_provider_error", "The AI provider failed to answer."),
    "guardrail_violation": (502, "ai_blocked", "The AI provider blocked this request."),
    "content_blocked": (502, "ai_blocked", "The AI provider blocked this request."),
}

_CODE_RE = re.compile(r"^[a-z0-9_]{1,64}$")
_ID_RE = re.compile(r"^[A-Za-z0-9_.:/\-]{1,100}$")  # job ids and model names


def _safe_id(value: Any) -> str | None:
    return value if isinstance(value, str) and _ID_RE.match(value) else None


def _safe_int(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and 0 <= value < 10**12 else None


def _dig(obj: Any, *path: str | int) -> Any:
    for p in path:
        if isinstance(p, int):
            if not isinstance(obj, list) or len(obj) <= p:
                return None
            obj = obj[p]
        else:
            if not isinstance(obj, dict):
                return None
            obj = obj.get(p)
    return obj


def response_diagnostics(data: Any) -> dict[str, Any]:
    """Sanitized metadata about a chat completion response, safe to log.

    Only identifiers that match strict patterns, enum-like codes, integers and booleans are
    returned. The generated content itself is NEVER included: only its type, length and a few
    shape flags (empty / starts with `{` / starts with a Markdown fence / ends with `}`).
    """
    content = _dig(data, "choices", 0, "message", "content")
    stripped = content.strip() if isinstance(content, str) else ""
    usage = _dig(data, "usage") if isinstance(_dig(data, "usage"), dict) else {}
    ex_usage = _dig(data, "exchange", "usage") if isinstance(_dig(data, "exchange", "usage"), dict) else {}

    def tok(*names: str) -> int | None:
        for src in (usage, ex_usage):
            for n in names:
                v = _safe_int(src.get(n))
                if v is not None:
                    return v
        return None

    reasoning = tok("reasoning_tokens")
    if reasoning is None:
        reasoning = _safe_int(_dig(usage, "completion_tokens_details", "reasoning_tokens"))
    if reasoning is None:
        reasoning = _safe_int(_dig(data, "exchange", "reasoning_tokens"))

    charge = _dig(data, "exchange", "charge", "total_usd")
    return {
        "job_id": _safe_id(_dig(data, "exchange", "job_id")) or _safe_id(_dig(data, "id")),
        "model": _safe_id(_dig(data, "model")),
        "provider": _safe_id(_dig(data, "exchange", "provider_slug")),
        "exchange_status": _safe_code(_dig(data, "exchange", "status")),
        "structured_output": _safe_code(_dig(data, "exchange", "answer_checks", "structured_output", "result")),
        "finish_reason": _safe_code(_dig(data, "choices", 0, "finish_reason")),
        "choices": len(data["choices"]) if isinstance(data, dict) and isinstance(data.get("choices"), list) else None,
        "content_type": type(content).__name__ if content is not None else "null",
        "content_len": len(content) if isinstance(content, str) else None,
        "content_empty": not stripped,
        "starts_with_brace": stripped.startswith("{"),
        "starts_with_fence": stripped.startswith("```"),
        "ends_with_brace": stripped.endswith("}"),
        "prompt_tokens": tok("prompt_tokens", "input_tokens"),
        "completion_tokens": tok("completion_tokens", "output_tokens"),
        "reasoning_tokens": reasoning,
        "charge_usd": charge if isinstance(charge, (int, float)) and not isinstance(charge, bool) else None,
    }


def _format_diag(diag: dict[str, Any]) -> str:
    return " ".join(f"{k}={'-' if v is None else v}" for k, v in diag.items())


def _retry_after(resp: httpx.Response) -> int | None:
    raw = resp.headers.get("retry-after", "")
    try:
        secs = int(raw)
    except ValueError:
        return None
    return secs if 0 <= secs <= 86400 else None


_MAX_REASONS = 20


def _safe_code(value: Any) -> str | None:
    """Accept only short lowercase identifiers (e.g. `cap_exceeds_buyer_cap`); drop anything else."""
    return value if isinstance(value, str) and _CODE_RE.match(value) else None


def _exclusion_reasons(err: dict[str, Any]) -> tuple[str, ...]:
    """Sanitized reason codes from `error.eligibility.excluded`.

    Only identifier-shaped values under the keys `reason`, `code` or `reasons` are kept. Offer
    ids, provider names, prices, messages and any other fields are ignored, so nothing from the
    provider's free text, the prompt or the credentials can reach the log.
    """
    elig = err.get("eligibility")
    excluded = elig.get("excluded") if isinstance(elig, dict) else None
    if not isinstance(excluded, list):
        return ()
    found: list[str] = []
    for item in excluded[:200]:
        candidates: list[Any] = []
        if isinstance(item, str):
            candidates.append(item)
        elif isinstance(item, dict):
            candidates += [item.get("reason"), item.get("code")]
            if isinstance(item.get("reasons"), list):
                candidates += item["reasons"][:20]
        for c in candidates:
            code = _safe_code(c)
            if code and code not in found:
                found.append(code)
        if len(found) >= _MAX_REASONS:
            break
    return tuple(found[:_MAX_REASONS])


def _error_from_response(resp: httpx.Response) -> AIProviderError:
    code = ""
    reasons: tuple[str, ...] = ()
    try:
        err = resp.json().get("error", {})
        if isinstance(err, dict):
            code = _safe_code(err.get("code")) or ""
            if code == "no_eligible_offer":
                reasons = _exclusion_reasons(err)
    except (ValueError, AttributeError):
        pass
    status, our_code, message = _ERROR_MAP.get(
        code, (502, "ai_provider_error", f"The AI provider returned HTTP {resp.status_code}.")
    )
    if resp.status_code == 401 and not code:
        status, our_code, message = _ERROR_MAP["invalid_api_key"]
    if resp.status_code == 429 and not code:
        status, our_code, message = _ERROR_MAP["rate_limited"]
    retry = _retry_after(resp) if status in (429, 503) else None
    if retry is not None:
        message = f"{message} Retry in {retry} s."
    return AIProviderError(
        message,
        status=status,
        code=our_code,
        retry_after=retry,
        provider_code=code or None,
        exclusion_reasons=reasons,
    )


class ArchitectProvider:
    """Architect Inference via its OpenAI-compatible chat completions endpoint."""

    def __init__(self, config: ArchitectConfig, *, transport: httpx.BaseTransport | None = None):
        self._config = config
        self.model = config.model
        self._transport = transport  # tests inject httpx.MockTransport; no network then

    def __repr__(self) -> str:  # never include the key
        return f"ArchitectProvider(model={self.model!r})"

    def new_budget(self) -> OperationBudget:
        return OperationBudget(
            limit_nanos=self._config.cap_nanos,
            min_attempt_nanos=self._config.min_attempt_nanos,
            max_attempts=1,  # one paid attempt per user operation; never an automatic retry
        )

    def _client(self) -> httpx.Client:
        return httpx.Client(
            transport=self._transport,
            timeout=httpx.Timeout(self._config.timeout_secs, connect=10.0),
            follow_redirects=False,
        )

    def complete_json(
        self, system: str, user: str, *, task: AITask | None = None, budget: OperationBudget | None = None
    ) -> dict[str, Any]:
        budget = budget if budget is not None else self.new_budget()
        if not budget.can_attempt():
            raise AIProviderError(
                "The AI spending budget for this operation is used up.", status=502, code="ai_budget_exceeded"
            )
        cap_nanos = budget.remaining_nanos or 0
        cap_usd = _nanos_to_cap_usd(cap_nanos)
        if cap_usd <= 0:
            raise AIProviderError("The AI spending budget for this operation is used up.", code="ai_budget_exceeded")
        # Cap the attempt at what the cap was rounded down to (never more than the remaining budget).
        cap_nanos = _usd_to_nanos(cap_usd) or 0

        body: dict[str, Any] = {
            "model": self.model,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            # No `temperature`: Architect's model listing for gpt-oss-120b does not advertise it.
            "max_tokens": task.max_tokens if task else 1500,
        }
        if task is not None and self._config.structured_output == "json_schema":
            body["response_format"] = {
                "type": "json_schema",
                "json_schema": {"name": task.name, "schema": task.schema},
            }
        else:
            body["response_format"] = {"type": "json_object"}
        body["exchange"] = {"cap_usd": cap_usd}  # `exchange` last, per the router's convention

        # Count the attempt and reserve its whole cap BEFORE sending. If anything below raises
        # (expected or not), the attempt stays counted and the reservation stays spent.
        budget.begin(cap_nanos)
        try:
            with self._client() as client:
                resp = client.post(
                    f"{self._config.base_url}/chat/completions",
                    headers={"Authorization": f"Bearer {self._config.api_key}"},
                    json=body,
                )
        except httpx.TimeoutException as exc:
            # The request may still be processed and charged: count the full cap, never retry.
            budget.settle(None)
            raise AIProviderError("The AI provider did not answer in time.", status=504, code="ai_timeout") from exc
        except httpx.HTTPError as exc:
            budget.settle(None)
            raise AIProviderError(f"Could not reach the AI provider ({type(exc).__name__}).") from exc

        if resp.status_code != 200:
            # Documented failures before output are not charged, but we do not rely on that:
            # error responses always end the operation (no automatic retry).
            budget.settle(None)
            err = _error_from_response(resp)
            # Only validated identifiers are logged: never the body, prompt, headers or key.
            log.warning(
                "AI request failed: status=%s code=%s provider_code=%s exclusion_reasons=%s",
                resp.status_code,
                err.code,
                err.provider_code or "-",
                ",".join(err.exclusion_reasons) or "-",
            )
            raise err

        try:
            data = resp.json()
        except ValueError as exc:
            budget.settle(None)
            log.warning(
                "AI response unusable: task=%s http_status=%s reason=body_not_json body_len=%s content_type_header=%s",
                task.name if task else "-", resp.status_code, len(resp.content),
                _safe_id(resp.headers.get("content-type", "").split(";")[0]) or "-",
            )
            raise AIProviderError("The AI provider returned a malformed response.") from exc
        if not isinstance(data, dict):
            budget.settle(None)
            log.warning(
                "AI response unusable: task=%s http_status=%s reason=body_not_object body_type=%s",
                task.name if task else "-", resp.status_code, type(data).__name__,
            )
            raise AIProviderError("The AI provider returned a malformed response.")

        charged = _read_charge_nanos(data)
        budget.settle(charged)
        diag = response_diagnostics(data)
        summary = (
            f"task={task.name if task else '-'} http_status={resp.status_code} configured_model={self.model} "
            f"{_format_diag(diag)} recorded_charge_usd="
            f"{'unknown' if charged is None else f'{charged / NANOS_PER_USD:.6f}'} spent_usd={budget.spent_usd:.6f}"
        )

        content = _dig(data, "choices", 0, "message", "content")
        failure: str | None = None
        parsed: Any = None
        # Output cut at the token limit (finish_reason=length, or the router's structured-output
        # check says "cut"). Rejected BEFORE parsing: an incomplete answer is never accepted, even
        # if what arrived happens to be valid JSON, and it is never repaired or retried.
        if diag["finish_reason"] == "length" or diag["structured_output"] == "cut":
            limit = body["max_tokens"]
            log.warning("AI response unusable: reason=output_truncated %s", summary)
            reasoning = diag["reasoning_tokens"]
            used = f", {reasoning} of them on hidden reasoning" if reasoning is not None else ""
            raise AIProviderError(
                f"The AI model reached its output limit of {limit} tokens{used} before finishing, so its "
                "reply was incomplete and was rejected (nothing was saved; no automatic retry). Try again, "
                "ideally with a shorter brief or fewer milestones. If this keeps happening, set "
                "ARCHITECT_MODEL to a model that reasons less.",
                code="ai_output_truncated",
            )
        if _dig(data, "choices", 0, "message") is None:
            failure = "missing_choices_or_message"
        elif content is None:
            failure = "content_null"
        elif not isinstance(content, str):
            failure = "content_not_string"
        elif not content.strip():
            failure = "content_empty"
        else:
            try:
                parsed = json.loads(content)  # strict: no fence stripping, no repair of truncated JSON
            except ValueError as exc:
                failure = f"json_decode_error_at_char_{exc.pos}" if isinstance(exc, json.JSONDecodeError) else "json_decode_error"
            else:
                if not isinstance(parsed, dict):
                    failure = f"json_not_object_{type(parsed).__name__}"

        if failure is not None:
            log.warning("AI response unusable: reason=%s %s", failure, summary)
            if failure.startswith("json_not_object"):
                raise AIProviderError("The AI provider returned JSON that is not an object.", code="ai_invalid_output")
            raise AIProviderError("The AI provider returned non-JSON content.", code="ai_invalid_output")
        log.info("AI call ok: %s", summary)
        return parsed


# ---------------------------------------------------------------------------------------------
# Offline demo (NOT AI)
# ---------------------------------------------------------------------------------------------


class OfflineDemoProvider:
    """LOCAL DEMO ONLY. A deterministic template drafter that is NOT AI.

    It lets the simulated workflow run without an AI provider. Its output passes through the
    same validation as real model output. It never claims evidence is met: every advisory
    verdict is "unable_to_verify". It makes no network calls and spends nothing.
    """

    model = "offline-demo-template (NOT AI)"

    def new_budget(self) -> OperationBudget:
        return OperationBudget(limit_nanos=None)

    def complete_json(
        self, system: str, user: str, *, task: AITask | None = None, budget: OperationBudget | None = None
    ) -> dict[str, Any]:
        from app.ai import advisory, agreements  # lazy: avoids an import cycle

        if system == agreements.DRAFT_SYSTEM:
            return self._draft(user)
        if system == agreements.CHECK_SYSTEM:
            return {"issues": []}
        if system == advisory.ADVISORY_SYSTEM:
            return self._advisory(user)
        raise AIProviderError("offline demo provider: unknown task")

    @staticmethod
    def _between(text: str, start: str, end: str) -> str:
        i = text.index(start) + len(start)
        return text[i : text.index(end, i)]

    def _draft(self, user: str) -> dict[str, Any]:
        fixed = json.loads(self._between(user, "6 decimals):\n", "\n\n<client_brief>"))
        brief = self._between(user, "<client_brief>\n", "\n</client_brief>").strip()
        sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+", brief) if len(s.split()) >= 3]
        title = (sentences[0] if sentences else brief)[:80].rstrip(".")
        return {
            "title": f"[Offline demo] {title}",
            "summary": brief[:600],
            "scope": sentences[:5] or [brief[:300]],
            "exclusions": [],
            "milestones": [
                {
                    "index": m["index"],
                    "amount": m["amount"],
                    "deadline": m["deadline"],
                    "title": m["title"],
                    "description": f"Deliver '{m['title']}' as described in the brief.",
                    "deliverables": [f"Public HTTPS link to '{m['title']}'"],
                    "acceptance_criteria": [
                        f"'{m['title']}' is reachable at a public HTTPS link given in the submission.",
                        f"The submission notes explain how '{m['title']}' satisfies the brief.",
                    ],
                }
                for m in fixed
            ],
            "issues": [],
            "questions": [
                "Offline demo drafter: this draft was produced from a fixed template, NOT by AI. "
                "Review and edit every field before approving."
            ],
        }

    def _advisory(self, user: str) -> dict[str, Any]:
        criteria = json.loads(self._between(user, "<criteria>\n", "\n</criteria>"))
        return {
            "criteria": [
                {
                    "criterion_id": c["id"],
                    "verdict": "unable_to_verify",
                    "reasoning": "Offline demo mode: no AI review was performed. Check the evidence yourself.",
                    "evidence_urls": [],
                }
                for c in criteria
            ]
        }


# ---------------------------------------------------------------------------------------------
# Selection
# ---------------------------------------------------------------------------------------------

_override: AIProvider | None = None


def set_provider_override(provider: AIProvider | None) -> None:
    """Tests only: replace the provider."""
    global _override
    _override = provider


def get_provider() -> AIProvider:
    """Pick the provider from the environment (read at call time).

    - offline-demo: only with LOCAL_DEMO=true (which is always off in production).
    - architect: refused while LOCAL_DEMO=true unless LOCAL_DEMO_ALLOW_REAL_AI=true is set, so
      demo sessions never spend real credits by accident.
    """
    if _override is not None:
        return _override
    name = ai_provider_name()
    if name == "offline-demo":
        if not local_demo_enabled():
            raise not_configured("AI_PROVIDER=offline-demo is only allowed with LOCAL_DEMO=true")
        return OfflineDemoProvider()
    if name != "architect":
        raise not_configured(f"unsupported AI_PROVIDER '{name}'")
    if local_demo_enabled() and not real_ai_allowed_in_demo():
        raise not_configured(
            "Real AI is disabled while LOCAL_DEMO=true. Use AI_PROVIDER=offline-demo, "
            "or set LOCAL_DEMO_ALLOW_REAL_AI=true to opt in explicitly."
        )
    cfg = architect_config()
    problems = cfg.problems()
    if problems:
        raise not_configured("Architect AI is not configured: " + "; ".join(problems))
    return ArchitectProvider(cfg)


__all__ = [
    "AIProvider",
    "AIProviderError",
    "AITask",
    "ArchitectProvider",
    "OfflineDemoProvider",
    "OperationBudget",
    "get_provider",
    "new_operation_budget",
    "set_provider_override",
]
