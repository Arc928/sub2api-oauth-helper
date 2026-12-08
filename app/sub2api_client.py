"""Async HTTP client for official Wei-Shaw/sub2api (v0.2.26+) Admin API."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any, Literal, Optional
from urllib.parse import parse_qs, urlparse

import httpx

_TRANSIENT_CONNECT_ERRORS = (httpx.ConnectError, httpx.ConnectTimeout)
_TRANSIENT_ANY_ERRORS = (
    httpx.ConnectError,
    httpx.ConnectTimeout,
    httpx.ReadError,
    httpx.ReadTimeout,
    httpx.WriteError,
    httpx.RemoteProtocolError,
)
OAUTH_OPERATION_KEY = "oauth_helper_operation_id"


def _format_httpx_error(exc: httpx.HTTPError) -> str:
    cls_name = type(exc).__name__
    msg = str(exc).strip()
    if msg:
        return f"请求 Sub2API 网络异常 ({cls_name}): {msg}"
    if exc.__cause__:
        return f"请求 Sub2API 网络异常 ({cls_name}): {exc.__cause__!r}"
    return f"请求 Sub2API 网络异常 ({cls_name})"


class Sub2APIError(Exception):
    """Error raised when Sub2API returns a non-success response or network failure."""

    def __init__(self, message: str, status_code: int = 0) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code


class UncertainRemoteResult(Sub2APIError):
    """The remote operation may have taken effect before its reply was lost."""


class Sub2APIClient:
    """Async Admin API client matching Wei-Shaw/sub2api v0.2.26+ endpoints."""

    def __init__(
        self,
        base_url: str,
        auth_mode: Literal["api_key", "bearer"],
        api_key: str,
        timeout: float = 45.0,
        transport: Optional[httpx.AsyncBaseTransport] = None,
        max_retries: int = 3,
    ) -> None:
        cleaned = base_url.strip().rstrip("/")
        if not cleaned:
            raise Sub2APIError("Sub2API 地址不能为空")
        try:
            parsed = urlparse(cleaned)
            valid_address = parsed.scheme in ("http", "https") and parsed.hostname and parsed.port != 0
        except ValueError:
            valid_address = False
        if not valid_address:
            raise Sub2APIError("Sub2API 地址无效，请填写完整的 HTTP 或 HTTPS 地址。")
        if not api_key.strip():
            raise Sub2APIError("Sub2API 管理员密钥 / Token 不能为空")

        self.base_url = cleaned
        self.auth_mode = auth_mode
        self.api_key = api_key.strip()
        self.timeout = httpx.Timeout(
            connect=min(20.0, timeout),
            read=timeout,
            write=min(30.0, timeout),
            pool=10.0,
        )
        self.transport = transport
        self.max_retries = max(1, max_retries)
        self._shared_client: Optional[httpx.AsyncClient] = None

    async def __aenter__(self) -> "Sub2APIClient":
        if self._shared_client is None:
            self._shared_client = self._build_client()
        return self

    async def __aexit__(self, *args: Any) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        if self._shared_client is not None:
            await self._shared_client.aclose()
            self._shared_client = None

    def _headers(self) -> dict[str, str]:
        if self.auth_mode == "bearer":
            return {"Authorization": f"Bearer {self.api_key}"}
        return {"x-api-key": self.api_key}

    def _build_client(self) -> httpx.AsyncClient:
        kwargs: dict[str, Any] = {
            "base_url": self.base_url,
            "headers": self._headers(),
            "timeout": self.timeout,
        }
        if self.transport is not None:
            kwargs["transport"] = self.transport
        return httpx.AsyncClient(**kwargs)

    @staticmethod
    def _extract_error_message(resp: httpx.Response, body: Any) -> str:
        if isinstance(body, dict):
            for key in ("detail", "message", "error", "reason"):
                val = body.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
        text = resp.text.strip()
        if text:
            return f"HTTP {resp.status_code}: {text[:240]}"
        return f"HTTP {resp.status_code}"

    @classmethod
    def _unwrap(cls, resp: httpx.Response) -> Any:
        try:
            body = resp.json()
        except ValueError:
            body = None

        if resp.status_code >= 400:
            raise Sub2APIError(
                cls._extract_error_message(resp, body),
                status_code=resp.status_code,
            )

        if isinstance(body, dict) and "code" in body:
            if body.get("code") != 0:
                raise Sub2APIError(
                    cls._extract_error_message(resp, body),
                    status_code=resp.status_code,
                )
            return body.get("data")
        return body

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: Optional[dict[str, Any]] = None,
        json_body: Optional[dict[str, Any]] = None,
        retry_on_read: bool = True,
    ) -> Any:
        attempts = self.max_retries if retry_on_read else 1
        for attempt in range(1, attempts + 1):
            try:
                if self._shared_client is not None:
                    resp = await self._shared_client.request(
                        method, path, params=params, json=json_body
                    )
                else:
                    async with self._build_client() as client:
                        resp = await client.request(
                            method, path, params=params, json=json_body
                        )
                if method == "DELETE" and 300 <= resp.status_code < 400:
                    raise Sub2APIError(f"Sub2API 删除请求返回了重定向（HTTP {resp.status_code}）。", resp.status_code)
                return self._unwrap(resp)
            except Sub2APIError as exc:
                if not retry_on_read and (exc.status_code >= 500 or exc.status_code == 408):
                    raise UncertainRemoteResult(exc.message, exc.status_code) from exc
                raise
            except httpx.HTTPError as exc:
                if attempt < attempts and isinstance(exc, _TRANSIENT_ANY_ERRORS):
                    await asyncio.sleep(0.6 * attempt)
                    continue
                if not retry_on_read and not isinstance(
                    exc, (*_TRANSIENT_CONNECT_ERRORS, httpx.PoolTimeout, httpx.UnsupportedProtocol,
                          httpx.LocalProtocolError, httpx.ProxyError)
                ):
                    raise UncertainRemoteResult(_format_httpx_error(exc)) from exc
                raise Sub2APIError(_format_httpx_error(exc)) from exc

        raise AssertionError("至少必须执行一次请求")

    async def _list_resource(self, resource: str) -> list[dict[str, Any]]:
        path = f"/api/v1/admin/{resource}"
        try:
            data = await self._request("GET", f"{path}/all")
        except Sub2APIError as exc:
            if exc.status_code not in (404, 405):
                raise
        else:
            if data is None:
                return []
            if isinstance(data, dict) and "items" in data and data["items"] is None and data.get("total") == 0:
                return []
            if isinstance(data, list) and all(isinstance(item, dict) for item in data):
                return data
            if isinstance(data, dict) and isinstance(data.get("items"), list):
                items = data["items"]
                if all(isinstance(item, dict) for item in items) and data.get("total", len(items)) == len(items):
                    return items
            else:
                raise Sub2APIError(f"{resource} 返回了无法识别的列表。")
        return await self._list_pages(path, {"page_size": 200}, resource)

    async def list_groups(self) -> list[dict[str, Any]]:
        return await self._list_resource("groups")

    async def list_proxies(self) -> list[dict[str, Any]]:
        return await self._list_resource("proxies")

    async def list_openai_accounts(
        self,
        search: str = "",
        page_size: int = 100,
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {
            "platform": "openai",
            "type": "oauth",
            "page_size": page_size,
            "lite": "true",
        }
        if search.strip():
            params["search"] = search.strip()
        return await self._list_pages("/api/v1/admin/accounts", params, "账号")

    async def _list_pages(self, path: str, params: dict[str, Any], resource: str) -> list[dict[str, Any]]:
        page_size = params["page_size"]
        accounts: dict[int, dict[str, Any]] = {}
        expected_total = None
        expected_pages = None
        expected_page_size = None
        for page in range(1, 10001):
            try:
                data = await self._request("GET", path, params={**params, "page": page})
            except Sub2APIError as exc:
                raise Sub2APIError(f"{resource}扫描未完成（第 {page} 页）：{exc.message}", exc.status_code) from exc
            items = data.get("items") if isinstance(data, dict) else data
            error = f"{resource}扫描未完成（第 {page} 页的分页数据异常），请重新查询。"
            meta = data if isinstance(data, dict) else {}
            reported_page = meta.get("page", page)
            total = meta.get("total", expected_total)
            pages = meta.get("pages", expected_pages)
            actual_size = meta.get("page_size", expected_page_size or page_size)
            if (
                page == 1 and reported_page == 1 and type(total) is int and total == 0
                and (items is None or items == []) and pages in (None, 0, 1)
            ):
                return []
            if (
                not isinstance(items, list)
                or reported_page != page
                or type(actual_size) is not int or actual_size < 1
                or len(items) > actual_size
                or (total is not None and (type(total) is not int or total < 0))
                or (pages is not None and (type(pages) is not int or pages < page))
                or (expected_total is not None and total != expected_total)
                or (expected_pages is not None and pages != expected_pages)
                or (expected_page_size is not None and actual_size != expected_page_size)
            ):
                raise Sub2APIError(error)
            expected_total, expected_pages, expected_page_size = total, pages, actual_size
            for item in items:
                account_id = item.get("id") if isinstance(item, dict) else None
                if type(account_id) is not int or account_id < 1 or account_id in accounts:
                    raise Sub2APIError(error)
                accounts[account_id] = item
            if total is not None:
                if len(accounts) > total or (len(accounts) < total and (not items or pages == page)):
                    raise Sub2APIError(error)
                if len(accounts) == total:
                    if pages is not None and pages != page:
                        raise Sub2APIError(error)
                    return list(accounts.values())
            elif pages is not None:
                if page == pages:
                    return list(accounts.values())
                if not items:
                    raise Sub2APIError(error)
            elif len(items) < actual_size:
                return list(accounts.values())
        raise Sub2APIError(f"{resource}扫描未完成（超过分页上限），请检查 Sub2API 分页。")

    @staticmethod
    def account_emails(account: dict[str, Any]) -> set[str]:
        records = (account, account.get("extra"), account.get("credentials"))
        emails = (record.get("email") for record in records if isinstance(record, dict))
        return {email.strip().casefold() for email in emails if isinstance(email, str) and email.strip()}

    async def find_openai_account_by_email(self, email: str) -> Optional[dict[str, Any]]:
        return self.match_account_email(await self.list_openai_accounts(page_size=200), email)

    @classmethod
    def match_account_email(cls, accounts: list[dict[str, Any]], email: str) -> Optional[dict[str, Any]]:
        target = email.strip().casefold()
        if not target:
            return None
        matches = [account for account in accounts if target in cls.account_emails(account)]
        if len(matches) > 1:
            candidates = "、".join(f"#{item['id']} {item.get('name') or '未命名'}" for item in matches)
            raise Sub2APIError(f"邮箱 {email} 匹配多个 OpenAI OAuth 账号：{candidates}。请指定目标账号 ID。", 409)
        return matches[0] if matches else None

    async def get_openai_account(self, account_id: int) -> dict[str, Any]:
        data = await self._request("GET", f"/api/v1/admin/accounts/{account_id}")
        if (
            not isinstance(data, dict)
            or data.get("id") != account_id
            or data.get("platform") != "openai"
            or data.get("type") != "oauth"
        ):
            raise Sub2APIError(f"目标 #{account_id} 的 ID、平台或类型不符，需要 OpenAI OAuth 账号。")
        return data

    async def delete_openai_account(self, account_id: int) -> bool:
        try:
            await self._request("DELETE", f"/api/v1/admin/accounts/{account_id}", retry_on_read=False)
        except Sub2APIError as exc:
            if exc.status_code == 404:
                return False
            raise
        return True

    async def generate_openai_auth_url(
        self,
        proxy_id: Optional[int] = None,
        redirect_uri: str = "",
    ) -> dict[str, str]:
        payload: dict[str, Any] = {}
        if proxy_id is not None:
            payload["proxy_id"] = proxy_id
        if redirect_uri.strip():
            payload["redirect_uri"] = redirect_uri.strip()

        data = await self._request(
            "POST",
            "/api/v1/admin/openai/generate-auth-url",
            json_body=payload,
        )
        if not isinstance(data, dict) or not data.get("auth_url") or not data.get("session_id"):
            raise Sub2APIError("Sub2API 返回的授权 URL 数据格式无效")

        auth_url = str(data["auth_url"])
        session_id = str(data["session_id"])
        parsed = urlparse(auth_url)
        state = (parse_qs(parsed.query).get("state") or [""])[0]
        if not state:
            raise Sub2APIError("Sub2API 返回的 auth_url 中缺少 state 参数")

        return {
            "auth_url": auth_url,
            "session_id": session_id,
            "state": state,
        }

    async def exchange_openai_code(
        self,
        *,
        session_id: str,
        code: str,
        state: str,
        proxy_id: Optional[int] = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "session_id": session_id,
            "code": code.strip(),
            "state": state.strip(),
        }
        if proxy_id is not None:
            payload["proxy_id"] = proxy_id

        data = await self._request(
            "POST",
            "/api/v1/admin/openai/exchange-code",
            json_body=payload,
            retry_on_read=False,
        )
        if not isinstance(data, dict) or not data.get("access_token"):
            raise UncertainRemoteResult("Sub2API 兑换回执无效，无法确认授权码是否已被使用。")
        return data

    @staticmethod
    def build_credentials(token_info: dict[str, Any]) -> dict[str, Any]:
        """Build Sub2API OpenAI OAuth credentials matching BuildAccountCredentials."""
        creds: dict[str, Any] = {}
        access_token = token_info.get("access_token")
        if access_token:
            creds["access_token"] = access_token

        expires_at = token_info.get("expires_at")
        if isinstance(expires_at, (int, float)) and expires_at > 0:
            creds["expires_at"] = datetime.fromtimestamp(
                int(expires_at), tz=timezone.utc
            ).strftime("%Y-%m-%dT%H:%M:%SZ")
        elif isinstance(expires_at, str) and expires_at.strip():
            creds["expires_at"] = expires_at.strip()

        optional_keys = (
            "refresh_token",
            "id_token",
            "email",
            "chatgpt_account_id",
            "chatgpt_user_id",
            "organization_id",
            "plan_type",
            "subscription_expires_at",
            "client_id",
        )
        for key in optional_keys:
            val = token_info.get(key)
            if isinstance(val, str):
                if val.strip():
                    creds[key] = val.strip()
            elif val is not None:
                creds[key] = val

        return creds

    @staticmethod
    def build_extra_info(token_info: dict[str, Any]) -> Optional[dict[str, str]]:
        """Build extra metadata matching useOpenAIOAuth.ts buildExtraInfo."""
        extra: dict[str, str] = {}
        for key in ("email", "name", "privacy_mode"):
            val = token_info.get(key)
            if isinstance(val, str) and val.strip():
                extra[key] = val.strip()
        return extra or None

    async def apply_oauth_credentials(
        self,
        account_id: int,
        token_info: dict[str, Any],
        *,
        enable_schedulable: bool = True,
        operation_id: str = "",
    ) -> dict[str, Any]:
        creds = self.build_credentials(token_info)
        extra = self.build_extra_info(token_info) or {}
        if operation_id:
            extra[OAUTH_OPERATION_KEY] = operation_id
        payload: dict[str, Any] = {
            "type": "oauth",
            "credentials": creds,
        }
        if extra:
            payload["extra"] = extra

        updated = await self._request(
            "POST",
            f"/api/v1/admin/accounts/{account_id}/apply-oauth-credentials",
            json_body=payload,
            retry_on_read=False,
        )
        if operation_id and (not isinstance(updated, dict) or updated.get("id") != account_id):
            raise UncertainRemoteResult("Sub2API 更新回执缺少预期账号 ID。")
        result = updated if isinstance(updated, dict) else {"id": account_id}

        if enable_schedulable:
            try:
                sched_res = await self.enable_account_scheduling(account_id)
                if isinstance(sched_res, dict):
                    result = sched_res
            except Sub2APIError as exc:
                result["_schedulable_warning"] = exc.message

        return result

    async def enable_account_scheduling(self, account_id: int) -> dict[str, Any]:
        data = await self._request(
            "POST",
            f"/api/v1/admin/accounts/{account_id}/schedulable",
            json_body={"schedulable": True},
            retry_on_read=False,
        )
        if not isinstance(data, dict) or data.get("id") != account_id or data.get("schedulable") is not True:
            raise Sub2APIError("Sub2API 尚未确认开启调度。")
        return data

    async def create_openai_account(
        self,
        token_info: dict[str, Any],
        *,
        operation_id: str,
        name: str,
        proxy_id: int | None,
        concurrency: int,
        priority: int,
        group_ids: list[int],
    ) -> int:
        extra = self.build_extra_info(token_info) or {}
        extra[OAUTH_OPERATION_KEY] = operation_id
        payload = {
            "name": name,
            "platform": "openai",
            "type": "oauth",
            "credentials": self.build_credentials(token_info),
            "extra": extra,
            "concurrency": concurrency,
            "priority": priority,
            "group_ids": group_ids,
        }
        if proxy_id is not None:
            payload["proxy_id"] = proxy_id
        data = await self._request("POST", "/api/v1/admin/accounts", json_body=payload, retry_on_read=False)
        account_id = data.get("id") if isinstance(data, dict) else None
        if type(account_id) is not int or account_id < 1:
            raise UncertainRemoteResult("Sub2API 创建回执缺少有效账号 ID。")
        return account_id

    async def create_account_from_oauth(
        self,
        *,
        session_id: str,
        code: str,
        state: str,
        name: str = "",
        proxy_id: Optional[int] = None,
        concurrency: int = 3,
        priority: int = 50,
        group_ids: Optional[list[int]] = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "session_id": session_id,
            "code": code.strip(),
            "state": state.strip(),
            "concurrency": concurrency,
            "priority": priority,
            "group_ids": list(group_ids or []),
        }
        if name.strip():
            payload["name"] = name.strip()
        if proxy_id is not None:
            payload["proxy_id"] = proxy_id

        created = await self._request(
            "POST",
            "/api/v1/admin/openai/create-from-oauth",
            json_body=payload,
            retry_on_read=False,
        )
        return created if isinstance(created, dict) else {}
