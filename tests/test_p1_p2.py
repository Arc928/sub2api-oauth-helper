"""Regression coverage for batch recovery, diagnostics, and local import."""

import asyncio
import json
import re
from contextlib import asynccontextmanager
from datetime import datetime
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.models import AccountCreateRequest, BatchItem, BatchSnapshot, RunResult, Sub2APIConfig
from app.oauth_runner import AccountBanned, CallbackSession, OAuthJobManager
from app.storage import StateStore, StorageError
from app.sub2api_client import Sub2APIClient
from app.totp_utils import normalize_totp_secret
from tests.test_core import BANNED_PAGE_BODY, BANNED_PAGE_URL, BANNED_REQUEST_ID
from tests.test_p0 import (
    BASE, CALLBACK, CONFIG, EMAIL, auth_url, configured_runner, install_remote,
    local_client, remote_account, run_and_wait, success,
)


@pytest.mark.parametrize("items,pages", [([], 0), (None, 0), (None, 1), ([], 1)])
def test_empty_paginated_instance(items, pages):
    transport = httpx.MockTransport(lambda _: success({
        "items": items, "total": 0, "page": 1, "page_size": 200, "pages": pages,
    }))

    async def test():
        async with Sub2APIClient(BASE, "api_key", "test", transport=transport) as client:
            assert await client.list_openai_accounts() == []
            assert await client.find_openai_account_by_email(EMAIL) is None

    asyncio.run(test())


def test_backup_holds_latest_commit(tmp_path):
    store, entry, _ = configured_runner(tmp_path)
    newer = store.add_account(AccountCreateRequest(email="later@example.com", password="pw"))
    assert store.file_path.read_bytes() == store.backup_path.read_bytes()
    store.file_path.write_text("corrupt")
    loaded = StateStore(store.file_path)
    loaded.recover("restore_backup")
    assert [account.id for account in loaded.list_accounts()] == [entry.id, newer.id]


@pytest.mark.parametrize("scope", ["config", "all", "raw", "legacy"])
def test_headless_login_persists_and_round_trips_in_config_backups(tmp_path, scope):
    path = tmp_path / "state.json"
    legacy_config = {"base_url": BASE}
    path.write_text(json.dumps({"config": legacy_config, "accounts": []}), encoding="utf-8")
    store = StateStore(path)
    assert Sub2APIConfig().headless_login is True
    assert store.get_config().headless_login is True

    with TestClient(create_app(store)) as client:
        saved = client.put("/api/config", json={**legacy_config, "headless_login": False})
        assert saved.status_code == 200
        assert saved.json()["config"]["headless_login"] is False
        assert StateStore(path).get_config().headless_login is False
        export_scope = scope if scope in ("config", "all") else "config"
        exported = client.get("/api/storage/export", params={"scope": export_scope})
        assert exported.status_code == 200
        assert exported.json()["config"]["headless_login"] is False
        backup = exported.json()
        if scope == "raw":
            backup = {"headless_login": False}
        elif scope == "legacy":
            backup["config"].pop("headless_login")

    incoming_value = scope == "legacy"
    with TestClient(create_app(store)) as client:
        updated = client.put("/api/config", json={**legacy_config, "headless_login": not incoming_value})
        assert updated.status_code == 200
        payload = {"backup": backup, "restore_config": True}
        preview = client.post("/api/storage/import", json=payload)
        assert preview.status_code == 200
        assert {
            "field": "headless_login", "label": "后台静默登录", "before": not incoming_value, "after": incoming_value,
        } in preview.json()["config_summary"]["changes"]
        assert StateStore(path).get_config().headless_login is not incoming_value
        applied = client.post("/api/storage/import", json={**payload, "preview": False})
        assert applied.status_code == 200
        assert client.get("/api/state").json()["config"]["headless_login"] is incoming_value
    assert StateStore(path).get_config().headless_login is incoming_value


def test_blank_error_does_not_consume_callback():
    async def test():
        future = asyncio.get_running_loop().create_future()
        session = CallbackSession("run", "item", "state", CALLBACK, future)
        with pytest.raises(ValueError, match="code"):
            session.accept(f"{CALLBACK}?state=state&error=")
        assert not future.done()
        assert session.accept(f"{CALLBACK}?state=state&error=&code=code")
        assert await future == ("code", "state")

    asyncio.run(test())


@pytest.mark.parametrize("query,exception,code", [
    ("error=account_deactivated", AccountBanned, "account_deactivated"),
    ("error=access_denied&error_description=Your+account+has+been+deactivated", AccountBanned, ""),
    ("error=access_denied", ValueError, ""),
])
def test_banned_callback_and_generic_denial(query, exception, code):
    async def test():
        future = asyncio.get_running_loop().create_future()
        session = CallbackSession("run", "item", "state", CALLBACK, future)
        assert session.accept(f"{CALLBACK}?state=state&{query}") is False
        with pytest.raises(exception) as caught:
            await future
        if exception is AccountBanned:
            assert caught.value.error_code == code
        else:
            assert "access_denied" in str(caught.value)

    asyncio.run(test())


@pytest.mark.parametrize("decision", ["mark_not_written", "confirm_written", "automatic"])
def test_reconciliation_candidates_and_manual_resolution(tmp_path, monkeypatch, decision):
    store, entry, runner = configured_runner(tmp_path)
    result = RunResult(status="reconcile_required", stage="write", operation_id="expected",
                       message="待核对", base_url=BASE, email=EMAIL)
    store.record_run_result(entry.id, status=result.status, message=result.message, result=result)
    details = []

    def remote(request):
        if request.url.path.endswith("/accounts"):
            return success({"items": [remote_account(11), remote_account(22)], "total": 2})
        account_id = int(request.url.path.rsplit("/", 1)[1])
        details.append(account_id)
        return success(remote_account(account_id, operation_id="expected" if account_id == 22 and decision == "automatic" else ""))

    install_remote(monkeypatch, runner, remote)

    async def test():
        async with local_client(store, runner) as client:
            path = f"/api/accounts/{entry.id}/result"
            response = await client.post(path + "/reconcile")
            assert details == [11, 22]
            if decision != "automatic":
                assert response.status_code == 409
                assert "#11" in response.json()["detail"] and "#22" in response.json()["detail"]
                response = await client.post(path + "/resolve", json={"action": decision, "account_id": 22})
            response.raise_for_status()
            if decision == "mark_not_written":
                assert store.get_account(entry.id).last_status == "error"
                assert (await client.delete(f"/api/accounts/{entry.id}")).status_code == 200
            else:
                assert store.get_account(entry.id).last_sub2api_account_id == 22

    asyncio.run(test())


