"""Regression tests for OAuth outcomes and local-state recovery."""

from __future__ import annotations

import asyncio
import errno
import json
import threading
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.models import AccountCreateRequest, RunResult, Sub2APIConfig
from app.oauth_runner import CallbackSession, LoginSkipped, OAuthJobManager
from app.storage import StateStore, StorageError
from app.sub2api_client import OAUTH_OPERATION_KEY, Sub2APIClient, Sub2APIError

EMAIL = "user@example.com"
BASE = "https://sub2api.example"
CALLBACK = "http://localhost:1455/auth/callback"
CONFIG = Sub2APIConfig(base_url=BASE, api_key="test")


def configured_runner(tmp_path: Path, *, mode: str = "create"):
    store = StateStore(tmp_path / "state.json")
    store.update_config(CONFIG)
    entry = store.add_account(
        AccountCreateRequest(email=EMAIL, password="pw", mode=mode, target_account_id=73 if mode == "reauth" else None)
    )
    return store, entry, OAuthJobManager(store)


def success(data):
    return httpx.Response(200, json={"code": 0, "data": data})


def remote_account(account_id=73, *, email=EMAIL, name="Custom", operation_id="", schedulable=False, **fields):
    return {
        "id": account_id,
        "platform": "openai",
        "type": "oauth",
        "name": name,
        "extra": {"email": email, OAUTH_OPERATION_KEY: operation_id},
        "schedulable": schedulable,
        **fields,
    }


def install_remote(monkeypatch, runner, handler):
    monkeypatch.setattr(
        runner, "_client", lambda config: Sub2APIClient(
            config.base_url, config.auth_mode, config.api_key,
            transport=httpx.MockTransport(handler), max_retries=1,
        )
    )

    async def login(*args):
        return "test-code", "state"

    monkeypatch.setattr(runner, "_login_in_browser", login)


def auth_url():
    return success({"auth_url": "https://auth.example/authorize?state=state", "session_id": "session"})


def local_client(store, runner):
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(store, runner)), base_url="http://localhost"
    )


async def run_and_wait(runner, *entries):
    await runner.start([entry.id for entry in entries])
    await asyncio.wait_for(runner._task, 2)


def test_failed_replace_does_not_publish_candidate_state(tmp_path, monkeypatch):
    store, entry, _ = configured_runner(tmp_path)
    before = store.file_path.read_bytes()
    atomic_write = store._atomic_write

    def fail_primary(path, content):
        if path == store.file_path:
            raise OSError(errno.ENOSPC, "disk full")
        atomic_write(path, content)

    monkeypatch.setattr(store, "_atomic_write", fail_primary)
    with pytest.raises(StorageError, match="disk full"):
        store.update_config(Sub2APIConfig(base_url="https://changed.example"))
    with pytest.raises(StorageError, match="disk full"):
        store.delete_account(entry.id)
    with pytest.raises(StorageError, match="disk full"):
        store.add_accounts_batch([AccountCreateRequest(email="another@example.com", password="pw")])
    assert store.get_config() == CONFIG
    assert store.list_accounts() == [entry]
    assert store.file_path.read_bytes() == before
    assert StateStore(store.file_path).list_accounts() == [entry]


@pytest.mark.parametrize("bad", [b"not JSON", b'{"config":{"auth_mode":"invalid"},"accounts":[]}', b"\xff"])
def test_corrupt_state_is_preserved_and_backup_can_be_restored(tmp_path, bad):
    path = tmp_path / "state.json"
    store = StateStore(path)
    store.update_config(CONFIG)
    assert store.backup_path.is_file()
    path.write_bytes(bad)
    restarted = StateStore(path)
    with TestClient(create_app(restarted)) as client:
        state = client.get("/api/state").json()
        assert state["storage"]["load_error"]
        assert state["storage"]["backup_available"]
        assert client.put("/api/config", json={}).status_code == 409
        assert client.post("/api/jobs/start", json={"entry_ids": ["entry"]}).status_code == 409
        assert path.read_bytes() == bad
        response = client.post("/api/storage/recover", json={"action": "restore_backup"})
        assert response.status_code == 200
        assert (tmp_path / response.json()["archived_file"]).read_bytes() == bad
        assert not client.get("/api/state").json()["storage"]["load_error"]
    assert restarted.get_config() == CONFIG


