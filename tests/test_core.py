"""Comprehensive unit and API tests for Sub2API OpenAI OAuth Helper."""

from __future__ import annotations

import asyncio
import json
import stat
from pathlib import Path

import httpx
import pyotp
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.models import (
    AccountCreateRequest,
    AccountEntry,
    AccountUpdateRequest,
    RunResult,
    Sub2APIConfig,
)
from app.oauth_runner import (
    OAuthJobManager,
    is_confirm_button_text,
    is_workspace_or_consent_page,
    parse_callback_url,
    parse_proxy_settings,
)
from app.storage import StateStore
from app.sub2api_client import Sub2APIClient, Sub2APIError
from app.totp_utils import generate_totp, normalize_totp_secret, parse_batch_accounts


def test_totp_normalization_and_generation() -> None:
    assert normalize_totp_secret(" jbsw y3dp-ehpk 3pxp ") == "JBSWY3DPEHPK3PXP"
    uri = "otpauth://totp/OpenAI:user@example.com?secret=jbswy3dpehpk3pxp&issuer=OpenAI"
    assert normalize_totp_secret(uri) == "JBSWY3DPEHPK3PXP"

    fixed_ts = 1700000010.0
    res = generate_totp("JBSWY3DPEHPK3PXP", at_time=fixed_ts)
    assert res["code"] == pyotp.TOTP("JBSWY3DPEHPK3PXP").at(fixed_ts)
    assert res["period"] == 30
    assert 1 <= res["remaining"] <= 30

    with pytest.raises(ValueError):
        normalize_totp_secret("not-valid-base32!@#")
    with pytest.raises(ValueError):
        normalize_totp_secret("otpauth://totp/OpenAI:a@b.com?issuer=OpenAI")


def test_parse_batch_accounts_formats() -> None:
    text = """
    # 注释行应跳过

    a@example.com----pass1----JBSWY3DPEHPK3PXP----73
    b@example.com|pass2|jbsw y3dp ehpk 3pxp|http://127.0.0.1:7890
    c@example.com\tpass3\tJBSWY3DPEHPK3PXP
    d@example.com,pass4
    e@example.com pass5 JBSWY3DPEHPK3PXP socks5://127.0.0.1:1080
    """
    parsed = parse_batch_accounts(text)
    assert len(parsed) == 5

    assert parsed[0] == {
        "email": "a@example.com",
        "password": "pass1",
        "totp_secret": "JBSWY3DPEHPK3PXP",
        "target_account_id": 73,
        "browser_proxy": "",
    }
    assert parsed[1]["browser_proxy"] == "http://127.0.0.1:7890"
    assert parsed[1]["totp_secret"] == "JBSWY3DPEHPK3PXP"
    assert parsed[2]["target_account_id"] is None
    assert parsed[3]["totp_secret"] == ""
    assert parsed[4]["browser_proxy"] == "socks5://127.0.0.1:1080"

    with pytest.raises(ValueError):
        parse_batch_accounts("onlyemail")

    with pytest.raises(ValueError):
        parse_batch_accounts("a@b.com----pass----JBSWY3DPEHPK3PXP----unknownextra")

    # Vendor delivery text with headers and Chinese instructions should be skipped cleanly
    vendor_block = """
    === 使用说明 ===
    成品号，发货格式：账号-密码-2fa,带逗号说明,，其他说明。

    === 卡密内容 ===
    demo1@gmail.com----Pass1234----MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U
    demo2@gmail.com----Pass5678----KRSXG5CTMVRXEZLUMFRGGZDFMZTWQ2LK
    """
    vendor_parsed = parse_batch_accounts(vendor_block)
    assert len(vendor_parsed) == 2
    assert vendor_parsed[0]["email"] == "demo1@gmail.com"
    assert vendor_parsed[1]["totp_secret"] == "KRSXG5CTMVRXEZLUMFRGGZDFMZTWQ2LK"