def test_skip_batch_duplicates_catalog_and_retry(tmp_path, monkeypatch):
    store, first, runner = configured_runner(tmp_path, mode="smart")
    second = store.add_account(AccountCreateRequest(email=EMAIL, password="pw", mode="smart"))
    third = store.add_account(AccountCreateRequest(email=EMAIL, password="pw", mode="smart"))
    scans, creations, updates = [], [], []

    def remote(request):
        path = request.url.path
        if path.endswith("/generate-auth-url"):
            return auth_url()
        if path.endswith("/exchange-code"):
            return success({"email": EMAIL, "access_token": "access"})
        if path.endswith("/accounts/73"):
            return success(remote_account())
        if path.endswith("/apply-oauth-credentials"):
            updates.append(path)
            return success({"id": 73})
        if path.endswith("/schedulable"):
            return success({"id": 73, "schedulable": True})
        if request.method == "GET":
            scans.append(path)
            accounts = [remote_account()] if creations else []
            return success({"items": accounts, "total": len(accounts)})
        creations.append(path)
        return success({"id": 73})

    install_remote(monkeypatch, runner, remote)

    async def test():
        entered = asyncio.Event()

        async def login(entry, *args):
            if entry.id == first.id and not entered.is_set():
                entered.set()
                await asyncio.Future()
            return "code", "state"

        monkeypatch.setattr(runner, "_login_in_browser", login)
        async with local_client(store, runner) as client:
            started = await client.post("/api/jobs/start", json={
                "entry_ids": [first.id, first.id, "missing", second.id, third.id],
            })
            assert started.status_code == 200
            assert started.json()["job"]["missing_ids"] == ["missing"]
            assert started.json()["job"]["duplicate_ids"] == [first.id]
            await asyncio.wait_for(entered.wait(), 1)
            assert (await client.post("/api/jobs/skip")).status_code == 200
            await asyncio.wait_for(runner._task, 2)
            assert [item["status"] for item in runner.get_status()["items"]] == ["skipped", "success", "success"]
            assert runner.get_status()["skipped_count"] == 1
            restarted = OAuthJobManager(StateStore(store.file_path))
            assert restarted.get_status()["skipped_count"] == 1
            assert len(scans) == len(creations) == len(updates) == 1
            retry = await client.post("/api/jobs/retry-failed")
            assert [item["entry_id"] for item in retry.json()["job"]["items"]] == [first.id]
            await asyncio.wait_for(runner._task, 2)
            assert len(updates) == 2

    asyncio.run(test())


def test_banned_batch_closes_browser_and_persists_without_remote_write(tmp_path, monkeypatch):
    store, banned, runner = configured_runner(tmp_path, mode="reauth")
    store.update_config(CONFIG.model_copy(update={"enable_schedulable_after_reauth": True}))
    failed = store.add_account(AccountCreateRequest(email="failed@example.com", password="pw", mode="create"))
    authorized = store.add_account(AccountCreateRequest(email="authorized@example.com", password="pw", mode="create"))
    browser_events = []
    request_log = []

    def remote(request):
        path = request.url.path
        entry_id = runner.get_status()["current_entry_id"]
        request_log.append((entry_id, request.method, path.rsplit("/", 1)[-1]))
        if request.method == "GET" and path.endswith("/accounts/73"):
            return success(remote_account())
        if path.endswith("/generate-auth-url"):
            return auth_url()
        assert entry_id == authorized.id
        if path.endswith("/exchange-code"):
            return success({"email": authorized.email, "access_token": "access"})
        if request.method == "POST" and path.endswith("/accounts"):
            return success({"id": 42})
        pytest.fail(f"Unexpected remote request: {request.method} {path}")

    class BrowserContext:
        def __init__(self, entry_id):
            self.entry_id = entry_id
            self.url = BANNED_PAGE_URL

        async def route(self, matcher, handler):
            self.matcher = matcher
            self.handler = handler

        async def new_page(self):
            return self

        async def goto(self, *args, **kwargs):
            if self.entry_id == banned.id:
                return
            query = "error=access_denied" if self.entry_id == failed.id else "code=code"
            url = f"{CALLBACK}?state=state&{query}"
            assert self.matcher(url)

            async def fulfill(status, **kwargs):
                assert status == (400 if self.entry_id == failed.id else 200)

            await self.handler(SimpleNamespace(request=SimpleNamespace(url=url), fulfill=fulfill))

        def is_closed(self):
            return False

        async def inner_text(self, selector, timeout):
            return BANNED_PAGE_BODY

        async def close(self):
            browser_events.append((self.entry_id, "context closed"))

    @asynccontextmanager
    async def playwright():
        yield object()

    async def launch(_):
        entry_id = runner.get_status()["current_entry_id"]
        browser_events.append((entry_id, "opened"))

        async def new_context():
            return BrowserContext(entry_id)

        async def close():
            browser_events.append((entry_id, "browser closed"))

        return SimpleNamespace(new_context=new_context, close=close)

    login_in_browser = runner._login_in_browser
    install_remote(monkeypatch, runner, remote)
    monkeypatch.setattr(runner, "_login_in_browser", login_in_browser)
    monkeypatch.setattr(runner, "_launch_visible_browser", launch)
    monkeypatch.setattr("app.oauth_runner.async_playwright", playwright)

    async def test():
        await run_and_wait(runner, banned, failed, authorized)
        assert browser_events == [
            (entry.id, action) for entry in (banned, failed, authorized)
            for action in ("opened", "context closed", "browser closed")
        ]
        assert [request for request in request_log if request[0] == banned.id] == [
            (banned.id, "GET", "73"),
            (banned.id, "POST", "generate-auth-url"),
        ]
        assert not runner.get_status()["accepts_callback"]
        assert any(f"🚫 {banned.email}" in log for log in runner.get_status()["logs"])
        reloaded = StateStore(store.file_path)
        result = reloaded.get_account(banned.id).run_result
        assert result.status == "banned" and result.stage == "login"
        assert "account_deactivated" in result.message and BANNED_REQUEST_ID in result.message
        for job in (runner, OAuthJobManager(reloaded)):
            status = job.get_status()
            assert status["step"] == "partial"
            assert status["banned_count"] == status["completed_count"] == status["failed_count"] == 1
            assert [item["status"] for item in status["items"]] == ["banned", "error", "success"]

        async with local_client(store, runner) as client:
            response = await client.post("/api/jobs/retry-failed")
            assert response.status_code == 200
            assert [item["entry_id"] for item in response.json()["job"]["items"]] == [failed.id]
            await asyncio.wait_for(runner._task, 2)

            response = await client.post("/api/jobs/start", json={"entry_ids": [banned.id, authorized.id]})
            assert response.status_code == 200
            await asyncio.wait_for(runner._task, 2)
            response = await client.post("/api/jobs/retry-failed")
            assert response.status_code == 400
            assert response.json()["detail"] == "此批次没有可继续的账号（已封禁账号已默认跳过）。"
            response = await client.post("/api/jobs/resume")
            assert response.status_code == 400
            assert response.json()["detail"] == "此批次没有可继续的账号。"

            response = await client.put(f"/api/accounts/{banned.id}", json={"display_name": "Edited"})
            assert response.status_code == 200
            assert response.json()["account"]["last_status"] == "banned"
            response = await client.post("/api/jobs/start", json={"entry_ids": [banned.id]})
            assert response.status_code == 200
            await asyncio.wait_for(runner._task, 2)
            assert runner.get_status()["step"] == "error"
            assert runner.get_status()["banned_count"] == 1

            backup = (await client.get("/api/storage/export")).json()
            assert backup["version"] == 1
            restored = StateStore(tmp_path / "restored" / "state.json")
            async with local_client(restored, OAuthJobManager(restored)) as restore_client:
                response = await restore_client.post("/api/storage/import", json={"backup": backup, "preview": False})
                assert response.status_code == 200
            restored_entry = StateStore(restored.file_path).get_account(banned.id)
            assert restored_entry.last_status == restored_entry.run_result.status == "banned"
            assert restored_entry.run_result.message == result.message

            previous_requests = request_log.copy()
            assert (await client.delete(f"/api/accounts/{banned.id}")).status_code == 200
            assert store.get_account(banned.id) is None
            assert request_log == previous_requests

    asyncio.run(test())


