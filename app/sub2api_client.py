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
        retryable = _TRANSIENT_ANY_ERRORS if retry_on_read else _TRANSIENT_CONNECT_ERRORS
        last_exc: Optional[httpx.HTTPError] = None

        for attempt in range(1, self.max_retries + 1):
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
                return self._unwrap(resp)
            except retryable as exc:
                last_exc = exc
                if attempt < self.max_retries:
                    # Drop possibly broken pooled connection before retrying
                    if self._shared_client is not None:
                        await self.aclose()
                        self._shared_client = self._build_client()
                    await asyncio.sleep(0.6 * attempt)
                    continue
                raise Sub2APIError(_format_httpx_error(exc)) from exc
            except httpx.HTTPError as exc:
                raise Sub2APIError(_format_httpx_error(exc)) from exc

        raise Sub2APIError(_format_httpx_error(last_exc))  # pragma: no cover

    @staticmethod
    def _extract_items(data: Any) -> list[dict[str, Any]]:
        if isinstance(data, list):
            return [item for item in data if isinstance(item, dict)]
        if isinstance(data, dict):
            items = data.get("items")
            if isinstance(items, list):
                return [item for item in items if isinstance(item, dict)]
        return []

    async def list_groups(self) -> list[dict[str, Any]]:
        try:
            data = await self._request("GET", "/api/v1/admin/groups/all")
            return self._extract_items(data)
        except Sub2APIError as exc:
            if exc.status_code not in (404, 405):
                raise
        data = await self._request(
            "GET",
            "/api/v1/admin/groups",
            params={"page": 1, "page_size": 200},
        )
        return self._extract_items(data)

    async def list_proxies(self) -> list[dict[str, Any]]:
        try:
            data = await self._request("GET", "/api/v1/admin/proxies/all")
            return self._extract_items(data)
        except Sub2APIError as exc:
            if exc.status_code not in (404, 405):
                raise
        data = await self._request(
            "GET",
            "/api/v1/admin/proxies",
            params={"page": 1, "page_size": 200},
        )
        return self._extract_items(data)

    async def list_openai_accounts(
        self,
        search: str = "",
        page_size: int = 100,
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {
            "platform": "openai",
            "type": "oauth",
            "page": 1,
            "page_size": page_size,
            "lite": "true",
        }
        if search.strip():
            params["search"] = search.strip()
        data = await self._request("GET", "/api/v1/admin/accounts", params=params)
        return self._extract_items(data)

    @staticmethod
    def _match_account_email(account: dict[str, Any], target_email: str) -> bool:
        target = target_email.strip().lower()
        if not target:
            return False
        candidates: list[str] = []
        for field in ("email", "name"):
            val = account.get(field)
            if isinstance(val, str):
                candidates.append(val)
        extra = account.get("extra")
        if isinstance(extra, dict):
            val = extra.get("email")
            if isinstance(val, str):
                candidates.append(val)
        creds = account.get("credentials")
        if isinstance(creds, dict):
            val = creds.get("email")
            if isinstance(val, str):
                candidates.append(val)
        return any(c.strip().lower() == target for c in candidates)

    async def find_openai_account_by_email(self, email: str) -> Optional[dict[str, Any]]:
        target = email.strip()
        if not target:
            return None

        # Fetch lightweight OpenAI OAuth list in one call first (Sub2API's `search`
        # matches account display `name` like "plus", not `extra.email`).
        first_page = await self.list_openai_accounts(search="", page_size=200)
        for item in first_page:
            if self._match_account_email(item, target):
                return item

        # Only do a secondary search call if the first page was saturated (200+ accounts).
        if len(first_page) >= 200:
            searched = await self.list_openai_accounts(search=target, page_size=50)
            for item in searched:
                if self._match_account_email(item, target):
                    return item
        return None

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
        if not isinstance(data, dict):
            raise Sub2APIError("Sub2API exchange-code 返回格式无效")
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
    ) -> dict[str, Any]:
        creds = self.build_credentials(token_info)
        extra = self.build_extra_info(token_info)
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
        )
        result = updated if isinstance(updated, dict) else {"id": account_id}

        if enable_schedulable:
            try:
                sched_res = await self._request(
                    "POST",
                    f"/api/v1/admin/accounts/{account_id}/schedulable",
                    json_body={"schedulable": True},
                )
                if isinstance(sched_res, dict):
                    result = sched_res
            except Sub2APIError as exc:
                result["_schedulable_warning"] = exc.message

        return result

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