def test_unreadable_state_can_be_archived_and_reset(tmp_path, monkeypatch):
    path = tmp_path / "state.json"
    path.write_text('{"config":{},"accounts":[]}')
    read_text = Path.read_text

    def unreadable(self, *args, **kwargs):
        if self == path:
            raise PermissionError(errno.EACCES, "permission denied")
        return read_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", unreadable)
    store = StateStore(path)
    assert "PermissionError" in store.get_storage_status()["load_error"]
    archive = store.recover("reset")["archived_file"]
    assert (tmp_path / archive).read_text() == '{"config":{},"accounts":[]}'
    assert not store.get_storage_status()["load_error"]


def test_storage_worker_keeps_job_status_responsive(tmp_path, monkeypatch):
    store, _, runner = configured_runner(tmp_path)
    entered = threading.Event()
    release = threading.Event()
    save = store._atomic_write

    def slow_write(path, content):
        entered.set()
        assert release.wait(3)
        save(path, content)

    monkeypatch.setattr(store, "_atomic_write", slow_write)

    async def test():
        async with local_client(store, runner) as client:
            update = asyncio.create_task(client.put("/api/config", json={"base_url": BASE}))
            try:
                assert await asyncio.to_thread(entered.wait, 1)
                assert (await asyncio.wait_for(client.get("/api/jobs/status"), 0.5)).status_code == 200
            finally:
                release.set()
            assert (await update).status_code == 200

    asyncio.run(test())


def test_email_matching_scans_server_pages_and_reports_ambiguity():
    pages_seen = []
    duplicate = False

    def handle(request):
        page = int(request.url.params["page"])
        pages_seen.append(page)
        rows = [
            remote_account(11, name=EMAIL, email=EMAIL if duplicate else "other@example.com"),
            remote_account(73),
        ]
        return success({"items": [rows[page - 1]], "page": page, "page_size": 1, "total": 2, "pages": 2})

    async def test():
        nonlocal duplicate
        async with Sub2APIClient(BASE, "api_key", "test", transport=httpx.MockTransport(handle)) as client:
            assert (await client.find_openai_account_by_email(EMAIL.upper()))["id"] == 73
            assert pages_seen == [1, 2]
            duplicate = True
            with pytest.raises(Sub2APIError, match=r"#11 .*#73 Custom") as exc:
                await client.find_openai_account_by_email(EMAIL)
            assert exc.value.status_code == 409

    asyncio.run(test())


@pytest.mark.parametrize("fault", ["repeated_page", "missing_items", "request_failed"])
def test_incomplete_scan_is_never_reported_as_no_match(fault):
    def handle(request):
        if request.url.params["page"] == "1":
            return success({"items": [remote_account(12)], "page": 1, "pages": 2})
        if fault == "request_failed":
            return httpx.Response(502)
        if fault == "missing_items":
            return success({"items": [], "page": 2, "pages": 2, "total": 2})
        return success({"items": [remote_account(12)], "page": 2, "pages": 2})

    async def test():
        async with Sub2APIClient(BASE, "api_key", "test", transport=httpx.MockTransport(handle)) as client:
            with pytest.raises(Sub2APIError, match="扫描未完成.*第 2 页"):
                await client.find_openai_account_by_email(EMAIL)

    asyncio.run(test())