BULK_DELETE_PATH = "/api/accounts/banned/delete"
REMOTE_ACCOUNTS_PATH = "/api/v1/admin/accounts"


def add_banned_account(store, email, *, target=None, last=None, operation_id=""):
    entry = store.add_account(AccountCreateRequest(email=email, password="pw", target_account_id=target))
    result = RunResult(status="banned", message="账号已封禁", operation_id=operation_id)
    return store.record_run_result(
        entry.id, status=result.status, message=result.message, result=result, sub2api_account_id=last,
    )


def test_bulk_delete_verifies_targets_and_reports_partial_results(tmp_path, monkeypatch):
    store = StateStore(tmp_path / "state.json")
    store.update_config(CONFIG)
    runner = OAuthJobManager(store)
    entries = {
        "explicit": add_banned_account(store, "same@example.com", target=11),
        "duplicate": add_banned_account(store, "Same@Example.com", last=11),
        "duplicate_other": add_banned_account(store, "other@example.com", target=11),
        "missing_id": add_banned_account(store, "previous@example.com", last=12),
        "matched": add_banned_account(store, "matched@example.com"),
        "unmatched": add_banned_account(store, "unmatched@example.com"),
        "ambiguous": add_banned_account(store, "ambiguous@example.com"),
        "conflict": add_banned_account(store, "conflict@example.com", target=28, last=29),
        "wrong_email": add_banned_account(store, "wrong@example.com", target=31),
        "unknown_email": add_banned_account(store, "unknown@example.com", target=32),
        "operation": add_banned_account(store, "operation@example.com", target=33, operation_id="verified"),
        "removed_after_fetch": add_banned_account(store, "race@example.com", target=34),
    }
    ordinary = store.add_account(AccountCreateRequest(email="ordinary@example.com", password="pw", target_account_id=99))
    catalog = [
        remote_account(21, email="matched@example.com"),
        remote_account(22, email="ambiguous@example.com"),
        remote_account(23, email="ambiguous@example.com"),
    ]
    details = {
        11: remote_account(11, email="same@example.com"),
        21: catalog[0],
        31: remote_account(31, email="different@example.com"),
        32: remote_account(32, email=""),
        33: remote_account(33, email="", operation_id="verified"),
        34: remote_account(34, email="race@example.com"),
    }
    calls = []

    def remote(request):
        path = request.url.path
        calls.append((request.method, path))
        if path == REMOTE_ACCOUNTS_PATH:
            assert request.method == "GET" and request.url.params["page_size"] == "200"
            return success({"items": catalog, "total": len(catalog)})
        account_id = int(path.rsplit("/", 1)[-1])
        if request.method == "GET":
            return success(details[account_id]) if account_id in details else httpx.Response(404)
        assert request.method == "DELETE"
        return httpx.Response(404 if account_id == 34 else 204)

    install_remote(monkeypatch, runner, remote)
    runner._catalog = [remote_account()]

    async def test():
        ids = [entry.id for entry in entries.values()]
        async with local_client(store, runner) as client:
            response = await client.post(BULK_DELETE_PATH, json={
                "entry_ids": [*ids, ordinary.id, "missing", ids[0], ordinary.id],
            })
        assert response.status_code == 200
        result = response.json()
        assert result["ok"] is False and result["delete_remote"] is True
        assert result["requested_count"] == len(entries) and result["failed_count"] == 5
        assert result["deleted_local_count"] == 7 and result["deleted_remote_count"] == 3
        assert result["remote_not_found_count"] == 3
        assert result["deleted_remote_ids"] == [11, 21, 33]
        assert result["storage_error"] == "" and result["skipped_ids"] == [ordinary.id, "missing"]
        assert [item["entry_id"] for item in result["items"]] == ids
        items = dict(zip(entries, result["items"]))
        for name, expected_status, message in [
            ("explicit", "deleted", "#11"),
            ("duplicate", "already_deleted", "已在本次操作中删除"),
            ("duplicate_other", "error", "邮箱与 other@example.com 不符"),
            ("missing_id", "not_found", "#12 已不存在"),
            ("matched", "deleted", "#21"),
            ("unmatched", "not_found", "未找到对应账号"),
            ("ambiguous", "error", "匹配多个"),
            ("conflict", "error", "目标账号 ID #28 与上次写入 ID #29 不一致"),
            ("wrong_email", "error", "different@example.com"),
            ("unknown_email", "error", "无法确认远端账号"),
            ("operation", "deleted", "#33"),
            ("removed_after_fetch", "not_found", "#34 已不存在"),
        ]:
            assert items[name]["remote_status"] == expected_status
            assert items[name]["local_deleted"] == (expected_status != "error")
            assert message in items[name]["message"]
        expected_ids = [item["entry_id"] for item in items.values() if item["local_deleted"]]
        assert result["deleted_ids"] == expected_ids
        assert [entry["id"] for entry in result["accounts"]] == [
            *(item["entry_id"] for item in items.values() if not item["local_deleted"]), ordinary.id,
        ]
        assert calls == [
            ("GET", f"{REMOTE_ACCOUNTS_PATH}/11"), ("DELETE", f"{REMOTE_ACCOUNTS_PATH}/11"),
            ("GET", f"{REMOTE_ACCOUNTS_PATH}/12"), ("GET", REMOTE_ACCOUNTS_PATH),
            ("GET", f"{REMOTE_ACCOUNTS_PATH}/21"), ("DELETE", f"{REMOTE_ACCOUNTS_PATH}/21"),
            ("GET", f"{REMOTE_ACCOUNTS_PATH}/31"), ("GET", f"{REMOTE_ACCOUNTS_PATH}/32"),
            ("GET", f"{REMOTE_ACCOUNTS_PATH}/33"), ("DELETE", f"{REMOTE_ACCOUNTS_PATH}/33"),
            ("GET", f"{REMOTE_ACCOUNTS_PATH}/34"), ("DELETE", f"{REMOTE_ACCOUNTS_PATH}/34"),
        ]
        assert runner._catalog is None and result["job"]["logs"] == []

    asyncio.run(test())


