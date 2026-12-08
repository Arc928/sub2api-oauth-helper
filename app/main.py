"""FastAPI application and REST API for the Sub2API OAuth Helper Web UI."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from functools import partial
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from app.models import (
    AccountCreateRequest,
    AccountEntry,
    AccountUpdateRequest,
    BatchImportRequest,
    DeleteBannedAccountsRequest,
    ExportScope,
    ImportStorageRequest,
    ManualCallbackRequest,
    RecoverStorageRequest,
    ResolveResultRequest,
    StartJobRequest,
    Sub2APIConfig,
    TestConnectionRequest,
)
from app.oauth_runner import OAuthJobManager
from app.storage import StateStore, StorageError, StorageLoadError
from app.sub2api_client import Sub2APIClient, Sub2APIError
from app.totp_utils import generate_totp, parse_batch_accounts, preview_batch_accounts

STATIC_DIR = Path(__file__).resolve().parent / "static"
SERVICE = "sub2api-oauth-helper"
VERSION = "0.1.0"
CONNECTION_TEST_TIMEOUT = 20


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

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        try:
            yield
        finally:
            await runner.shutdown()

    application = FastAPI(title="Sub2API OpenAI OAuth Helper", version=VERSION, lifespan=lifespan)
    application.state.store = state_store
    application.state.job_manager = runner

    @application.exception_handler(StorageError)
    async def storage_error(_request: Request, exc: StorageError) -> JSONResponse:
        return JSONResponse(
            status_code=409 if isinstance(exc, StorageLoadError) else 503,
            content={"detail": str(exc)},
        )

    application.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

    def job_snapshot(after_log_id: int | None = None) -> dict[str, Any]:
        return {
            "job": runner.get_status(after_log_id),
            "accounts": [_serialize_account(item) for item in state_store.snapshot_accounts()],
        }

    @application.get("/")
    async def serve_index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html")

    @application.get("/api/health")
    async def health() -> dict[str, Any]:
        return {"ok": True, "service": SERVICE, "version": VERSION}

    @application.get("/api/state")
    async def get_state() -> dict[str, Any]:
        def read_state() -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any]]:
            cfg = state_store.get_config()
            cfg_data = cfg.model_dump()
            cfg_data["has_api_key"] = bool(cfg.api_key)
            accounts = [_serialize_account(item) for item in state_store.list_accounts()]
            return cfg_data, accounts, state_store.get_storage_status()

        config, accounts, storage = await state_store.run(read_state)
        return {
            "config": config,
            "accounts": accounts,
            "job": runner.get_status(),
            "storage": storage,
        }

    @application.post("/api/storage/recover")
    async def recover_storage(payload: RecoverStorageRequest) -> dict[str, Any]:
        try:
            recovered = await runner.recover_storage(payload.action)
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc
        return {"ok": True, **recovered}

    @application.get("/api/storage/export")
    async def export_storage(scope: ExportScope = "all", include_secrets: bool = True) -> JSONResponse:
        try:
            backup = await state_store.run(state_store.export_state, scope, include_secrets)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        prefix = "sub2api-helper-config" if scope == "config" else "sub2api-helper-backup"
        stamp = datetime.now(timezone.utc).astimezone().strftime("%Y%m%d-%H%M%S")
        return JSONResponse(backup, headers={
            "Content-Disposition": f'attachment; filename="{prefix}-{stamp}.json"',
            "Cache-Control": "no-store",
        })

    @application.post("/api/storage/import")
    async def import_storage(payload: ImportStorageRequest) -> dict[str, Any]:
        try:
            async with runner.account_change(""):
                pending_ids = set(runner.get_status()["pending_saves"])
                return await state_store.run(
                    state_store.import_state, payload.backup, payload.strategy, payload.preview,
                    payload.restore_config, pending_ids, payload.import_accounts,
                    payload.keep_existing_api_key_if_empty,
                )
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc

    @application.put("/api/config")
    async def update_config(payload: Sub2APIConfig) -> dict[str, Any]:
        saved = await state_store.run(state_store.update_config, payload)
        cfg_data = saved.model_dump()
        cfg_data["has_api_key"] = bool(saved.api_key)
        return {"config": cfg_data}

    @application.post("/api/sub2api/test")
    async def test_sub2api_connection(payload: TestConnectionRequest | None = None) -> dict[str, Any]:
        payload = payload or TestConnectionRequest()
        saved = await state_store.run(state_store.get_config)
        base_url = (payload.base_url if payload.base_url is not None else saved.base_url).strip()
        auth_mode = payload.auth_mode if payload.auth_mode is not None else saved.auth_mode
        api_key = (payload.api_key if payload.api_key is not None else saved.api_key).strip()

        deadline = asyncio.get_running_loop().time() + CONNECTION_TEST_TIMEOUT

        async def fetch(resource: str) -> tuple[str, dict[str, Any]]:
            try:
                async with asyncio.timeout_at(deadline):
                    async with Sub2APIClient(base_url=base_url, auth_mode=auth_mode, api_key=api_key) as client:
                        loaders = {
                            "groups": client.list_groups,
                            "proxies": client.list_proxies,
                            "openai_accounts": partial(client.list_openai_accounts, page_size=200),
                        }
                        items = await loaders[resource]()
            except TimeoutError:
                return resource, {"ok": False, "error": "连接测试超时，请单独重试。", "complete": False, "count": 0}
            except (Sub2APIError, ValueError) as exc:
                return resource, {"ok": False, "error": str(exc), "complete": False, "count": 0}
            return resource, {"ok": True, "items": items, "count": len(items), "complete": True}

        results = dict(await asyncio.gather(*(fetch(resource) for resource in dict.fromkeys(payload.resources))))
        return {"ok": all(item["ok"] for item in results.values()), "resources": results,
                **{resource: result.get("items", []) for resource, result in results.items()}}

    @application.post("/api/accounts")
    async def create_account(payload: AccountCreateRequest) -> dict[str, Any]:
        try:
            created = await state_store.run(state_store.add_account, payload)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"account": _serialize_account(created)}

    @application.post("/api/accounts/batch/preview")
    async def preview_batch(payload: BatchImportRequest) -> dict[str, list]:
        def preview() -> dict[str, list]:
            emails = {item.email.casefold() for item in state_store.list_accounts()}
            result = preview_batch_accounts(payload.text, emails)
            result["valid"] = [{"line": item["line"], "email": item["email"]} for item in result["valid"]]
            return result
        return await state_store.run(preview)

    @application.post("/api/accounts/batch")
    async def batch_create_accounts(payload: BatchImportRequest) -> dict[str, Any]:
        def import_accounts() -> list[AccountEntry]:
            parsed = preview_batch_accounts(payload.text)["valid"] if payload.valid_only else parse_batch_accounts(payload.text)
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
            return state_store.add_accounts_batch(requests)

        try:
            created = await state_store.run(import_accounts)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {
            "count": len(created),
            "accounts": [_serialize_account(item) for item in created],
        }

    @application.post("/api/accounts/banned/delete")
    async def delete_banned_accounts(payload: DeleteBannedAccountsRequest | None = None) -> dict[str, Any]:
        payload = payload or DeleteBannedAccountsRequest()
        try:
            result = await runner.delete_banned_accounts(payload.entry_ids, delete_remote=payload.delete_remote)
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        return {**result, **job_snapshot()}

    @application.get("/api/accounts/{entry_id}")
    async def get_account(entry_id: str) -> dict[str, Any]:
        entry = await state_store.run(state_store.get_account, entry_id)
        if entry is None:
            raise HTTPException(404, "账号条目不存在")
        return {"account": _serialize_account(entry)}

    @application.put("/api/accounts/{entry_id}")
    async def update_account(entry_id: str, payload: AccountUpdateRequest) -> dict[str, Any]:
        try:
            async with runner.account_change(entry_id):
                updated = await state_store.run(state_store.update_account, entry_id, payload)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if updated is None:
            raise HTTPException(status_code=404, detail="账号条目不存在")
        return {"account": _serialize_account(updated)}

    @application.delete("/api/accounts/{entry_id}")
    async def delete_account(entry_id: str) -> dict[str, bool]:
        try:
            async with runner.account_change(entry_id, deleting=True):
                deleted = await state_store.run(state_store.delete_account, entry_id)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if not deleted:
            raise HTTPException(status_code=404, detail="账号条目不存在")
        return {"ok": True}

    @application.get("/api/accounts/{entry_id}/totp")
    async def get_account_totp(entry_id: str) -> dict[str, Any]:
        entry = await state_store.run(state_store.get_account, entry_id)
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
        return job_snapshot()

    @application.post("/api/jobs/manual-callback")
    async def submit_manual_callback(payload: ManualCallbackRequest) -> dict[str, Any]:
        try:
            accepted = runner.submit_manual_callback(payload.callback_url, payload.run_id, payload.item_id)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True, "authorized": accepted, **job_snapshot()}

    @application.post("/api/jobs/cancel")
    async def cancel_job() -> dict[str, Any]:
        await runner.cancel()
        return {"ok": True, **job_snapshot()}

    @application.post("/api/jobs/{action}")
    async def control_job(
        action: Literal["skip", "retry-failed", "resume", "extend-wait", "show-browser"],
    ) -> dict[str, Any]:
        try:
            if action == "skip":
                await runner.skip()
            elif action == "extend-wait":
                runner.extend_wait()
            elif action == "show-browser":
                runner.show_browser()
            else:
                await runner.retry_batch(pending_only=action == "resume")
        except RuntimeError as exc:
            raise HTTPException(409, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        return {"ok": True, **job_snapshot()}

    @application.get("/api/jobs/status")
    async def get_job_status(after_log_id: int | None = None) -> dict[str, Any]:
        return job_snapshot(after_log_id)

    @application.post("/api/accounts/{entry_id}/result/resolve")
    async def resolve_result(entry_id: str, payload: ResolveResultRequest) -> dict[str, Any]:
        try:
            result = await runner.resolve_result(entry_id, payload.action, payload.account_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="账号条目不存在") from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Sub2APIError as exc:
            status = exc.status_code if 400 <= exc.status_code < 600 else 502
            raise HTTPException(status_code=status, detail=exc.message) from exc
        return {"result": result, **job_snapshot()}

    @application.post("/api/accounts/{entry_id}/result/{action}")
    async def handle_result(entry_id: str, action: Literal["retry-save", "reconcile", "retry-scheduling"]) -> dict[str, Any]:
        operation = {
            "retry-save": runner.retry_result_save,
            "reconcile": runner.reconcile_result,
            "retry-scheduling": runner.retry_scheduling,
        }[action]
        try:
            result = await operation(entry_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="账号条目不存在") from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except Sub2APIError as exc:
            status = exc.status_code if 400 <= exc.status_code < 600 else 502
            raise HTTPException(status_code=status, detail=exc.message) from exc
        return {"result": result, **job_snapshot()}

    return application


app = create_app()
