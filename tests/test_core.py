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
from app.models import AccountCreateRequest, AccountUpdateRequest, Sub2APIConfig
from app.oauth_runner import parse_callback_url, parse_proxy_settings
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

    del_res = client.delete(f"/api/accounts/{entry_id}")
    assert del_res.status_code == 200
    assert client.delete(f"/api/accounts/{entry_id}").status_code == 404

    cb_res = client.post("/api/jobs/manual-callback", json={"callback_url": "http://localhost:1455/auth/callback?code=a&state=b"})
    assert cb_res.status_code == 409