def test_bulk_delete_catalog_failure_is_cached_without_blocking_explicit_ids(tmp_path, monkeypatch):
    store, _, runner = configured_runner(tmp_path)
    first = add_banned_account(store, "first@example.com")
    second = add_banned_account(store, "second@example.com")
    explicit = add_banned_account(store, "explicit@example.com", target=61)
    calls = []

    def remote(request):
        calls.append((request.method, request.url.path))
        if request.url.path == REMOTE_ACCOUNTS_PATH:
            return httpx.Response(503, json={"message": "catalog unavailable"})
        return (success(remote_account(61, email=explicit.email)) if request.method == "GET"
                else httpx.Response(204))

    install_remote(monkeypatch, runner, remote)

    async def test():
        async with local_client(store, runner) as client:
            result = (await client.post(BULK_DELETE_PATH)).json()
        assert [item["entry_id"] for item in result["items"]] == [first.id, second.id, explicit.id]
        assert [item["remote_status"] for item in result["items"]] == ["error", "error", "deleted"]
        assert all("catalog unavailable" in item["message"] for item in result["items"][:2])
        assert calls == [
            ("GET", REMOTE_ACCOUNTS_PATH), ("GET", f"{REMOTE_ACCOUNTS_PATH}/61"),
            ("DELETE", f"{REMOTE_ACCOUNTS_PATH}/61"),
        ]

    asyncio.run(test())


@pytest.mark.parametrize("failure", [500, httpx.ReadTimeout, 403])
def test_bulk_delete_preserves_local_after_remote_failure_then_recovers(tmp_path, monkeypatch, failure):
    store, _, runner = configured_runner(tmp_path)
    entry = add_banned_account(store, "retry@example.com", target=17)
    calls = []
    remote_absent = False

    def remote(request):
        calls.append(request.method)
        assert request.url.path == f"{REMOTE_ACCOUNTS_PATH}/17"
        if request.method == "GET":
            return httpx.Response(404) if remote_absent else success(remote_account(17, email=entry.email))
        if failure is httpx.ReadTimeout:
            raise failure("reply missing", request=request)
        return httpx.Response(failure, json={"message": "delete failed"})

    install_remote(monkeypatch, runner, remote)

    async def test():
        nonlocal remote_absent
        async with local_client(store, runner) as client:
            response = await client.post(BULK_DELETE_PATH)
            assert response.status_code == 200
            failed = response.json()
            assert not failed["ok"] and failed["deleted_ids"] == [] and failed["deleted_remote_ids"] == []
            assert failed["items"][0]["remote_status"] == "error"
            assert ("删除回执未确认" if failure != 403 else "delete failed") in failed["items"][0]["message"]
            assert store.get_account(entry.id) is not None
            remote_absent = True
            retried = (await client.post(BULK_DELETE_PATH)).json()
            assert retried["ok"] and retried["deleted_ids"] == [entry.id]
            assert retried["remote_not_found_count"] == 1
        assert calls == ["GET", "DELETE", "GET"]

    asyncio.run(test())


def test_bulk_local_delete_and_single_delete_never_use_sub2api(tmp_path, monkeypatch):
    store = StateStore(tmp_path / "state.json")
    pending = add_banned_account(store, "pending@example.com", target=11)
    legacy = store.add_account(AccountCreateRequest(email="legacy@example.com", password="pw"))
    store.record_run_result(legacy.id, status="banned", message="旧记录")
    single = add_banned_account(store, "single@example.com", target=12)
    ordinary = store.add_account(AccountCreateRequest(email="ordinary@example.com", password="pw"))
    store.record_run_result(
        ordinary.id, status="banned", message="旧记录", result=RunResult(status="success", message="已更新"),
    )
    runner = OAuthJobManager(store)
    runner._pending_saves[pending.id] = pending.run_result, "save failed"
    monkeypatch.setattr(runner, "_client", lambda *_: pytest.fail("Unexpected Sub2API client"))

    async def test():
        async with local_client(store, runner) as client:
            assert (await client.post(BULK_DELETE_PATH, json={"entry_ids": []})).status_code == 422
            assert (await client.post(BULK_DELETE_PATH, json={"entry_ids": [ordinary.id]})).status_code == 400
            assert (await client.post(BULK_DELETE_PATH)).status_code == 400
            assert len(store.list_accounts()) == 4
            blocked = (await client.post(BULK_DELETE_PATH, json={"entry_ids": [pending.id]})).json()
            assert blocked["items"][0]["remote_status"] == "blocked"
            assert blocked["failed_count"] == blocked["requested_count"] == 1
            assert not blocked["ok"]
            response = await client.post(BULK_DELETE_PATH, json={
                "entry_ids": [legacy.id, ordinary.id, pending.id], "delete_remote": False,
            })
            assert response.status_code == 200
            result = response.json()
            assert result["requested_count"] == 2 and result["deleted_ids"] == [legacy.id]
            assert result["skipped_ids"] == [ordinary.id] and not result["delete_remote"]
            assert not result["ok"] and result["failed_count"] == 1
            assert [item["remote_status"] for item in result["items"]] == ["skipped", "blocked"]
            assert (await client.delete(f"/api/accounts/{single.id}")).status_code == 200
        assert [item.id for item in store.list_accounts()] == [pending.id, ordinary.id]

    asyncio.run(test())


def test_bulk_delete_rejects_running_shutdown_and_unloadable_state(tmp_path, monkeypatch):
    store, _, runner = configured_runner(tmp_path)
    add_banned_account(store, "banned@example.com", target=81)
    monkeypatch.setattr(runner, "_client", lambda *_: pytest.fail("Unexpected Sub2API client"))

    async def test():
        async with local_client(store, runner) as client:
            runner._state.running = True
            assert (await client.post(BULK_DELETE_PATH)).status_code == 409
            runner._state.running = False
            runner._closing = True
            assert (await client.post(BULK_DELETE_PATH)).status_code == 409
        store.file_path.write_text("corrupt state")
        broken = StateStore(store.file_path)
        async with local_client(broken, OAuthJobManager(broken)) as client:
            assert (await client.post(BULK_DELETE_PATH)).status_code == 409
        assert broken.file_path.read_text() == "corrupt state"

    asyncio.run(test())


def test_bulk_delete_reports_local_save_failure_after_remote_success(tmp_path, monkeypatch):
    store, _, runner = configured_runner(tmp_path)
    entry = add_banned_account(store, "banned@example.com", target=91)
    requests = []

    def remote(request):
        requests.append((request.method, request.url.path))
        if request.method == "GET":
            return success(remote_account(91, email=entry.email))
        return httpx.Response(204)

    def fail_save(ids):
        assert ids == [entry.id]
        raise StorageError("disk full")

    install_remote(monkeypatch, runner, remote)
    monkeypatch.setattr(store, "delete_accounts_batch", fail_save)

    async def test():
        async with local_client(store, runner) as client:
            response = await client.post(BULK_DELETE_PATH)
        assert response.status_code == 200
        result = response.json()
        assert result["ok"] is False and result["storage_error"] == "disk full"
        assert result["deleted_ids"] == [] and result["deleted_remote_ids"] == [91]
        assert result["deleted_local_count"] == 0 and result["deleted_remote_count"] == result["failed_count"] == 1
        assert result["items"][0]["remote_status"] == "deleted"
        assert not result["items"][0]["local_deleted"]
        assert "已删除" in result["items"][0]["message"] and "本地记录保存失败" in result["items"][0]["message"]
        assert store.get_account(entry.id) is not None
        assert requests == [("GET", f"{REMOTE_ACCOUNTS_PATH}/91"), ("DELETE", f"{REMOTE_ACCOUNTS_PATH}/91")]

    asyncio.run(test())


