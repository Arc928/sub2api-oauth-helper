"""Comprehensive unit and API tests for Sub2API OpenAI OAuth Helper."""

from __future__ import annotations

import asyncio
import errno
import json
import os
import stat
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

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
    AccountBanned,
    LoginCancelled,
    LoginSkipped,
    OAuthJobManager,
    _WindowHandle,
    _format_navigation_error,
    detect_banned_account_error,
    is_confirm_button_text,
    is_workspace_or_consent_page,
    parse_callback_url,
    parse_proxy_settings,
)
from app.storage import StateStore, StorageError, StorageLoadError
from app.sub2api_client import Sub2APIClient, Sub2APIError, UncertainRemoteResult
from app.totp_utils import generate_totp, normalize_totp_secret, parse_batch_accounts


BANNED_PAGE_URL = "https://auth.openai.com/mfa-challenge/6b1011a6f9348191ae4d15f2a86ec4f0"
BANNED_REQUEST_ID = "73fc5066-fdf3-40bc-97e1-2a8abba94736"
BANNED_PAGE_BODY = f"""身份验证错误

你没有账户，因为该账户已被删除或停用。如果你认为这是错误，请通过我们的帮助中心 help.openai.com 联系我们。

重试

诊断信息
Auth login details
request_id: {BANNED_REQUEST_ID}
error_code: account_deactivated
复制诊断信息
"""


def test_detect_banned_account_from_openai_error_page() -> None:
    info = detect_banned_account_error(BANNED_PAGE_URL, BANNED_PAGE_BODY)
    assert info is not None
    assert info.error_code == "account_deactivated"
    assert info.request_id == BANNED_REQUEST_ID
    assert info.message == f"OpenAI 账号已被删除或停用（account_deactivated，request_id: {BANNED_REQUEST_ID}）"


@pytest.mark.parametrize("body", [
    "You do not have an account because it has been\nDELETED or DEACTIVATED.",
    "該帳戶已被\n刪除或停用。",
    "你的帳戶已被封鎖。",
    "该账户已被永久封禁。",
])
def test_detect_banned_account_from_localized_body(body: str) -> None:
    info = detect_banned_account_error(BANNED_PAGE_URL, body)
    assert info is not None
    assert info.message == "OpenAI 账号已被删除或停用"


@pytest.mark.parametrize("code", [
    "user_deactivated", "account_deleted", "account_suspended",
    "account_banned", "user_suspended", "user_banned",
])
def test_detect_banned_account_from_diagnostic_code(code: str) -> None:
    info = detect_banned_account_error(BANNED_PAGE_URL, f"ERROR_CODE =\n{code.upper()} \nRequest_ID = AbC-123")
    assert info is not None
    assert info.error_code == code
    assert info.request_id == "AbC-123"


@pytest.mark.parametrize("key", ["error", "error_code", "error_description"])
def test_detect_banned_account_from_url_query(key: str) -> None:
    info = detect_banned_account_error(f"{BANNED_PAGE_URL}?{key}=ACCOUNT_BANNED&request_id=AbC-123", "")
    assert info is not None
    assert info.message == "OpenAI 账号已被删除或停用（account_banned，request_id: AbC-123）"


@pytest.mark.parametrize("body", [
    "还没有账户？注册", "Don't have an account? Sign up", "身份验证错误。重试",
    "Authentication error. Something went wrong. Try again", "Access denied: policy_denied",
    "Use your authenticator app to enter a code", "Enter your password", "Choose a workspace to continue",
    "error_code: account_banned_example",
])
def test_ordinary_login_or_denial_does_not_match_banned_account(body: str) -> None:
    url = f"{BANNED_PAGE_URL}?error=access_denied&error_description=policy_denied&error_code=account_banned_example"
    assert detect_banned_account_error(url, body) is None


@pytest.mark.parametrize(("reply", "expected"), [
    (200, True),
    (204, True),
    (404, False),
    (307, Sub2APIError),
    (403, Sub2APIError),
    (500, UncertainRemoteResult),
    (httpx.ReadTimeout, UncertainRemoteResult),
    (httpx.ConnectTimeout, Sub2APIError),
])
def test_sub2api_delete_does_not_replay(reply, expected) -> None:
    calls = []

    def remote(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, request.url.path, request.headers["x-api-key"]))
        if isinstance(reply, int):
            if reply == 200:
                return httpx.Response(200, json={"code": 0, "data": None})
            return httpx.Response(reply)
        raise reply("failed", request=request)

    async def test() -> None:
        async with Sub2APIClient(
            "https://sub2api.example", "api_key", "test", transport=httpx.MockTransport(remote),
        ) as client:
            if isinstance(expected, bool):
                assert await client.delete_openai_account(73) is expected
            else:
                with pytest.raises(expected) as caught:
                    await client.delete_openai_account(73)
                assert type(caught.value) is expected

    asyncio.run(test())
    assert calls == [("DELETE", "/api/v1/admin/accounts/73", "test")]


