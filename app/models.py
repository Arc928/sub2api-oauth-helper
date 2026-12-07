"""Pydantic models for configuration, accounts, API payloads, and OAuth jobs."""

from __future__ import annotations

from typing import Literal, Optional
from pydantic import BaseModel, Field, field_validator


def normalize_base_url(url: str) -> str:
    """Normalize Sub2API base URL without trailing slash."""
    return url.strip().rstrip("/")


class Sub2APIConfig(BaseModel):
    """Connection and default behavior settings for Sub2API."""

    base_url: str = ""
    auth_mode: Literal["api_key", "bearer"] = "api_key"
    api_key: str = ""
    default_group_ids: list[int] = Field(default_factory=list)
    default_proxy_id: Optional[int] = None
    default_concurrency: int = Field(default=3, ge=0, le=1000)
    default_priority: int = Field(default=50, ge=0, le=10000)
    enable_schedulable_after_reauth: bool = True
    auto_fill_credentials: bool = True
    auto_confirm_workspace_consent: bool = True
    local_browser_proxy: str = ""

    @field_validator("base_url")
    @classmethod
    def _clean_base_url(cls, value: str) -> str:
        return normalize_base_url(value)

    @field_validator("api_key", "local_browser_proxy")
    @classmethod
    def _strip_text(cls, value: str) -> str:
        return value.strip()


class AccountEntry(BaseModel):
    """Saved OpenAI account entry for local OAuth login / reauth."""

    id: str
    email: str
    password: str
    totp_secret: str = ""
    mode: Literal["smart", "reauth", "create"] = "smart"
    target_account_id: Optional[int] = None
    display_name: str = ""
    sub2api_proxy_id: Optional[int] = None
    group_ids: list[int] = Field(default_factory=list)
    concurrency: Optional[int] = None
    priority: Optional[int] = None
    browser_proxy: str = ""
    last_status: str = ""
    last_message: str = ""
    last_sub2api_account_id: Optional[int] = None
    last_run_at: Optional[str] = None


class AccountCreateRequest(BaseModel):
    """Request payload for creating one local account entry."""

    email: str = Field(..., min_length=1)
    password: str = Field(..., min_length=1)
    totp_secret: str = ""
    mode: Literal["smart", "reauth", "create"] = "smart"
    target_account_id: Optional[int] = Field(default=None, ge=1)
    display_name: str = ""
    sub2api_proxy_id: Optional[int] = Field(default=None, ge=1)
    group_ids: list[int] = Field(default_factory=list)
    concurrency: Optional[int] = Field(default=None, ge=0, le=1000)
    priority: Optional[int] = Field(default=None, ge=0, le=10000)
    browser_proxy: str = ""

    @field_validator("email", "totp_secret", "display_name", "browser_proxy")
    @classmethod
    def _strip_fields(cls, value: str) -> str:
        return value.strip()


class AccountUpdateRequest(BaseModel):
    """Request payload for updating an existing local account entry."""

    email: Optional[str] = None
    password: Optional[str] = None
    totp_secret: Optional[str] = None
    mode: Optional[Literal["smart", "reauth", "create"]] = None
    target_account_id: Optional[int] = None
    display_name: Optional[str] = None
    sub2api_proxy_id: Optional[int] = None
    group_ids: Optional[list[int]] = None
    concurrency: Optional[int] = None
    priority: Optional[int] = None
    browser_proxy: Optional[str] = None


class BatchImportRequest(BaseModel):
    """Request payload for batch importing accounts from multiline text."""

    text: str = Field(..., min_length=1)
    mode: Literal["smart", "reauth", "create"] = "smart"
    sub2api_proxy_id: Optional[int] = Field(default=None, ge=1)
    group_ids: list[int] = Field(default_factory=list)
    concurrency: Optional[int] = Field(default=None, ge=0, le=1000)
    priority: Optional[int] = Field(default=None, ge=0, le=10000)
    browser_proxy: str = ""


class StartJobRequest(BaseModel):
    """Request payload to start OAuth login for selected entries."""

    entry_ids: list[str] = Field(..., min_length=1)


class ManualCallbackRequest(BaseModel):
    """Request payload for manually submitting an OAuth callback URL."""

    callback_url: str = Field(..., min_length=1)


class TestConnectionRequest(BaseModel):
    """Optional override config for testing Sub2API connectivity."""

    base_url: Optional[str] = None
    auth_mode: Optional[Literal["api_key", "bearer"]] = None
    api_key: Optional[str] = None