def test_bulk_delete_commits_confirmed_removals_when_interrupted(tmp_path, monkeypatch):
    store, _, runner = configured_runner(tmp_path)
    first = add_banned_account(store, "first@example.com", target=51)
    second = add_banned_account(store, "second@example.com", target=52)

    async def test():
        entered_second = asyncio.Event()

        async def remote(request):
            if request.url.path.endswith("/52"):
                assert request.method == "GET"
                entered_second.set()
                await asyncio.Future()
            return (success(remote_account(51, email=first.email)) if request.method == "GET"
                    else httpx.Response(204))

        install_remote(monkeypatch, runner, remote)
        job = asyncio.create_task(runner.delete_banned_accounts())
        await asyncio.wait_for(entered_second.wait(), 2)
        job.cancel()
        with pytest.raises(asyncio.CancelledError):
            await job
        assert store.get_account(first.id) is None
        assert store.get_account(second.id).last_status == "banned"
        assert [entry.id for entry in StateStore(store.backup_path).list_accounts()] == [
            entry.id for entry in store.list_accounts()
        ]

    asyncio.run(test())


def test_restarted_batch_resumes_only_pending_and_preserves_ambiguous(tmp_path, monkeypatch):
    store, active, _ = configured_runner(tmp_path)
    other = store.add_account(AccountCreateRequest(email=EMAIL, password="pw"))
    batch = BatchSnapshot(run_id="old", base_url=BASE, items=[
        BatchItem(entry_id=active.id, email=active.email, status="running"),
        BatchItem(entry_id=other.id, email=other.email),
    ])
    store.save_batch(batch)
    result = RunResult(status="reconcile_required", message="未知", run_id="old", stage="write", base_url=BASE)
    store.record_run_result(active.id, status=result.status, message=result.message, result=result)
    restarted = StateStore(store.file_path)
    runner = OAuthJobManager(restarted)

    async def login(entry, config):
        assert entry.id == other.id and config.base_url == BASE
        return RunResult(status="success", message="done", stage="written", account_id=8)

    monkeypatch.setattr(runner, "_process_single", login)

    async def test():
        assert [item["status"] for item in runner.get_status()["items"]] == ["reconcile_required", "pending"]
        async with local_client(restarted, runner) as client:
            response = await client.post("/api/jobs/resume")
            assert response.status_code == 200
            assert response.json()["job"]["blocked_ids"] == [active.id]
            await asyncio.wait_for(runner._task, 2)
        assert restarted.get_account(active.id).last_status == "reconcile_required"
        assert restarted.get_account(other.id).last_sub2api_account_id == 8

    asyncio.run(test())


def test_shutdown_cancels_browser_wait_and_leaves_pending(tmp_path, monkeypatch):
    store, entry, runner = configured_runner(tmp_path)

    async def test():
        entered = asyncio.Event()

        async def login(*args):
            entered.set()
            await asyncio.Future()

        async def process(*args):
            return await runner._interruptible(login())

        monkeypatch.setattr(runner, "_process_single", process)
        await runner.start([entry.id])
        await asyncio.wait_for(entered.wait(), 1)
        await runner.shutdown(timeout=1)
        assert not runner.get_status()["running"]
        assert runner.get_status()["step"] == "interrupted"
        batch = StateStore(store.file_path).get_batch()
        assert batch.step == "interrupted"
        assert batch.items[0].status == "pending"
        with pytest.raises(RuntimeError, match="关闭"):
            await runner.start([entry.id])

    asyncio.run(test())


def test_resource_test_is_partial_timed_and_does_not_save(tmp_path, monkeypatch):
    store, _, runner = configured_runner(tmp_path)
    requests = []

    async def remote(request):
        requests.append(request)
        path = request.url.path
        if path.endswith("/groups/all"):
            return httpx.Response(404)
        if path.endswith("/groups"):
            page = int(request.url.params["page"])
            return success({"items": [{"id": page}], "page": page, "total": 2, "pages": 2, "page_size": 1})
        if path.endswith("/proxies/all"):
            await asyncio.Future()
        return success({"items": None, "total": 0, "page": 1, "pages": 0})

    monkeypatch.setattr("app.main.CONNECTION_TEST_TIMEOUT", 0.05)
    monkeypatch.setattr("app.main.Sub2APIClient", lambda **config: Sub2APIClient(
        **config, transport=httpx.MockTransport(remote),
    ))
    with TestClient(create_app(store, runner)) as client:
        response = client.post("/api/sub2api/test", json={"base_url": "https://temporary.example"})
        data = response.json()
        assert [item["id"] for item in data["groups"]] == [1, 2]
        assert data["resources"]["groups"]["count"] == 2
        assert "超时" in data["resources"]["proxies"]["error"]
        assert data["resources"]["openai_accounts"]["ok"]
        assert {request.url.host for request in requests} == {"temporary.example"}
        requests.clear()
        assert client.post("/api/sub2api/test", json={"resources": ["openai_accounts"]}).json()["ok"]
        assert [request.url.host for request in requests] == ["sub2api.example"]
        assert store.get_config() == CONFIG


@pytest.mark.parametrize("resource", ["groups", "proxies"])
def test_resource_all_accepts_empty_go_slice(resource):
    def handler(request):
        assert request.url.path == f"/api/v1/admin/{resource}/all"
        return success({"items": None, "total": 0})

    async def test():
        async with Sub2APIClient(BASE, "api_key", "test", transport=httpx.MockTransport(handler)) as client:
            assert await getattr(client, f"list_{resource}")() == []

    asyncio.run(test())


def test_batch_import_preview_errors_duplicates_and_raw_password(tmp_path):
    store, _, runner = configured_runner(tmp_path)
    text = "说明\n# note\n\nuser@example.com----  exact  ----\n" \
           "new@example.com----pass--------9----10\nuser@example.com----"
    with TestClient(create_app(store, runner)) as client:
        payload = {"text": text}
        result = client.post("/api/accounts/batch/preview", json=payload).json()
        assert result["valid"] == [{"line": 4, "email": EMAIL}]
        assert [row["line"] for row in result["errors"]] == [5, 6]
        assert [row["line"] for row in result["skipped"]] == [1, 2, 3]
        assert result["duplicates"][0]["existing"]
        assert client.post("/api/accounts/batch", json=payload).status_code == 400
        assert client.post("/api/accounts/batch", json={**payload, "valid_only": True}).status_code == 200
        assert store.list_accounts()[-1].password == "  exact  "
        assert client.put("/api/config", json={"default_proxy_id": 0}).status_code == 422
        item = store.list_accounts()[-1]
        assert client.put(f"/api/accounts/{item.id}", json={"priority": -1}).status_code == 422
        assert client.put(f"/api/accounts/{item.id}", json={"browser_proxy": None, "group_ids": None}).status_code == 200