def test_delete_accounts_batch_saves_once_in_storage_order(tmp_path: Path, monkeypatch) -> None:
    store = StateStore(tmp_path / "state.json")
    first, keep, last = [
        store.add_account(AccountCreateRequest(email=f"{name}@example.com", password="pw"))
        for name in ("first", "keep", "last")
    ]
    save = store._save
    calls = []

    def record_save(config, accounts):
        calls.append([entry.id for entry in accounts])
        save(config, accounts)

    monkeypatch.setattr(store, "_save", record_save)
    assert store.delete_accounts_batch([]) == []
    assert store.delete_accounts_batch({"missing"}) == []
    assert calls == []
    assert store.delete_accounts_batch([last.id, first.id, last.id]) == [first.id, last.id]
    assert calls == [[keep.id]]
    assert store.file_path.read_bytes() == store.backup_path.read_bytes()
    assert [entry.id for entry in StateStore(store.file_path).list_accounts()] == [keep.id]

    store.file_path.write_text("invalid state")
    blocked = StateStore(store.file_path)
    with pytest.raises(StorageLoadError):
        blocked.delete_accounts_batch([])
    assert store.file_path.read_text() == "invalid state"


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

    if os.name != "nt":
        assert stat.S_IMODE(state_file.stat().st_mode) == 0o600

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


def test_recover_uses_plain_hard_link_without_follow_symlinks_support(tmp_path, monkeypatch):
    path = tmp_path / "state.json"
    path.write_bytes(b"corrupt state")
    store = StateStore(path)
    links = []

    def link(src, dst):
        links.append((src, dst))
        dst.write_bytes(src.read_bytes())

    monkeypatch.setattr(os, "link", link)
    monkeypatch.setattr(os, "supports_follow_symlinks", set())
    archive = tmp_path / store.recover("reset")["archived_file"]

    assert links == [(path, archive)]
    assert archive.read_bytes() == b"corrupt state"
    assert not StateStore(path).get_storage_status()["load_error"]


@pytest.mark.parametrize("link_error", [
    NotImplementedError(),
    OSError(errno.EXDEV, "cross-device link"),
    PermissionError(errno.EPERM, "hard links forbidden"),
    OSError(errno.ENOTSUP, "hard links unsupported"),
    OSError(errno.EOPNOTSUPP, "hard links unsupported"),
])
def test_recover_copies_original_when_hard_link_fails(tmp_path, monkeypatch, link_error):
    path = tmp_path / "state.json"
    original = b"corrupt state\xff"
    path.write_bytes(original)
    store = StateStore(path)

    def fail_link(src, dst, *, follow_symlinks):
        assert follow_symlinks is False
        raise link_error

    monkeypatch.setattr(os, "link", fail_link)
    monkeypatch.setattr(os, "supports_follow_symlinks", {fail_link})
    archive = tmp_path / store.recover("reset")["archived_file"]

    assert archive.read_bytes() == original
    if os.name != "nt":
        assert stat.S_IMODE(archive.stat().st_mode) == 0o600
    assert not StateStore(path).get_storage_status()["load_error"]


@pytest.mark.parametrize("supports_no_follow", [True, False])
def test_recover_archives_symlink_without_touching_its_target(tmp_path, monkeypatch, supports_no_follow):
    path = tmp_path / "state.json"
    path.write_bytes(b"corrupt state")
    store = StateStore(path)
    target = tmp_path / "external.json"
    target.write_bytes(b"external data")
    path.unlink()
    try:
        path.symlink_to(target.name)
    except (OSError, NotImplementedError):
        pytest.skip("creating symlinks is unavailable")

    def link(src, dst, *, follow_symlinks):
        assert supports_no_follow and follow_symlinks is False
        raise NotImplementedError

    open_path = Path.open

    def forbid_symlink_read(self, *args, **kwargs):
        assert self != target and not self.is_symlink()
        return open_path(self, *args, **kwargs)

    monkeypatch.setattr(os, "link", link)
    monkeypatch.setattr(os, "supports_follow_symlinks", {link} if supports_no_follow else set())
    monkeypatch.setattr(Path, "open", forbid_symlink_read)
    archive = tmp_path / store.recover("reset")["archived_file"]

    assert archive.is_symlink()
    assert archive.readlink() == Path(target.name)
    assert not path.is_symlink()
    with open_path(target, "rb") as handle:
        assert handle.read() == b"external data"


def test_recover_without_a_primary_file_does_not_create_archive(tmp_path):
    path = tmp_path / "state.json"
    path.with_suffix(".json.bak").write_text('{"config":{},"accounts":[]}', encoding="utf-8")
    store = StateStore(path)

    assert store.recover("restore_backup") == {"archived_file": None}
    assert path.exists()
    assert not list(tmp_path.glob("*.unreadable.*"))


@pytest.mark.parametrize("failing_write", ["archive", "primary"])
def test_recover_preserves_original_when_copy_or_replacement_fails(tmp_path, monkeypatch, failing_write):
    path = tmp_path / "state.json"
    path.write_bytes(b"corrupt state")
    store = StateStore(path)
    atomic_write = store._atomic_write

    def fail_link(*args, **kwargs):
        raise NotImplementedError

    def fail_write(destination, content):
        if (destination == path) == (failing_write == "primary"):
            raise PermissionError(errno.EACCES, "write refused")
        atomic_write(destination, content)

    monkeypatch.setattr(os, "link", fail_link)
    monkeypatch.setattr(store, "_atomic_write", fail_write)
    with pytest.raises(StorageError, match="PermissionError"):
        store.recover("reset")

    assert path.read_bytes() == b"corrupt state"
    assert store.get_storage_status()["load_error"]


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


_AUTH_URL = "https://auth.example/oauth/authorize"
_CALLBACK_URL = "http://localhost:1455/auth/callback?code=code&state=expected"
_LOGIN_SELECTORS = {
    "email": 'input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]',
    "password": 'input[type="password"], input[name="password"], input[autocomplete="current-password"]',
    "totp": 'input[autocomplete="one-time-code"], input[name="code"], input[inputmode="numeric"]',
    "submit": 'button[type="submit"], input[type="submit"]',
}


