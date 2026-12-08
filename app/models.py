"""Pydantic models for configuration, accounts, API payloads, and OAuth jobs."""

from __future__ import annotations

from typing import Annotated, Any, Literal, Optional
from pydantic import BaseModel, Field, field_validator

PositiveId = Annotated[int, Field(ge=1)]
Concurrency = Annotated[int, Field(ge=0, le=1000)]
Priority = Annotated[int, Field(ge=0, le=10000)]
Nonempty = Annotated[str, Field(min_length=1)]
ExportScope = Literal["all", "config"]


def normalize_base_url(url: str) -> str:
    """Normalize Sub2API base URL without trailing slash."""
    return url.strip().rstrip("/")


class Sub2APIConfig(BaseModel):
    """Connection and default behavior settings for Sub2API."""

    base_url: str = ""
    auth_mode: Literal["api_key", "bearer"] = "api_key"
    api_key: str = ""
    default_group_ids: list[PositiveId] = Field(default_factory=list)
    default_proxy_id: Optional[int] = Field(default=None, ge=1)
    default_concurrency: int = Field(default=3, ge=0, le=1000)
    default_priority: int = Field(default=50, ge=0, le=10000)
    enable_schedulable_after_reauth: bool = True
    auto_fill_credentials: bool = True
    auto_confirm_workspace_consent: bool = True
    headless_login: bool = True
    local_browser_proxy: str = ""

    @field_validator("base_url")
    @classmethod
    def _clean_base_url(cls, value: str) -> str:
        return normalize_base_url(value)

    @field_validator("api_key", "local_browser_proxy")
    @classmethod
    def _strip_text(cls, value: str) -> str:
        return value.strip()

    @field_validator("default_group_ids", mode="before")
    @classmethod
    def _reject_boolean_group_ids(cls, value: Any) -> Any:
        if isinstance(value, (list, tuple)) and any(isinstance(group_id, bool) for group_id in value):
            raise ValueError("默认分组 ID 必须为正整数。")
        return value

    @field_validator("default_group_ids")
    @classmethod
    def _unique_default_group_ids(cls, value: list[int]) -> list[int]:
        return list(dict.fromkeys(value))


class RunResult(BaseModel):
    status: Literal["success", "error", "banned", "cancelled", "reconcile_required", "skipped"]
    message: str
    stage: Literal["login", "exchange", "exchanged", "write", "written"] = "login"
    account_id: Optional[int] = None
    operation_id: str = ""
    base_url: str = ""
    email: str = ""
    run_id: str = ""
    scheduling: Literal["not_requested", "pending", "enabled"] = "not_requested"


class BatchItem(BaseModel):
    entry_id: str
    email: str
    status: Literal["pending", "running", "success", "error", "banned", "cancelled", "reconcile_required", "skipped"] = "pending"
    message: str = ""
    account_id: Optional[int] = None


class BatchSnapshot(BaseModel):
    run_id: str
    base_url: str
    step: str = "launching"
    items: list[BatchItem]
    missing_ids: list[str] = Field(default_factory=list)
    duplicate_ids: list[str] = Field(default_factory=list)
    blocked_ids: list[str] = Field(default_factory=list)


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
    run_result: Optional[RunResult] = None


class AccountCreateRequest(BaseModel):
    """Request payload for creating one local account entry."""

    email: Nonempty
    password: Nonempty
    totp_secret: str = ""
    mode: Literal["smart", "reauth", "create"] = "smart"
    target_account_id: Optional[PositiveId] = None
    display_name: str = ""
    sub2api_proxy_id: Optional[PositiveId] = None
    group_ids: list[PositiveId] = Field(default_factory=list)
    concurrency: Optional[Concurrency] = None
    priority: Optional[Priority] = None
    browser_proxy: str = ""

    @field_validator("email", "totp_secret", "display_name", "browser_proxy", mode="before")
    @classmethod
    def _strip_fields(cls, value: str) -> str:
        return value.strip() if isinstance(value, str) else value


class AccountUpdateRequest(BaseModel):
    """Request payload for updating an existing local account entry."""

    email: Optional[Nonempty] = None
    password: Optional[Nonempty] = None
    totp_secret: Optional[str] = None
    mode: Optional[Literal["smart", "reauth", "create"]] = None
    target_account_id: Optional[PositiveId] = None
    display_name: Optional[str] = None
    sub2api_proxy_id: Optional[PositiveId] = None
    group_ids: Optional[list[PositiveId]] = None
    concurrency: Optional[Concurrency] = None
    priority: Optional[Priority] = None
    browser_proxy: Optional[str] = None

    @field_validator("email", "totp_secret", "display_name", "browser_proxy", mode="before")
    @classmethod
    def _strip_fields(cls, value: Optional[str]) -> Optional[str]:
        return value.strip() if isinstance(value, str) else value


class BatchImportRequest(BaseModel):
    """Request payload for batch importing accounts from multiline text."""

    text: str = Field(..., min_length=1)
    mode: Literal["smart", "reauth", "create"] = "smart"
    sub2api_proxy_id: Optional[int] = Field(default=None, ge=1)
    group_ids: list[PositiveId] = Field(default_factory=list)
    concurrency: Optional[int] = Field(default=None, ge=0, le=1000)
    priority: Optional[int] = Field(default=None, ge=0, le=10000)
    browser_proxy: str = ""
    valid_only: bool = False


class StartJobRequest(BaseModel):
    """Request payload to start OAuth login for selected entries."""

    entry_ids: list[str] = Field(..., min_length=1)


class DeleteBannedAccountsRequest(BaseModel):
    entry_ids: Optional[list[Nonempty]] = Field(default=None, min_length=1)
    delete_remote: bool = True

    @field_validator("entry_ids")
    @classmethod
    def _unique_entry_ids(cls, entry_ids: Optional[list[str]]) -> Optional[list[str]]:
        return list(dict.fromkeys(entry_ids)) if entry_ids is not None else None


class ManualCallbackRequest(BaseModel):
    """Request payload for manually submitting an OAuth callback URL."""

    callback_url: str = Field(..., min_length=1)
    run_id: Optional[str] = None
    item_id: Optional[str] = None


class RecoverStorageRequest(BaseModel):
    action: Literal["restore_backup", "reset"]


class ResolveResultRequest(BaseModel):
    action: Literal["mark_not_written", "confirm_written"]
    account_id: Optional[int] = Field(default=None, ge=1)


class ImportStorageRequest(BaseModel):
    backup: dict
    strategy: Literal["skip", "overwrite", "keep_both"] = "skip"
    preview: bool = True
    restore_config: bool = False
    import_accounts: bool = True
    keep_existing_api_key_if_empty: bool = True


Resource = Literal["groups", "proxies", "openai_accounts"]


class TestConnectionRequest(BaseModel):
    """Optional override config for testing Sub2API connectivity."""

    base_url: Optional[str] = None
    auth_mode: Optional[Literal["api_key", "bearer"]] = None
    api_key: Optional[str] = None
    resources: list[Resource] = Field(default_factory=lambda: ["groups", "proxies", "openai_accounts"], min_length=1)