@pytest.mark.parametrize("spec", ["hotp/name?secret=", "totp/name?digits=8&secret=",
                                  "totp/name?period=60&secret=", "totp/name?algorithm=SHA256&secret="])
def test_totp_rejects_unsupported_parameters(spec):
    with pytest.raises(ValueError, match="仅支持"):
        normalize_totp_secret(f"otpauth://{spec}JBSWY3DPEHPK3PXP")


@pytest.mark.parametrize("strategy,added,overwritten,skipped", [
    ("skip", 0, 0, 1), ("overwrite", 0, 1, 0), ("keep_both", 1, 0, 0),
])
def test_versioned_backup_preview_and_restore(tmp_path, strategy, added, overwritten, skipped):
    store, entry, runner = configured_runner(tmp_path)
    with TestClient(create_app(store, runner)) as client:
        export = client.get("/api/storage/export")
        assert export.headers["Content-Disposition"].startswith("attachment")
        backup = export.json()
        backup["accounts"][0]["password"] = "restored"
        backup["config"]["base_url"] = "https://restored.example"
        payload = {"backup": backup, "strategy": strategy, "restore_config": True}
        assert client.post("/api/storage/import", json={**payload, "backup": {**backup, "version": 2}}).status_code == 400
        preview = client.post("/api/storage/import", json=payload).json()
        assert [preview["added"], preview["overwritten"], preview["skipped"]] == [added, overwritten, skipped]
        assert store.get_account(entry.id).password == "pw"
        assert store.get_config() == CONFIG
        assert client.post("/api/storage/import", json={**payload, "preview": False}).status_code == 200
        assert len(store.list_accounts()) == 1 + added
        assert store.get_config().base_url == "https://restored.example"
        if added or overwritten:
            assert store.list_accounts()[-1].password == "restored"


def test_export_backup_scopes_and_secret_options(tmp_path):
    store, entry, runner = configured_runner(tmp_path)
    with TestClient(create_app(store, runner)) as client:
        full = client.get("/api/storage/export")
        assert full.status_code == 200
        backup = full.json()
        exported_at = datetime.fromisoformat(backup.pop("exported_at"))
        assert exported_at.utcoffset() is not None and exported_at.microsecond == 0
        assert backup == {
            "version": 1, "scope": "all", "secrets_redacted": False,
            "config": CONFIG.model_dump(), "accounts": [entry.model_dump()],
        }
        assert re.fullmatch(r'attachment; filename="sub2api-helper-backup-\d{8}-\d{6}\.json"',
                            full.headers["Content-Disposition"])
        assert full.headers["Cache-Control"] == "no-store"

        for include_secrets in (False, True):
            response = client.get("/api/storage/export", params={"scope": "config", "include_secrets": include_secrets})
            assert response.status_code == 200
            backup = response.json()
            assert datetime.fromisoformat(backup.pop("exported_at")).utcoffset() is not None
            assert backup == {
                "version": 1, "scope": "config", "secrets_redacted": not include_secrets,
                "config": {**CONFIG.model_dump(), "api_key": CONFIG.api_key if include_secrets else ""},
            }
            assert re.fullmatch(r'attachment; filename="sub2api-helper-config-\d{8}-\d{6}\.json"',
                                response.headers["Content-Disposition"])
            assert response.headers["Cache-Control"] == "no-store"

        response = client.get("/api/storage/export", params={"scope": "all", "include_secrets": False})
        assert response.status_code == 400
        assert "完整备份包含账号登录凭据" in response.json()["detail"]
        assert client.get("/api/storage/export", params={"scope": "unknown"}).status_code == 422


@pytest.mark.parametrize("wrapped,keep_key", [(True, True), (False, False)])
def test_import_config_only_previews_and_restores_key_policy(tmp_path, wrapped, keep_key):
    store, entry, runner = configured_runner(tmp_path)
    saved = store.file_path.read_bytes()
    config = {**CONFIG.model_dump(), "api_key": "", "base_url": " https://restored.example/ "}
    backup = {"version": 1, "scope": "config", "secrets_redacted": True, "config": config} if wrapped else config
    payload = {"backup": backup, "restore_config": True}
    if not keep_key:
        payload["keep_existing_api_key_if_empty"] = False
    changes = [{"field": "base_url", "label": "Sub2API 地址", "before": BASE, "after": "https://restored.example"}]
    if not keep_key:
        changes.append({
            "field": "api_key", "label": "管理员密钥 / Token", "before": "已设置",
            "after": "未设置（将清空）", "redacted": True,
        })

    with TestClient(create_app(store, runner)) as client:
        preview = client.post("/api/storage/import", json=payload)
        assert preview.status_code == 200
        assert CONFIG.api_key not in preview.text
        report = preview.json()
        assert report == {
            "preview": True, "added": 0, "overwritten": 0, "skipped": 0, "duplicates": [], "blocked": [],
            "scope": "config", "has_config": True, "has_accounts": False, "incoming_account_count": 0,
            "will_restore_config": True, "will_import_accounts": False,
            "config_summary": {
                "will_restore": True, "changed": True, "connection_changed": True,
                "incoming_base_url": "https://restored.example", "incoming_has_api_key": False,
                "secrets_redacted": wrapped, "api_key_action": "kept_existing" if keep_key else "cleared",
                "changes": changes,
            },
        }
        assert store.file_path.read_bytes() == saved
        assert store.get_config() == CONFIG and store.list_accounts() == [entry]

        restored = client.post("/api/storage/import", json={**payload, "preview": False})
        assert restored.status_code == 200
        assert CONFIG.api_key not in restored.text
        assert restored.json() == {**report, "preview": False}
    reloaded = StateStore(store.file_path)
    assert reloaded.get_config().base_url == "https://restored.example"
    assert reloaded.get_config().api_key == (CONFIG.api_key if keep_key else "")
    assert reloaded.list_accounts() == [entry]


@pytest.mark.parametrize("previous,action,after", [
    ("existing-admin-secret", "updated", "已设置（将更新）"), ("", "set", "已设置"),
])
@pytest.mark.parametrize("preview", [True, False])
def test_import_config_summary_redacts_new_and_existing_key(tmp_path, previous, action, after, preview):
    store = StateStore(tmp_path / "state.json")
    store.update_config(Sub2APIConfig(api_key=previous))
    new_key = "incoming-admin-secret"
    with TestClient(create_app(store)) as client:
        response = client.post("/api/storage/import", json={
            "backup": {"api_key": new_key}, "restore_config": True, "preview": preview,
        })
    assert response.status_code == 200
    assert new_key not in response.text
    if previous:
        assert previous not in response.text
    summary = response.json()["config_summary"]
    assert summary["api_key_action"] == action
    assert summary["incoming_has_api_key"] and summary["connection_changed"] and summary["changed"]
    assert summary["changes"] == [{
        "field": "api_key", "label": "管理员密钥 / Token", "before": "已设置" if previous else "未设置",
        "after": after, "redacted": True,
    }]
    assert store.get_config().api_key == (previous if preview else new_key)