class _BrowserPage(_FakePage):
    def __init__(self, *, url="about:blank", body_text="", title="", **kwargs):
        super().__init__(url=url, body_text=body_text, **kwargs)
        self.page_title = title
        self.on_goto = None
        self.on_reveal = None
        self.on_close = None
        self.visited = []

    async def title(self):
        return self.page_title

    async def goto(self, url, **kwargs):
        self.visited.append(url)
        if self.on_goto:
            await self.on_goto(url)

    async def complete_callback(self):
        assert self.matches_callback(_CALLBACK_URL)

        async def fulfill(status, **kwargs):
            assert status == 200

        await self.callback_handler(SimpleNamespace(request=SimpleNamespace(url=_CALLBACK_URL), fulfill=fulfill))


@pytest.fixture
def browser_login(tmp_path, monkeypatch):
    runner = OAuthJobManager(StateStore(tmp_path / "state.json"))
    entry = AccountEntry(id="account", email="login@example.com", password="test-password")
    events = []
    runner._state.running = True

    @asynccontextmanager
    async def playwright():
        yield object()

    async def fast_poll(**kwargs):
        return await assist(
            **kwargs, poll_interval=0.001, submit_grace_seconds=0.02,
            unknown_grace_seconds=0.02, confirm_grace_seconds=0.02,
        )

    assist = runner._wait_and_assist_login
    monkeypatch.setattr("app.oauth_runner.async_playwright", playwright)
    monkeypatch.setattr(runner, "_wait_and_assist_login", fast_poll)

    def install(page, *, hide=True):
        async def detach():
            events.append("detach CDP")

        handle = _WindowHandle(
            minimized_via_cdp=True, window_id=1, cdp_session=SimpleNamespace(detach=detach),
        )

        async def launch(_):
            events.append("launch")

            async def new_context(**options):
                events.append(("context", options))

                async def route(matcher, handler):
                    page.matches_callback = matcher
                    page.callback_handler = handler

                async def new_page():
                    return page

                async def close():
                    events.append("close context")
                    if page.on_close:
                        await page.on_close()

                return SimpleNamespace(route=route, new_page=new_page, close=close)

            async def close():
                events.append("close browser")

            return SimpleNamespace(new_context=new_context, close=close)

        async def hide_window(browser, context, current_page, *, prev_pid, should_abort):
            assert current_page is page
            assert prev_pid is None  # Fake browsers never invoke the AppKit subprocess.
            assert not should_abort()
            events.append("hide")
            return handle if hide else None

        async def reveal_window(current_page, current_handle):
            assert current_page is page
            assert current_handle is handle
            status = runner.get_status()
            assert status["login_stage"] == "switching_to_visible"
            assert status["browser_visible"] is False
            assert status["can_show_browser"] is False
            events.append("reveal")
            if page.on_reveal:
                await page.on_reveal()

        monkeypatch.setattr(runner, "_launch_visible_browser", launch)
        monkeypatch.setattr(runner, "_hide_browser_window", hide_window)
        monkeypatch.setattr(runner, "_reveal_browser_window", reveal_window)

    async def login(config=None):
        return await asyncio.wait_for(
            runner._login_in_browser(entry, config or Sub2APIConfig(), {"auth_url": _AUTH_URL, "state": "expected"}),
            timeout=1,
        )

    return SimpleNamespace(
        runner=runner, entry=entry, events=events, install=install, login=login,
    )


def test_hidden_login_automates_credentials_totp_and_consent(browser_login, monkeypatch):
    browser_login.entry.totp_secret = "test-secret"
    monkeypatch.setattr("app.oauth_runner.generate_totp", lambda _: {"remaining": 15, "code": "123456"})
    monkeypatch.setattr("app.oauth_runner.monotonic", lambda: 0.0)
    runner = browser_login.runner
    page = _BrowserPage()
    buttons = {}
    fields = {name: _FakeElement() for name in ("email", "password", "totp")}
    stages = iter(("email", "password", "totp", "workspace"))
    reads_to_transition = 0
    read_body = page.inner_text

    def submit():
        nonlocal reads_to_transition
        reads_to_transition = 2

    async def tick(*args, **kwargs):
        nonlocal reads_to_transition
        if reads_to_transition:
            assert runner.get_status()["step"] == "logging_in"
            reads_to_transition -= 1
            if reads_to_transition == 0:
                advance()
        return await read_body(*args, **kwargs)

    def advance():
        status = runner.get_status()
        assert status["step"] == "logging_in"
        assert status["can_show_browser"] is True
        assert status["browser_visible"] is False
        stage = next(stages)
        page.url = f"https://auth.example/{stage}"
        page.body_text = {
            "email": "Enter email", "password": "Enter password", "totp": "Authenticator verification code",
            "workspace": "Choose a workspace",
        }[stage]
        locators = {}
        if stage in fields:
            locators[_LOGIN_SELECTORS[stage]] = [fields[stage]]
            button = _FakeElement(text="Continue", on_click=submit)
        else:
            button = _FakeElement(text="Continue", on_click=lambda: runner.submit_manual_callback(_CALLBACK_URL))
        buttons[stage] = button
        locators[_LOGIN_SELECTORS["submit"]] = [button]
        page.locators = locators

    async def start(_):
        advance()

    page.on_goto = start
    page.inner_text = tick
    browser_login.install(page)
    assert asyncio.run(browser_login.login()) == ("code", "expected")
    assert [field.value for field in fields.values()] == ["login@example.com", "test-password", "123456"]
    assert [button.click_count for button in buttons.values()] == [1] * 4
    assert browser_login.events == [
        "launch", ("context", {}), "hide", "detach CDP", "close context", "close browser",
    ]
    assert runner.get_status()["can_show_browser"] is False