def test_parse_callback_url_and_proxy() -> None:
    code, state = parse_callback_url("http://localhost:1455/auth/callback?code=abc123&state=st999")
    assert (code, state) == ("abc123", "st999")

    code2, state2 = parse_callback_url("code=c2&state=s2")
    assert (code2, state2) == ("c2", "s2")

    with pytest.raises(ValueError, match="access_denied"):
        parse_callback_url("http://localhost:1455/auth/callback?error=access_denied&error_description=User+cancelled")

    with pytest.raises(ValueError):
        parse_callback_url("http://localhost:1455/auth/callback?code=onlycode")

    assert parse_proxy_settings("") is None
    assert parse_proxy_settings("http://user:pw@127.0.0.1:7890") == {
        "server": "http://127.0.0.1:7890",
        "username": "user",
        "password": "pw",
    }
    assert parse_proxy_settings("socks5://127.0.0.1:1080") == {
        "server": "socks5://127.0.0.1:1080",
    }
    with pytest.raises(ValueError):
        parse_proxy_settings("invalid-proxy-string")


def test_state_store_persistence_and_permissions(tmp_path: Path) -> None:
    state_file = tmp_path / "data" / "state.json"
    store = StateStore(state_file)

    cfg = Sub2APIConfig(
        base_url="https://sub2api.example.com/",
        auth_mode="api_key",
        api_key="adm_test_key",
        default_group_ids=[1, 2],
        default_proxy_id=5,
        default_concurrency=3,
        default_priority=50,
    )
    saved_cfg = store.update_config(cfg)
    assert saved_cfg.base_url == "https://sub2api.example.com"

    entry = store.add_account(
        AccountCreateRequest(
            email="u1@example.com",
            password="pw1",
            totp_secret="jbsw y3dp ehpk 3pxp",
            mode="reauth",
            target_account_id=73,
        )
    )
    assert entry.totp_secret == "JBSWY3DPEHPK3PXP"

    # Check 0600 permissions on state.json
    mode = stat.S_IMODE(state_file.stat().st_mode)
    assert mode == 0o600

    store.record_run_result(entry.id, status="success", message="重登成功 #73", sub2api_account_id=73)
    updated = store.update_account(entry.id, AccountUpdateRequest(display_name="plus"))
    assert updated is not None
    assert updated.display_name == "plus"

    # Reload from disk
    reloaded = StateStore(state_file)
    assert reloaded.get_config().api_key == "adm_test_key"
    accounts = reloaded.list_accounts()
    assert len(accounts) == 1
    assert accounts[0].last_status == "success"
    assert accounts[0].last_sub2api_account_id == 73

    assert reloaded.delete_account(entry.id) is True
    assert reloaded.list_accounts() == []


