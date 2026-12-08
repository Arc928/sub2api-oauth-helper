"""Playwright-assisted OAuth login manager with strict human-verification boundaries."""

from __future__ import annotations

import asyncio
from collections import Counter
from contextlib import asynccontextmanager, suppress
from dataclasses import asdict, dataclass, field
from datetime import datetime
from functools import partial
from math import ceil
import re
import sys
from time import monotonic
from typing import Any, AsyncIterator, Awaitable, Callable, Coroutine, Optional, TypeVar
from urllib.parse import parse_qs, urlparse
from uuid import uuid4

from playwright.async_api import Browser, BrowserContext, Page, Route, async_playwright

from app.models import AccountEntry, BatchItem, BatchSnapshot, RunResult, Sub2APIConfig
from app.storage import StateStore, StorageError
from app.sub2api_client import OAUTH_OPERATION_KEY, Sub2APIClient, Sub2APIError, UncertainRemoteResult
from app.totp_utils import generate_totp

_DEFAULT_CALLBACK = "http://localhost:1455/auth/callback"
T = TypeVar("T")


class LoginCancelled(Exception):
    """The user requested cancellation before an account write."""


class LoginSkipped(LoginCancelled):
    """The user skipped the current account."""


@dataclass
class _WindowHandle:
    browser_pid: int | None = None
    hidden_via_macos: bool = False
    minimized_via_cdp: bool = False
    window_id: int | None = None
    cdp_session: Any = None


class AccountBanned(Exception):
    """OpenAI reported that the account is unavailable."""

    def __init__(self, message: str, *, error_code: str = "", request_id: str = "") -> None:
        super().__init__(message)
        self.error_code = error_code
        self.request_id = request_id


@dataclass(frozen=True)
class BannedAccountInfo:
    message: str
    error_code: str = ""
    request_id: str = ""


_BANNED_ERROR_CODES = (
    "account_deactivated", "user_deactivated", "account_deleted", "account_suspended",
    "account_banned", "user_suspended", "user_banned",
)
_BANNED_ERROR_CODE_RE = re.compile(
    rf"\berror_code\s*[:=]\s*({'|'.join(_BANNED_ERROR_CODES)})\b", re.IGNORECASE
)
_REQUEST_ID_RE = re.compile(r"\brequest_id\s*[:=]\s*([a-z0-9-]+)\b", re.IGNORECASE)
_CJK_WORD_BREAK_RE = re.compile(r"(?<=[\u3400-\u9fff]) (?=[\u3400-\u9fff])")
_BANNED_ACCOUNT_PHRASES = (
    "该账户已被删除或停用", "此账户已被删除或停用", "该账号已被删除或停用", "此账号已被删除或停用",
    "您的账户已被停用", "你的账户已被停用", "该账户已被停用", "此账户已被停用",
    "您的账号已被停用", "你的账号已被停用", "该账号已被停用", "此账号已被停用",
    "您的账户已被封禁", "你的账户已被封禁", "该账户已被封禁", "此账户已被封禁",
    "您的账号已被封禁", "你的账号已被封禁", "该账号已被封禁", "此账号已被封禁",
    "该账户已被永久封禁", "您的账户已被暂停", "你的账户已被暂停", "您的账号已被暂停", "你的账号已被暂停",
    "該帳戶已被刪除或停用", "此帳戶已被刪除或停用", "該帳號已被刪除或停用", "此帳號已被刪除或停用",
    "您的帳戶已被停用", "你的帳戶已被停用", "該帳戶已被停用", "此帳戶已被停用",
    "您的帳號已被停用", "你的帳號已被停用", "您的帳戶已被封鎖", "你的帳戶已被封鎖", "該帳戶已被封鎖",
    "您的帳戶已被暫停", "你的帳戶已被暫停",
    "because it has been deleted or deactivated",
    "account has been deleted or deactivated",
    "account has been deactivated", "account is deactivated", "account was deactivated",
    "user has been deactivated", "account has been suspended", "account is suspended",
    "account has been disabled", "account has been terminated", "account has been banned",
    "account is banned", "your account was deleted", "this account has been deleted",
)


def detect_banned_account_error(url: str, body_text: str) -> BannedAccountInfo | None:
    """Recognize explicit account bans in login pages and OAuth errors."""
    body = " ".join((body_text or "").split())
    try:
        params = parse_qs(urlparse(url).query)
    except ValueError:
        params = {}

    code_match = _BANNED_ERROR_CODE_RE.search(body)
    error_code = code_match.group(1).lower() if code_match else ""
    if not error_code:
        url_codes = (
            value.strip().lower()
            for key in ("error", "error_code", "error_description")
            for value in params.get(key, ())
        )
        error_code = next((code for code in url_codes if code in _BANNED_ERROR_CODES), "")
    if not error_code:
        descriptions = [" ".join(value.split()) for value in params.get("error_description", ())]
        texts = [_CJK_WORD_BREAK_RE.sub("", value.lower()) for value in (body, *descriptions)]
        if not any(phrase in candidate for candidate in texts for phrase in _BANNED_ACCOUNT_PHRASES):
            return None

    request_match = _REQUEST_ID_RE.search(body)
    request_id = request_match.group(1) if request_match else next((
        value for value in params.get("request_id", ()) if re.fullmatch(r"[a-z0-9-]+", value, re.IGNORECASE)
    ), "")
    diagnostics = [error_code, f"request_id: {request_id}" if request_id else ""]
    message = "OpenAI 账号已被删除或停用"
    if details := "，".join(filter(None, diagnostics)):
        message += f"（{details}）"
    return BannedAccountInfo(message, error_code, request_id)


def _callback_destination(url: str) -> tuple[str, str | None, int, str]:
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username is not None or parsed.fragment:
        raise ValueError("请粘贴浏览器地址栏中的完整 OAuth 回调 URL。")
    port = parsed.port if parsed.port is not None else (443 if parsed.scheme == "https" else 80)
    return parsed.scheme, parsed.hostname, port, parsed.path


@dataclass
class CallbackSession:
    run_id: str
    entry_id: str
    state: str
    redirect_uri: str
    future: asyncio.Future[tuple[str, str]]

    def accept(self, url: str) -> bool:
        if _callback_destination(url) != _callback_destination(self.redirect_uri):
            raise ValueError("回调地址与当前授权会话的回调地址不一致。")
        params = parse_qs(urlparse(url).query, keep_blank_values=True)
        if params.get("state") != [self.state]:
            raise ValueError("回调 state 与当前账号的授权会话不一致，请使用当前浏览器窗口的回调。")
        if any(value.strip() for value in params.get("error", [])):
            banned = detect_banned_account_error(url, "")
            if banned is not None:
                self.future.set_exception(AccountBanned(
                    banned.message, error_code=banned.error_code, request_id=banned.request_id
                ))
                return False
            try:
                parse_callback_url(url)
            except ValueError as exc:
                self.future.set_exception(exc)
                return False
        if len(params.get("code", ())) != 1:
            raise ValueError("回调 URL 必须包含一个有效的 code 参数。")
        self.future.set_result(parse_callback_url(url))
        return True

_CALLBACK_HTML = """<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>已捕获 OAuth 回调</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #141210;
      color: #f3ede6;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
    }
    .card {
      max-width: 460px;
      padding: 28px 32px;
      border-radius: 14px;
      background: #1f1c18;
      border: 1px solid #3a332b;
      text-align: center;
    }
    h1 { margin: 0 0 10px; font-size: 20px; color: #4ade80; }
    p { margin: 0; font-size: 14px; color: #c7beb4; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <h1>已成功捕获 OpenAI OAuth 授权回调</h1>
    <p>正在自动交换令牌并写入你的 Sub2API 中转站，此窗口将在完成后自动关闭。</p>
  </div>
</body>
</html>
"""

_CHALLENGE_IFRAME_MARKERS = (
    "challenges.cloudflare.com",
    "turnstile",
    "hcaptcha",
    "recaptcha",
    "arkoselabs",
    "funcaptcha",
)

_CHALLENGE_TEXT_MARKERS = (
    "verify you are human",
    "verify that you are human",
    "performing security verification",
    "checking your browser",
    "just a moment",
    "human verification",
    "complete the security check",
    "请完成人机验证",
    "确认您是真人",
    "正在验证您是否是真人",
    "验证您是真人",
    "确认您不是机器人",
    "正在检查您的浏览器",
)

_CHALLENGE_TITLE_MARKERS = ("just a moment", "attention required! | cloudflare", "checking your browser")
_CHALLENGE_PLATFORM_PATH = "/cdn-cgi/challenge-platform"
_SHOW_BROWSER_REASON = "收到手动显示请求，正在将 Chrome 窗口切到前台。"
_NAVIGATION_URL_RE = re.compile(r"""https?://[^\s"'<>]+""", re.IGNORECASE)
_OAUTH_PARAMETER_RE = re.compile(r"""\b(code|state|code_challenge)=[^\s"'<>;&]+""", re.IGNORECASE)


def _format_navigation_error(exc: Exception) -> str:
    detail = next((line.strip() for line in str(exc).splitlines() if line.strip()), "")
    detail = _NAVIGATION_URL_RE.sub(lambda match: re.split(r"[?#]", match[0], maxsplit=1)[0], detail)
    detail = _OAUTH_PARAMETER_RE.sub(r"\1=[redacted]", detail)[:160]
    suffix = f"（{detail}）" if detail else ""
    return f"打开授权页面失败（加载页面）：{type(exc).__name__}{suffix}。"

_EMAIL_OTP_MARKERS = (
    "check your email",
    "sent a code",
    "verify your email",
    "enter the code we sent",
    "emailed a code",
    "检查您的邮箱",
    "邮箱验证码",
    "已向您的邮箱发送",
)

_TOTP_TEXT_MARKERS = (
    "authenticator",
    "two-factor",
    "2fa",
    "one-time code",
    "verification code",
    "身份验证器",
    "两步验证",
    "动态验证码",
)

