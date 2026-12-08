"""Regression coverage for batch recovery, diagnostics, and local import."""

import asyncio
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.models import AccountCreateRequest, BatchItem, BatchSnapshot, RunResult, Sub2APIConfig
from app.oauth_runner import CallbackSession, OAuthJobManager
from app.storage import StateStore
from app.sub2api_client import Sub2APIClient
from app.totp_utils import normalize_totp_secret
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