def test_restore_config_without_importing_accounts(tmp_path):
    store, entry, runner = configured_runner(tmp_path)
    backup = {
        "version": 1, "scope": "all",
        "config": {
            **CONFIG.model_dump(), "auto_fill_credentials": not CONFIG.auto_fill_credentials,
            "default_priority": CONFIG.default_priority + 1, "default_concurrency": CONFIG.default_concurrency + 1,
        },
        "accounts": [{**entry.model_dump(), "password": "replacement"}, {"target_account_id": 0}],
    }
    with TestClient(create_app(store, runner)) as client:
        response = client.post("/api/storage/import", json={
            "backup": backup, "restore_config": True, "import_accounts": False, "preview": False,
            "strategy": "overwrite",
        })
    assert response.status_code == 200
    report = response.json()
    assert report["scope"] == "all" and report["has_accounts"] and report["incoming_account_count"] == 2
    assert report["will_restore_config"] and not report["will_import_accounts"]
    assert report["added"] == report["overwritten"] == report["skipped"] == 0
    summary = report["config_summary"]
    assert summary["changed"] and not summary["connection_changed"] and summary["api_key_action"] == "unchanged"
    assert [change["field"] for change in summary["changes"]] == [
        "default_concurrency", "default_priority", "auto_fill_credentials",
    ]
    assert store.get_config().model_dump() == backup["config"]
    assert store.list_accounts() == [entry]


@pytest.mark.parametrize("protection", ["pending_save", "reconcile_required"])
def test_import_overwrite_protects_unresolved_accounts(tmp_path, protection):
    store, entry, runner = configured_runner(tmp_path)
    result = RunResult(status="reconcile_required", message="write requires verification")
    if protection == "pending_save":
        runner._pending_saves[entry.id] = result, "save failed"
    else:
        store.record_run_result(entry.id, status=result.status, message=result.message, result=result)
    before = store.list_accounts()
    with TestClient(create_app(store, runner)) as client:
        response = client.post("/api/storage/import", json={
            "backup": {"config": {}, "accounts": [{**entry.model_dump(), "password": "replacement"}]},
            "strategy": "overwrite", "preview": False,
        })
    assert response.status_code == 200
    report = response.json()
    assert report["blocked"] == report["duplicates"] == [entry.email]
    assert report["skipped"] == 1 and report["overwritten"] == 0
    assert store.list_accounts() == before


def test_import_legacy_state_and_empty_account_list(tmp_path):
    store = StateStore(tmp_path / "state.json")
    entry = {"id": "legacy", "email": " legacy@example.com ", "password": " raw password "}
    backup = {"config": {"default_proxy_id": 0, "auth_mode": "bearer"}, "accounts": [entry]}
    with TestClient(create_app(store)) as client:
        response = client.post("/api/storage/import", json={"backup": {**backup, "accounts": []}})
        assert response.status_code == 200
        report = response.json()
        assert report["scope"] == "all" and report["has_accounts"] and report["will_import_accounts"]
        assert report["incoming_account_count"] == 0 and not report["will_restore_config"]
        assert not report["config_summary"]["will_restore"] and report["config_summary"]["connection_changed"]

        response = client.post("/api/storage/import", json={"backup": backup, "restore_config": True, "preview": False})
        assert response.status_code == 200 and response.json()["added"] == 1
    assert store.get_config().default_proxy_id is None and store.get_config().auth_mode == "bearer"
    imported = store.get_account("legacy")
    assert imported.email == entry["email"].strip() and imported.password == entry["password"]


@pytest.mark.parametrize("backup,detail", [
    ({}, "备份文件格式无效"),
    ({"base_url": BASE, "unknown": 1}, "备份文件格式无效"),
    ({"accounts": []}, "备份文件格式无效"),
    ({"config": []}, "备份文件格式无效"),
    ({"config": {}, "accounts": {}}, "备份文件格式无效"),
    ({"scope": "config", "config": {}, "accounts": []}, "纯配置备份不应包含账号列表"),
    ({"scope": "all", "config": {}}, "完整备份缺少账号列表"),
    ({"scope": "all", "config": {}, "accounts": None}, "完整备份缺少账号列表"),
    ({"scope": "unknown", "config": {}}, "不支持此备份范围"),
    ({"version": 2, "config": {}}, "不支持此备份版本"),
    ({"version": True, "config": {}}, "不支持此备份版本"),
])
def test_import_rejects_invalid_backup_format(tmp_path, backup, detail):
    with TestClient(create_app(StateStore(tmp_path / "state.json"))) as client:
        response = client.post("/api/storage/import", json={"backup": backup, "restore_config": True})
    assert response.status_code == 400
    assert detail in response.json()["detail"]


@pytest.mark.parametrize("backup,options", [
    ({"config": {}, "accounts": []}, {"import_accounts": False}),
    ({"config": {}, "accounts": None}, {}),
])
def test_import_requires_selecting_available_content(tmp_path, backup, options):
    with TestClient(create_app(StateStore(tmp_path / "state.json"))) as client:
        response = client.post("/api/storage/import", json={"backup": backup, **options})
    assert response.status_code == 400
    assert "请至少选择一项要导入的内容" in response.json()["detail"]


@pytest.mark.parametrize("group_id", [0, -1, True])
def test_config_and_import_reject_invalid_default_group_ids(tmp_path, group_id):
    with TestClient(create_app(StateStore(tmp_path / "state.json"))) as client:
        config = {"default_group_ids": [group_id]}
        assert client.put("/api/config", json=config).status_code == 422
        response = client.post("/api/storage/import", json={"backup": config, "restore_config": True})
        assert response.status_code == 400


def test_config_and_import_deduplicate_default_groups_in_order(tmp_path):
    store = StateStore(tmp_path / "state.json")
    config = {"default_group_ids": [2, 1, 2]}
    with TestClient(create_app(store)) as client:
        imported = client.post("/api/storage/import", json={"backup": config, "restore_config": True, "preview": False})
        assert imported.status_code == 200
        assert imported.json()["config_summary"]["changes"] == [
            {"field": "default_group_ids", "label": "默认分组 ID", "before": [], "after": [2, 1]},
        ]
        assert store.get_config().default_group_ids == [2, 1]
        updated = client.put("/api/config", json=config)
        assert updated.status_code == 200 and updated.json()["config"]["default_group_ids"] == [2, 1]


@pytest.mark.parametrize("field", ["default_proxy_id", "default_concurrency", "default_priority"])
def test_import_rejects_boolean_config_numbers(tmp_path, field):
    with TestClient(create_app(StateStore(tmp_path / "state.json"))) as client:
        response = client.post("/api/storage/import", json={"backup": {field: False}, "restore_config": True})
    assert response.status_code == 400


