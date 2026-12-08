"""Playwright-assisted OAuth login manager with strict human-verification boundaries."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime
import re
from typing import Any, Optional
from urllib.parse import parse_qs, urlparse

from playwright.async_api import Browser, BrowserContext, Page, Route, async_playwright

from app.models import AccountEntry, Sub2APIConfig
from app.storage import StateStore
from app.sub2api_client import Sub2APIClient, Sub2APIError
from app.totp_utils import generate_totp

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
    "checking your browser",
    "just a moment",
    "human verification",
    "complete the security check",
    "请完成人机验证",
    "确认您是真人",
    "正在检查您的浏览器",
)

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
    if not parsed.scheme or not parsed.hostname:
        raise ValueError(f"本地浏览器代理格式无效: {raw}")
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
    step: str = "idle"  # idle | launching | logging_in | waiting_user | exchanging | done | error | cancelled
    waiting_reason: str = ""
    current_entry_id: str = ""
    current_email: str = ""
    current_index: int = 0
    pending_entry_ids: list[str] = field(default_factory=list)
    total_count: int = 0
    completed_count: int = 0
    failed_count: int = 0
    logs: list[str] = field(default_factory=list)


class OAuthJobManager:
    """Runs single or sequential OAuth login jobs in visible isolated Chrome windows."""

    def __init__(self, store: StateStore) -> None:
        self.store = store
        self._state = JobState()
        self._task: Optional[asyncio.Task[None]] = None
        self._cancel_event = asyncio.Event()
        self._manual_callback_future: Optional[asyncio.Future[str]] = None

    def _log(self, msg: str) -> None:
        ts = datetime.now().strftime("%H:%M:%S")
        line = f"[{ts}] {msg}"
        self._state.logs.append(line)
        if len(self._state.logs) > 200:
            self._state.logs = self._state.logs[-200:]

    def get_status(self) -> dict[str, Any]:
        helper: Optional[dict[str, Any]] = None
        if self._state.current_entry_id:
            entry = self.store.get_account(self._state.current_entry_id)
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
            "logs": list(self._state.logs),
            "helper": helper,
        }

    async def start(self, entry_ids: list[str]) -> None:
        if self._state.running:
            raise RuntimeError("已有登录任务正在运行，请先等待完成或点击取消")

        config = self.store.get_config()
        if not config.base_url or not config.api_key:
            raise ValueError("请先填写并保存 Sub2API 地址与管理员密钥 / Token")

        entries: list[AccountEntry] = []
        for eid in entry_ids:
            entry = self.store.get_account(eid)
            if entry is not None:
                entries.append(entry)
        if not entries:
            raise ValueError("未找到选中的账号条目")

        self._cancel_event = asyncio.Event()
        self._state = JobState(
            running=True,
            step="launching",
            current_entry_id=entries[0].id,
            current_email=entries[0].email,
            current_index=1,
            pending_entry_ids=[entry.id for entry in entries[1:]],
            total_count=len(entries),
        )
        self._log(f"开始执行 OAuth 登录任务，共 {len(entries)} 个账号")
        self._task = asyncio.create_task(self._run_queue(entries))

    async def cancel(self) -> None:
        if not self._state.running:
            return
        self._cancel_event.set()
        if self._manual_callback_future and not self._manual_callback_future.done():
            self._manual_callback_future.cancel()
        self._log("收到取消指令，正在中止当前任务...")

    def submit_manual_callback(self, callback_url: str) -> None:
        if not self._state.running or self._manual_callback_future is None:
            raise RuntimeError("当前没有正在等待 OAuth 回调的任务")
        parse_callback_url(callback_url)
        if not self._manual_callback_future.done():
            self._manual_callback_future.set_result(callback_url.strip())
            self._log("已收到手动提交的回调 URL，准备写入 Sub2API")

    async def _run_queue(self, entries: list[AccountEntry]) -> None:
        try:
            for idx, entry in enumerate(entries, start=1):
                if self._cancel_event.is_set():
                    self._state.step = "cancelled"
                    break

                self._state.current_index = idx
                self._state.current_entry_id = entry.id
                self._state.current_email = entry.email
                self._state.pending_entry_ids = [pending.id for pending in entries[idx:]]
                self._state.step = "launching"
                self._state.waiting_reason = ""

                try:
                    config = self.store.get_config()
                    account_id, message = await self._process_single(entry, config)
                    self.store.record_run_result(
                        entry.id,
                        status="success",
                        message=message,
                        sub2api_account_id=account_id,
                    )
                    self._state.completed_count += 1
                    self._log(f"✅ {entry.email}: {message}")
                except asyncio.CancelledError:
                    self.store.record_run_result(
                        entry.id,
                        status="cancelled",
                        message="已手动取消",
                    )
                    self._state.step = "cancelled"
                    self._log(f"⏹ {entry.email}: 任务已取消")
                    return
                except Exception as exc:
                    err_msg = str(exc) or exc.__class__.__name__
                    self.store.record_run_result(
                        entry.id,
                        status="error",
                        message=err_msg,
                    )
                    self._state.failed_count += 1
                    self._log(f"❌ {entry.email}: {err_msg}")

            if self._cancel_event.is_set():
                self._state.step = "cancelled"
            elif self._state.failed_count > 0 and self._state.completed_count == 0:
                self._state.step = "error"
            else:
                self._state.step = "done"
        finally:
            self._manual_callback_future = None
            self._state.running = False
            self._state.waiting_reason = ""
            self._state.pending_entry_ids = []
            self._log("任务队列执行结束")

    async def _resolve_target_account_id(
        self,
        client: Sub2APIClient,
        entry: AccountEntry,
    ) -> tuple[str, Optional[int]]:
        """Determine whether to reauthorize an existing account or create a new one."""
        if entry.mode == "create":
            return "create", None

        if entry.mode == "reauth":
            if entry.target_account_id:
                return "reauth", entry.target_account_id
            found = await client.find_openai_account_by_email(entry.email)
            if not found or not found.get("id"):
                raise Sub2APIError(
                    f"模式为“重登现有账号”，但未填写账号 ID 且未在 Sub2API 中匹配到 {entry.email}"
                )
            return "reauth", int(found["id"])

        # smart mode
        if entry.target_account_id:
            return "reauth", entry.target_account_id
        found = await client.find_openai_account_by_email(entry.email)
        if found and found.get("id"):
            return "reauth", int(found["id"])
        return "create", None

    async def _process_single(
        self,
        entry: AccountEntry,
        config: Sub2APIConfig,
    ) -> tuple[Optional[int], str]:
        async with Sub2APIClient(
            base_url=config.base_url,
            auth_mode=config.auth_mode,
            api_key=config.api_key,
        ) as client:
            return await self._process_single_with_client(client, entry, config)

    async def _process_single_with_client(
        self,
        client: Sub2APIClient,
        entry: AccountEntry,
        config: Sub2APIConfig,
    ) -> tuple[Optional[int], str]:
        self._state.step = "launching"
        self._log(f"[{entry.email}] 正在检查 Sub2API 目标账号并申请授权链接...")
        action, resolved_account_id = await self._resolve_target_account_id(client, entry)

        effective_proxy_id = (
            entry.sub2api_proxy_id
            if entry.sub2api_proxy_id is not None
            else config.default_proxy_id
        )
        auth_data = await client.generate_openai_auth_url(proxy_id=effective_proxy_id)
        auth_url = auth_data["auth_url"]
        session_id = auth_data["session_id"]
        expected_state = auth_data["state"]

        if action == "reauth":
            self._log(f"[{entry.email}] 已匹配 Sub2API 账号 #{resolved_account_id}，准备启动隔离 Chrome 窗口")
        else:
            self._log(f"[{entry.email}] 未匹配到现有账号，完成后将创建新账号")

        browser_proxy_str = entry.browser_proxy.strip() or config.local_browser_proxy.strip()
        proxy_cfg = parse_proxy_settings(browser_proxy_str)

        loop = asyncio.get_running_loop()
        callback_future: asyncio.Future[str] = loop.create_future()
        self._manual_callback_future = callback_future

        async with async_playwright() as p:
            browser = await self._launch_visible_browser(p)
            context: Optional[BrowserContext] = None
            try:
                ctx_kwargs: dict[str, Any] = {}
                if proxy_cfg is not None:
                    ctx_kwargs["proxy"] = proxy_cfg
                context = await browser.new_context(**ctx_kwargs)

                async def handle_callback(route: Route) -> None:
                    req_url = route.request.url
                    if not callback_future.done():
                        callback_future.set_result(req_url)
                    await route.fulfill(
                        status=200,
                        content_type="text/html; charset=utf-8",
                        body=_CALLBACK_HTML,
                    )

                await context.route("**/auth/callback*", handle_callback)
                page = await context.new_page()

                def on_frame_navigated(frame: Any) -> None:
                    if frame == page.main_frame:
                        url = frame.url or ""
                        if "/auth/callback" in url and "code=" in url and not callback_future.done():
                            callback_future.set_result(url)

                page.on("framenavigated", on_frame_navigated)

                self._state.step = "logging_in"
                self._log(f"[{entry.email}] 已打开独立 Chrome 窗口，正在加载 OpenAI 授权页面...")
                await page.goto(auth_url, wait_until="domcontentloaded", timeout=60_000)

                callback_url = await self._wait_and_assist_login(
                    page=page,
                    entry=entry,
                    auto_fill=config.auto_fill_credentials,
                    auto_confirm_consent=config.auto_confirm_workspace_consent,
                    callback_future=callback_future,
                )
            finally:
                if context is not None:
                    try:
                        await context.close()
                    except Exception:
                        pass
                try:
                    await browser.close()
                except Exception:
                    pass

        code, state = parse_callback_url(callback_url)
        if state != expected_state:
            raise Sub2APIError("回调中的 state 与本次授权会话不一致，请重试")

        self._state.step = "exchanging"
        self._state.waiting_reason = ""
        self._log(f"[{entry.email}] 已捕获授权回调，正在提交到 Sub2API...")

        if action == "reauth" and resolved_account_id is not None:
            token_info = await client.exchange_openai_code(
                session_id=session_id,
                code=code,
                state=state,
                proxy_id=effective_proxy_id,
            )
            updated = await client.apply_oauth_credentials(
                resolved_account_id,
                token_info,
                enable_schedulable=config.enable_schedulable_after_reauth,
            )
            warn = updated.get("_schedulable_warning")
            msg = f"重登成功并更新账号 #{resolved_account_id}"
            if warn:
                msg += f"（凭据已更新，但开启调度提示: {warn}）"
            return resolved_account_id, msg

        effective_groups = entry.group_ids or config.default_group_ids
        effective_concurrency = (
            entry.concurrency if entry.concurrency is not None else config.default_concurrency
        )
        effective_priority = (
            entry.priority if entry.priority is not None else config.default_priority
        )
        effective_name = entry.display_name.strip() or entry.email

        created = await client.create_account_from_oauth(
            session_id=session_id,
            code=code,
            state=state,
            name=effective_name,
            proxy_id=effective_proxy_id,
            concurrency=effective_concurrency,
            priority=effective_priority,
            group_ids=effective_groups,
        )
        new_id = created.get("id")
        new_id_int = int(new_id) if isinstance(new_id, (int, float)) else None
        suffix = f" #{new_id_int}" if new_id_int else ""
        return new_id_int, f"登录成功并已在 Sub2API 创建新账号{suffix}"

    @staticmethod
    async def _launch_visible_browser(playwright_obj: Any) -> Browser:
        try:
            return await playwright_obj.chromium.launch(channel="chrome", headless=False)
        except Exception:
            return await playwright_obj.chromium.launch(headless=False)

    @staticmethod
    async def _has_human_verification(page: Page) -> bool:
        for frame in page.frames:
            url = (frame.url or "").lower()
            if any(marker in url for marker in _CHALLENGE_IFRAME_MARKERS):
                return True
        try:
            body_text = (await page.inner_text("body", timeout=1000)).lower()
        except Exception:
            return False
        return any(marker in body_text for marker in _CHALLENGE_TEXT_MARKERS)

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

    async def _wait_and_assist_login(
        self,
        *,
        page: Page,
        entry: AccountEntry,
        auto_fill: bool,
        auto_confirm_consent: bool = True,
        callback_future: asyncio.Future[str],
        poll_interval: float = 1.0,
        confirm_grace_seconds: float = 3.5,
    ) -> str:
        email_filled = False
        password_filled = False
        totp_filled = False
        clicked_confirm_pages: list[tuple[str, str]] = []
        last_confirm_click_at = 0.0
        confirm_error_count = 0
        missing_confirm_fp: Optional[tuple[str, str]] = None
        missing_confirm_ticks = 0
        last_reason = ""
        deadline = asyncio.get_running_loop().time() + 300.0
        post_click_delay = max(poll_interval, min(1.2, poll_interval * 1.2))
        submit_retry_delay = min(0.25, poll_interval)

        def set_waiting(reason: str) -> None:
            nonlocal last_reason
            self._state.step = "waiting_user"
            self._state.waiting_reason = reason
            if reason != last_reason:
                last_reason = reason
                self._log(f"[{entry.email}] ⏸ {reason}")

        while not callback_future.done():
            if self._cancel_event.is_set():
                raise asyncio.CancelledError()
            if asyncio.get_running_loop().time() > deadline:
                raise TimeoutError("等待 OAuth 登录回调超时（300 秒）")

            try:
                if page.is_closed():
                    raise RuntimeError("浏览器窗口已被关闭，登录中止")
            except Exception as exc:
                if isinstance(exc, RuntimeError):
                    raise

            # Compliance rule: NEVER touch or automate any human verification / CAPTCHA / Turnstile.
            if await self._has_human_verification(page):
                set_waiting("检测到人机验证，请在弹出的 Chrome 窗口中手动完成")
                await asyncio.sleep(poll_interval)
                continue

            if not auto_fill and not auto_confirm_consent:
                set_waiting("已关闭自动填写与自动授权，请在弹出的 Chrome 窗口中完成登录")
                await asyncio.sleep(poll_interval)
                continue

            try:
                body_text = (await page.inner_text("body", timeout=1000)).lower()
            except Exception:
                body_text = ""

            # Never paste TOTP into an email verification input.
            if any(marker in body_text for marker in _EMAIL_OTP_MARKERS):
                set_waiting("检测到邮箱验证码，请在浏览器中手动输入邮箱收到的验证码")
                await asyncio.sleep(poll_interval)
                continue

            # Check standard password input first if visible
            pwd_input = await self._first_visible(
                page,
                'input[type="password"], input[name="password"], input[autocomplete="current-password"]',
            )
            if pwd_input is not None:
                if not auto_fill:
                    set_waiting("已关闭自动填写，请在弹出的 Chrome 窗口中完成登录")
                    await asyncio.sleep(poll_interval)
                    continue
                if not password_filled:
                    try:
                        cur_val = await pwd_input.input_value()
                    except Exception:
                        cur_val = ""
                    if not cur_val.strip():
                        self._state.step = "logging_in"
                        self._state.waiting_reason = ""
                        await pwd_input.fill(entry.password)
                        password_filled = True
                        if await self._click_submit(page, retry_delay=submit_retry_delay):
                            self._log(f"[{entry.email}] 已自动填入密码并提交")
                        else:
                            self._log(f"[{entry.email}] 已自动填入密码，未找到可点击的提交按钮")
                        await asyncio.sleep(post_click_delay)
                        continue
                else:
                    set_waiting("已提交密码，如需进一步确认请在浏览器中手动处理")
                    await asyncio.sleep(poll_interval)
                    continue

            # Check standard email/username input
            email_input = await self._first_visible(
                page,
                'input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]',
            )
            if email_input is not None:
                if not auto_fill:
                    set_waiting("已关闭自动填写，请在弹出的 Chrome 窗口中完成登录")
                    await asyncio.sleep(poll_interval)
                    continue
                if not email_filled:
                    try:
                        cur_val = await email_input.input_value()
                    except Exception:
                        cur_val = ""
                    if not cur_val.strip():
                        self._state.step = "logging_in"
                        self._state.waiting_reason = ""
                        await email_input.fill(entry.email)
                        email_filled = True
                        if await self._click_submit(page, retry_delay=submit_retry_delay):
                            self._log(f"[{entry.email}] 已自动填入邮箱并提交")
                        else:
                            self._log(f"[{entry.email}] 已自动填入邮箱，未找到可点击的提交按钮")
                        await asyncio.sleep(post_click_delay)
                        continue
                else:
                    set_waiting("已提交邮箱，如需手动处理请在浏览器中操作")
                    await asyncio.sleep(poll_interval)
                    continue

            # Check Authenticator TOTP input (strictly only when page mentions 2FA/authenticator)
            otp_input = await self._first_visible(
                page,
                'input[autocomplete="one-time-code"], input[name="code"], input[inputmode="numeric"]',
            )
            if otp_input is not None and any(m in body_text for m in _TOTP_TEXT_MARKERS):
                if not auto_fill:
                    set_waiting("已关闭自动填写，请在弹出的 Chrome 窗口中完成登录")
                    await asyncio.sleep(poll_interval)
                    continue
                if not entry.totp_secret:
                    set_waiting("需要 2FA 验证码，但该账号未填写 2FA 密钥，请在浏览器中手动输入")
                    await asyncio.sleep(poll_interval)
                    continue
                if not totp_filled:
                    try:
                        cur_val = await otp_input.input_value()
                    except Exception:
                        cur_val = ""
                    if not cur_val.strip():
                        totp_info = generate_totp(entry.totp_secret)
                        if totp_info["remaining"] <= 3:
                            self._log(f"[{entry.email}] 当前 2FA 剩余 {totp_info['remaining']}s，等待下一周期...")
                            await asyncio.sleep(totp_info["remaining"] + 0.5)
                            totp_info = generate_totp(entry.totp_secret)
                        self._state.step = "logging_in"
                        self._state.waiting_reason = ""
                        await otp_input.fill(totp_info["code"])
                        totp_filled = True
                        if await self._click_submit(page, retry_delay=submit_retry_delay):
                            self._log(f"[{entry.email}] 已自动填入 2FA 验证码 ({totp_info['code']}) 并提交")
                        else:
                            self._log(f"[{entry.email}] 已自动填入 2FA 验证码 ({totp_info['code']})，未找到可点击的提交按钮")
                        await asyncio.sleep(post_click_delay)
                        continue
                else:
                    set_waiting("已填入 2FA 验证码，如未自动跳转请在浏览器中确认")
                    await asyncio.sleep(poll_interval)
                    continue

            # Do not auto-confirm while any free-text input is visible on screen
            other_input = await self._first_visible(
                page,
                'input[type="text"], input[type="tel"], input[type="number"], input[inputmode="numeric"], input:not([type]), textarea',
            )
            current_url = getattr(page, "url", "") or ""

            # Workspace chooser or OAuth consent screen (never while any text/credential input is visible)
            has_visible_input = any(
                inp is not None for inp in (pwd_input, email_input, otp_input, other_input)
            )
            if not has_visible_input and is_workspace_or_consent_page(current_url, body_text):
                if not auto_confirm_consent:
                    set_waiting("请在浏览器中选择对应工作区（如 Business）并点击继续授权")
                    await asyncio.sleep(poll_interval)
                    continue

                if any(marker in body_text for marker in _CONSENT_ERROR_MARKERS):
                    set_waiting("工作区/授权页面出现异常提示，请在浏览器中检查并手动处理")
                    await asyncio.sleep(poll_interval)
                    continue

                fp = _page_confirm_fingerprint(current_url, body_text)
                now = asyncio.get_running_loop().time()

                if any(_is_same_confirm_screen(prev, fp) for prev in clicked_confirm_pages):
                    if now - last_confirm_click_at >= confirm_grace_seconds:
                        set_waiting("已按默认工作区自动点击继续，如未自动跳转请在浏览器中手动确认")
                    await asyncio.sleep(poll_interval)
                    continue

                if len(clicked_confirm_pages) >= _MAX_AUTO_CONFIRM_CLICKS or confirm_error_count >= _MAX_AUTO_CONFIRM_ERRORS:
                    set_waiting("已多次尝试自动点击继续授权，请在浏览器中手动确认")
                    await asyncio.sleep(poll_interval)
                    continue

                found = await self._find_confirm_button(page, allow_generic_submit=False)
                if found is None:
                    if missing_confirm_fp is not None and _is_same_confirm_screen(missing_confirm_fp, fp):
                        missing_confirm_ticks += 1
                    else:
                        missing_confirm_fp = fp
                        missing_confirm_ticks = 1
                    if missing_confirm_ticks >= 2:
                        set_waiting("检测到工作区/授权确认页，未找到可点击的「继续」按钮，请在浏览器中手动确认")
                    await asyncio.sleep(poll_interval)
                    continue

                missing_confirm_fp = None
                missing_confirm_ticks = 0
                confirm_btn, btn_label = found
                try:
                    self._state.step = "logging_in"
                    self._state.waiting_reason = ""
                    await confirm_btn.click(timeout=5000)
                    clicked_confirm_pages.append(fp)
                    last_confirm_click_at = asyncio.get_running_loop().time()
                    self._log(f"[{entry.email}] 已保留默认工作区并自动点击「{btn_label}」")
                    if callback_future.done():
                        break
                except Exception:
                    if callback_future.done():
                        break
                    confirm_error_count += 1
                    if confirm_error_count >= _MAX_AUTO_CONFIRM_ERRORS:
                        set_waiting("自动点击继续授权失败，请在浏览器中手动点击继续")
                await asyncio.sleep(post_click_delay)
                continue

            await asyncio.sleep(poll_interval)

        return await callback_future