_WORKSPACE_CONSENT_URL_MARKERS = (
    "/consent",
    "/workspace",
    "select-workspace",
    "choose-workspace",
)

_NON_CONSENT_URL_MARKERS = (
    "/log-in",
    "/login",
    "/sign-up",
    "/signup",
    "/create-account",
    "/reset-password",
    "/email-verification",
    "/mfa",
    "/challenge",
    "/about-you",
    "/error",
)

_LOGIN_FORM_GUARD_MARKERS = (
    "log in or sign up",
    "create an account",
    "don't have an account",
    "forgot password",
    "enter your password",
    "登录或注册",
    "创建账户",
    "没有账户",
    "忘记密码",
    "输入密码",
)

_CONSENT_ERROR_MARKERS = (
    "something went wrong",
    "an error occurred",
    "access denied",
    "policy_denied",
    "try again",
    "出了点问题",
    "发生错误",
    "请重试",
    "拒绝访问",
    "无权访问",
)

_WORKSPACE_CONSENT_MARKERS = (
    "choose a workspace",
    "choose workspace",
    "select a workspace",
    "select workspace",
    "which workspace",
    "pick a workspace",
    "would like to access",
    "grant access",
    "allow access",
    "authorize",
    "sign in to codex",
    "continue to codex",
    "use chatgpt to sign in",
    "sign in with chatgpt",
    "使用 chatgpt 登录",
    "使用 chatgpt 登入",
    "通过 chatgpt 登录",
    "登录到 codex",
    "登录 codex",
    "选择工作区",
    "选择一个工作区",
    "选择要使用的工作区",
    "選擇工作區",
    "選擇一個工作區",
    "工作空间",
    "工作空間",
    "默认工作区",
    "授权访问",
    "授權存取",
    "授予权限",
    "授予權限",
    "允许访问",
    "请求访问",
)

_CONFIRM_BUTTON_TEXT_RE = re.compile(
    r"^(?:"
    r"continue|continue to .+|"
    r"authorize|allow|allow access|grant access|confirm|"
    r"继续|繼續|继续授权|繼續授權|授权并继续|授權並繼續|继续前往.+|"
    r"授权|授權|允许|允許|确认|確認"
    r")$",
    re.IGNORECASE,
)

_NON_SUBMIT_BUTTON_ROLES = frozenset({"radio", "option", "tab", "menuitem", "checkbox", "switch"})
_MAX_AUTO_CONFIRM_CLICKS = 3
_MAX_AUTO_CONFIRM_ERRORS = 3


def is_confirm_button_text(text: str) -> bool:
    """Return True only for exact primary continue/authorize button labels."""
    normalized = " ".join((text or "").split())
    if not normalized:
        return False
    return bool(_CONFIRM_BUTTON_TEXT_RE.fullmatch(normalized))


def is_workspace_or_consent_page(url: str, body_text: str) -> bool:
    """Return True when the current URL/body looks like an OAuth workspace or consent screen."""
    parsed = urlparse(url or "")
    path = (parsed.path or "").lower()
    text = (body_text or "").lower()

    if any(marker in path for marker in _NON_CONSENT_URL_MARKERS):
        return False
    if any(marker in text for marker in _LOGIN_FORM_GUARD_MARKERS):
        return False
    if any(marker in path for marker in _WORKSPACE_CONSENT_URL_MARKERS):
        return True
    return any(marker in text for marker in _WORKSPACE_CONSENT_MARKERS)


def _page_confirm_fingerprint(url: str, body_text: str) -> tuple[str, str]:
    parsed = urlparse(url or "")
    route_key = f"{parsed.netloc.lower()}{parsed.path.lower()}"
    text_key = " ".join((body_text or "").lower().split())[:400]
    return route_key, text_key


def _is_same_confirm_screen(prev: tuple[str, str], curr: tuple[str, str]) -> bool:
    """Treat identical screens or same-route screens with appended inline text as unchanged."""
    if prev == curr:
        return True
    prev_route, prev_text = prev
    curr_route, curr_text = curr
    if prev_route == curr_route and len(prev_text) >= 12:
        return curr_text.startswith(prev_text[:120])
    return False


def parse_callback_url(raw_input: str) -> tuple[str, str]:
    """Extract (code, state) from a callback URL or raw query string."""
    text = (raw_input or "").strip()
    if not text:
        raise ValueError("回调 URL 不能为空")

    if text.startswith(("http://", "https://")):
        query_str = urlparse(text).query
    elif "?" in text:
        query_str = text.split("?", 1)[1]
    else:
        query_str = text.lstrip("?")

    params = parse_qs(query_str)
    if "error" in params:
        err = (params.get("error") or [""])[0]
        desc = (params.get("error_description") or [""])[0]
        detail = f"{err}: {desc}".strip(": ")
        raise ValueError(f"OpenAI 授权返回错误: {detail}")

    code = (params.get("code") or [""])[0].strip()
    state = (params.get("state") or [""])[0].strip()
    if not code or not state:
        raise ValueError("回调 URL 中缺少 code 或 state 参数")
    return code, state


def parse_proxy_settings(proxy_url: str) -> Optional[dict[str, str]]:
    """Parse http/socks5 proxy URL into Playwright proxy dictionary."""
    raw = (proxy_url or "").strip()
    if not raw:
        return None
    parsed = urlparse(raw)
    if parsed.scheme not in ("http", "https", "socks4", "socks5", "socks5h") or not parsed.hostname:
        raise ValueError("本地浏览器代理格式无效，请填写 http:// 或 socks5:// 地址。")
    port = f":{parsed.port}" if parsed.port else ""
    server = f"{parsed.scheme}://{parsed.hostname}{port}"
    cfg: dict[str, str] = {"server": server}
    if parsed.username is not None:
        cfg["username"] = parsed.username
    if parsed.password is not None:
        cfg["password"] = parsed.password
    return cfg


@dataclass
class JobState:
    """In-memory snapshot of the currently running or most recent OAuth job."""

    running: bool = False
    step: str = "idle"
    waiting_reason: str = ""
    current_entry_id: str = ""
    current_email: str = ""
    current_index: int = 0
    pending_entry_ids: list[str] = field(default_factory=list)
    total_count: int = 0
    completed_count: int = 0
    failed_count: int = 0
    banned_count: int = 0
    run_id: str = ""
    cancelled_count: int = 0
    skipped_count: int = 0
    reconcile_count: int = 0
    events: list[dict[str, Any]] = field(default_factory=list)
    items: list[BatchItem] = field(default_factory=list)
    missing_ids: list[str] = field(default_factory=list)
    duplicate_ids: list[str] = field(default_factory=list)
    blocked_ids: list[str] = field(default_factory=list)
    login_stage: str = ""
    browser_visible: bool = False


@dataclass
class BannedAccountDeletion:
    entry_id: str
    email: str
    account_id: int | None
    local_deleted: bool = False
    remote_status: str = ""
    message: str = ""


