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
        if parsed.netloc.lower() != "totp":
            raise ValueError("otpauth 仅支持 TOTP，无法使用 HOTP 或其他类型。")
        query = parse_qs(parsed.query, keep_blank_values=True)
        for key, expected in (("algorithm", "SHA1"), ("digits", "6"), ("period", "30")):
            if key in query and [item.upper() for item in query[key]] != [expected]:
                raise ValueError(f"TOTP {key} 仅支持 {expected}。")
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
    for delimiter in _SPLIT_DELIMITERS:
        if delimiter in line:
            return line.split(delimiter)
    # Whitespace-delimited records cannot represent whitespace inside fields.
    return line.split()


def preview_batch_accounts(text: str, existing_emails: set[str] | None = None) -> dict[str, list]:
    preview: dict[str, list] = {"valid": [], "errors": [], "skipped": [], "duplicates": []}
    seen: set[str] = set()
    existing = existing_emails or set()
    for line_no, raw in enumerate(text.replace("\r\n", "\n").split("\n"), start=1):
        stripped = _strip_invisible(raw)
        if not stripped or stripped.startswith("#"):
            preview["skipped"].append({"line": line_no, "reason": "注释" if stripped else "空行"})
            continue
        parts = _split_account_line(raw)
        email = _strip_invisible(parts[0]) if parts else ""
        if not _EMAIL_RE.fullmatch(email):
            kind = "errors" if "@" in email else "skipped"
            preview[kind].append({"line": line_no, "reason": "邮箱格式无效" if kind == "errors" else "说明行"})
            continue
        try:
            if len(parts) < 2 or not parts[1]:
                raise ValueError("缺少密码")
            secret = normalize_totp_secret(parts[2]) if len(parts) > 2 else ""
            target_id = None
            proxy = ""
            for part in parts[3:]:
                extra = _strip_invisible(part)
                if not extra:
                    continue
                if extra.isascii() and extra.isdecimal():
                    if int(extra) < 1 or target_id is not None:
                        raise ValueError("目标账号 ID 必须为正整数，且每行只能有一个")
                    target_id = int(extra)
                elif extra.lower().startswith(_PROXY_PREFIXES):
                    if proxy:
                        raise ValueError("每行只能有一个浏览器代理")
                    proxy = extra
                else:
                    raise ValueError("附加字段应为账号 ID 或 HTTP/SOCKS 代理地址")
        except ValueError as exc:
            preview["errors"].append({"line": line_no, "email": email, "reason": str(exc)})
            continue
        canonical = email.casefold()
        if canonical in existing or canonical in seen:
            preview["duplicates"].append({
                "line": line_no, "email": email, "existing": canonical in existing, "in_batch": canonical in seen,
            })
        seen.add(canonical)
        preview["valid"].append({
            "line": line_no, "email": email, "password": parts[1], "totp_secret": secret,
            "target_account_id": target_id, "browser_proxy": proxy,
        })
    return preview


def parse_batch_accounts(text: str) -> list[dict[str, Any]]:
    preview = preview_batch_accounts(text)
    if preview["errors"]:
        error = preview["errors"][0]
        raise ValueError(f"第 {error['line']} 行 {error['reason']}")
    if not preview["valid"]:
        raise ValueError("未解析到有效账号行（每行需以邮箱开头，例如 邮箱----密码----2FA密钥）")
    return [{key: value for key, value in row.items() if key != "line"} for row in preview["valid"]]