@pytest.mark.parametrize("mismatch", ["target_email", "target_platform", "target_id", "oauth_email", "oauth_identity", "oauth_workspace", "missing_email"])
def test_identity_mismatch_stops_before_account_write(tmp_path, monkeypatch, mismatch):
    store, entry, runner = configured_runner(tmp_path, mode="reauth")
    calls = []

    def handle(request):
        path = request.url.path
        calls.append(path)
        if path.endswith("/accounts/73"):
            target = remote_account(
                email="someone@example.com" if mismatch == "target_email" else EMAIL,
                credentials={"chatgpt_user_id": "expected", "chatgpt_account_id": "workspace-a"},
            )
            if mismatch == "target_platform":
                target["platform"] = "other"
            if mismatch == "target_id":
                target["id"] = 74
            return success(target)
        if path.endswith("/generate-auth-url"):
            return auth_url()
        if path.endswith("/exchange-code"):
            return success({
                "access_token": "access",
                "email": None if mismatch == "missing_email" else "someone@example.com" if mismatch == "oauth_email" else EMAIL,
                "chatgpt_user_id": "different" if mismatch == "oauth_identity" else "expected",
                "chatgpt_account_id": "workspace-b" if mismatch == "oauth_workspace" else "workspace-a",
            })
        pytest.fail(f"Unexpected remote write {path}")

    install_remote(monkeypatch, runner, handle)
    asyncio.run(run_and_wait(runner, entry))
    saved = store.get_account(entry.id)
    assert saved.last_status == "error"
    assert "不符" in saved.last_message
    if mismatch.startswith("target"):
        assert len(calls) == 1


def test_manual_callback_rejects_stale_or_wrong_origin_and_duplicate(tmp_path):
    store, entry, runner = configured_runner(tmp_path)

    async def test():
        future = asyncio.get_running_loop().create_future()
        runner._state.running = True
        runner._state.step = "launching"
        session = CallbackSession("run", entry.id, "expected", CALLBACK, future)
        runner._callback = session
        async with local_client(store, runner) as client:
            async def submit(url, run="run", item=entry.id):
                return await client.post("/api/jobs/manual-callback", json={
                    "callback_url": url, "run_id": run, "item_id": item,
                })

            valid = f"{CALLBACK}?state=expected&code=new-code"
            assert (await submit(valid)).status_code == 409
            runner._state.step = "waiting_user"
            assert (await submit(valid, run="old")).status_code == 409
            assert (await submit(valid, item="other")).status_code == 409
            assert (await submit(valid.replace("localhost", "other.example"))).status_code == 400
            assert (await submit(valid.replace("state=expected", "state=old"))).status_code == 400
            assert not future.done()
            response = await submit(valid)
            assert response.status_code == 200 and response.json()["authorized"]
            assert await future == ("new-code", "expected")
            assert (await submit(valid)).status_code == 409
            runner._state.step = "exchanging"
            assert (await submit(valid)).status_code == 409

    asyncio.run(test())


def test_matched_denial_has_distinct_callback_response(tmp_path):
    store, entry, runner = configured_runner(tmp_path)

    async def test():
        future = asyncio.get_running_loop().create_future()
        runner._state.running = True
        runner._state.step = "waiting_user"
        runner._callback = CallbackSession("run", entry.id, "expected", CALLBACK, future)
        async with local_client(store, runner) as client:
            resp = await client.post("/api/jobs/manual-callback", json={
                "callback_url": f"{CALLBACK}?state=expected&error=access_denied",
            })
        assert resp.status_code == 200 and resp.json()["authorized"] is False
        with pytest.raises(ValueError, match="access_denied"):
            await future

    asyncio.run(test())


@pytest.mark.parametrize("skip_requested", [False, True])
def test_automatic_callback_uses_same_validation_and_current_session(tmp_path, monkeypatch, skip_requested):
    store, entry, runner = configured_runner(tmp_path)
    replies = []

    class FakeContext:
        async def route(self, matcher, handler):
            assert not matcher("https://wrong.example/auth/callback?state=expected&code=fake")
            self.matcher = matcher
            self.handler = handler

        async def new_page(self):
            return self

        async def goto(self, *args, **kwargs):
            for state in ("previous", "expected"):
                if state == "expected":
                    runner._skip_requested = skip_requested
                url = f"{CALLBACK}?state={state}&code=test-code"
                assert self.matcher(url)

                async def fulfill(status, **kwargs):
                    replies.append(status)

                await self.handler(SimpleNamespace(request=SimpleNamespace(url=url), fulfill=fulfill))

        async def close(self):
            pass

    class Driver:
        async def __aenter__(self):
            return object()

        async def __aexit__(self, *args):
            pass

    async def launch(*args):
        async def new_context(**kwargs):
            return FakeContext()

        async def close():
            pass

        return SimpleNamespace(new_context=new_context, close=close)

    monkeypatch.setattr("app.oauth_runner.async_playwright", Driver)
    monkeypatch.setattr(runner, "_launch_visible_browser", launch)
    auth = {"auth_url": "https://auth.example", "state": "expected"}
    if skip_requested:
        with pytest.raises(LoginSkipped):
            asyncio.run(runner._login_in_browser(entry, CONFIG, auth))
    else:
        assert asyncio.run(runner._login_in_browser(entry, CONFIG, auth)) == ("test-code", "expected")
    assert replies == [400, 409 if skip_requested else 200]
    assert not runner.get_status()["accepts_callback"]