class OAuthJobManager:
    """Runs OAuth login jobs in isolated browser sessions."""

    def __init__(self, store: StateStore) -> None:
        self.store = store
        self._state = JobState()
        self._task: Optional[asyncio.Task[None]] = None
        self._cancel_event = asyncio.Event()
        self._callback: CallbackSession | None = None
        self._show_browser_event: asyncio.Event | None = None
        self._interruptible_task: asyncio.Task[Any] | None = None
        self._current_entry: AccountEntry | None = None
        self._pending_saves: dict[str, tuple[RunResult, str]] = {}
        self._maintenance = asyncio.Lock()
        self._batch_base_url = ""
        self._catalog: list[dict[str, Any]] | None = None
        self._skip_requested = False
        self._closing = False
        self._log_id = 0
        self._deadline: float | None = None
        self._load_batch(store.get_batch())

    def _log(self, msg: str) -> None:
        ts = datetime.now().strftime("%H:%M:%S")
        self._log_id += 1
        self._state.events.append({"id": self._log_id, "time": ts, "message": msg})
        if len(self._state.events) > 200:
            del self._state.events[0]

    def get_status(self, after_log_id: int | None = None) -> dict[str, Any]:
        helper: Optional[dict[str, Any]] = None
        if self._state.running:
            entry = self._current_entry
            if entry is not None:
                totp_info: Optional[dict[str, Any]] = None
                if entry.totp_secret:
                    try:
                        totp_info = generate_totp(entry.totp_secret)
                    except ValueError:
                        totp_info = None
                helper = {
                    "entry_id": entry.id,
                    "email": entry.email,
                    "password": entry.password,
                    "has_totp": bool(entry.totp_secret),
                    "totp": totp_info,
                    "mode": entry.mode,
                    "target_account_id": entry.target_account_id,
                }
        events = self._state.events
        logs_reset = after_log_id is not None and (
            after_log_id > self._log_id or bool(events and after_log_id < events[0]["id"] - 1)
        )
        if after_log_id is not None and not logs_reset:
            events = [event for event in events if event["id"] > after_log_id]
        return {
            "running": self._state.running,
            "step": self._state.step,
            "waiting_reason": self._state.waiting_reason,
            "current_entry_id": self._state.current_entry_id,
            "current_email": self._state.current_email,
            "current_index": self._state.current_index,
            "pending_entry_ids": list(self._state.pending_entry_ids),
            "total_count": self._state.total_count,
            "completed_count": self._state.completed_count,
            "failed_count": self._state.failed_count,
            "banned_count": self._state.banned_count,
            "logs": [f"[{event['time']}] {event['message']}" for event in events],
            "events": list(events),
            "log_cursor": self._log_id,
            "logs_reset": logs_reset,
            "items": [item.model_dump() for item in self._state.items],
            "missing_ids": self._state.missing_ids,
            "duplicate_ids": self._state.duplicate_ids,
            "blocked_ids": self._state.blocked_ids,
            "can_skip": self._interruptible_task is not None and not self._interruptible_task.done()
                and not self._skip_requested
                and not self._cancel_event.is_set(),
            "login_stage": self._state.login_stage,
            "browser_visible": self._state.browser_visible,
            "can_show_browser": self._can_show_browser(),
            "wait_remaining_seconds": max(0, ceil(self._deadline - monotonic())) if self._deadline is not None else None,
            "can_extend_wait": self._can_extend_wait(),
            "helper": helper,
            "run_id": self._state.run_id,
            "accepts_callback": self._accepts_manual_callback(),
            "cancelled_count": self._state.cancelled_count,
            "skipped_count": self._state.skipped_count,
            "reconcile_count": self._state.reconcile_count,
            "pending_saves": {
                entry_id: {"result": result.model_dump(), "error": error}
                for entry_id, (result, error) in self._pending_saves.items()
            },
        }

    async def start(self, entry_ids: list[str]) -> None:
        async with self._maintenance:
            await self._start(entry_ids)

    async def _start(self, entry_ids: list[str], *, retrying: bool = False, excluded: list[str] | None = None) -> None:
        if self._closing:
            raise RuntimeError("服务正在关闭，请重启后继续。")
        if self._state.running:
            raise RuntimeError("已有登录任务正在运行，请先等待完成或点击取消")

        def snapshot() -> tuple[Sub2APIConfig, list[AccountEntry]]:
            self.store.require_writable()
            return self.store.get_config(), self.store.list_accounts()

        config, entries_snapshot = await self.store.run(snapshot)
        if not config.base_url or not config.api_key:
            raise ValueError("请先填写并保存 Sub2API 地址与管理员密钥 / Token")

        by_id = {entry.id: entry for entry in entries_snapshot}
        unique_ids = list(dict.fromkeys(entry_ids))
        duplicate_ids = [eid for eid, count in Counter(entry_ids).items() if count > 1]
        missing_ids = [eid for eid in unique_ids if eid not in by_id]
        entries = [by_id[eid] for eid in unique_ids if eid in by_id]
        blocked_ids = []
        for entry in entries:
            if entry.id in self._pending_saves or (entry.run_result and entry.run_result.status == "reconcile_required"):
                if not retrying:
                    raise RuntimeError(f"{entry.email} 有待保存或待核对的结果，请先在账号列表中处理。")
                blocked_ids.append(entry.id)
        entries = [entry for entry in entries if entry.id not in blocked_ids]
        if not entries:
            if blocked_ids:
                raise RuntimeError("待执行条目有待保存或待核对结果，请先处理这些账号。")
            raise ValueError(f"未找到可执行的账号条目。缺失 ID：{'、'.join(missing_ids) or '无'}")
        blocked_ids.extend(excluded or [])

        batch = BatchSnapshot(
            run_id=uuid4().hex, base_url=config.base_url,
            items=[BatchItem(entry_id=entry.id, email=entry.email) for entry in entries],
            missing_ids=missing_ids, duplicate_ids=duplicate_ids, blocked_ids=blocked_ids,
        )
        await self.store.run(self.store.save_batch, batch)
        if self._closing:
            self._load_batch(batch)
            raise RuntimeError("服务正在关闭。批次已保存，可在重启后继续。")
        self._cancel_event = asyncio.Event()
        self._catalog = None
        self._state = JobState(
            running=True,
            step="launching",
            current_entry_id=entries[0].id,
            current_email=entries[0].email,
            current_index=1,
            pending_entry_ids=[entry.id for entry in entries[1:]],
            total_count=len(entries),
            run_id=batch.run_id,
            items=batch.items,
            missing_ids=missing_ids, duplicate_ids=duplicate_ids, blocked_ids=blocked_ids,
        )
        self._batch_base_url = batch.base_url
        self._log(f"开始执行 OAuth 登录任务，共 {len(entries)} 个账号")
        self._task = asyncio.create_task(self._run_queue(entries, config))

    def _load_batch(self, batch: BatchSnapshot | None) -> None:
        self._state = JobState()
        self._batch_base_url = ""
        if batch is None:
            return
        self._batch_base_url = batch.base_url
        self._state = JobState(
            run_id=batch.run_id, items=batch.items, total_count=len(batch.items),
            missing_ids=batch.missing_ids, duplicate_ids=batch.duplicate_ids, blocked_ids=batch.blocked_ids,
        )
        self._summarize_batch()
        if any(item.status == "pending" for item in batch.items):
            self._state.step = "interrupted"

    async def recover_storage(self, action: str) -> dict[str, Any]:
        async with self._maintenance:
            self._require_idle()
            result = await self.store.run(self.store.recover, action)
            self._load_batch(await self.store.run(self.store.get_batch))
            return result

    async def retry_batch(self, *, pending_only: bool) -> None:
        async with self._maintenance:
            self._require_idle()
            config = await self.store.run(self.store.get_config)
            if self._batch_base_url and config.base_url != self._batch_base_url:
                raise RuntimeError("请切回此批次使用的 Sub2API 地址再继续。")
            statuses = {"pending"} if pending_only else {"pending", "error", "cancelled", "skipped"}
            ids = [item.entry_id for item in self._state.items if item.status in statuses]
            excluded = [item.entry_id for item in self._state.items if item.status == "reconcile_required"]
            if not ids:
                if excluded:
                    raise RuntimeError("此批次有待核对结果，请先在账号列表中处理。")
                if not pending_only and any(item.status == "banned" for item in self._state.items):
                    raise ValueError("此批次没有可继续的账号（已封禁账号已默认跳过）。")
                raise ValueError("此批次没有可继续的账号。")
            await self._start(ids, retrying=True, excluded=excluded)

    async def skip(self) -> None:
        if not self.get_status()["can_skip"]:
            raise RuntimeError("当前没有可跳过的等待，已发出的请求需要等待回执。")
        self._skip_requested = True
        self._interruptible_task.cancel()
        self._log("正在跳过当前账号。")

    async def shutdown(self, timeout: float = 10) -> None:
        self._closing = True
        await self.cancel()
        if self._task is None or self._task.done():
            return
        try:
            await asyncio.wait_for(asyncio.shield(self._task), timeout)
        except TimeoutError:
            self._task.cancel()
            await asyncio.wait({self._task}, timeout=1)

    async def cancel(self) -> None:
        if not self._state.running or self._cancel_event.is_set():
            return
        self._cancel_event.set()
        self._state.step = "cancelling"
        self._state.waiting_reason = ""
        if self._interruptible_task is not None and not self._skip_requested:
            self._interruptible_task.cancel()
        self._log("收到取消指令，正在停止登录或等待已发出请求的回执。")

    def _accepts_manual_callback(self) -> bool:
        return (
            self._state.running
            and self._callback is not None
            and not self._callback.future.done()
            and not self._skip_requested
            and self._state.step in ("logging_in", "waiting_user")
        )

    def submit_manual_callback(self, callback_url: str, run_id: str | None = None, item_id: str | None = None) -> bool:
        session = self._callback
        if (
            session is None or not self._accepts_manual_callback()
            or (run_id is not None and run_id != session.run_id)
            or (item_id is not None and item_id != session.entry_id)
        ):
            raise RuntimeError("当前账号未在等待 OAuth 回调，或回调已经接收。")
        accepted = session.accept(callback_url.strip())
        if accepted:
            self._log("已收到手动提交的回调 URL。")
        else:
            self._log("已收到本次授权的拒绝回调。")
        return accepted

    async def _interruptible(self, operation: Coroutine[Any, Any, T]) -> T:
        try:
            self._check_cancelled()
        except LoginCancelled:
            operation.close()
            raise
        self._interruptible_task = asyncio.create_task(operation)
        try:
            return await self._interruptible_task
        except asyncio.CancelledError:
            if not asyncio.current_task().cancelling():
                if self._cancel_event.is_set():
                    raise LoginCancelled() from None
                if self._skip_requested:
                    raise LoginSkipped() from None
            raise
        finally:
            self._interruptible_task = None

    async def _save_result(self, entry_id: str, result: RunResult) -> None:
        call = partial(
            self.store.record_run_result,
            entry_id,
            status=result.status,
            message=result.message,
            sub2api_account_id=result.account_id if result.stage == "written" else None,
            result=result,
        )
        if await self.store.run(call) is None:
            raise StorageError("找不到用于保存结果的本地账号条目。")
        self._pending_saves.pop(entry_id, None)

    async def _finish_result(self, entry_id: str, result: RunResult) -> None:
        try:
            await self._save_result(entry_id, result)
        except StorageError as exc:
            self._pending_saves[entry_id] = result, str(exc)
            self._log(f"本地结果保存失败，可从账号列表补存。{exc}")
        if result.run_id and result.run_id == self._state.run_id:
            for item in self._state.items:
                if item.entry_id == entry_id:
                    item.status, item.message, item.account_id = result.status, result.message, result.account_id
                    break
            if not self._state.running:
                self._summarize_batch()

    def _summarize_batch(self) -> None:
        counts = Counter(item.status for item in self._state.items)
        self._state.completed_count = counts["success"]
        self._state.failed_count = counts["error"]
        self._state.banned_count = counts["banned"]
        self._state.cancelled_count = counts["cancelled"]
        self._state.skipped_count = counts["skipped"]
        self._state.reconcile_count = counts["reconcile_required"]
        if counts["success"] == self._state.total_count:
            self._state.step = "done"
        elif self._closing and counts["pending"]:
            self._state.step = "interrupted"
        elif counts["reconcile_required"]:
            self._state.step = "reconcile_required"
        elif counts["success"] or counts["skipped"]:
            self._state.step = "partial"
        elif counts["cancelled"] or self._cancel_event.is_set():
            self._state.step = "cancelled"
        elif counts["pending"]:
            self._state.step = "interrupted"
        else:
            self._state.step = "error"

    async def _persist_batch(self) -> None:
        batch = BatchSnapshot(
            run_id=self._state.run_id, base_url=self._batch_base_url,
            step=self._state.step, items=[item.model_copy() for item in self._state.items],
            missing_ids=self._state.missing_ids, duplicate_ids=self._state.duplicate_ids,
            blocked_ids=self._state.blocked_ids,
        )
        try:
            await self.store.run(self.store.save_batch, batch)
        except StorageError as exc:
            self._log(f"批次进度无法保存：{exc}")

    async def _run_queue(self, entries: list[AccountEntry], config: Sub2APIConfig) -> None:
        try:
            for idx, entry in enumerate(entries, start=1):
                if self._cancel_event.is_set():
                    break

                self._current_entry = entry
                self._skip_requested = False
                self._state.items[idx - 1].status = "running"
                self._state.current_index = idx
                self._state.current_entry_id = entry.id
                self._state.current_email = entry.email
                self._state.pending_entry_ids = [pending.id for pending in entries[idx:]]
                self._state.step = "launching"
                self._state.waiting_reason = ""
                self._state.login_stage = ""

                try:
                    result = await self._process_single(entry, config)
                except AccountBanned as exc:
                    result = RunResult(status="banned", message=str(exc))
                except LoginSkipped:
                    result = RunResult(status="skipped", message="已跳过当前账号。")
                except LoginCancelled:
                    if self._closing:
                        self._state.items[idx - 1].status = "pending"
                        break
                    result = RunResult(status="cancelled", message="已取消登录。")
                except Exception as exc:
                    result = RunResult(status="error", message=str(exc) or type(exc).__name__)
                result.run_id = self._state.run_id
                await self._finish_result(entry.id, result)
                if result.status == "success":
                    self._state.completed_count += 1
                    icon = "✅"
                elif result.status == "banned":
                    self._state.banned_count += 1
                    icon = "🚫"
                elif result.status == "cancelled":
                    self._state.cancelled_count += 1
                    icon = "⏹"
                elif result.status == "reconcile_required":
                    self._state.reconcile_count += 1
                    icon = "⏸"
                elif result.status == "skipped":
                    self._state.skipped_count += 1
                    icon = "⏭"
                else:
                    self._state.failed_count += 1
                    icon = "❌"
                self._log(f"{icon} {entry.email}: {result.message}")
                await self._persist_batch()
        finally:
            self._callback = None
            self._show_browser_event = None
            self._state.browser_visible = False
            self._current_entry = None
            self._state.waiting_reason = ""
            self._state.login_stage = ""
            self._state.pending_entry_ids = []
            self._deadline = None
            self._summarize_batch()
            try:
                await self._persist_batch()
            finally:
                self._state.running = False
            self._log("任务队列执行结束")

    @staticmethod
    def _verify_target_email(target: dict[str, Any], email: str) -> None:
        emails = Sub2APIClient.account_emails(target)
        if emails and emails != {email.strip().casefold()}:
            raise Sub2APIError(
                f"目标账号 #{target['id']} 的邮箱（{'、'.join(sorted(emails))}）与 {email} 不符。"
            )

    async def _resolve_target_account_id(self, client: Sub2APIClient, entry: AccountEntry) -> int | None:
        if entry.mode == "create":
            return None
        target_id = entry.target_account_id
        if target_id is None:
            if self._catalog is None:
                self._catalog = await client.list_openai_accounts(page_size=200)
            found = client.match_account_email(self._catalog, entry.email)
            if found is not None:
                target_id = found["id"]
            elif entry.mode == "reauth":
                raise Sub2APIError(f"找不到邮箱 {entry.email} 对应的 OpenAI OAuth 账号，请指定目标账号 ID。")
        if target_id is not None:
            target = await client.get_openai_account(target_id)
            self._verify_target_email(target, entry.email)
        return target_id

    @staticmethod
    def _client(config: Sub2APIConfig) -> Sub2APIClient:
        return Sub2APIClient(config.base_url, config.auth_mode, config.api_key)

    async def _process_single(self, entry: AccountEntry, config: Sub2APIConfig) -> RunResult:
        self._state.step = "launching"
        self._log(f"[{entry.email}] 正在检查目标账号并申请授权链接。")
        proxy_id = entry.sub2api_proxy_id if entry.sub2api_proxy_id is not None else config.default_proxy_id
        parse_proxy_settings(entry.browser_proxy.strip() or config.local_browser_proxy.strip())
        async with self._client(config) as client:
            account_id = await self._interruptible(self._resolve_target_account_id(client, entry))
            auth = await self._interruptible(client.generate_openai_auth_url(proxy_id=proxy_id))
            code, state = await self._interruptible(self._login_in_browser(entry, config, auth))
            return await self._write_oauth_result(client, entry, config, auth["session_id"], code, state, account_id, proxy_id)

    async def _login_in_browser(
        self, entry: AccountEntry, config: Sub2APIConfig, auth: dict[str, str]
    ) -> tuple[str, str]:
        proxy = parse_proxy_settings(entry.browser_proxy.strip() or config.local_browser_proxy.strip())
        auth_url = auth["auth_url"]
        redirect_uri = parse_qs(urlparse(auth_url).query).get("redirect_uri", [_DEFAULT_CALLBACK])[0]
        destination = _callback_destination(redirect_uri)
        future = asyncio.get_running_loop().create_future()
        session = CallbackSession(self._state.run_id, entry.id, auth["state"], redirect_uri, future)

        def is_callback(url: str) -> bool:
            try:
                return _callback_destination(url) == destination
            except ValueError:
                return False

        async def handle_callback(route: Route) -> None:
            status, body = 409, "此授权会话已结束或已接收回调。"
            if (
                self._callback is session
                and not future.done()
                and not self._cancel_event.is_set()
                and not self._skip_requested
            ):
                try:
                    accepted = session.accept(route.request.url)
                except ValueError:
                    status, body = 400, "该回调与当前授权会话不匹配，请使用当前会话的回调。"
                else:
                    status = 200 if accepted else 400
                    body = _CALLBACK_HTML if accepted else "当前授权已被拒绝，请返回控制台查看原因。"
            await route.fulfill(status=status, content_type="text/html; charset=utf-8", body=body)

        start_hidden = config.headless_login and config.auto_fill_credentials
        try:
            self._state.login_stage = "launching_browser"
            async with async_playwright() as p:
                self._check_cancelled()
                browser = await self._launch_visible_browser(p)
                context: BrowserContext | None = None
                handle: _WindowHandle | None = None

                async def close() -> None:
                    if handle is not None and handle.cdp_session is not None:
                        with suppress(Exception):
                            await handle.cdp_session.detach()
                    if context is not None:
                        try:
                            await context.close()
                        except Exception as exc:
                            self._log(f"关闭浏览器上下文失败（{type(exc).__name__}）。")
                    try:
                        await browser.close()
                    except Exception as exc:
                        self._log(f"关闭浏览器失败（{type(exc).__name__}）。")

                try:
                    self._check_cancelled()
                    context = await browser.new_context(**({"proxy": proxy} if proxy else {}))
                    await context.route(is_callback, handle_callback)
                    prev_pid = None
                    if start_hidden and sys.platform == "darwin" and hasattr(browser, "new_browser_cdp_session"):
                        prev_pid = await self._capture_frontmost_pid()
                    page = await context.new_page()
                    self._check_cancelled()
                    if start_hidden:
                        handle = await self._hide_browser_window(
                            browser, context, page, prev_pid=prev_pid,
                            should_abort=lambda: self._skip_requested or self._cancel_event.is_set(),
                        )
                    self._check_cancelled()
                    self._callback = session
                    self._state.step = "logging_in"
                    self._state.login_stage = "loading_page"
                    self._state.waiting_reason = ""
                    self._state.browser_visible = handle is None
                    if handle is not None:
                        self._show_browser_event = asyncio.Event()
                        self._log(f"[{entry.email}] 已在后台启动独立 Chrome 窗口（已隐藏）。")
                    elif start_hidden:
                        self._log(f"[{entry.email}] 已打开独立 Chrome 窗口（未能隐藏窗口，已保持可见）。")
                    else:
                        self._log(f"[{entry.email}] 已打开独立 Chrome 窗口。")

                    async def reveal(reason: str, waiting: bool) -> None:
                        # Both navigation and login polling call this serially. Retire the event
                        # before awaiting the window operation to reject concurrent API requests.
                        if self._show_browser_event is None or self._state.browser_visible or future.done():
                            return
                        self._check_cancelled()
                        self._show_browser_event = None
                        self._state.login_stage = "switching_to_visible"
                        if waiting:
                            self._state.step = "waiting_user"
                            self._state.waiting_reason = reason
                        await self._reveal_browser_window(page, handle)
                        self._state.browser_visible = True
                        self._log(f"[{entry.email}] 已将 Chrome 窗口切到前台。")

                    await self._navigate_login_page(page, auth_url, future, reveal=reveal)
                    self._check_cancelled()
                    if future.done():
                        return await future
                    return await self._wait_and_assist_login(
                        page=page,
                        entry=entry,
                        auto_fill=config.auto_fill_credentials,
                        auto_confirm_consent=config.auto_confirm_workspace_consent,
                        callback_future=future,
                        on_reveal=reveal if self._show_browser_event is not None else None,
                    )
                finally:
                    self._callback = None
                    self._show_browser_event = None
                    cleanup = asyncio.create_task(close())
                    try:
                        await asyncio.shield(cleanup)
                    except asyncio.CancelledError:
                        await asyncio.shield(cleanup)
                        raise
        finally:
            self._state.browser_visible = False
            self._deadline = None
            if future.done() and not future.cancelled():
                future.exception()
            elif not future.done():
                future.cancel()

    async def _navigate_login_page(
        self, page: Page, auth_url: str, callback_future: asyncio.Future[Any], *,
        reveal: Callable[[str, bool], Awaitable[None]],
    ) -> None:
        async def show_if_requested() -> None:
            if self._show_browser_event is not None and self._show_browser_event.is_set():
                await reveal(_SHOW_BROWSER_REASON, False)
                self._state.login_stage = "loading_page"
                self._state.step = "logging_in"

        navigation = asyncio.create_task(page.goto(auth_url, wait_until="domcontentloaded", timeout=60_000))
        try:
            while not navigation.done() and not callback_future.done():
                await self._wait_for_login_progress({callback_future, navigation})
                self._check_cancelled()
                if not navigation.done() and not callback_future.done():
                    await show_if_requested()
            self._check_cancelled()
            if not callback_future.done():
                try:
                    await navigation
                except LoginCancelled:
                    raise
                except Exception as exc:
                    raise RuntimeError(_format_navigation_error(exc)) from None
                if not callback_future.done():
                    await show_if_requested()
        finally:
            if not navigation.done():
                navigation.cancel()
            await asyncio.gather(navigation, return_exceptions=True)

    async def _write_oauth_result(
        self,
        client: Sub2APIClient,
        entry: AccountEntry,
        config: Sub2APIConfig,
        session_id: str,
        code: str,
        state: str,
        account_id: int | None,
        proxy_id: int | None,
    ) -> RunResult:
        self._check_cancelled()
        self._state.step = "exchanging"
        self._state.waiting_reason = ""
        result = RunResult(
            status="reconcile_required",
            message="授权码兑换结果待核对。",
            stage="exchange",
            operation_id=uuid4().hex,
            run_id=self._state.run_id,
            email=entry.email,
            base_url=config.base_url,
            account_id=account_id,
            scheduling="pending" if account_id and config.enable_schedulable_after_reauth else "not_requested",
        )
        try:
            await self._save_result(entry.id, result)
            self._check_cancelled()
            self._log(f"[{entry.email}] 已捕获回调，正在兑换授权码。")
            token_info = await client.exchange_openai_code(
                session_id=session_id, code=code, state=state, proxy_id=proxy_id
            )
            result.stage = "exchanged"
            self._log(f"[{entry.email}] 已兑换授权码。")
            self._check_cancelled()
            oauth_email = token_info.get("email")
            if not isinstance(oauth_email, str) or oauth_email.strip().casefold() != entry.email.strip().casefold():
                raise Sub2APIError(f"授权邮箱与本地账号 {entry.email} 不符或缺失，请在浏览器中使用该账号重新授权。")
            if account_id is not None:
                target = await self._interruptible(client.get_openai_account(account_id))
                self._verify_target_email(target, entry.email)
                creds = target.get("credentials")
                for key in ("chatgpt_user_id", "chatgpt_account_id", "organization_id"):
                    stored_id = creds.get(key) if isinstance(creds, dict) else None
                    if stored_id and token_info.get(key) and stored_id != token_info[key]:
                        raise Sub2APIError(f"授权身份与目标 #{account_id} 的 {key} 不符，请核对登录账号和工作区。")
            result.stage = "write"
            result.message = "Sub2API 写入结果待核对。"
            await self._save_result(entry.id, result)
            self._check_cancelled()
            if account_id is not None:
                await client.apply_oauth_credentials(
                    account_id, token_info, enable_schedulable=False, operation_id=result.operation_id
                )
            else:
                result.account_id = await client.create_openai_account(
                    token_info,
                    operation_id=result.operation_id,
                    name=entry.display_name.strip() or entry.email,
                    proxy_id=proxy_id,
                    concurrency=entry.concurrency if entry.concurrency is not None else config.default_concurrency,
                    priority=entry.priority if entry.priority is not None else config.default_priority,
                    group_ids=entry.group_ids or config.default_group_ids,
                )
                if self._catalog is not None:
                    self._catalog.append({"id": result.account_id, "email": entry.email, "name": entry.display_name or entry.email})
        except LoginSkipped:
            result.status = "skipped"
            result.message = "已跳过当前账号，未发送账号写入请求。"
            return result
        except UncertainRemoteResult as exc:
            if result.stage == "write" and account_id is None:
                self._catalog = None
            result.message = f"{result.message} {exc.message}"
            return result
        except LoginCancelled:
            result.status = "cancelled"
            if result.stage == "write":
                result.stage = "exchanged"
            result.message = "已取消，未发送账号写入请求。"
            return result
        except (Sub2APIError, StorageError) as exc:
            result.status = "error"
            result.message = str(exc)
            return result

        result.stage = "written"
        result.status = "success"
        result.message = (
            f"凭据已更新 #{result.account_id}" if account_id is not None else f"已创建 Sub2API 账号 #{result.account_id}"
        )
        if result.scheduling == "pending":
            if self._cancel_event.is_set():
                result.message += "，调度待开启。"
            else:
                await self._enable_scheduling(client, result)
        return result

    def _check_cancelled(self) -> None:
        if self._cancel_event.is_set():
            raise LoginCancelled()
        if self._skip_requested:
            raise LoginSkipped()

    async def _enable_scheduling(self, client: Sub2APIClient, result: RunResult) -> None:
        assert result.account_id is not None
        try:
            await client.enable_account_scheduling(result.account_id)
        except Sub2APIError as exc:
            result.message += f"，调度待开启（{exc.message}）。"
        else:
            result.scheduling = "enabled"
            result.message += "，调度已开启。"

    def _require_idle(self) -> None:
        if self._state.running:
            raise RuntimeError("请等待当前登录批次结束。")

    async def delete_banned_accounts(
        self, entry_ids: list[str] | None = None, *, delete_remote: bool = True
    ) -> dict[str, Any]:
        async with self._maintenance:
            if self._closing:
                raise RuntimeError("服务正在关闭，请重启后继续。")
            self._require_idle()

            def snapshot() -> tuple[Sub2APIConfig, list[AccountEntry]]:
                self.store.require_writable()
                return self.store.get_config(), self.store.list_accounts()

            config, accounts = await self.store.run(snapshot)
            banned = {
                entry.id: entry for entry in accounts
                if (entry.run_result.status if entry.run_result else entry.last_status) == "banned"
            }
            requested_ids = list(banned if entry_ids is None else dict.fromkeys(entry_ids))
            skipped_ids = [entry_id for entry_id in requested_ids if entry_id not in banned]
            entries = [banned[entry_id] for entry_id in requested_ids if entry_id in banned]
            if not entries:
                raise ValueError("没有可删除的已封禁账号。")

            items: list[BannedAccountDeletion] = []
            targets: list[tuple[AccountEntry, BannedAccountDeletion]] = []
            for entry in entries:
                item = BannedAccountDeletion(entry.id, entry.email, entry.target_account_id or entry.last_sub2api_account_id)
                items.append(item)
                if entry.id in self._pending_saves:
                    item.remote_status = "blocked"
                    item.message = "该账号有待补存的本地结果，请先补存后再删除。"
                else:
                    targets.append((entry, item))

            if delete_remote and targets and (not config.base_url or not config.api_key):
                raise ValueError(
                    "同步删除 Sub2API 账号前，请先填写并保存 Sub2API 地址与管理员密钥 / Token，或取消勾选同步删除仅清理本地。"
                )

            to_delete_ids: list[str] = []
            deleted_remote_emails: dict[int, str] = {}
            deleted_ids: list[str] = []
            storage_error = ""
            try:
                if delete_remote and targets:
                    await self._delete_banned_remote_accounts(config, targets, deleted_remote_emails, to_delete_ids)
                if not delete_remote:
                    for _, item in targets:
                        item.remote_status = "skipped"
                        item.message = "已仅删除本地记录。"
                        to_delete_ids.append(item.entry_id)
            finally:
                if deleted_remote_emails:
                    self._catalog = None
                if to_delete_ids:
                    try:
                        deleted_ids = await self.store.run(self.store.delete_accounts_batch, to_delete_ids)
                    except StorageError as exc:
                        storage_error = str(exc)

            queued_ids = set(to_delete_ids)
            removed_ids = set(deleted_ids)
            for item in items:
                item.local_deleted = item.entry_id in removed_ids
                if item.entry_id in queued_ids and not item.local_deleted:
                    if item.remote_status in ("deleted", "already_deleted"):
                        remote_detail = f"Sub2API 账号 #{item.account_id} 已删除。"
                    elif item.remote_status == "not_found":
                        remote_detail = "Sub2API 对应账号已不存在。"
                    else:
                        remote_detail = ""
                    item.message = remote_detail + (
                        f"本地记录保存失败：{storage_error}" if storage_error else "未能删除本地记录。"
                    )
            failed_count = sum(not item.local_deleted for item in items)
            return {
                "ok": failed_count == 0 and not storage_error,
                "delete_remote": delete_remote,
                "requested_count": len(items),
                "deleted_local_count": len(deleted_ids),
                "deleted_remote_count": len(deleted_remote_emails),
                "remote_not_found_count": sum(item.remote_status == "not_found" for item in items),
                "failed_count": failed_count,
                "skipped_ids": skipped_ids,
                "deleted_ids": deleted_ids,
                "deleted_remote_ids": list(deleted_remote_emails),
                "storage_error": storage_error,
                "items": [asdict(item) for item in items],
            }

    async def _delete_banned_remote_accounts(
        self,
        config: Sub2APIConfig,
        targets: list[tuple[AccountEntry, BannedAccountDeletion]],
        deleted_remote_emails: dict[int, str],
        to_delete_ids: list[str],
    ) -> None:
        catalog: list[dict[str, Any]] | None = None
        catalog_error: str | None = None
        try:
            remote = self._client(config)
        except Sub2APIError as exc:
            raise ValueError(exc.message) from exc
        async with remote as client:
            for entry, item in targets:
                try:
                    if item.account_id is None:
                        if catalog is None and catalog_error is None:
                            try:
                                catalog = await client.list_openai_accounts(page_size=200)
                            except Sub2APIError as exc:
                                catalog_error = exc.message
                        if catalog_error is not None:
                            item.remote_status = "error"
                            item.message = catalog_error
                            continue
                        assert catalog is not None
                        found = client.match_account_email(catalog, entry.email)
                        if found is not None:
                            item.account_id = found["id"]
                    if item.account_id is None:
                        item.remote_status = "not_found"
                        item.message = "Sub2API 未找到对应账号，已删除本地记录。"
                    else:
                        await self._delete_banned_remote_account(client, entry, item, deleted_remote_emails)
                except UncertainRemoteResult as exc:
                    item.remote_status = "error"
                    item.message = f"Sub2API 删除回执未确认（{exc.message}），已保留本地记录，可重试以核实并清理。"
                except Sub2APIError as exc:
                    item.remote_status = "error"
                    item.message = exc.message
                else:
                    to_delete_ids.append(item.entry_id)

    async def _delete_banned_remote_account(
        self,
        client: Sub2APIClient,
        entry: AccountEntry,
        item: BannedAccountDeletion,
        deleted_remote_emails: dict[int, str],
    ) -> None:
        target_id, last_id = entry.target_account_id, entry.last_sub2api_account_id
        if target_id and last_id and target_id != last_id:
            raise Sub2APIError(f"目标账号 ID #{target_id} 与上次写入 ID #{last_id} 不一致，请核实后再删除。", 409)

        account_id = item.account_id
        assert account_id is not None
        email = entry.email.strip().casefold()
        if account_id in deleted_remote_emails:
            if deleted_remote_emails[account_id] != email:
                raise Sub2APIError(f"目标账号 #{account_id} 的邮箱与 {entry.email} 不符，已跳过删除。", 409)
            item.remote_status = "already_deleted"
            item.message = f"Sub2API 账号 #{account_id} 已在本次操作中删除，已删除本地记录。"
            return

        try:
            target = await client.get_openai_account(account_id)
        except Sub2APIError as exc:
            if exc.status_code != 404:
                raise
        else:
            if client.account_emails(target):
                self._verify_target_email(target, entry.email)
            elif entry.run_result is None or not self._has_operation(target, entry.run_result.operation_id):
                raise Sub2APIError(f"无法确认远端账号 #{account_id} 的邮箱，已跳过删除。", 409)
            if await client.delete_openai_account(account_id):
                deleted_remote_emails[account_id] = email
                item.remote_status = "deleted"
                item.message = f"已删除本地及 Sub2API 账号 #{account_id}。"
                return
        item.remote_status = "not_found"
        item.message = f"Sub2API 账号 #{account_id} 已不存在，已删除本地记录。"

    @asynccontextmanager
    async def account_change(self, entry_id: str, *, deleting: bool = False) -> AsyncIterator[None]:
        async with self._maintenance:
            self._require_idle()
            if deleting:
                entry = await self.store.run(self.store.get_account, entry_id)
                if entry_id in self._pending_saves or (
                    entry and entry.run_result and entry.run_result.status == "reconcile_required"
                ):
                    raise RuntimeError("请先处理该账号待保存或待核对的结果。")
            yield

    async def _get_saved_result(self, entry_id: str) -> RunResult:
        entry = await self.store.run(self.store.get_account, entry_id)
        if entry is None:
            raise KeyError("账号条目不存在")
        if entry_id in self._pending_saves:
            raise RuntimeError("请先补存当前账号的本地结果。")
        if entry.run_result is None:
            raise RuntimeError("当前账号没有待处理的运行结果。")
        return entry.run_result

    async def retry_result_save(self, entry_id: str) -> RunResult:
        async with self._maintenance:
            self._require_idle()
            pending = self._pending_saves.get(entry_id)
            if pending is None:
                raise RuntimeError("当前账号没有待补存的结果。")
            try:
                await self._save_result(entry_id, pending[0])
            except StorageError as exc:
                self._pending_saves[entry_id] = pending[0], str(exc)
                raise
            return pending[0]

    async def _maintenance_config(self, result: RunResult) -> Sub2APIConfig:
        await self.store.run(self.store.require_writable)
        config = await self.store.run(self.store.get_config)
        if config.base_url != result.base_url:
            raise RuntimeError("请切回本次运行使用的 Sub2API 地址后重试。")
        return config

    async def reconcile_result(self, entry_id: str) -> RunResult:
        async with self._maintenance:
            self._require_idle()
            result = await self._get_saved_result(entry_id)
            if result.status != "reconcile_required":
                raise RuntimeError("当前账号没有待核对的远端结果。")
            config = await self._maintenance_config(result)
            async with self._client(config) as client:
                await self._reconcile_remote(client, result)
            await self._finish_result(entry_id, result)
            return result

    async def _reconcile_remote(self, client: Sub2APIClient, result: RunResult) -> None:
        candidates = []
        confirmed = []
        detail_errors = []
        if result.account_id is not None:
            try:
                account = await client.get_openai_account(result.account_id)
            except Sub2APIError as exc:
                if exc.status_code != 404:
                    raise
                account = None
            if account is not None:
                candidates = [account]
                if self._has_operation(account, result.operation_id):
                    confirmed.append(account)
        else:
            accounts = await client.list_openai_accounts(page_size=200)
            candidates = [
                item for item in accounts
                if self._has_operation(item, result.operation_id)
                or result.email.strip().casefold() in client.account_emails(item)
            ]
            for item in candidates[:20]:
                try:
                    account = await client.get_openai_account(item["id"])
                except Sub2APIError as exc:
                    if exc.status_code != 404:
                        detail_errors.append(item["id"])
                    continue
                if self._has_operation(account, result.operation_id):
                    confirmed.append(account)
        if result.stage == "exchange":
            result.status = "error"
            result.message = "已检查远端账号。兑换响应丢失时本工具尚未提交账号写入，请重新授权。"
            return
        if len(confirmed) != 1 or len(candidates) > 20 or detail_errors:
            summary = "、".join(f"#{item['id']} {item.get('name') or '未命名'}" for item in candidates[:20])
            if len(candidates) > 20:
                summary += f"（共 {len(candidates)} 个，已核查前 20 个）"
            reason = "多个账号包含本次写入标识" if len(confirmed) > 1 else "无法自动确认本次写入"
            if detail_errors:
                reason += f"（读取详情失败：{'、'.join(f'#{account_id}' for account_id in detail_errors)}）"
            raise Sub2APIError(f"{reason}。远端候选：{summary or '无'}。请在 Sub2API 核实后人工确认。", 409)
        self._confirm_written(result, confirmed[0], "已核对")

    def _confirm_written(self, result: RunResult, account: dict[str, Any], source: str) -> None:
        self._verify_target_email(account, result.email)
        result.account_id = account["id"]
        result.stage = "written"
        result.status = "success"
        if result.scheduling == "pending" and account.get("schedulable") is True:
            result.scheduling = "enabled"
        result.message = f"{source} Sub2API 账号 #{result.account_id} 的写入。"
        if result.scheduling == "pending":
            result.message += "调度待开启。"

    async def resolve_result(self, entry_id: str, action: str, account_id: int | None) -> RunResult:
        async with self._maintenance:
            self._require_idle()
            result = await self._get_saved_result(entry_id)
            if result.status != "reconcile_required":
                raise RuntimeError("当前账号没有待核对的远端结果。")
            if action == "mark_not_written":
                result.status = "error"
                result.stage = "exchanged" if result.stage == "write" else result.stage
                result.scheduling = "not_requested"
                result.message = "已人工确认未写入，可重新授权。"
            else:
                if account_id is None:
                    raise ValueError("请填写在 Sub2API 中核实的账号 ID。")
                if result.stage != "write" or (result.account_id and result.account_id != account_id):
                    raise ValueError("请确认本次写入的目标账号 ID。")
                config = await self._maintenance_config(result)
                async with self._client(config) as client:
                    account = await client.get_openai_account(account_id)
                self._confirm_written(result, account, "已人工确认")
            await self._finish_result(entry_id, result)
            return result

    @staticmethod
    def _has_operation(account: dict[str, Any], operation_id: str) -> bool:
        extra = account.get("extra")
        return bool(operation_id and isinstance(extra, dict) and extra.get(OAUTH_OPERATION_KEY) == operation_id)

    async def retry_scheduling(self, entry_id: str) -> RunResult:
        async with self._maintenance:
            self._require_idle()
            result = await self._get_saved_result(entry_id)
            if result.stage != "written" or result.account_id is None or result.scheduling != "pending":
                raise RuntimeError("当前账号没有待开启的调度。")
            config = await self._maintenance_config(result)
            async with self._client(config) as client:
                account = await client.get_openai_account(result.account_id)
                self._verify_target_email(account, result.email)
                if not client.account_emails(account) and not self._has_operation(account, result.operation_id):
                    raise Sub2APIError("无法确认目标账号的邮箱或操作标识，请在 Sub2API 中核对。", 409)
                if account.get("schedulable") is not True:
                    await client.enable_account_scheduling(result.account_id)
            result.scheduling = "enabled"
            result.message = f"凭据已更新 #{result.account_id}，调度已开启。"
            await self._finish_result(entry_id, result)
            return result

    async def _launch_visible_browser(self, playwright_obj: Any) -> Browser:
        try:
            return await playwright_obj.chromium.launch(channel="chrome", headless=False)
        except Exception as exc:
            self._log(f"Chrome 启动失败（{type(exc).__name__}），正在尝试 Chromium。")
            try:
                return await playwright_obj.chromium.launch(headless=False)
            except Exception as fallback:
                raise RuntimeError("无法启动浏览器，请安装 Chrome 或执行 uv run playwright install chromium。") from fallback

    async def _run_jxa(self, script: str, *, timeout: float = 3.0) -> str | None:
        spawn = asyncio.create_task(asyncio.create_subprocess_exec(
            "osascript", "-l", "JavaScript", "-e", script,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        ))
        output = None

        async def reap() -> None:
            with suppress(OSError):
                proc = await spawn
                with suppress(ProcessLookupError):
                    proc.kill()
                if output is None:
                    await proc.communicate()
                else:
                    await output
                await proc.wait()

        try:
            proc = await asyncio.shield(spawn)
            output = asyncio.create_task(proc.communicate())
            stdout, _ = await asyncio.wait_for(asyncio.shield(output), timeout)
            return stdout.decode(errors="replace").strip() if proc.returncode == 0 else None
        except (OSError, TimeoutError):
            return None
        finally:
            if output is None or not output.done():
                cleanup = asyncio.create_task(reap())
                try:
                    await asyncio.shield(cleanup)
                except asyncio.CancelledError:
                    await asyncio.shield(cleanup)
                    raise

    async def _capture_frontmost_pid(self) -> int | None:
        if sys.platform != "darwin":
            return None
        value = await self._run_jxa(
            'ObjC.import("AppKit"); var f = $.NSWorkspace.sharedWorkspace.frontmostApplication; '
            'f && !f.isNil() ? String(f.processIdentifier) : "";'
        )
        try:
            pid = int(value) if value else 0
        except ValueError:
            return None
        return pid if pid > 0 else None

    async def _get_browser_pid(self, browser: Any) -> int | None:
        if not hasattr(browser, "new_browser_cdp_session"):
            return None
        cdp = None
        try:
            cdp = await browser.new_browser_cdp_session()
            result = await cdp.send("SystemInfo.getProcessInfo")
            for item in result.get("processInfo", []):
                pid = item.get("id")
                if item.get("type") == "browser" and type(pid) is int and pid > 0:
                    return pid
        except Exception:
            return None
        finally:
            if cdp is not None:
                with suppress(Exception):
                    await cdp.detach()
        return None

    async def _hide_browser_window(
        self, browser: Any, context: Any, page: Any, *,
        prev_pid: int | None = None, should_abort: Callable[[], bool] = lambda: False,
    ) -> _WindowHandle | None:
        if should_abort():
            return None
        browser_pid = None
        app_script = ""
        if sys.platform == "darwin":
            browser_pid = await self._get_browser_pid(browser)
            if type(browser_pid) is int and browser_pid > 0:
                app_script = (
                    'ObjC.import("AppKit"); var app = '
                    f'$.NSRunningApplication.runningApplicationWithProcessIdentifier({browser_pid}); '
                )
                hide_script = app_script + 'if (app && !app.isNil()) app.hide;'
                if type(prev_pid) is int and prev_pid > 0 and prev_pid != browser_pid:
                    hide_script += (
                        ' var prev = '
                        f'$.NSRunningApplication.runningApplicationWithProcessIdentifier({prev_pid}); '
                        'if (prev && !prev.isNil()) prev.activateWithOptions(0);'
                    )
                for _ in range(4):
                    if should_abort():
                        return None
                    if await self._run_jxa(hide_script) is None:
                        break
                    if should_abort():
                        return None
                    await asyncio.sleep(0.08)
                    if should_abort():
                        return None
                    hidden = await self._run_jxa(app_script + 'app && !app.isNil() ? String(app.hidden) : "";')
                    if should_abort():
                        return None
                    if hidden == "true":
                        return _WindowHandle(browser_pid=browser_pid, hidden_via_macos=True)

        if hasattr(context, "new_cdp_session") and not should_abort():
            cdp = None
            handle = None
            try:
                cdp = await context.new_cdp_session(page)
                result = await cdp.send("Browser.getWindowForTarget")
                window_id = result.get("windowId")
                if type(window_id) is int and not should_abort():
                    await cdp.send(
                        "Browser.setWindowBounds",
                        {"windowId": window_id, "bounds": {"windowState": "minimized"}},
                    )
                    if not should_abort():
                        handle = _WindowHandle(
                            browser_pid=browser_pid, minimized_via_cdp=True, window_id=window_id, cdp_session=cdp,
                        )
                        return handle
            except Exception:
                pass
            finally:
                if cdp is not None and handle is None:
                    with suppress(Exception):
                        await cdp.detach()
        if app_script and not should_abort():
            # A hide request may have taken effect after our last check.
            await self._run_jxa(app_script + 'if (app && !app.isNil()) app.unhide;')
        return None

    async def _reveal_browser_window(self, page: Any, handle: _WindowHandle | None) -> None:
        if handle is not None and handle.minimized_via_cdp and handle.cdp_session is not None and handle.window_id is not None:
            cdp = handle.cdp_session
            window = {"windowId": handle.window_id}
            for attempt in range(4):
                if attempt:
                    await asyncio.sleep(0.25)
                with suppress(Exception):
                    await cdp.send("Browser.setWindowBounds", {**window, "bounds": {"windowState": "normal"}})
                    result = await cdp.send("Browser.getWindowBounds", window)
                    if result.get("bounds", {}).get("windowState") != "minimized":
                        break
        if hasattr(page, "bring_to_front"):
            with suppress(Exception):
                await page.bring_to_front()
        if sys.platform == "darwin" and handle is not None:
            pid = handle.browser_pid
            if type(pid) is int and pid > 0:
                with suppress(Exception):
                    await self._run_jxa(
                        'ObjC.import("AppKit"); var app = '
                        f'$.NSRunningApplication.runningApplicationWithProcessIdentifier({pid}); '
                        'if (app && !app.isNil()) { app.unhide; app.activateWithOptions(3); }'
                    )

    @staticmethod
    async def _detect_human_verification(page: Page, *, body_text: str | None = None) -> str | None:
        if _CHALLENGE_PLATFORM_PATH in (getattr(page, "url", "") or "").lower():
            return f"url:{_CHALLENGE_PLATFORM_PATH}"
        for frame in getattr(page, "frames", ()):
            url = (frame.url or "").lower()
            if _CHALLENGE_PLATFORM_PATH in url:
                return f"iframe:{_CHALLENGE_PLATFORM_PATH}"
            for marker in _CHALLENGE_IFRAME_MARKERS:
                if marker in url:
                    return f"iframe:{marker}"
        if body_text is None:
            try:
                body_text = await page.inner_text("body", timeout=1000)
            except Exception:
                body_text = ""
        text = _CJK_WORD_BREAK_RE.sub("", " ".join(body_text.lower().split()))
        for marker in _CHALLENGE_TEXT_MARKERS:
            if marker in text:
                return f"text:{marker}"
        try:
            title = (await page.title()).lower()
        except Exception:
            return None
        return next((f"title:{marker}" for marker in _CHALLENGE_TITLE_MARKERS if marker in title), None)

    @staticmethod
    async def _has_human_verification(page: Page, *, body_text: str | None = None) -> bool:
        return await OAuthJobManager._detect_human_verification(page, body_text=body_text) is not None

    @staticmethod
    async def _first_visible(page: Page, selector: str) -> Any:
        locator = page.locator(selector)
        try:
            count = await locator.count()
        except Exception:
            return None
        for idx in range(min(count, 5)):
            item = locator.nth(idx)
            try:
                if await item.is_visible():
                    return item
            except Exception:
                continue
        return None

    @staticmethod
    async def _find_confirm_button(
        page: Page,
        *,
        allow_generic_submit: bool = False,
    ) -> Optional[tuple[Any, str]]:
        """Find a visible, enabled primary confirmation/submit button."""
        if not hasattr(page, "locator"):
            if allow_generic_submit:
                submit = await OAuthJobManager._first_visible(
                    page,
                    'button[type="submit"], button:has-text("Continue"), button:has-text("继续")',
                )
                if submit is not None:
                    return submit, "submit"
            return None
        selectors = (
            'button[type="submit"], input[type="submit"]',
            'button, [role="button"]',
        )
        generic_submit: Optional[tuple[Any, str]] = None
        for sel_idx, selector in enumerate(selectors):
            locator = page.locator(selector)
            try:
                count = await locator.count()
            except Exception:
                continue
            for idx in range(min(count, 30)):
                item = locator.nth(idx)
                try:
                    if not await item.is_visible():
                        continue
                    if not await item.is_enabled():
                        continue
                    if (await item.get_attribute("aria-disabled") or "").lower() == "true":
                        continue
                    role = (await item.get_attribute("role") or "").strip().lower()
                    if role in _NON_SUBMIT_BUTTON_ROLES:
                        continue
                    raw_text = (await item.inner_text(timeout=500)).strip()
                    if not raw_text:
                        raw_text = ((await item.get_attribute("value")) or "").strip()
                    label = " ".join(raw_text.split())
                except Exception:
                    continue
                if is_confirm_button_text(label):
                    return item, label
                if sel_idx == 0 and allow_generic_submit and generic_submit is None:
                    generic_submit = (item, label or "submit")
        return generic_submit

    @staticmethod
    async def _click_submit(
        page: Page,
        *,
        retries: int = 3,
        retry_delay: float = 0.25,
    ) -> bool:
        for attempt in range(max(1, retries)):
            found = await OAuthJobManager._find_confirm_button(page, allow_generic_submit=True)
            if found is not None:
                submit, _ = found
                await submit.click(timeout=5000)
                return True
            if attempt + 1 < retries:
                await asyncio.sleep(retry_delay)
        return False

    def _can_extend_wait(self) -> bool:
        return self._accepts_manual_callback() and self._state.step == "waiting_user" and self._deadline is not None

    def extend_wait(self) -> None:
        if not self._can_extend_wait():
            raise RuntimeError("当前没有可延长的人工等待。")
        self._deadline += 180
        self._log("当前人工等待已延长 180 秒。")

    def _can_show_browser(self) -> bool:
        return (
            self._state.running
            and self._show_browser_event is not None
            and not self._show_browser_event.is_set()
            and not self._state.browser_visible
            and self._callback is not None
            and not self._callback.future.done()
            and not self._skip_requested
            and not self._cancel_event.is_set()
        )

    def show_browser(self) -> None:
        if not self._can_show_browser():
            raise RuntimeError("当前没有可显示的后台浏览器窗口。")
        assert self._show_browser_event is not None
        self._show_browser_event.set()
        self._log(_SHOW_BROWSER_REASON)

    async def _wait_for_login_progress(
        self, futures: set[asyncio.Future[Any]], *, timeout: float | None = None,
    ) -> None:
        event = self._show_browser_event
        if event is None:
            await asyncio.wait(futures, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
            return
        show_browser_waiter = asyncio.create_task(event.wait())
        try:
            await asyncio.wait(futures | {show_browser_waiter}, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
        finally:
            show_browser_waiter.cancel()
            await asyncio.gather(show_browser_waiter, return_exceptions=True)

    async def _wait_and_assist_login(
        self,
        *,
        page: Page,
        entry: AccountEntry,
        auto_fill: bool,
        auto_confirm_consent: bool = True,
        callback_future: asyncio.Future[Any],
        poll_interval: float = 1.0,
        confirm_grace_seconds: float = 3.5,
        on_reveal: Callable[[str, bool], Awaitable[None]] | None = None,
        submit_grace_seconds: float = 8.0,
        unknown_grace_seconds: float = 6.0,
    ) -> Any:
        attempted: dict[str, str] = {}
        is_hidden = on_reveal is not None
        submitted_at: dict[str, float] = {}
        unknown_since: float | None = None
        clicked_confirm_pages: list[tuple[str, str]] = []
        last_confirm_click_at = 0.0
        confirm_error_count = 0
        missing_confirm_fp: Optional[tuple[str, str]] = None
        missing_confirm_ticks = 0
        if self._deadline is None:
            self._deadline = monotonic() + 300
        last_hint = ""
        current_url = ""
        post_click_delay = max(poll_interval, min(1.2, poll_interval * 1.2))
        submit_retry_delay = min(0.25, poll_interval)

        async def stage(name: str, reason: str = "", *, signal: str | None = None) -> None:
            nonlocal last_hint, unknown_since, is_hidden, missing_confirm_fp, missing_confirm_ticks
            if name != "unknown_page":
                unknown_since = None
            if name != "workspace_consent":
                missing_confirm_fp = None
                missing_confirm_ticks = 0
            if reason and reason != last_hint:
                diagnostic = f"（命中：{signal}）" if signal else ""
                self._log(f"[{entry.email}] ⏸ {reason}{diagnostic}")
            if reason and is_hidden and on_reveal is not None:
                await on_reveal(reason, True)
                is_hidden = False
            self._state.login_stage = name
            self._state.waiting_reason = reason
            self._state.step = "waiting_user" if reason else "logging_in"
            last_hint = reason

        await stage("waiting_callback")
        while not callback_future.done():
            self._check_cancelled()
            if monotonic() >= self._deadline:
                phase = self._state.waiting_reason or self._state.login_stage
                raise TimeoutError(f"等待 OAuth 回调超时。当前阶段：{phase}")
            if page.is_closed():
                raise RuntimeError("浏览器窗口已被关闭，登录中止。")
            try:
                raw_page_text = await page.inner_text("body", timeout=1000)
            except Exception:
                raw_page_text = ""
            if callback_future.done():
                break
            current_url = getattr(page, "url", "") or ""
            banned = detect_banned_account_error(current_url, raw_page_text)
            if banned is not None:
                await stage("account_banned")
                raise AccountBanned(banned.message, error_code=banned.error_code, request_id=banned.request_id)

            wait_seconds = poll_interval
            signal = await self._detect_human_verification(page, body_text=raw_page_text)
            if callback_future.done():
                break
            if signal is not None:
                await stage("human_verification", "请在浏览器中手动完成人机验证。", signal=signal)
            else:
                if (
                    is_hidden and on_reveal is not None
                    and self._show_browser_event is not None and self._show_browser_event.is_set()
                ):
                    previous_stage = self._state.login_stage
                    await on_reveal(_SHOW_BROWSER_REASON, False)
                    is_hidden = False
                    await stage(previous_stage)
                    # The user or a redirect can change the page during window activation.
                    continue
                if not auto_fill and (is_hidden or not auto_confirm_consent):
                    hint = (
                        "已关闭自动填写与自动授权，请在浏览器中完成登录。"
                        if not auto_confirm_consent else "已关闭自动填写，请在浏览器中完成登录。"
                    )
                    await stage("manual_login", hint)
                    await self._wait_for_login_progress({callback_future}, timeout=wait_seconds)
                    continue
                page_text = raw_page_text.lower()
                if any(marker in page_text for marker in _EMAIL_OTP_MARKERS):
                    await stage("email_otp", "请在浏览器中输入邮件验证码。")
                else:
                    picked = None
                    for name, selector, label in (
                        ("password", 'input[type="password"], input[name="password"], input[autocomplete="current-password"]', "密码"),
                        ("email", 'input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]', "邮箱"),
                        ("totp", 'input[autocomplete="one-time-code"], input[name="code"], input[inputmode="numeric"]', "认证器验证码"),
                    ):
                        if name == "totp" and not any(marker in page_text for marker in _TOTP_TEXT_MARKERS):
                            continue
                        element = await self._first_visible(page, selector)
                        if element is not None:
                            picked = name, element, label
                            break
                    if callback_future.done():
                        break
                    if picked is not None:
                        if not auto_fill:
                            await stage("manual_login", "已关闭自动填写，请在浏览器中完成登录。")
                        else:
                            name, element, label = picked
                            if name in attempted:
                                if is_hidden and name in submitted_at and monotonic() - submitted_at[name] < submit_grace_seconds:
                                    await stage(name)
                                else:
                                    await stage(name, attempted[name])
                            elif name == "totp" and not entry.totp_secret:
                                await stage(name, "请在浏览器中手动输入认证器验证码。")
                            else:
                                try:
                                    try:
                                        current = await element.input_value(timeout=2000)
                                    except TypeError:
                                        current = await element.input_value()
                                    if callback_future.done():
                                        break
                                    if current:
                                        hint = f"浏览器中的{label}已有内容，请确认后继续。"
                                    else:
                                        if name == "totp":
                                            info = generate_totp(entry.totp_secret)
                                            if info["remaining"] <= 3:
                                                await stage(name)
                                                await self._wait_for_login_progress(
                                                    {callback_future}, timeout=info["remaining"] + 0.5,
                                                )
                                                continue
                                            value = info["code"]
                                        else:
                                            value = entry.password if name == "password" else entry.email
                                        try:
                                            await element.fill(value, timeout=5000)
                                        except TypeError:
                                            await element.fill(value)
                                        if callback_future.done():
                                            break
                                        if await self._click_submit(page, retry_delay=submit_retry_delay):
                                            submitted_at[name] = monotonic()
                                            hint = f"已填写并提交{label}，请检查浏览器是否已继续。"
                                            wait_seconds = post_click_delay
                                        else:
                                            hint = f"已填写{label}，请在浏览器中手动继续。"
                                except LoginCancelled:
                                    raise
                                except Exception:
                                    hint = f"请在浏览器中核对{label}并继续。"
                                attempted[name] = hint
                                if is_hidden and name in submitted_at:
                                    await stage(name)
                                else:
                                    await stage(name, hint)
                    else:
                        # Do not auto-confirm while any free-text input is visible on screen
                        other_input = await self._first_visible(
                            page,
                            'input[type="text"], input[type="tel"], input[type="number"], input[inputmode="numeric"], input:not([type]), textarea',
                        )
                        if callback_future.done():
                            break
                        if other_input is None and is_workspace_or_consent_page(current_url, page_text):
                            if is_hidden:
                                await stage("workspace_consent")
                            fp = _page_confirm_fingerprint(current_url, page_text)
                            if not auto_confirm_consent:
                                await stage("workspace_consent", "请在浏览器中选择对应工作区（如 Business）并点击继续授权。")
                            elif any(marker in page_text for marker in _CONSENT_ERROR_MARKERS):
                                await stage("workspace_consent", "工作区/授权页面出现异常提示，请在浏览器中检查并手动处理。")
                            else:
                                now = monotonic()
                                if any(_is_same_confirm_screen(prev, fp) for prev in clicked_confirm_pages):
                                    if now - last_confirm_click_at >= confirm_grace_seconds:
                                        await stage("workspace_consent", "已按默认工作区自动点击继续，如未自动跳转请在浏览器中手动确认。")
                                elif len(clicked_confirm_pages) >= _MAX_AUTO_CONFIRM_CLICKS or confirm_error_count >= _MAX_AUTO_CONFIRM_ERRORS:
                                    await stage("workspace_consent", "已多次尝试自动点击继续授权，请在浏览器中手动确认。")
                                else:
                                    found = await self._find_confirm_button(page, allow_generic_submit=False)
                                    if callback_future.done():
                                        break
                                    if found is None:
                                        if missing_confirm_fp is not None and _is_same_confirm_screen(missing_confirm_fp, fp):
                                            missing_confirm_ticks += 1
                                        else:
                                            missing_confirm_fp = fp
                                            missing_confirm_ticks = 1
                                        if missing_confirm_ticks >= 2:
                                            await stage("workspace_consent", "检测到工作区/授权确认页，未找到可点击的「继续」按钮，请在浏览器中手动确认。")
                                    else:
                                        missing_confirm_fp = None
                                        missing_confirm_ticks = 0
                                        confirm_btn, btn_label = found
                                        try:
                                            await stage("workspace_consent")
                                            await confirm_btn.click(timeout=5000)
                                            clicked_confirm_pages.append(fp)
                                            last_confirm_click_at = monotonic()
                                            self._log(f"[{entry.email}] 已保留默认工作区并自动点击「{btn_label}」")
                                            if callback_future.done():
                                                break
                                        except Exception:
                                            if callback_future.done():
                                                break
                                            confirm_error_count += 1
                                            if confirm_error_count >= _MAX_AUTO_CONFIRM_ERRORS:
                                                await stage("workspace_consent", "自动点击继续授权失败，请在浏览器中手动点击继续。")
                                        wait_seconds = post_click_delay
                        elif not page_text:
                            await stage("waiting_callback")
                        else:
                            if is_hidden:
                                now = monotonic()
                                if unknown_since is None:
                                    unknown_since = now
                                if now - unknown_since < unknown_grace_seconds:
                                    await stage("unknown_page")
                                else:
                                    await stage("unknown_page", "等待授权回调。请检查浏览器页面是否还需要操作。")
                            else:
                                await stage("unknown_page", "等待授权回调。请检查浏览器页面是否还需要操作。")
            await self._wait_for_login_progress({callback_future}, timeout=wait_seconds)

        try:
            return await callback_future
        except AccountBanned:
            await stage("account_banned")
            raise
