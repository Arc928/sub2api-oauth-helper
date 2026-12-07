"""TOTP 2FA utilities and batch account line parser."""

from __future__ import annotations

import base64
import re
import time
from typing import Any
from urllib.parse import parse_qs, urlparse

import pyotp

_PROXY_PREFIXES = ("http://", "https://", "socks5://", "socks5h://", "socks4://")
_SPLIT_DELIMITERS = ("----", "|", "\t", ",")
_BASE32_RE = re.compile(r"^[A-Z2-7]+=*$")
_ZERO_WIDTH_RE = re.compile(r"[\u200b\u200c\u200d\ufeff\r]")
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _strip_invisible(text: str) -> str:
    return _ZERO_WIDTH_RE.sub("", text or "").strip()


def normalize_totp_secret(raw: str) -> str:
    """Normalize a raw Base32 secret or otpauth://totp/... URI and validate it."""
    text = _strip_invisible(raw)
    if not text:
        return ""

    if text.lower().startswith("otpauth://"):
        parsed = urlparse(text)
        query = parse_qs(parsed.query)
        secret_values = query.get("secret")
        if not secret_values or not secret_values[0].strip():
            raise ValueError("otpauth URI 中缺少 secret 参数")
        text = secret_values[0]

    cleaned = re.sub(r"[\s\-]+", "", _strip_invisible(text)).upper()
    if not cleaned:
        raise ValueError("2FA 密钥为空")

    # Pad to multiple of 8 for Base32 validation if needed
    pad_len = (-len(cleaned)) % 8
    padded = cleaned + ("=" * pad_len)
    if not _BASE32_RE.match(padded):
        raise ValueError("2FA 密钥不是有效的 Base32 字符串")
    try:
        base64.b32decode(padded, casefold=True)
    except Exception as exc:
        raise ValueError(f"2FA 密钥解析失败: {exc}") from exc

    return cleaned


def generate_totp(raw: str, at_time: float | None = None) -> dict[str, Any]:
    """Generate the current 6-digit TOTP code and remaining validity seconds."""
    secret = normalize_totp_secret(raw)
    if not secret:
        raise ValueError("未配置 2FA 密钥")

    period = 30
    now = time.time() if at_time is None else at_time
    totp = pyotp.TOTP(secret, interval=period)
    code = totp.at(now)
    elapsed = int(now) % period
    remaining = period - elapsed
    if remaining <= 0:
        remaining = period
    return {"code": code, "remaining": remaining, "period": period}


def _split_account_line(line: str) -> list[str]:
    """Split a single account line using the highest-priority matching delimiter."""
    for delim in _SPLIT_DELIMITERS:
        if delim in line:
            return [_strip_invisible(part) for part in line.split(delim)]
    return [_strip_invisible(part) for part in line.split()]


def parse_batch_accounts(text: str) -> list[dict[str, Any]]:
    """Parse multiline account text into normalized account creation dicts.

    Supported formats per line:
      email----password----totp_secret----optional(target_account_id or browser_proxy)
      Also supports `|`, tab, comma, or whitespace delimiters.
      Blank lines, `#` comments, and non-account instruction lines (e.g. `=== 使用说明 ===`)
      are automatically skipped.
    """
    results: list[dict[str, Any]] = []
    for idx, raw_line in enumerate(text.splitlines(), start=1):
        line = _strip_invisible(raw_line)
        if not line or line.startswith("#"):
            continue

        parts = _split_account_line(line)
        while parts and parts[-1] == "":
            parts.pop()

        # Skip non-account header / instruction lines (lines whose first column is not an email)
        if not parts or not _EMAIL_RE.match(parts[0]):
            continue

        if len(parts) < 2 or not parts[1]:
            raise ValueError(f"第 {idx} 行（{parts[0]}）缺少密码，格式应为 邮箱----密码----2FA密钥")

        email = parts[0]
        password = parts[1]
        totp_raw = parts[2] if len(parts) >= 3 else ""
        try:
            totp_secret = normalize_totp_secret(totp_raw) if totp_raw else ""
        except ValueError as exc:
            raise ValueError(f"第 {idx} 行（{email}）{exc}") from exc

        target_account_id: int | None = None
        browser_proxy = ""
        for extra in parts[3:]:
            if not extra:
                continue
            if extra.isdigit():
                parsed_id = int(extra)
                if parsed_id <= 0:
                    raise ValueError(f"第 {idx} 行目标账号 ID 必须大于 0")
                target_account_id = parsed_id
            elif extra.lower().startswith(_PROXY_PREFIXES):
                browser_proxy = extra
            else:
                raise ValueError(
                    f"第 {idx} 行附加字段无法识别 '{extra}'（应为纯数字账号 ID 或 http/socks5 代理地址）"
                )

        results.append(
            {
                "email": email,
                "password": password,
                "totp_secret": totp_secret,
                "target_account_id": target_account_id,
                "browser_proxy": browser_proxy,
            }
        )

    if not results:
        raise ValueError("未解析到有效账号行（每行需以邮箱开头，例如 邮箱----密码----2FA密钥）")

    return results