@pytest.mark.parametrize("phase", ["authorize", "launch", "navigate"])
def test_cancel_interrupts_prewrite_wait(tmp_path, monkeypatch, phase):
    store, entry, runner = configured_runner(tmp_path)

    async def test():
        entered = asyncio.Event()
        cleaned = asyncio.Event()

        async def block(*args, **kwargs):
            entered.set()
            try:
                await asyncio.Future()
            finally:
                cleaned.set()

        async def remote(request):
            if phase == "authorize":
                return await block()
            return auth_url()

        install_remote(monkeypatch, runner, remote)
        if phase in ("launch", "navigate"):
            monkeypatch.setattr(runner, "_login_in_browser", OAuthJobManager._login_in_browser.__get__(runner))

            class Driver:
                async def __aenter__(self):
                    return object()

                async def __aexit__(self, *args):
                    pass

            async def close():
                pass

            async def route(*args):
                pass

            async def page():
                return SimpleNamespace(goto=block)

            async def context(**kwargs):
                return SimpleNamespace(route=route, new_page=page, close=close)

            async def launch(_):
                return SimpleNamespace(new_context=context, close=close)

            monkeypatch.setattr("app.oauth_runner.async_playwright", Driver)
            monkeypatch.setattr(runner, "_launch_visible_browser", block if phase == "launch" else launch)
        await runner.start([entry.id])
        await asyncio.wait_for(entered.wait(), 1)
        async with local_client(store, runner) as client:
            response = await client.post("/api/jobs/cancel")
        assert response.json()["job"]["step"] == "cancelling"
        await asyncio.wait_for(runner._task, 1)
        assert cleaned.is_set()
        assert runner.get_status()["step"] == "cancelled"
        assert store.get_account(entry.id).last_status == "cancelled"

    asyncio.run(test())


@pytest.mark.parametrize("lost_response", [False, True])
def test_cancel_waits_for_create_receipt_or_reconciliation(tmp_path, monkeypatch, lost_response):
    store, entry, runner = configured_runner(tmp_path)
    second = store.add_account(AccountCreateRequest(email="second@example.com", password="pw"))

    async def test():
        request_started = asyncio.Event()
        release = asyncio.Event()
        operation_id = None
        writes = 0

        async def handle(request):
            nonlocal operation_id, writes
            path = request.url.path
            if path.endswith("/generate-auth-url"):
                return auth_url()
            if path.endswith("/exchange-code"):
                return success({"email": EMAIL, "access_token": "valid-access"})
            if path.endswith("/accounts") and request.method == "POST":
                writes += 1
                operation_id = json.loads(request.content)["extra"][OAUTH_OPERATION_KEY]
                request_started.set()
                await release.wait()
                if lost_response:
                    raise httpx.ReadTimeout("reply missing", request=request)
                return success({"id": 88})
            if path.endswith("/accounts") and request.method == "GET":
                return success({"items": [remote_account(88, operation_id=operation_id)], "total": 1})
            if path.endswith("/accounts/88"):
                return success(remote_account(88, operation_id=operation_id))
            return httpx.Response(404)

        install_remote(monkeypatch, runner, handle)
        await runner.start([entry.id, second.id])
        await asyncio.wait_for(request_started.wait(), 1)
        assert store.get_account(entry.id).run_result.stage == "write"
        async with local_client(store, runner) as client:
            assert (await client.post("/api/jobs/cancel")).json()["job"]["step"] == "cancelling"
            assert not runner._task.done()
            release.set()
            await asyncio.wait_for(runner._task, 1)
            assert store.get_account(second.id).last_status == ""
            assert writes == 1
            if lost_response:
                assert runner.get_status()["step"] == "reconcile_required"
                assert StateStore(store.file_path).get_account(entry.id).last_status == "reconcile_required"
                response = await client.post(f"/api/accounts/{entry.id}/result/reconcile")
                assert response.status_code == 200, response.text
            else:
                assert runner.get_status()["step"] == "partial"
            assert store.get_account(entry.id).last_status == "success"
            assert store.get_account(entry.id).last_sub2api_account_id == 88

    asyncio.run(test())


