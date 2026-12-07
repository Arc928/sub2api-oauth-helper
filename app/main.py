"""FastAPI application and REST API for the Sub2API OAuth Helper Web UI."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.models import (
    AccountCreateRequest,
    AccountEntry,
    AccountUpdateRequest,
    BatchImportRequest,
    ManualCallbackRequest,
    StartJobRequest,
    Sub2APIConfig,
    TestConnectionRequest,
)
from app.oauth_runner import OAuthJobManager
from app.storage import StateStore
from app.sub2api_client import Sub2APIClient, Sub2APIError
from app.totp_utils import generate_totp, parse_batch_accounts

STATIC_DIR = Path(__file__).resolve().parent / "static"


def _serialize_account(entry: AccountEntry) -> dict[str, Any]:
    data = entry.model_dump()
    data["has_totp"] = bool(entry.totp_secret)
    totp_preview: Optional[dict[str, Any]] = None
    if entry.totp_secret:
        try:
            totp_preview = generate_totp(entry.totp_secret)
        except ValueError:
            totp_preview = None
    data["totp_preview"] = totp_preview
    return data


def create_app(
    store: Optional[StateStore] = None,
    job_manager: Optional[OAuthJobManager] = None,
) -> FastAPI:
    """Create and configure the FastAPI application."""
    state_store = store or StateStore()
    runner = job_manager or OAuthJobManager(state_store)

    application = FastAPI(title="Sub2API OpenAI OAuth Helper", version="0.1.0")
    application.state.store = state_store
    application.state.job_manager = runner

    application.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

    @application.get("/")
    async def serve_index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html")

    @application.get("/api/health")
    async def health() -> dict[str, bool]:
        return {"ok": True}

    @application.get("/api/state")
    async def get_state() -> dict[str, Any]:
        cfg = state_store.get_config()
        cfg_data = cfg.model_dump()
        cfg_data["has_api_key"] = bool(cfg.api_key)
        accounts = [_serialize_account(item) for item in state_store.list_accounts()]
        return {
            "config": cfg_data,
            "accounts": accounts,
            "job": runner.get_status(),
        }

    @application.put("/api/config")
    async def update_config(payload: Sub2APIConfig) -> dict[str, Any]:
        saved = state_store.update_config(payload)
        cfg_data = saved.model_dump()
        cfg_data["has_api_key"] = bool(saved.api_key)
        return {"config": cfg_data}

    @application.post("/api/sub2api/test")
    async def test_sub2api_connection(payload: TestConnectionRequest) -> dict[str, Any]:
        saved = state_store.get_config()
        base_url = (payload.base_url if payload.base_url is not None else saved.base_url).strip()
        auth_mode = payload.auth_mode if payload.auth_mode is not None else saved.auth_mode
        api_key = (payload.api_key if payload.api_key is not None else saved.api_key).strip()

        try:
            async with Sub2APIClient(base_url=base_url, auth_mode=auth_mode, api_key=api_key) as client:
                groups, proxies, openai_accounts = await asyncio.gather(
                    client.list_groups(),
                    client.list_proxies(),
                    client.list_openai_accounts(page_size=200),
                )
        except Sub2APIError as exc:
            status = exc.status_code if 400 <= exc.status_code < 600 else 400
            raise HTTPException(status_code=status, detail=exc.message) from exc

        return {
            "ok": True,
            "groups": groups,
            "proxies": proxies,
            "openai_accounts": openai_accounts,
        }

    @application.post("/api/accounts")
    async def create_account(payload: AccountCreateRequest) -> dict[str, Any]:
        try:
            created = state_store.add_account(payload)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"account": _serialize_account(created)}

    @application.post("/api/accounts/batch")
    async def batch_create_accounts(payload: BatchImportRequest) -> dict[str, Any]:
        try:
            parsed = parse_batch_accounts(payload.text)
            if not parsed:
                raise ValueError("未解析到有效账号行")
            requests = [
                AccountCreateRequest(
                    email=item["email"],
                    password=item["password"],
                    totp_secret=item["totp_secret"],
                    mode=payload.mode,
                    target_account_id=item["target_account_id"],
                    sub2api_proxy_id=payload.sub2api_proxy_id,
                    group_ids=list(payload.group_ids),
                    concurrency=payload.concurrency,
                    priority=payload.priority,
                    browser_proxy=item["browser_proxy"] or payload.browser_proxy,
                )
                for item in parsed
            ]
            created = state_store.add_accounts_batch(requests)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {
            "count": len(created),
            "accounts": [_serialize_account(item) for item in created],
        }

    @application.put("/api/accounts/{entry_id}")
    async def update_account(entry_id: str, payload: AccountUpdateRequest) -> dict[str, Any]:
        try:
            updated = state_store.update_account(entry_id, payload)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if updated is None:
            raise HTTPException(status_code=404, detail="账号条目不存在")
        return {"account": _serialize_account(updated)}

    @application.delete("/api/accounts/{entry_id}")
    async def delete_account(entry_id: str) -> dict[str, bool]:
        if not state_store.delete_account(entry_id):
            raise HTTPException(status_code=404, detail="账号条目不存在")
        return {"ok": True}

    @application.get("/api/accounts/{entry_id}/totp")
    async def get_account_totp(entry_id: str) -> dict[str, Any]:
        entry = state_store.get_account(entry_id)
        if entry is None:
            raise HTTPException(status_code=404, detail="账号条目不存在")
        try:
            return generate_totp(entry.totp_secret)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @application.post("/api/jobs/start")
    async def start_job(payload: StartJobRequest) -> dict[str, Any]:
        try:
            await runner.start(payload.entry_ids)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"job": runner.get_status()}

    @application.post("/api/jobs/manual-callback")
    async def submit_manual_callback(payload: ManualCallbackRequest) -> dict[str, Any]:
        try:
            runner.submit_manual_callback(payload.callback_url)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True, "job": runner.get_status()}

    @application.post("/api/jobs/cancel")
    async def cancel_job() -> dict[str, Any]:
        await runner.cancel()
        return {"ok": True, "job": runner.get_status()}

    @application.get("/api/jobs/status")
    async def get_job_status() -> dict[str, Any]:
        return {"job": runner.get_status()}

    return application


app = create_app()