def test_sub2api_client_mocked_flows() -> None:
    recorded_requests: list[tuple[str, str, dict[str, str], object]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body_obj = None
        if request.content:
            body_obj = json.loads(request.content.decode("utf-8"))
        recorded_requests.append((request.method, str(request.url), dict(request.headers), body_obj))

        path = request.url.path
        if path == "/api/v1/admin/groups/all":
            return httpx.Response(404, json={"code": 404, "message": "not found"})
        if path == "/api/v1/admin/groups":
            return httpx.Response(
                200,
                json={"code": 0, "message": "success", "data": {"items": [{"id": 2, "name": "pro", "platform": "openai"}]}},
            )
        if path == "/api/v1/admin/proxies/all":
            return httpx.Response(
                200,
                json={"code": 0, "message": "success", "data": [{"id": 9, "name": "US-Residential"}]},
            )
        if path == "/api/v1/admin/accounts":
            search = request.url.params.get("search", "")
            if search:
                return httpx.Response(200, json={"code": 0, "message": "success", "data": {"items": []}})
            return httpx.Response(
                200,
                json={
                    "code": 0,
                    "message": "success",
                    "data": {
                        "items": [
                            {
                                "id": 73,
                                "name": "plus",
                                "platform": "openai",
                                "type": "oauth",
                                "extra": {"email": "user@example.com"},
                            }
                        ]
                    },
                },
            )
        if path == "/api/v1/admin/openai/generate-auth-url":
            return httpx.Response(
                200,
                json={
                    "code": 0,
                    "message": "success",
                    "data": {
                        "auth_url": "https://auth.openai.com/oauth/authorize?client_id=app_1&state=state_xyz",
                        "session_id": "sess_123",
                    },
                },
            )
        if path == "/api/v1/admin/openai/exchange-code":
            return httpx.Response(
                200,
                json={
                    "code": 0,
                    "message": "success",
                    "data": {
                        "access_token": "at_new",
                        "refresh_token": "rt_new",
                        "id_token": "idt_new",
                        "expires_at": 1735689600,
                        "email": "user@example.com",
                        "chatgpt_account_id": "acct_1",
                        "plan_type": "team",
                        "privacy_mode": "private",
                    },
                },
            )
        if path == "/api/v1/admin/accounts/73/apply-oauth-credentials":
            return httpx.Response(200, json={"code": 0, "message": "success", "data": {"id": 73, "status": "active"}})
        if path == "/api/v1/admin/accounts/73/schedulable":
            return httpx.Response(200, json={"code": 0, "message": "success", "data": {"id": 73, "schedulable": True}})
        if path == "/api/v1/admin/openai/create-from-oauth":
            return httpx.Response(200, json={"code": 0, "message": "success", "data": {"id": 88, "name": "newacct"}})
        return httpx.Response(500, json={"code": 500, "message": "unexpected"})

    transport = httpx.MockTransport(handler)
    client = Sub2APIClient("https://sub2api.example.com", "api_key", "adm_secret", transport=transport)

    async def run_flow() -> None:
        groups = await client.list_groups()
        assert groups == [{"id": 2, "name": "pro", "platform": "openai"}]
        proxies = await client.list_proxies()
        assert proxies == [{"id": 9, "name": "US-Residential"}]

        matched = await client.find_openai_account_by_email("USER@example.com")
        assert matched is not None
        assert matched["id"] == 73

        auth = await client.generate_openai_auth_url(proxy_id=9)
        assert auth["session_id"] == "sess_123"
        assert auth["state"] == "state_xyz"

        token_info = await client.exchange_openai_code(
            session_id=auth["session_id"],
            code="code_ok",
            state=auth["state"],
            proxy_id=9,
        )
        updated = await client.apply_oauth_credentials(73, token_info, enable_schedulable=True)
        assert updated["schedulable"] is True

        created = await client.create_account_from_oauth(
            session_id="sess_123",
            code="code_ok",
            state="state_xyz",
            name="newacct",
            proxy_id=9,
            concurrency=3,
            priority=50,
            group_ids=[2],
        )
        assert created["id"] == 88

    asyncio.run(run_flow())

    # Verify x-api-key header was sent and RFC3339 expires_at was built
    assert recorded_requests[0][2]["x-api-key"] == "adm_secret"
    apply_req = next(r for r in recorded_requests if "/apply-oauth-credentials" in r[1])
    assert apply_req[3]["type"] == "oauth"
    assert apply_req[3]["credentials"]["expires_at"] == "2025-01-01T00:00:00Z"
    assert apply_req[3]["credentials"]["refresh_token"] == "rt_new"
    assert apply_req[3]["extra"] == {"email": "user@example.com", "privacy_mode": "private"}

    # Check bearer auth header and error unwrapping
    def err_handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == "Bearer jwt_tok"
        return httpx.Response(401, json={"code": 401, "message": "Invalid token", "reason": "INVALID_TOKEN"})

    err_client = Sub2APIClient("https://sub2api.example.com", "bearer", "jwt_tok", transport=httpx.MockTransport(err_handler))
    with pytest.raises(Sub2APIError) as exc_info:
        asyncio.run(err_client.list_proxies())
    assert exc_info.value.status_code == 401
    assert "Invalid token" in exc_info.value.message

    # Verify transient network retry and non-empty error formatting
    attempts = {"count": 0}

    def flaky_handler(request: httpx.Request) -> httpx.Response:
        attempts["count"] += 1
        if attempts["count"] < 2:
            raise httpx.ReadError("")
        return httpx.Response(200, json={"code": 0, "message": "success", "data": [{"id": 1, "name": "ok"}]})

    flaky_client = Sub2APIClient(
        "https://sub2api.example.com",
        "api_key",
        "k",
        transport=httpx.MockTransport(flaky_handler),
        max_retries=3,
    )
    assert asyncio.run(flaky_client.list_proxies()) == [{"id": 1, "name": "ok"}]
    assert attempts["count"] == 2

    def always_fail(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("")

    dead_client = Sub2APIClient(
        "https://sub2api.example.com",
        "api_key",
        "k",
        transport=httpx.MockTransport(always_fail),
        max_retries=1,
    )
    with pytest.raises(Sub2APIError) as net_exc:
        asyncio.run(dead_client.list_proxies())
    assert "ReadTimeout" in net_exc.value.message


def test_fastapi_routes(tmp_path: Path) -> None:
    store = StateStore(tmp_path / "state.json")
    app = create_app(store=store)
    client = TestClient(app)

    res = client.get("/")
    assert res.status_code == 200
    assert "Sub2API OpenAI OAuth" in res.text

    assert client.get("/api/health").json() == {
        "ok": True, "service": "sub2api-oauth-helper", "version": "0.1.0",
    }

    cfg_res = client.put(
        "/api/config",
        json={
            "base_url": "https://sub2api.example.com/",
            "auth_mode": "api_key",
            "api_key": "k1",
            "default_group_ids": [1],
            "default_concurrency": 3,
            "default_priority": 50,
        },
    )
    assert cfg_res.status_code == 200
    assert cfg_res.json()["config"]["base_url"] == "https://sub2api.example.com"

    add_res = client.post(
        "/api/accounts",
        json={
            "email": "test@example.com",
            "password": "pw",
            "totp_secret": "JBSWY3DPEHPK3PXP",
            "mode": "reauth",
            "target_account_id": 73,
        },
    )
    assert add_res.status_code == 200
    entry_id = add_res.json()["account"]["id"]
    assert add_res.json()["account"]["totp_preview"]["code"]

    batch_res = client.post(
        "/api/accounts/batch",
        json={
            "text": "b1@example.com----pw1----JBSWY3DPEHPK3PXP----75\nb2@example.com----pw2",
            "mode": "smart",
        },
    )
    assert batch_res.status_code == 200
    assert batch_res.json()["count"] == 2

    totp_res = client.get(f"/api/accounts/{entry_id}/totp")
    assert totp_res.status_code == 200
    assert len(totp_res.json()["code"]) == 6

    upd_res = client.put(f"/api/accounts/{entry_id}", json={"display_name": "plus73"})
    assert upd_res.status_code == 200
    assert upd_res.json()["account"]["display_name"] == "plus73"

    state_res = client.get("/api/state")
    assert state_res.status_code == 200
    assert len(state_res.json()["accounts"]) == 3

    status_res = client.get("/api/jobs/status")
    assert status_res.status_code == 200
    status = status_res.json()
    assert status["job"]["running"] is False
    assert status["job"]["pending_entry_ids"] == []
    accounts = {account["id"]: account for account in status["accounts"]}
    assert len(accounts) == 3
    assert accounts[entry_id]["display_name"] == "plus73"
    assert len(accounts[entry_id]["totp_preview"]["code"]) == 6

    del_res = client.delete(f"/api/accounts/{entry_id}")
    assert del_res.status_code == 200
    assert client.delete(f"/api/accounts/{entry_id}").status_code == 404

    cb_res = client.post("/api/jobs/manual-callback", json={"callback_url": "http://localhost:1455/auth/callback?code=a&state=b"})
    assert cb_res.status_code == 409

    assert cfg_res.json()["config"]["auto_confirm_workspace_consent"] is True
    cfg_off = client.put(
        "/api/config",
        json={
            "base_url": "https://sub2api.example.com",
            "auth_mode": "api_key",
            "api_key": "k1",
            "auto_confirm_workspace_consent": False,
        },
    )
    assert cfg_off.status_code == 200
    assert cfg_off.json()["config"]["auto_confirm_workspace_consent"] is False


@pytest.mark.parametrize("cancel", [False, True])
def test_job_status_tracks_queue_and_persisted_results(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    cancel: bool,
) -> None:
    store = StateStore(tmp_path / "state.json")
    store.update_config(Sub2APIConfig(base_url="https://sub2api.invalid", api_key="test-key"))
    entries = store.add_accounts_batch([
        AccountCreateRequest(email=f"account{i}@example.com", password="pw")
        for i in range(1, 4)
    ])
    first, second, third = [entry.id for entry in entries]
    store.record_run_result(first, status="error", message="上次执行失败")
    runner = OAuthJobManager(store)
    app = create_app(store=store, job_manager=runner)

    async def run_queue() -> None:
        second_started = asyncio.Event()
        release_second = asyncio.Event()

        async def process(entry: AccountEntry, _config: Sub2APIConfig) -> RunResult:
            if entry.id == second:
                second_started.set()
                await runner._interruptible(release_second.wait())
                raise RuntimeError("第二个账号失败")
            if entry.id == first:
                return RunResult(
                    status="success", message="第一个账号完成", stage="written", account_id=21,
                )
            return RunResult(
                status="success", message="第三个账号完成", stage="written", account_id=23,
            )

        monkeypatch.setattr(runner, "_process_single", process)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver",
        ) as client:
            start = await client.post("/api/jobs/start", json={"entry_ids": [first, second, third]})
            assert start.status_code == 200
            started = start.json()
            assert started["accounts"][0]["last_message"] == "上次执行失败"
            start_job = started["job"]
            assert start_job["running"] is True
            assert start_job["current_entry_id"] == first
            assert start_job["current_email"] == entries[0].email
            assert start_job["current_index"] == 1
            assert start_job["pending_entry_ids"] == [second, third]

            await asyncio.wait_for(second_started.wait(), timeout=2)
            pending = await client.get("/api/jobs/status")
            assert pending.status_code == 200
            snapshot = pending.json()
            assert snapshot["job"]["running"] is True
            assert snapshot["job"]["current_entry_id"] == second
            assert snapshot["job"]["current_index"] == 2
            assert snapshot["job"]["pending_entry_ids"] == [third]
            assert snapshot["job"]["completed_count"] == 1
            accounts = {account["id"]: account for account in snapshot["accounts"]}
            assert accounts[first]["last_status"] == "success"
            assert accounts[first]["last_message"] == "第一个账号完成"
            assert accounts[first]["last_sub2api_account_id"] == 21
            assert accounts[first]["last_run_at"]
            assert accounts[third]["last_status"] == ""

            if cancel:
                response = await client.post("/api/jobs/cancel")
                assert response.status_code == 200
                cancelled = response.json()
                assert cancelled["ok"] is True
                assert cancelled["job"]["step"] == "cancelling"
                assert len(cancelled["accounts"]) == 3

            release_second.set()
            assert runner._task is not None
            await asyncio.wait_for(runner._task, timeout=2)
            final = (await client.get("/api/jobs/status")).json()
            assert final["job"]["running"] is False
            assert final["job"]["pending_entry_ids"] == []
            accounts = {account["id"]: account for account in final["accounts"]}
            assert accounts[first]["last_status"] == "success"
            assert final["job"]["step"] == "partial"
            if cancel:
                assert final["job"]["cancelled_count"] == 1
                assert accounts[second]["last_status"] == "cancelled"
                assert accounts[second]["last_message"] == "已取消登录。"
                assert accounts[third]["last_status"] == ""
            else:
                assert final["job"]["completed_count"] == 2
                assert final["job"]["failed_count"] == 1
                assert accounts[second]["last_status"] == "error"
                assert accounts[second]["last_message"] == "第二个账号失败"
                assert accounts[third]["last_status"] == "success"
                assert accounts[third]["last_message"] == "第三个账号完成"

    asyncio.run(run_queue())


class _FakeElement:
    def __init__(
        self,
        *,
        text: str = "",
        value: str = "",
        visible: bool = True,
        enabled: bool = True,
        attrs: dict[str, str] | None = None,
        on_click: object | None = None,
    ) -> None:
        self.text = text
        self.value = value
        self.visible = visible
        self.enabled = enabled
        self.attrs = dict(attrs or {})
        self.on_click = on_click
        self.click_count = 0

    async def is_visible(self) -> bool:
        return self.visible

    async def is_enabled(self) -> bool:
        return self.enabled

    async def get_attribute(self, name: str) -> str | None:
        if name == "value" and "value" not in self.attrs:
            return self.value or None
        return self.attrs.get(name)

    async def inner_text(self, timeout: int = 1000) -> str:
        return self.text

    async def input_value(self) -> str:
        return self.value

    async def fill(self, val: str) -> None:
        self.value = val

    async def click(self, timeout: int = 5000) -> None:
        self.click_count += 1
        if callable(self.on_click):
            self.on_click()


class _FakeLocator:
    def __init__(self, items: list[_FakeElement]) -> None:
        self._items = items

    async def count(self) -> int:
        return len(self._items)

    def nth(self, idx: int) -> _FakeElement:
        return self._items[idx]


class _FakeFrame:
    def __init__(self, url: str) -> None:
        self.url = url


class _FakePage:
    def __init__(
        self,
        *,
        url: str,
        body_text: str,
        locators: dict[str, list[_FakeElement]] | None = None,
        frame_urls: list[str] | None = None,
    ) -> None:
        self.url = url
        self.body_text = body_text
        self.locators = dict(locators or {})
        self.frames = [_FakeFrame(u) for u in (frame_urls or [url])]
        self._closed = False

    def is_closed(self) -> bool:
        return self._closed

    async def inner_text(self, selector: str, timeout: int = 1000) -> str:
        if selector == "body":
            return self.body_text
        return ""

    def locator(self, selector: str) -> _FakeLocator:
        return _FakeLocator(self.locators.get(selector, []))


def test_workspace_consent_helpers() -> None:
    assert is_confirm_button_text("Continue") is True
    assert is_confirm_button_text("  继续 \n") is True
    assert is_confirm_button_text("繼續") is True
    assert is_confirm_button_text("Continue to Codex") is True
    assert is_confirm_button_text("授权并继续") is True
    assert is_confirm_button_text("Authorize") is True
    assert is_confirm_button_text("Continue with Google") is False
    assert is_confirm_button_text("使用 Google 账号继续") is False
    assert is_confirm_button_text("Accept") is False
    assert is_confirm_button_text("Cancel") is False
    assert is_confirm_button_text("取消") is False
    assert is_confirm_button_text("") is False

    assert is_workspace_or_consent_page(
        "https://auth.openai.com/sign-in-with-chatgpt/codex/consent",
        "使用 ChatGPT 登录 Codex\n继续",
    ) is True
    assert is_workspace_or_consent_page(
        "https://auth.openai.com/workspace",
        "Acme Business\nPersonal account\nContinue",
    ) is True
    assert is_workspace_or_consent_page(
        "https://auth.openai.com/oauth/authorize?client_id=x",
        "请选择要使用的工作区\nAcme Business\n个人账户\n继续",
    ) is True
    assert is_workspace_or_consent_page(
        "https://auth.openai.com/log-in-or-create-account",
        "使用 ChatGPT 登录 Codex\n登录或注册",
    ) is False
    assert is_workspace_or_consent_page(
        "https://auth.openai.com/log-in/password",
        "Enter your password\nContinue",
    ) is False
    assert is_workspace_or_consent_page(
        "https://auth.openai.com/mfa",
        "Authenticator verification code",
    ) is False
    assert is_workspace_or_consent_page(
        "https://auth.openai.com/oauth/authorize?client_id=x",
        "使用 ChatGPT 登录 Codex\n登录或注册",
    ) is False


def test_auto_confirm_default_workspace_and_guards(tmp_path: Path) -> None:
    # Legacy state.json without auto_confirm_workspace_consent should default to True
    legacy_path = tmp_path / "legacy_state.json"
    legacy_path.write_text(json.dumps({"config": {"base_url": "https://sub2api.example.com"}, "accounts": []}), encoding="utf-8")
    assert StateStore(legacy_path).get_config().auto_confirm_workspace_consent is True

    store = StateStore(tmp_path / "state.json")
    entry = AccountEntry(id="e1", email="biz@example.com", password="pw")
    submit_sel = 'button[type="submit"], input[type="submit"]'
    generic_btn_sel = 'button, [role="button"]'
    email_sel = 'input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]'
    callback_url = "http://localhost:1455/auth/callback?code=ok&state=st1"

    async def scenario_single_step() -> None:
        mgr = OAuthJobManager(store)
        fut: asyncio.Future[str] = asyncio.get_running_loop().create_future()
        decoy_social = _FakeElement(text="Continue with Google")
        decoy_radio = _FakeElement(text="Continue", attrs={"role": "radio"})
        continue_btn = _FakeElement(text="继续", on_click=lambda: fut.set_result(callback_url))
        page = _FakePage(
            url="https://auth.openai.com/sign-in-with-chatgpt/codex/consent",
            body_text="使用 ChatGPT 登录 Codex\n选择工作区\nAcme Business\n个人账户\n继续",
            locators={
                submit_sel: [decoy_social, continue_btn],
                generic_btn_sel: [decoy_radio, decoy_social, continue_btn],
            },
        )
        res = await mgr._wait_and_assist_login(
            page=page,  # type: ignore[arg-type]
            entry=entry,
            auto_fill=True,
            auto_confirm_consent=True,
            callback_future=fut,
            poll_interval=0.01,
            confirm_grace_seconds=0.02,
        )
        assert res == callback_url
        assert continue_btn.click_count == 1
        assert decoy_social.click_count == 0
        assert decoy_radio.click_count == 0

    async def scenario_two_step_workspace_then_consent() -> None:
        mgr = OAuthJobManager(store)
        fut: asyncio.Future[str] = asyncio.get_running_loop().create_future()
        step2_btn = _FakeElement(text="继续", on_click=lambda: fut.set_result(callback_url))

        def go_to_step2() -> None:
            page.url = "https://auth.openai.com/sign-in-with-chatgpt/codex/consent"
            page.body_text = "Sign in to Codex with ChatGPT\nCodex would like to access your workspace\n继续"
            page.locators[submit_sel] = [step2_btn]

        step1_btn = _FakeElement(text="Continue", on_click=go_to_step2)
        page = _FakePage(
            url="https://auth.openai.com/workspace",
            body_text="Select a workspace\nAcme Business\nPersonal account\nContinue",
            locators={submit_sel: [step1_btn]},
        )
        res = await mgr._wait_and_assist_login(
            page=page,  # type: ignore[arg-type]
            entry=entry,
            auto_fill=True,
            auto_confirm_consent=True,
            callback_future=fut,
            poll_interval=0.01,
            confirm_grace_seconds=0.02,
        )
        assert res == callback_url
        assert step1_btn.click_count == 1
        assert step2_btn.click_count == 1

    async def scenario_no_repeat_click_when_page_unchanged() -> None:
        mgr = OAuthJobManager(store)
        fut: asyncio.Future[str] = asyncio.get_running_loop().create_future()

        def append_inline_hint() -> None:
            page.body_text += "\n请确认选择"

        stuck_btn = _FakeElement(text="继续", on_click=append_inline_hint)
        page = _FakePage(
            url="https://auth.openai.com/workspace",
            body_text="选择工作区 Acme Business 个人账户 继续",
            locators={submit_sel: [stuck_btn]},
        )
        task = asyncio.create_task(
            mgr._wait_and_assist_login(
                page=page,  # type: ignore[arg-type]
                entry=entry,
                auto_fill=True,
                auto_confirm_consent=True,
                callback_future=fut,
                poll_interval=0.01,
                confirm_grace_seconds=0.02,
            )
        )
        await asyncio.sleep(0.08)
        assert stuck_btn.click_count == 1
        assert mgr.get_status()["step"] == "waiting_user"
        fut.set_result(callback_url)
        assert await task == callback_url

    async def scenario_guard_blocks_click(
        *,
        auto_confirm: bool = True,
        enabled: bool = True,
        body_text: str = "选择工作区\nAcme Business\n继续",
        frame_urls: list[str] | None = None,
        with_prefilled_email: bool = False,
    ) -> tuple[int, str]:
        mgr = OAuthJobManager(store)
        fut: asyncio.Future[str] = asyncio.get_running_loop().create_future()
        btn = _FakeElement(text="继续", enabled=enabled)
        locs: dict[str, list[_FakeElement]] = {submit_sel: [btn]}
        if with_prefilled_email:
            locs[email_sel] = [_FakeElement(value="biz@example.com")]
        page = _FakePage(
            url="https://auth.openai.com/sign-in-with-chatgpt/codex/consent",
            body_text=body_text,
            locators=locs,
            frame_urls=frame_urls,
        )
        task = asyncio.create_task(
            mgr._wait_and_assist_login(
                page=page,  # type: ignore[arg-type]
                entry=entry,
                auto_fill=True,
                auto_confirm_consent=auto_confirm,
                callback_future=fut,
                poll_interval=0.01,
                confirm_grace_seconds=0.02,
            )
        )
        await asyncio.sleep(0.06)
        status = mgr.get_status()
        fut.set_result(callback_url)
        await task
        return btn.click_count, status["step"]

    async def run_all() -> None:
        await scenario_single_step()
        await scenario_two_step_workspace_then_consent()
        await scenario_no_repeat_click_when_page_unchanged()

        assert await scenario_guard_blocks_click(auto_confirm=False) == (0, "waiting_user")
        assert await scenario_guard_blocks_click(enabled=False) == (0, "waiting_user")
        assert await scenario_guard_blocks_click(
            body_text="选择工作区\nAcme Business\nAccess denied: policy_denied"
        ) == (0, "waiting_user")
        assert await scenario_guard_blocks_click(
            frame_urls=["https://challenges.cloudflare.com/cdn-cgi/challenge-platform"]
        ) == (0, "waiting_user")
        clicks, _ = await scenario_guard_blocks_click(with_prefilled_email=True)
        assert clicks == 0

    asyncio.run(run_all())