@pytest.mark.parametrize("settings", [{"headless_login": False}, {"auto_fill_credentials": False}])
def test_visible_login_starts_directly(browser_login, settings):
    visible = _BrowserPage()

    async def goto(_):
        status = browser_login.runner.get_status()
        assert status["browser_visible"] is True
        assert status["can_show_browser"] is False
        await visible.complete_callback()

    visible.on_goto = goto
    browser_login.install(visible)
    assert asyncio.run(browser_login.login(Sub2APIConfig(**settings))) == ("code", "expected")
    assert browser_login.runner.get_status()["browser_visible"] is False
    assert browser_login.events == ["launch", ("context", {}), "close context", "close browser"]


def test_hide_failure_keeps_browser_visible(browser_login):
    page = _BrowserPage()

    async def navigate(_):
        status = browser_login.runner.get_status()
        assert status["browser_visible"] is True
        assert status["can_show_browser"] is False
        await page.complete_callback()

    page.on_goto = navigate
    browser_login.install(page, hide=False)
    assert asyncio.run(browser_login.login()) == ("code", "expected")
    assert browser_login.events == ["launch", ("context", {}), "hide", "close context", "close browser"]


@pytest.mark.parametrize("challenge,signal", [
    ({"frame_urls": ["https://challenges.cloudflare.com/turnstile?state=private-state"]}, "iframe:challenges.cloudflare.com"),
    ({"url": "https://auth.example/cdn-cgi/challenge-platform?code=private-code"}, "url:/cdn-cgi/challenge-platform"),
    ({"frame_urls": ["https://auth.example/cdn-cgi/challenge-platform"]}, "iframe:/cdn-cgi/challenge-platform"),
    ({"title": "Just a moment... private-title"}, "title:just a moment"),
    ({"body_text": "正 在 验 证 您 是 否 是 真 人 private-text"}, "text:正在验证您是否是真人"),
])
def test_challenge_reveals_same_page_with_safe_signal(browser_login, challenge, signal):
    page = _BrowserPage(**{"url": "https://auth.example/challenge", **challenge})
    runner = browser_login.runner
    field = _FakeElement()
    button = _FakeElement(text="Continue")
    page.locators = {_LOGIN_SELECTORS["email"]: [field], _LOGIN_SELECTORS["submit"]: [button]}
    browser_login.install(page)
    read = page.inner_text

    async def complete_after_verification_pauses(*args, **kwargs):
        status = runner.get_status()
        if status["login_stage"] == "human_verification":
            assert status["step"] == "waiting_user"
            assert status["waiting_reason"] == "请在浏览器中手动完成人机验证。"
            assert status["browser_visible"] is True
            await page.complete_callback()
        return await read(*args, **kwargs)

    page.inner_text = complete_after_verification_pauses
    config = Sub2APIConfig(local_browser_proxy="http://proxy.example:8080")
    assert asyncio.run(browser_login.login(config)) == ("code", "expected")
    assert field.value == ""
    assert button.click_count == 0
    assert page.visited == [_AUTH_URL]
    assert browser_login.events == [
        "launch", ("context", {"proxy": {"server": "http://proxy.example:8080"}}),
        "hide", "reveal", "detach CDP", "close context", "close browser",
    ]
    logs = str(runner.get_status()["logs"])
    assert logs.count(f"请在浏览器中手动完成人机验证。（命中：{signal}）") == 1
    assert "private-" not in logs