@pytest.mark.parametrize("fields", [
    {"target_account_id": 0}, {"sub2api_proxy_id": -1}, {"group_ids": [0]},
    {"concurrency": 1001}, {"priority": -1}, {"concurrency": True}, {"group_ids": [True]},
    {"sub2api_proxy_id": "1"}, {"group_ids": None}, {"priority": 10001},
])
def test_import_rejects_invalid_account_numbers(tmp_path, fields):
    store, entry, runner = configured_runner(tmp_path)
    invalid = {**entry.model_dump(), "email": "incoming@example.com", **fields}
    with TestClient(create_app(store, runner)) as client:
        response = client.post("/api/storage/import", json={
            "backup": {"config": {}, "accounts": [invalid]}, "preview": False,
        })
    assert response.status_code == 400
    assert response.json()["detail"] == "备份包含无效的配置、账号字段或 2FA 密钥。"
    assert store.list_accounts() == [entry]


def test_legacy_storage_reads_account_fields_that_import_rejects(tmp_path):
    path = tmp_path / "state.json"
    path.write_text(json.dumps({
        "config": {}, "accounts": [{"id": "old", "email": EMAIL, "password": "pw", "target_account_id": 0}],
    }), encoding="utf-8")
    store = StateStore(path)
    assert not store.get_storage_status()["load_error"]
    assert store.get_account("old").target_account_id == 0


def test_import_conflicts_when_job_is_running(tmp_path):
    store, _, runner = configured_runner(tmp_path)
    runner._state.running = True
    with TestClient(create_app(store, runner)) as client:
        response = client.post("/api/storage/import", json={"backup": {"config": {}, "accounts": []}})
    assert response.status_code == 409
    assert "请等待当前登录批次结束" in response.json()["detail"]


def test_backup_endpoints_conflict_when_storage_is_corrupt(tmp_path):
    path = tmp_path / "state.json"
    path.write_text("invalid JSON", encoding="utf-8")
    store = StateStore(path)
    assert store.get_storage_status()["load_error"]
    with TestClient(create_app(store)) as client:
        assert client.get("/api/storage/export").status_code == 409
        assert client.post("/api/storage/import", json={"backup": {"config": {}, "accounts": []}}).status_code == 409
    assert path.read_text(encoding="utf-8") == "invalid JSON"


def test_wait_extension_and_incremental_events(tmp_path):
    store, entry, runner = configured_runner(tmp_path)

    async def test():
        from time import monotonic
        runner._state.running = True
        runner._state.step = "waiting_user"
        runner._state.login_stage = "email_otp"
        runner._deadline = monotonic() + 10
        future = asyncio.get_running_loop().create_future()
        runner._callback = CallbackSession("run", entry.id, "state", CALLBACK, future)
        runner._log("等待邮件验证码")
        async with local_client(store, runner) as client:
            previous = (await client.get("/api/jobs/status")).json()["job"]
            assert previous["wait_remaining_seconds"] <= 10
            response = await client.post("/api/jobs/extend-wait")
            assert response.status_code == 200
            after = (await client.get("/api/jobs/status", params={"after_log_id": previous["log_cursor"]})).json()["job"]
            assert after["wait_remaining_seconds"] > 180
            assert len(after["events"]) == 1
            assert after["events"][0]["id"] == previous["log_cursor"] + 1
        future.cancel()

    asyncio.run(test())


def test_proxy_validation_precedes_authorization_and_chrome_fallback(tmp_path, monkeypatch):
    store, entry, runner = configured_runner(tmp_path)
    store.update_config(Sub2APIConfig(base_url=BASE, api_key="test", local_browser_proxy="invalid"))
    install_remote(monkeypatch, runner, lambda _: pytest.fail("proxy should be validated first"))
    asyncio.run(run_and_wait(runner, entry))
    assert "浏览器代理格式" in store.get_account(entry.id).last_message

    async def launch(**kwargs):
        raise OSError("unavailable")

    with pytest.raises(RuntimeError, match="uv run playwright install chromium"):
        asyncio.run(runner._launch_visible_browser(SimpleNamespace(chromium=SimpleNamespace(launch=launch))))
    assert any("正在尝试 Chromium" in line for line in runner.get_status()["logs"])


def test_totp_stage_reports_manual_continue_and_never_logs_code(tmp_path, monkeypatch):
    _, entry, runner = configured_runner(tmp_path)
    entry.totp_secret = "JBSWY3DPEHPK3PXP"
    code = "987654"
    filled = []

    async def test():
        advanced = asyncio.Event()
        future = asyncio.get_running_loop().create_future()

        async def inner_text(*args, **kwargs):
            return "Authenticator"

        async def input_value(**kwargs):
            return ""

        async def fill(value, **kwargs):
            filled.append(value)

        async def visible(_page, selector):
            if "one-time-code" in selector:
                return SimpleNamespace(input_value=input_value, fill=fill)
            if "button" in selector:
                advanced.set()
            return None

        monkeypatch.setattr(runner, "_first_visible", visible)
        monkeypatch.setattr(OAuthJobManager, "_first_visible", staticmethod(visible))
        monkeypatch.setattr("app.oauth_runner.generate_totp", lambda secret: {"code": code, "remaining": 20})
        page = SimpleNamespace(frames=[], is_closed=lambda: False, inner_text=inner_text)
        waiting = asyncio.create_task(runner._wait_and_assist_login(
            page=page, entry=entry, auto_fill=True, callback_future=future, poll_interval=0.01,
        ))
        await asyncio.wait_for(advanced.wait(), 1)
        for _ in range(50):
            if runner.get_status()["login_stage"] == "totp":
                break
            await asyncio.sleep(0.01)
        assert runner.get_status()["login_stage"] == "totp"
        assert "手动继续" in runner.get_status()["waiting_reason"]
        assert all(code not in line and "已提交" not in line for line in runner.get_status()["logs"])
        future.set_result(("auth-code", "state"))
        assert await waiting == ("auth-code", "state")
        assert filled == [code]

    asyncio.run(test())


def test_authorize_text_does_not_preempt_visible_login_field(tmp_path, monkeypatch):
    _, entry, runner = configured_runner(tmp_path)
    filled = []

    async def test():
        future = asyncio.get_running_loop().create_future()

        async def inner_text(*args, **kwargs):
            return "Log in to authorize"

        async def input_value(**kwargs):
            return ""

        async def fill(value, **kwargs):
            filled.append(value)

        async def visible(_page, selector):
            if 'type="email"' in selector:
                return SimpleNamespace(input_value=input_value, fill=fill)
            return None

        async def submit(_page, **_kwargs):
            future.set_result(("auth-code", "state"))
            return True

        monkeypatch.setattr(runner, "_first_visible", visible)
        monkeypatch.setattr(runner, "_click_submit", submit)
        page = SimpleNamespace(frames=[], is_closed=lambda: False, inner_text=inner_text)
        result = await asyncio.wait_for(
            runner._wait_and_assist_login(page=page, entry=entry, auto_fill=True, callback_future=future),
            timeout=1,
        )
        assert result == ("auth-code", "state")
        assert filled == [entry.email]
        assert runner.get_status()["login_stage"] == "email"

    asyncio.run(test())