def test_ambiguous_exchange_can_be_reconciled_without_account_write(tmp_path, monkeypatch):
    store, entry, runner = configured_runner(tmp_path)

    def handle(request):
        if request.url.path.endswith("/generate-auth-url"):
            return auth_url()
        if request.url.path.endswith("/exchange-code"):
            raise httpx.ReadTimeout("reply missing", request=request)
        if request.method == "GET" and request.url.path.endswith("/accounts"):
            return success({"items": [remote_account()], "total": 1})
        if request.method == "GET" and request.url.path.endswith("/accounts/73"):
            return success(remote_account())
        pytest.fail("The create request must not be dispatched")

    install_remote(monkeypatch, runner, handle)

    async def test():
        await run_and_wait(runner, entry)
        assert store.get_account(entry.id).run_result.stage == "exchange"
        result = await runner.reconcile_result(entry.id)
        assert result.status == "error"
        assert "尚未提交" in result.message
        assert store.get_account(entry.id).last_sub2api_account_id is None

    asyncio.run(test())


def test_same_email_without_operation_marker_stays_pending(tmp_path, monkeypatch):
    store, entry, runner = configured_runner(tmp_path, mode="reauth")
    result = RunResult(
        status="reconcile_required", message="待核对", stage="write", operation_id="different",
        base_url=BASE, account_id=73, email=EMAIL,
    )
    store.record_run_result(entry.id, status=result.status, message=result.message, result=result)
    install_remote(monkeypatch, runner, lambda _: success(remote_account()))

    async def test():
        async with local_client(store, runner) as client:
            response = await client.post(f"/api/accounts/{entry.id}/result/reconcile")
            assert response.status_code == 409
            assert (await client.post("/api/jobs/start", json={"entry_ids": [entry.id]})).status_code == 409
        assert store.get_account(entry.id).last_status == "reconcile_required"

    asyncio.run(test())


def test_update_lost_reply_is_confirmed_by_target_id_after_restart(tmp_path, monkeypatch):
    store, entry, runner = configured_runner(tmp_path, mode="reauth")
    operation_id = ""
    writes = 0

    def handle(request):
        nonlocal operation_id, writes
        path = request.url.path
        if path.endswith("/accounts/73"):
            return success(remote_account(operation_id=operation_id))
        if path.endswith("/generate-auth-url"):
            return auth_url()
        if path.endswith("/exchange-code"):
            return success({"email": EMAIL, "access_token": "valid-access"})
        if path.endswith("/apply-oauth-credentials"):
            writes += 1
            operation_id = json.loads(request.content)["extra"][OAUTH_OPERATION_KEY]
            raise httpx.ReadTimeout("reply missing", request=request)
        pytest.fail("An unconfirmed update must not start scheduling")

    install_remote(monkeypatch, runner, handle)
    asyncio.run(run_and_wait(runner, entry))
    restarted = StateStore(store.file_path)
    pending = restarted.get_account(entry.id).run_result
    assert (pending.status, pending.account_id) == ("reconcile_required", 73)
    new_runner = OAuthJobManager(restarted)
    install_remote(monkeypatch, new_runner, handle)
    result = asyncio.run(new_runner.reconcile_result(entry.id))
    assert (result.status, result.stage, result.scheduling) == ("success", "written", "pending")
    assert restarted.get_account(entry.id).last_sub2api_account_id == 73
    assert writes == 1


