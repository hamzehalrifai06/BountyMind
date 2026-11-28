"""Restore one agreement into a NEW SQLite database (see app/recovery.py for the checks).

Usage (from apps/api):
  .venv/Scripts/python.exe scripts/restore_agreement.py --records <recovered-records.json>
      --agreement <id> --client-signature <b58> --freelancer-signature <b58>
      --tx <sig> [--tx <sig> ...] --target <new .db path> --report <new .json path>

Safety: the target and report must not exist. The database is built at <target>.partial and only
renamed to <target> after every check passed; on failure it is kept as <target>.failed for review.
DATABASE_URL is pointed at the new file BEFORE any application module is imported, so this script
can never open an existing database.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from pathlib import Path


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--records", required=True)
    p.add_argument("--agreement", required=True)
    p.add_argument("--client-signature", required=True)
    p.add_argument("--freelancer-signature", required=True)
    p.add_argument("--tx", action="append", default=[])
    p.add_argument("--target", required=True)
    p.add_argument("--report", required=True)
    a = p.parse_args()

    target, report = Path(a.target).resolve(), Path(a.report).resolve()
    partial = target.with_name(target.name + ".partial")
    for path in (target, report, partial, target.with_name(target.name + ".failed")):
        if path.exists():
            print(f"refusing: {path} already exists", file=sys.stderr)
            return 2
    records_path = Path(a.records).resolve()
    records = json.loads(records_path.read_text(encoding="utf-8"))

    os.environ["DATABASE_URL"] = f"sqlite:///{partial.as_posix()}"  # BEFORE importing the app
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from app.db import SessionLocal, engine, init_db  # noqa: E402
    from app.recovery import RestoreError, restore_agreement  # noqa: E402

    assert str(engine.url).endswith(partial.name), "engine is not bound to the new database"
    init_db()
    now = int(time.time())
    evidence = {"records_file": str(records_path),
                "records_sha256": hashlib.sha256(records_path.read_bytes()).hexdigest(),
                "source": records.get("source")}
    try:
        with SessionLocal() as db:
            result = restore_agreement(
                db, records=records, agreement_id=a.agreement, client_signature=a.client_signature,
                freelancer_signature=a.freelancer_signature, tx_signatures=a.tx, now=now, evidence=evidence,
            )
    except RestoreError as exc:
        engine.dispose()
        partial.rename(partial.with_name(target.name + ".failed"))
        print(f"RESTORE FAILED (nothing was switched): {exc}", file=sys.stderr)
        return 1
    engine.dispose()
    partial.rename(target)
    with open(report, "x", encoding="utf-8") as f:
        json.dump({"restored_at": now, "target": str(target),
                   "target_sha256": hashlib.sha256(target.read_bytes()).hexdigest(), "agreement": result},
                  f, indent=2, ensure_ascii=False)
    print(f"restored {a.agreement} -> {target}")
    print(json.dumps({"status": result["status"], "funded_version": result["funded_version"],
                      "escrow": {k: result["escrow"][k] for k in ("status", "vault_balance")} if result["escrow"] else None,
                      "milestones": [(m["index"], m["status"], m["amount"]) for m in (result["escrow"] or {}).get("milestones", [])],
                      "transactions": [(t["instruction"], (t["signature"] or "")[:12]) for t in result["transactions"]],
                      "submissions": [(s["id"][:8], s["onchain"]) for s in result["submissions"]],
                      "recovery_records": [r["kind"] for r in result["recovery"]]}, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