@pytest.mark.parametrize("scenario,stage,reads_to_reveal", [
    ("email_otp", "email_otp", 1),
    ("missing_totp", "totp", 1),
    ("consent_disabled", "workspace_consent", 1),
    ("consent_error", "workspace_consent", 1),
    ("consent_unclickable", "workspace_consent", 2),
    ("consent_stall", "workspace_consent", 3),
    ("submit_stall", "password", 3),
    ("prefilled", "password", 1),
    ("missing_submit", "password", 1),
    ("fill_error", "password", 1),
    ("unknown", "unknown_page", 3),
])
def test_manual_steps_reveal_in_place_once(browser_login, scenario, stage, reads_to_reveal, monkeypatch):
    current_url = "https://auth.example/login"
    settings = {}
    locators = {}
    submitted = _FakeElement(text="Continue")
    if scenario == "email_otp":
        body = "Check your email"
    elif scenario == "missing_totp":
        body = "Authenticator verification code"
        locators[_LOGIN_SELECTORS["totp"]] = [_FakeElement()]
    elif scenario.startswith("consent"):
        current_url = "https://auth.example/workspace"
        body = "Select a workspace"
        if scenario == "consent_disabled":
            settings["auto_confirm_workspace_consent"] = False
        elif scenario == "consent_error":
            body += "\nAccess denied: policy_denied"
        submitted.enabled = scenario == "consent_stall"
        locators[_LOGIN_SELECTORS["submit"]] = [submitted]
    elif scenario == "unknown":
        body = "Loading…"
    else:
        body = "Enter your password"
        field = _FakeElement(value="already entered" if scenario == "prefilled" else "")
        locators[_LOGIN_SELECTORS["password"]] = [field]
        if scenario != "missing_submit":
            locators[_LOGIN_SELECTORS["submit"]] = [submitted]
        if scenario == "fill_error":
            async def fail(*args, **kwargs):
                raise RuntimeError("fill failed")

            monkeypatch.setattr(field, "fill", fail)

    page = _BrowserPage(url=current_url, body_text=body, locators=locators)
    reads = []
    now = 0.0
    read_body = page.inner_text
    runner = browser_login.runner
    monkeypatch.setattr("app.oauth_runner.monotonic", lambda: now)

    async def count_reads(*args, **kwargs):
        nonlocal now
        status = runner.get_status()
        reads.append((status["login_stage"], status["step"], status["browser_visible"]))
        now += 0.012
        if len(reads) == reads_to_reveal + 3:
            await page.complete_callback()
        return await read_body(*args, **kwargs)

    async def check_reveal():
        assert len(reads) == reads_to_reveal
        assert runner.get_status()["step"] == "waiting_user"

    page.inner_text = count_reads
    page.on_reveal = check_reveal
    browser_login.install(page)
    assert asyncio.run(browser_login.login(Sub2APIConfig(**settings))) == ("code", "expected")
    assert page.visited == [_AUTH_URL]
    assert browser_login.events == [
        "launch", ("context", {}), "hide", "reveal", "detach CDP", "close context", "close browser",
    ]
    assert submitted.click_count == (1 if scenario in {"submit_stall", "consent_stall"} else 0)
    assert all(read == (stage, "waiting_user", True) for read in reads[reads_to_reveal:])
    if scenario in {"submit_stall", "unknown", "consent_stall"}:
        assert (stage, "logging_in", False) in reads[:reads_to_reveal]


def test_transient_unknown_page_stays_hidden(browser_login):
    page = _BrowserPage(url="https://auth.example/login", body_text="Redirecting…")
    read = page.inner_text

    async def finish_after_first_tick(*args, **kwargs):
        if browser_login.runner.get_status()["login_stage"] == "unknown_page":
            assert browser_login.runner.get_status()["step"] == "logging_in"
            await page.complete_callback()
        return await read(*args, **kwargs)

    page.inner_text = finish_after_first_tick
    browser_login.install(page)
    assert asyncio.run(browser_login.login()) == ("code", "expected")
    assert "reveal" not in browser_login.events


def test_banned_hidden_account_does_not_reveal(browser_login):
    page = _BrowserPage(url=BANNED_PAGE_URL, body_text=BANNED_PAGE_BODY, title="Just a moment...")
    browser_login.install(page)
    with pytest.raises(AccountBanned, match="account_deactivated"):
        asyncio.run(browser_login.login())
    assert "reveal" not in browser_login.events
    assert browser_login.events[-3:] == ["detach CDP", "close context", "close browser"]


@pytest.mark.parametrize("timing", ["hidden_navigation", "visible_navigation", "challenge_check"])
def test_callback_wins_before_reveal(browser_login, timing):
    page = _BrowserPage(url="https://auth.example/login")
    browser_login.install(page)
    runner = browser_login.runner
    if timing == "challenge_check":
        async def title():
            runner.show_browser()
            await page.complete_callback()
            return "Just a moment..."

        page.title = title
    else:
        async def navigate(_):
            if timing == "hidden_navigation":
                runner.show_browser()
            await page.complete_callback()
            await asyncio.Future()

        page.on_goto = navigate

    config = Sub2APIConfig(headless_login=timing != "visible_navigation")
    assert asyncio.run(browser_login.login(config)) == ("code", "expected")
    assert "reveal" not in browser_login.events


def test_navigation_error_is_sanitized(browser_login):
    page = _BrowserPage()

    async def fail(_):
        raise OSError(
            "\nPage.goto: Could not open https://auth.example/oauth?state=state-secret&code_challenge=pkce-secret"
            "#code=code-secret\nCall log: state=extra-secret"
        )

    page.on_goto = fail
    browser_login.install(page)
    with pytest.raises(RuntimeError) as caught:
        asyncio.run(browser_login.login())
    assert str(caught.value) == "打开授权页面失败（加载页面）：OSError（Page.goto: Could not open https://auth.example/oauth）。"
    assert caught.value.__suppress_context__


def test_format_navigation_error_limits_detail_and_redacts_bare_parameters():
    assert _format_navigation_error(ValueError("  \n")) == "打开授权页面失败（加载页面）：ValueError。"
    assert _format_navigation_error(OSError("A" * 180)) == f"打开授权页面失败（加载页面）：OSError（{'A' * 160}）。"
    assert _format_navigation_error(RuntimeError("code=private&state=private")) == (
        "打开授权页面失败（加载页面）：RuntimeError（code=[redacted]&state=[redacted]）。"
    )