def test_account_write_is_not_replayed_after_connect_failure():
    requests = 0

    def handle(request):
        nonlocal requests
        requests += 1
        raise httpx.ConnectTimeout("unreachable", request=request)

    async def test():
        async with Sub2APIClient(BASE, "api_key", "test", transport=httpx.MockTransport(handle)) as client:
            with pytest.raises(Sub2APIError, match="ConnectTimeout"):
                await client.apply_oauth_credentials(73, {"access_token": "valid"}, operation_id="op")
        assert requests == 1

    asyncio.run(test())


def test_successful_remote_write_survives_local_failure_then_can_be_saved(tmp_path, monkeypatch):
    store, entry, runner = configured_runner(tmp_path)
    second = store.add_account(AccountCreateRequest(email=EMAIL, password="pw", mode="create"))
    save = store._atomic_write
    writes = 0
    local_failure = True

    def fail_first_final_save(path, content):
        account = json.loads(content)["accounts"][0]
        if local_failure and path == store.file_path and account["last_status"] == "success" and writes == 1:
            raise OSError(errno.ENOSPC, "disk full")
        save(path, content)

    def handle(request):
        nonlocal writes
        if request.url.path.endswith("/generate-auth-url"):
            return auth_url()
        if request.url.path.endswith("/exchange-code"):
            return success({"email": EMAIL, "access_token": "valid-access"})
        if request.url.path.endswith("/accounts"):
            writes += 1
            return success({"id": 100 + writes})
        pytest.fail("Unexpected remote request")

    monkeypatch.setattr(store, "_atomic_write", fail_first_final_save)
    install_remote(monkeypatch, runner, handle)

    async def test():
        nonlocal local_failure
        await run_and_wait(runner, entry, second)
        assert runner.get_status()["completed_count"] == 2
        assert runner.get_status()["pending_saves"][entry.id]["result"]["status"] == "success"
        assert store.get_account(entry.id).last_status == "reconcile_required"
        assert store.get_account(second.id).last_status == "success"
        local_failure = False
        async with local_client(store, runner) as client:
            assert (await client.post(f"/api/accounts/{entry.id}/result/retry-save")).status_code == 200
        assert not runner.get_status()["pending_saves"]
        assert store.get_account(entry.id).last_sub2api_account_id == 101
        assert writes == 2

    asyncio.run(test())


def test_retry_scheduling_does_not_repeat_credential_write(tmp_path, monkeypatch):
    store, entry, runner = configured_runner(tmp_path, mode="reauth")
    writes = []
    operation_id = ""

    def handle(request):
        nonlocal operation_id
        path = request.url.path
        if path.endswith("/accounts/73"):
            return success(remote_account(operation_id=operation_id))
        if path.endswith("/generate-auth-url"):
            return auth_url()
        if path.endswith("/exchange-code"):
            return success({"email": EMAIL, "access_token": "valid-access"})
        if path.endswith("/apply-oauth-credentials"):
            writes.append("credentials")
            operation_id = json.loads(request.content)["extra"][OAUTH_OPERATION_KEY]
            return success({"id": 73})
        if path.endswith("/schedulable"):
            writes.append("scheduling")
            if writes.count("scheduling") == 1:
                return httpx.Response(403, json={"message": "暂时无法开启调度"})
            return success({"id": 73, "schedulable": True})
        pytest.fail("Unexpected remote request")

    install_remote(monkeypatch, runner, handle)

    async def test():
        await run_and_wait(runner, entry)
        saved = store.get_account(entry.id).run_result
        assert (saved.status, saved.stage, saved.scheduling) == ("success", "written", "pending")
        async with local_client(store, runner) as client:
            response = await client.post(f"/api/accounts/{entry.id}/result/retry-scheduling")
            assert response.status_code == 200
        assert store.get_account(entry.id).run_result.scheduling == "enabled"
        assert writes == ["credentials", "scheduling", "scheduling"]

    asyncio.run(test())
