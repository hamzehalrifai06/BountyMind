"""BountyMind API entry point."""

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text

from app.auth import DEMO_ROLES, demo_identity
from app.config import ai_provider_name, local_demo_enabled, settings
from app.db import SessionLocal, init_db
from app.routers import agreements, auth_ai


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield


app = FastAPI(title="BountyMind API", version="0.2.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.cors_origins),
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Authorization", "Content-Type"],
)

app.include_router(auth_ai.router)
app.include_router(agreements.router)


@app.get("/health")
def health() -> dict:
    # Reports which settings are missing by name only; never returns values.
    demo = local_demo_enabled()
    return {
        "status": "ok",
        "network": "devnet",
        "config_problems": settings.problems(),
        "ai_provider": ai_provider_name(),
        "local_demo": demo,
        # Public placeholder addresses (no keys exist); only exposed while the local demo is on.
        "demo_identities": {r: demo_identity(r) for r in DEMO_ROLES} if demo else None,
    }


@app.get("/ready")
def ready():
    checks = {"database": False, "auth": len(settings.jwt_secret) >= 32}
    try:
        with SessionLocal() as db:
            db.execute(text("SELECT 1"))
        checks["database"] = True
    except Exception:  # pragma: no cover - reported, not raised
        pass
    ok = all(checks.values())
    return JSONResponse({"ready": ok, "checks": checks}, status_code=200 if ok else 503)