def test_show_browser_endpoint_reveals_during_initial_navigation_without_interrupting_it(browser_login):
    runner = browser_login.runner
    page = _BrowserPage()
    browser_login.install(page)

    async def test():
        navigating = asyncio.Event()
        navigation_finished = asyncio.Event()
        revealing = asyncio.Event()
        finish_reveal = asyncio.Event()
        finish_navigation = asyncio.Event()

        async def navigate(_):
            navigating.set()
            try:
                await finish_navigation.wait()
                await page.complete_callback()
            finally:
                navigation_finished.set()

        async def reveal():
            revealing.set()
            await finish_reveal.wait()

        page.on_goto = navigate
        page.on_reveal = reveal
        transport = httpx.ASGITransport(app=create_app(runner.store, runner))
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            async def assert_unavailable():
                response = await client.post("/api/jobs/show-browser")
                assert response.status_code == 409
                assert response.json() == {"detail": "当前没有可显示的后台浏览器窗口。"}

            await assert_unavailable()
            login = asyncio.create_task(browser_login.login())
            await asyncio.wait_for(navigating.wait(), 0.5)
            assert runner.get_status()["can_show_browser"] is True
            response = await client.post("/api/jobs/show-browser")
            assert response.status_code == 200
            assert response.json()["ok"] is True
            assert response.json()["job"]["can_show_browser"] is False
            await assert_unavailable()
            await asyncio.wait_for(revealing.wait(), 0.5)
            assert runner.get_status()["browser_visible"] is False
            assert not navigation_finished.is_set()
            finish_reveal.set()
            while not runner.get_status()["browser_visible"]:
                await asyncio.sleep(0)
            assert runner.get_status()["login_stage"] == "loading_page"
            assert not navigation_finished.is_set()
            await assert_unavailable()
            finish_navigation.set()
            assert await login == ("code", "expected")
            assert runner.get_status()["browser_visible"] is False
            assert page.visited == [_AUTH_URL]
            await assert_unavailable()

    asyncio.run(asyncio.wait_for(test(), 1))


def test_show_browser_endpoint_wakes_hidden_poll_and_continues_autofill(browser_login, monkeypatch):
    runner = browser_login.runner
    page = _BrowserPage(url="https://auth.example/login")
    field = _FakeElement()
    browser_login.install(page)

    async def test():
        polling = asyncio.Event()
        wait = runner._wait_for_login_progress

        async def wait_for_progress(futures, *, timeout=None):
            if timeout is not None:
                polling.set()
                timeout = 60
            await wait(futures, timeout=timeout)

        def submit():
            assert runner.get_status()["browser_visible"] is True
            assert runner.get_status()["step"] == "logging_in"
            runner.submit_manual_callback(_CALLBACK_URL)

        button = _FakeElement(text="Continue", on_click=submit)

        async def reveal():
            page.body_text = "Enter your email"
            page.locators = {_LOGIN_SELECTORS["email"]: [field], _LOGIN_SELECTORS["submit"]: [button]}

        page.on_reveal = reveal
        monkeypatch.setattr(runner, "_wait_for_login_progress", wait_for_progress)
        login = asyncio.create_task(browser_login.login())
        await asyncio.wait_for(polling.wait(), timeout=0.5)
        transport = httpx.ASGITransport(app=create_app(runner.store, runner))
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            response = await client.post("/api/jobs/show-browser")
            assert response.status_code == 200
            assert response.json()["job"]["can_show_browser"] is False
        assert await login == ("code", "expected")
        assert button.click_count == 1
        assert field.value == browser_login.entry.email
        assert page.visited == [_AUTH_URL]

    asyncio.run(test())


@pytest.mark.parametrize("phase", ["launch", "hide", "navigation", "wait", "reveal", "close"])
@pytest.mark.parametrize("action", ["skip", "cancel"])
def test_hidden_login_interrupts_without_leaking_resources(browser_login, monkeypatch, phase, action):
    runner = browser_login.runner
    page = _BrowserPage(body_text="Verify that you are human" if phase == "reveal" else "")
    browser_login.install(page)

    async def test():
        entered = asyncio.Event()
        cleaned = asyncio.Event()
        allow_close = asyncio.Event()

        async def block(*args, **kwargs):
            entered.set()
            try:
                await asyncio.Future()
            finally:
                cleaned.set()

        async def close():
            entered.set()
            await allow_close.wait()
            cleaned.set()

        if phase == "launch":
            monkeypatch.setattr(runner, "_launch_visible_browser", block)
        elif phase == "hide":
            monkeypatch.setattr(runner, "_hide_browser_window", block)
        elif phase == "navigation":
            page.on_goto = block
        elif phase == "wait":
            monkeypatch.setattr(page, "inner_text", block)
        elif phase == "reveal":
            page.on_reveal = block
        else:
            page.on_close = close

            async def navigate(_):
                await page.complete_callback()

            page.on_goto = navigate
        login = asyncio.create_task(runner._interruptible(runner._login_in_browser(
            browser_login.entry, Sub2APIConfig(), {"auth_url": _AUTH_URL, "state": "expected"},
        )))
        await asyncio.wait_for(entered.wait(), 0.5)
        if phase in {"navigation", "wait"}:
            runner.show_browser()
        await getattr(runner, action)()
        allow_close.set()
        with pytest.raises(LoginSkipped if action == "skip" else LoginCancelled):
            await asyncio.wait_for(login, 0.5)
        assert cleaned.is_set()
        assert runner.get_status()["browser_visible"] is False
        assert runner.get_status()["can_show_browser"] is False
        assert runner._callback is None
        if phase != "launch":
            assert browser_login.events[-2:] == ["close context", "close browser"]
        if phase not in {"launch", "hide"}:
            assert browser_login.events[-3] == "detach CDP"

    asyncio.run(test())


