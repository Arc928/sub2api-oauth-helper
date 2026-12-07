"""Playwright-assisted OAuth login manager with strict human-verification boundaries."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime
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

_WORKSPACE_CONSENT_MARKERS = (
    "choose a workspace",
    "select a workspace",
    "select workspace",
    "would like to access",
    "authorize",
    "选择工作区",
    "工作空间",
    "授权访问",
)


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
                    break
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
    async def _click_submit(page: Page) -> None:
        submit = await OAuthJobManager._first_visible(
            page,
            'button[type="submit"], button:has-text("Continue"), button:has-text("继续")',
        )
        if submit is not None:
            await submit.click(timeout=5000)

    async def _wait_and_assist_login(
        self,
        *,
        page: Page,
        entry: AccountEntry,
        auto_fill: bool,
        callback_future: asyncio.Future[str],
    ) -> str:
        email_filled = False
        password_filled = False
        totp_filled = False
        last_reason = ""
        deadline = asyncio.get_running_loop().time() + 300.0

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
                await asyncio.sleep(1.0)
                continue

            if not auto_fill:
                set_waiting("已关闭自动填写，请在弹出的 Chrome 窗口中完成登录")
                await asyncio.sleep(1.0)
                continue

            try:
                body_text = (await page.inner_text("body", timeout=1000)).lower()
            except Exception:
                body_text = ""

            # Never paste TOTP into an email verification input.
            if any(marker in body_text for marker in _EMAIL_OTP_MARKERS):
                set_waiting("检测到邮箱验证码，请在浏览器中手动输入邮箱收到的验证码")
                await asyncio.sleep(1.0)
                continue

            # Check standard password input first if visible
            pwd_input = await self._first_visible(
                page,
                'input[type="password"], input[name="password"], input[autocomplete="current-password"]',
            )
            if pwd_input is not None:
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
                        self._log(f"[{entry.email}] 已自动填入密码并提交")
                        await self._click_submit(page)
                        await asyncio.sleep(1.2)
                        continue
                else:
                    set_waiting("已提交密码，如需进一步确认请在浏览器中手动处理")
                    await asyncio.sleep(1.0)
                    continue

            # Check standard email/username input
            email_input = await self._first_visible(
                page,
                'input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]',
            )
            if email_input is not None:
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
                        self._log(f"[{entry.email}] 已自动填入邮箱并提交")
                        await self._click_submit(page)
                        await asyncio.sleep(1.2)
                        continue
                else:
                    set_waiting("已提交邮箱，如需手动处理请在浏览器中操作")
                    await asyncio.sleep(1.0)
                    continue

            # Check Authenticator TOTP input (strictly only when page mentions 2FA/authenticator)
            otp_input = await self._first_visible(
                page,
                'input[autocomplete="one-time-code"], input[name="code"], input[inputmode="numeric"]',
            )
            if otp_input is not None and any(m in body_text for m in _TOTP_TEXT_MARKERS):
                if not entry.totp_secret:
                    set_waiting("需要 2FA 验证码，但该账号未填写 2FA 密钥，请在浏览器中手动输入")
                    await asyncio.sleep(1.0)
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
                        self._log(f"[{entry.email}] 已自动填入 2FA 验证码 ({totp_info['code']}) 并提交")
                        await self._click_submit(page)
                        await asyncio.sleep(1.2)
                        continue
                else:
                    set_waiting("已填入 2FA 验证码，如未自动跳转请在浏览器中确认")
                    await asyncio.sleep(1.0)
                    continue

            # Workspace chooser or consent screen -> pause for explicit user choice
            if any(marker in body_text for marker in _WORKSPACE_CONSENT_MARKERS):
                set_waiting("请在浏览器中选择对应工作区（如 Business）并点击继续授权")
                await asyncio.sleep(1.0)
                continue

            await asyncio.sleep(1.0)

        return await callback_future