@pytest.mark.parametrize("chrome_installed", [True, False])
def test_browser_launcher_uses_plain_headed_options(browser_login, chrome_installed):
    browser = object()
    launch = AsyncMock(side_effect=[browser] if chrome_installed else [OSError("Unavailable"), browser])
    result = asyncio.run(browser_login.runner._launch_visible_browser(SimpleNamespace(
        chromium=SimpleNamespace(launch=launch),
    )))
    assert result is browser
    expected = [{"channel": "chrome", "headless": False}]
    if not chrome_installed:
        expected.append({"headless": False})
    assert [call.kwargs for call in launch.await_args_list] == expected


@pytest.mark.parametrize("prev_pid", [101, 202, True, 0, "101); app.unhide; //"])
def test_appkit_hides_retries_and_restores_only_target_pids(browser_login, monkeypatch, prev_pid):
    runner = browser_login.runner
    monkeypatch.setattr("app.oauth_runner.sys", SimpleNamespace(platform="darwin"))
    sleep = AsyncMock()
    monkeypatch.setattr("app.oauth_runner.asyncio", SimpleNamespace(sleep=sleep))
    cdp = SimpleNamespace(send=AsyncMock(return_value={"processInfo": [
        {"type": "renderer", "id": 303}, {"type": "browser", "id": True}, {"type": "browser", "id": 202},
    ]}), detach=AsyncMock())
    browser = SimpleNamespace(new_browser_cdp_session=AsyncMock(return_value=cdp))
    jxa = AsyncMock(side_effect=["", "false", "", "true", ""])
    monkeypatch.setattr(runner, "_run_jxa", jxa)
    page = SimpleNamespace(bring_to_front=AsyncMock())

    async def test():
        handle = await runner._hide_browser_window(browser, object(), page, prev_pid=prev_pid)
        assert handle == _WindowHandle(browser_pid=202, hidden_via_macos=True)
        await runner._reveal_browser_window(page, handle)

    asyncio.run(test())
    cdp.send.assert_awaited_once_with("SystemInfo.getProcessInfo")
    cdp.detach.assert_awaited_once()
    page.bring_to_front.assert_awaited_once()
    hide, check, retry, recheck, reveal = [call.args[0] for call in jxa.await_args_list]
    assert hide == retry
    assert check == recheck
    assert all("runningApplicationWithProcessIdentifier(202)" in script for script in (hide, check, reveal))
    assert "app.hide" in hide and "app.hidden" in check
    assert ("prev.activateWithOptions(0)" in hide) is (prev_pid == 101)
    assert "app.unhide; app.activateWithOptions(3);" in reveal
    assert sleep.await_count == 2


@pytest.mark.parametrize("when", ["before_hide", "after_hide", "during_poll"])
def test_appkit_hide_stops_on_abort(browser_login, monkeypatch, when):
    runner = browser_login.runner
    monkeypatch.setattr("app.oauth_runner.sys", SimpleNamespace(platform="darwin"))
    browser_pid = AsyncMock(return_value=101)
    monkeypatch.setattr(runner, "_get_browser_pid", browser_pid)
    aborted = when == "before_hide"
    scripts = []

    async def jxa(script):
        nonlocal aborted
        scripts.append(script)
        if when == "after_hide" or "app.hidden" in script:
            aborted = True
        return "true"

    monkeypatch.setattr(runner, "_run_jxa", jxa)
    monkeypatch.setattr("app.oauth_runner.asyncio", SimpleNamespace(sleep=AsyncMock()))
    new_cdp_session = AsyncMock()
    result = asyncio.run(runner._hide_browser_window(
        object(), SimpleNamespace(new_cdp_session=new_cdp_session), object(), should_abort=lambda: aborted,
    ))
    assert result is None
    assert len(scripts) == {"before_hide": 0, "after_hide": 1, "during_poll": 2}[when]
    new_cdp_session.assert_not_awaited()


@pytest.mark.parametrize("platform", ["darwin", "linux"])
def test_cdp_minimize_and_retry_restore_after_animation(browser_login, monkeypatch, platform):
    runner = browser_login.runner
    monkeypatch.setattr("app.oauth_runner.sys", SimpleNamespace(platform=platform))
    sleep = AsyncMock()
    monkeypatch.setattr("app.oauth_runner.asyncio", SimpleNamespace(sleep=sleep))
    monkeypatch.setattr(runner, "_get_browser_pid", AsyncMock(return_value=101))
    jxa = AsyncMock(side_effect=[None, ""] if platform == "darwin" else [])
    monkeypatch.setattr(runner, "_run_jxa", jxa)
    cdp = SimpleNamespace(send=AsyncMock(side_effect=[
        {"windowId": 7}, {}, {}, {"bounds": {"windowState": "minimized"}},
        {}, {"bounds": {"windowState": "normal"}},
    ]), detach=AsyncMock())
    context = SimpleNamespace(new_cdp_session=AsyncMock(return_value=cdp))
    page = SimpleNamespace(bring_to_front=AsyncMock())

    async def test():
        handle = await runner._hide_browser_window(object(), context, page)
        assert handle == _WindowHandle(
            browser_pid=101 if platform == "darwin" else None,
            minimized_via_cdp=True, window_id=7, cdp_session=cdp,
        )
        await runner._reveal_browser_window(page, handle)

    asyncio.run(test())
    window = {"windowId": 7}
    restore = ("Browser.setWindowBounds", {**window, "bounds": {"windowState": "normal"}})
    assert [call.args for call in cdp.send.await_args_list] == [
        ("Browser.getWindowForTarget",),
        ("Browser.setWindowBounds", {**window, "bounds": {"windowState": "minimized"}}),
        restore, ("Browser.getWindowBounds", window), restore, ("Browser.getWindowBounds", window),
    ]
    sleep.assert_awaited_once_with(0.25)
    page.bring_to_front.assert_awaited_once()
    assert jxa.await_count == (2 if platform == "darwin" else 0)


@pytest.mark.parametrize("pid", [True, -1, 0, "123", None])
def test_invalid_browser_process_ids_are_never_interpolated(browser_login, monkeypatch, pid):
    runner = browser_login.runner
    monkeypatch.setattr("app.oauth_runner.sys", SimpleNamespace(platform="darwin"))
    cdp = SimpleNamespace(send=AsyncMock(return_value={"processInfo": [{"type": "browser", "id": pid}]}), detach=AsyncMock())
    browser = SimpleNamespace(new_browser_cdp_session=AsyncMock(return_value=cdp))
    jxa = AsyncMock()
    monkeypatch.setattr(runner, "_run_jxa", jxa)

    async def test():
        assert await runner._hide_browser_window(browser, object(), object()) is None
        await runner._reveal_browser_window(object(), _WindowHandle(browser_pid=pid))

    asyncio.run(test())
    cdp.detach.assert_awaited_once()
    jxa.assert_not_awaited()


@pytest.mark.parametrize("error", [OSError("Unavailable"), asyncio.CancelledError()])
def test_failed_or_cancelled_cdp_hide_detaches_session(browser_login, monkeypatch, error):
    runner = browser_login.runner
    monkeypatch.setattr("app.oauth_runner.sys", SimpleNamespace(platform="linux"))
    cdp = SimpleNamespace(
        send=AsyncMock(side_effect=[{"windowId": 7}, error]), detach=AsyncMock(),
    )
    context = SimpleNamespace(new_cdp_session=AsyncMock(return_value=cdp))
    if isinstance(error, asyncio.CancelledError):
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(runner._hide_browser_window(object(), context, object()))
    else:
        assert asyncio.run(runner._hide_browser_window(object(), context, object())) is None
    cdp.detach.assert_awaited_once()


@pytest.mark.parametrize("interrupt", ["timeout", "spawn", "communicate"])
def test_jxa_interrupt_kills_and_reaps_subprocess(browser_login, monkeypatch, interrupt):
    runner = browser_login.runner

    async def test():
        entered = asyncio.Event()
        killed = asyncio.Event()
        release_spawn = asyncio.Event()

        async def communicate():
            if interrupt == "communicate":
                entered.set()
            await killed.wait()
            return b"", b""

        proc = SimpleNamespace(communicate=communicate, kill=killed.set, wait=AsyncMock(return_value=-9))

        async def spawn(*args, **kwargs):
            assert args == ("osascript", "-l", "JavaScript", "-e", "example")
            assert kwargs == {"stdout": asyncio.subprocess.PIPE, "stderr": asyncio.subprocess.PIPE}
            if interrupt == "spawn":
                entered.set()
                await release_spawn.wait()
            return proc

        monkeypatch.setattr("app.oauth_runner.asyncio.create_subprocess_exec", spawn)
        if interrupt == "timeout":
            assert await runner._run_jxa("example", timeout=0) is None
        else:
            jxa = asyncio.create_task(runner._run_jxa("example"))
            await entered.wait()
            jxa.cancel()
            release_spawn.set()
            with pytest.raises(asyncio.CancelledError):
                await jxa
        assert killed.is_set()
        proc.wait.assert_awaited_once()

    asyncio.run(asyncio.wait_for(test(), 1))


@pytest.mark.parametrize("scenario", ["standalone", "turnstile", "inline", "manual", "unreadable_body"])
def test_banned_account_aborts_before_login_assistance(tmp_path: Path, scenario: str) -> None:
    class BannedPage(_FakePage):
        body_reads = 0
        input_lookups = 0

        async def inner_text(self, selector: str, timeout: int = 1000) -> str:
            self.body_reads += 1
            if scenario == "unreadable_body":
                raise TimeoutError("Body is unavailable during navigation")
            return await super().inner_text(selector, timeout)

        def locator(self, selector: str) -> _FakeLocator:
            self.input_lookups += 1
            return super().locator(selector)

    page = BannedPage(
        url=(f"{BANNED_PAGE_URL}?error_code=account_deactivated&request_id={BANNED_REQUEST_ID}"
             if scenario == "unreadable_body" else BANNED_PAGE_URL),
        body_text=BANNED_PAGE_BODY,
        frame_urls=["https://challenges.cloudflare.com/turnstile"] if scenario == "turnstile" else None,
        locators={
            'input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]': [
                _FakeElement(),
            ],
        } if scenario == "inline" else None,
    )
    runner = OAuthJobManager(StateStore(tmp_path / "state.json"))
    entry = AccountEntry(id="account", email="banned@example.com", password="password")

    async def test() -> None:
        future = asyncio.get_running_loop().create_future()
        with pytest.raises(AccountBanned) as exc_info:
            await asyncio.wait_for(runner._wait_and_assist_login(
                page=page, entry=entry, auto_fill=scenario != "manual",
                auto_confirm_consent=scenario != "manual", callback_future=future,
            ), timeout=1)
        assert exc_info.value.error_code == "account_deactivated"
        assert exc_info.value.request_id == BANNED_REQUEST_ID
        assert runner.get_status()["login_stage"] == "account_banned"
        assert page.body_reads == 1
        assert page.input_lookups == 0

    asyncio.run(test())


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
