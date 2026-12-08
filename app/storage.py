"""Thread-safe JSON persistence for Sub2API config and account entries."""

from __future__ import annotations

import asyncio
import json
import os
import stat
import tempfile
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional, TypeVar

from app.models import (
    AccountCreateRequest,
    AccountEntry,
    AccountUpdateRequest,
    BatchSnapshot,
    ExportScope,
    RunResult,
    Sub2APIConfig,
)
from app.totp_utils import normalize_totp_secret

DEFAULT_DATA_PATH = Path(__file__).resolve().parent.parent / "data" / "state.json"
_STORAGE_THREAD = ThreadPoolExecutor(max_workers=1, thread_name_prefix="state-store")
T = TypeVar("T")
_INVALID_BACKUP_FORMAT = "备份文件格式无效：需包含 config（可选 accounts）或有效的连接配置对象。"
_INVALID_BACKUP_FIELDS = "备份包含无效的配置、账号字段或 2FA 密钥。"
_CONFIG_LABELS = {
    "base_url": "Sub2API 地址",
    "auth_mode": "鉴权方式",
    "api_key": "管理员密钥 / Token",
    "default_group_ids": "默认分组 ID",
    "default_proxy_id": "默认出站代理 ID",
    "default_concurrency": "默认并发",
    "default_priority": "默认优先级",
    "enable_schedulable_after_reauth": "重登后自动开启调度",
    "auto_fill_credentials": "自动填写凭据",
    "auto_confirm_workspace_consent": "自动确认默认工作区与授权",
    "headless_login": "后台静默登录",
    "local_browser_proxy": "本地浏览器代理",
}


def _parse_backup_account(raw_entry: Any) -> AccountEntry:
    if not isinstance(raw_entry, dict):
        raise ValueError("invalid account entry")
    for field, minimum, maximum in (
        ("target_account_id", 1, None),
        ("sub2api_proxy_id", 1, None),
        ("concurrency", 0, 1000),
        ("priority", 0, 10000),
    ):
        value = raw_entry.get(field)
        if value is None:
            continue
        if type(value) is not int or value < minimum or (maximum is not None and value > maximum):
            raise ValueError(f"invalid {field}")
    group_ids = raw_entry.get("group_ids", [])
    if not isinstance(group_ids, list) or any(type(value) is not int or value < 1 for value in group_ids):
        raise ValueError("invalid group_ids")

    item = AccountEntry.model_validate(raw_entry)
    item.email = item.email.strip()
    if not item.email or not item.password:
        raise ValueError("missing account credentials")
    item.totp_secret = normalize_totp_secret(item.totp_secret)
    return item


def _compare_backup_config(
    current: Sub2APIConfig, incoming: Sub2APIConfig, keep_existing_api_key_if_empty: bool,
    will_restore_config: bool, secrets_redacted: bool,
) -> tuple[Sub2APIConfig, dict[str, Any]]:
    incoming_has_api_key = bool(incoming.api_key)
    current_has_api_key = bool(current.api_key)
    effective = incoming
    if keep_existing_api_key_if_empty and not incoming_has_api_key and current_has_api_key:
        effective = incoming.model_copy(update={"api_key": current.api_key})
        api_key_action = "kept_existing"
    elif incoming.api_key == current.api_key:
        api_key_action = "unchanged"
    elif not current_has_api_key:
        api_key_action = "set"
    elif incoming_has_api_key:
        api_key_action = "updated"
    else:
        api_key_action = "cleared"

    api_key_changed = effective.api_key != current.api_key
    before = current.model_dump(exclude={"api_key"})
    after = effective.model_dump(exclude={"api_key"})
    key_status_after = {"updated": "已设置（将更新）", "set": "已设置", "cleared": "未设置（将清空）"}
    changes: list[dict[str, Any]] = []
    for field in Sub2APIConfig.model_fields:
        label = _CONFIG_LABELS[field]
        if field == "api_key":
            if api_key_changed:
                changes.append({
                    "field": field,
                    "label": label,
                    "before": "已设置" if current_has_api_key else "未设置",
                    "after": key_status_after[api_key_action],
                    "redacted": True,
                })
        elif before[field] != after[field]:
            changes.append({"field": field, "label": label, "before": before[field], "after": after[field]})

    return effective, {
        "will_restore": will_restore_config,
        "changed": bool(changes),
        "connection_changed": (
            effective.base_url != current.base_url or effective.auth_mode != current.auth_mode or api_key_changed
        ),
        "incoming_base_url": incoming.base_url,
        "incoming_has_api_key": incoming_has_api_key,
        "secrets_redacted": secrets_redacted,
        "api_key_action": api_key_action,
        "changes": changes,
    }


class StorageError(Exception):
    """A local state operation that needs user attention."""


class StorageLoadError(StorageError):
    """The primary state needs recovery before regular writes can proceed."""


class StateStore:
    """Thread-safe local JSON state store with 0600 file permissions on POSIX."""

    def __init__(self, file_path: Path | str = DEFAULT_DATA_PATH) -> None:
        self.file_path = Path(file_path)
        self.backup_path = self.file_path.with_suffix(self.file_path.suffix + ".bak")
        self._lock = threading.RLock()
        self._config = Sub2APIConfig()
        self._accounts: list[AccountEntry] = []
        self._batch: BatchSnapshot | None = None
        self._backup_available = False
        self._load_error = ""
        self._load()

    async def run(self, fn: Callable[..., T], *args: Any) -> T:
        return await asyncio.get_running_loop().run_in_executor(_STORAGE_THREAD, fn, *args)

    def _ensure_dir(self) -> None:
        self.file_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.file_path.parent, 0o700)
        except OSError:
            pass

    @staticmethod
    def _read(path: Path) -> tuple[Sub2APIConfig, list[AccountEntry], BatchSnapshot | None]:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or not isinstance(raw.get("accounts"), list):
            raise ValueError("状态文件缺少账号列表")
        config_data = raw["config"]
        if isinstance(config_data, dict) and config_data.get("default_proxy_id") == 0:
            config_data = {**config_data, "default_proxy_id": None}
        config = Sub2APIConfig.model_validate(config_data)
        batch = BatchSnapshot.model_validate(raw["batch"]) if raw.get("batch") is not None else None
        return config, [AccountEntry.model_validate(item) for item in raw["accounts"]], batch

    def _load(self) -> None:
        try:
            self._read(self.backup_path)
            self._backup_available = True
        except (OSError, ValueError, KeyError):
            pass
        try:
            self._config, self._accounts, self._batch = self._read(self.file_path)
        except FileNotFoundError:
            if self._backup_available:
                self._load_error = "找不到状态文件，可从备份恢复或重置。"
        except (OSError, ValueError, KeyError) as exc:
            self._load_error = f"无法加载状态文件（{type(exc).__name__}），请恢复备份或重置。"

    def get_storage_status(self) -> dict[str, Any]:
        with self._lock:
            return {"load_error": self._load_error, "backup_available": self._backup_available}

    def require_writable(self) -> None:
        if self._load_error:
            raise StorageLoadError(self._load_error)

    @staticmethod
    def _encode(config: Sub2APIConfig, accounts: list[AccountEntry], batch: BatchSnapshot | None = None) -> str:
        payload = {
            "config": config.model_dump(),
            "accounts": [item.model_dump() for item in accounts],
        }
        if batch is not None:
            payload["batch"] = batch.model_dump()
        return json.dumps(payload, ensure_ascii=False, indent=2)

    @staticmethod
    def _atomic_write(path: Path, content: str | bytes) -> None:
        fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(content.encode("utf-8") if isinstance(content, str) else content)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_name, path)
        except BaseException:
            try:
                Path(tmp_name).unlink(missing_ok=True)
            except OSError:
                pass
            raise

    def _save(self, config: Sub2APIConfig, accounts: list[AccountEntry], batch: BatchSnapshot | None = None) -> None:
        self.require_writable()
        batch = self._batch if batch is None else batch
        try:
            self._ensure_dir()
            candidate = self._encode(config, accounts, batch)
            self._atomic_write(self.file_path, candidate)
        except (OSError, ValueError) as exc:
            reason = exc.strerror if isinstance(exc, OSError) else None
            raise StorageError(f"保存本地状态失败（{reason or type(exc).__name__}）") from exc
        self._config, self._accounts, self._batch = config, accounts, batch
        try:
            self._atomic_write(self.backup_path, candidate)
        except OSError:
            # The primary transaction is already committed.
            pass
        else:
            self._backup_available = True

    def _archive_unreadable_state(self) -> Path | None:
        archive = self.file_path.with_name(f"{self.file_path.name}.unreadable.{uuid.uuid4().hex}")
        try:
            try:
                if os.link in os.supports_follow_symlinks:
                    os.link(self.file_path, archive, follow_symlinks=False)
                    return archive
                if not self.file_path.is_symlink():
                    os.link(self.file_path, archive)
                    return archive
            except (FileNotFoundError, FileExistsError):
                raise
            except (NotImplementedError, OSError):
                # Some filesystems cannot create hard links.
                pass

            source = self.file_path.lstat()
            if stat.S_ISLNK(source.st_mode):
                attributes = getattr(source, "st_file_attributes", 0)
                archive.symlink_to(self.file_path.readlink(), target_is_directory=bool(
                    attributes & stat.FILE_ATTRIBUTE_DIRECTORY
                ))
            elif stat.S_ISREG(source.st_mode):
                with self.file_path.open("rb") as handle:
                    # Check that the opened file is the same entry seen by lstat before reading it.
                    if not os.path.samestat(source, os.fstat(handle.fileno())):
                        raise OSError("状态文件在归档时已更改")
                    content = handle.read()
                self._atomic_write(archive, content)
            else:
                raise OSError("状态文件类型无法归档")
        except FileNotFoundError:
            if not os.path.lexists(self.file_path):
                return None
            raise
        return archive

    def recover(self, action: str) -> dict[str, Any]:
        with self._lock:
            if not self._load_error:
                raise StorageLoadError("当前状态正常，无需恢复或重置。")
            try:
                if action == "restore_backup":
                    config, accounts, batch = self._read(self.backup_path)
                else:
                    config, accounts, batch = Sub2APIConfig(), [], None
                archive = self._archive_unreadable_state()
                self._atomic_write(self.file_path, self._encode(config, accounts, batch))
            except (OSError, NotImplementedError, ValueError, KeyError) as exc:
                raise StorageError(f"恢复本地状态失败（{type(exc).__name__}），请检查状态文件和备份。") from exc
            self._config, self._accounts, self._batch = config, accounts, batch
            self._load_error = ""
            return {"archived_file": archive.name if archive is not None else None}

    def get_batch(self) -> BatchSnapshot | None:
        with self._lock:
            batch = self._batch.model_copy(deep=True) if self._batch is not None else None
            if batch is None:
                return None
            by_id = {entry.id: entry.run_result for entry in self._accounts}
            for item in batch.items:
                result = by_id.get(item.entry_id)
                if result and result.run_id == batch.run_id:
                    item.status = result.status
                    item.message = result.message
                    item.account_id = result.account_id
                elif item.status == "running":
                    item.status = "pending"
            return batch

    def save_batch(self, batch: BatchSnapshot) -> None:
        with self._lock:
            self._save(self._config, self._accounts, batch.model_copy(deep=True))

    def export_state(self, scope: ExportScope = "all", include_secrets: bool = True) -> dict[str, Any]:
        with self._lock:
            self.require_writable()
            if scope not in ("all", "config"):
                raise ValueError("不支持的导出范围。")
            if scope == "all" and not include_secrets:
                raise ValueError("完整备份包含账号登录凭据，不支持脱敏导出；如需脱敏请仅导出连接配置。")

            exported_at = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
            config_data = self._config.model_dump()
            if not include_secrets:
                config_data["api_key"] = ""
            backup = {
                "version": 1,
                "scope": scope,
                "exported_at": exported_at,
                "secrets_redacted": not include_secrets,
                "config": config_data,
            }
            if scope == "all":
                backup["accounts"] = [entry.model_dump() for entry in self._accounts]
            return backup

    def import_state(
        self, backup: dict[str, Any], strategy: str, preview: bool, restore_config: bool,
        pending_ids: set[str], import_accounts: bool = True, keep_existing_api_key_if_empty: bool = True,
    ) -> dict[str, Any]:
        with self._lock:
            self.require_writable()
            if not isinstance(backup, dict):
                raise ValueError(_INVALID_BACKUP_FORMAT)
            if "version" in backup and (type(backup["version"]) is not int or backup["version"] != 1):
                raise ValueError("不支持此备份版本。")
            scope = backup.get("scope")
            if "scope" in backup and scope not in ("all", "config"):
                raise ValueError("不支持此备份范围。")

            if "config" in backup:
                config_data = backup["config"]
                has_accounts = backup.get("accounts") is not None
                if has_accounts and scope == "config":
                    raise ValueError("纯配置备份不应包含账号列表。")
                if not has_accounts and scope == "all":
                    raise ValueError("完整备份缺少账号列表。")
                raw_accounts = backup["accounts"] if has_accounts else []
                if not isinstance(config_data, dict) or not isinstance(raw_accounts, list):
                    raise ValueError(_INVALID_BACKUP_FORMAT)
            elif backup and backup.keys() <= Sub2APIConfig.model_fields.keys():
                config_data = backup
                has_accounts = False
                raw_accounts = []
            else:
                raise ValueError(_INVALID_BACKUP_FORMAT)

            try:
                proxy_id = config_data.get("default_proxy_id")
                if type(proxy_id) is int and proxy_id == 0:
                    config_data = {**config_data, "default_proxy_id": None}
                if any(isinstance(config_data.get(field), bool) for field in (
                    "default_proxy_id", "default_concurrency", "default_priority",
                )):
                    raise ValueError("invalid numeric config field")
                imported_config = Sub2APIConfig.model_validate(config_data)
            except ValueError as exc:
                raise ValueError(_INVALID_BACKUP_FIELDS) from exc
            will_import_accounts = has_accounts and import_accounts
            if not restore_config and not will_import_accounts:
                raise ValueError("请至少选择一项要导入的内容（恢复连接配置或导入账号）。")

            effective_config, config_summary = _compare_backup_config(
                self._config, imported_config, keep_existing_api_key_if_empty,
                restore_config, bool(backup.get("secrets_redacted", False)),
            )
            report: dict[str, Any] = {
                "preview": preview,
                "added": 0,
                "overwritten": 0,
                "skipped": 0,
                "duplicates": [],
                "blocked": [],
                "scope": "all" if has_accounts else "config",
                "has_config": True,
                "has_accounts": has_accounts,
                "incoming_account_count": len(raw_accounts),
                "will_restore_config": restore_config,
                "will_import_accounts": will_import_accounts,
                "config_summary": config_summary,
            }
            candidate = self._accounts
            if will_import_accounts:
                try:
                    incoming = [_parse_backup_account(entry) for entry in raw_accounts]
                except ValueError as exc:
                    raise ValueError(_INVALID_BACKUP_FIELDS) from exc
                candidate = self._accounts.copy()
                ids = {item.id for item in candidate}
                by_email = {item.email.casefold(): idx for idx, item in reversed(list(enumerate(candidate)))}
                for item in incoming:
                    email = item.email.casefold()
                    if email in by_email:
                        report["duplicates"].append(item.email)
                        if strategy == "skip":
                            report["skipped"] += 1
                            continue
                        if strategy == "overwrite":
                            index = by_email[email]
                            existing = candidate[index]
                            if existing.id in pending_ids or (
                                existing.run_result and existing.run_result.status == "reconcile_required"
                            ):
                                report["blocked"].append(existing.email)
                                report["skipped"] += 1
                                continue
                            candidate[index] = item.model_copy(update={"id": existing.id})
                            report["overwritten"] += 1
                            continue
                    if item.id in ids or not item.id:
                        item.id = uuid.uuid4().hex
                    ids.add(item.id)
                    by_email.setdefault(email, len(candidate))
                    candidate.append(item)
                    report["added"] += 1
            if not preview:
                self._save(effective_config if restore_config else self._config, candidate)
            return report

    def get_config(self) -> Sub2APIConfig:
        with self._lock:
            return self._config.model_copy(deep=True)

    def update_config(self, config: Sub2APIConfig) -> Sub2APIConfig:
        with self._lock:
            self._save(config.model_copy(deep=True), self._accounts)
            return self.get_config()

    def list_accounts(self) -> list[AccountEntry]:
        with self._lock:
            return [item.model_copy(deep=True) for item in self._accounts]

    def snapshot_accounts(self) -> list[AccountEntry]:
        """Return deep copies of the latest committed accounts without blocking on disk writes."""
        return [item.model_copy(deep=True) for item in self._accounts]

    def get_account(self, entry_id: str) -> Optional[AccountEntry]:
        with self._lock:
            for item in self._accounts:
                if item.id == entry_id:
                    return item.model_copy(deep=True)
            return None

    def add_account(self, req: AccountCreateRequest) -> AccountEntry:
        totp_secret = normalize_totp_secret(req.totp_secret) if req.totp_secret else ""
        entry = AccountEntry(
            id=uuid.uuid4().hex,
            email=req.email,
            password=req.password,
            totp_secret=totp_secret,
            mode=req.mode,
            target_account_id=req.target_account_id,
            display_name=req.display_name,
            sub2api_proxy_id=req.sub2api_proxy_id,
            group_ids=list(req.group_ids),
            concurrency=req.concurrency,
            priority=req.priority,
            browser_proxy=req.browser_proxy,
        )
        with self._lock:
            self._save(self._config, [*self._accounts, entry])
            return entry.model_copy(deep=True)

    def add_accounts_batch(self, requests: list[AccountCreateRequest]) -> list[AccountEntry]:
        created: list[AccountEntry] = []
        with self._lock:
            for req in requests:
                totp_secret = normalize_totp_secret(req.totp_secret) if req.totp_secret else ""
                entry = AccountEntry(
                    id=uuid.uuid4().hex,
                    email=req.email,
                    password=req.password,
                    totp_secret=totp_secret,
                    mode=req.mode,
                    target_account_id=req.target_account_id,
                    display_name=req.display_name,
                    sub2api_proxy_id=req.sub2api_proxy_id,
                    group_ids=list(req.group_ids),
                    concurrency=req.concurrency,
                    priority=req.priority,
                    browser_proxy=req.browser_proxy,
                )
                created.append(entry)
            self._save(self._config, [*self._accounts, *created])
        return [entry.model_copy(deep=True) for entry in created]

    def update_account(self, entry_id: str, req: AccountUpdateRequest) -> Optional[AccountEntry]:
        with self._lock:
            self.require_writable()
            for idx, item in enumerate(self._accounts):
                if item.id != entry_id:
                    continue
                data = item.model_dump()
                updates = req.model_dump(exclude_unset=True)
                for field in ("email", "password", "mode"):
                    if field in updates and updates[field] is None:
                        raise ValueError(f"{field} 不能为空。")
                for field in ("display_name", "browser_proxy", "group_ids"):
                    if field in updates and updates[field] is None:
                        updates[field] = [] if field == "group_ids" else ""
                if "totp_secret" in updates:
                    raw = (updates["totp_secret"] or "").strip()
                    updates["totp_secret"] = normalize_totp_secret(raw) if raw else ""
                for key, val in updates.items():
                    if isinstance(val, str) and key != "password":
                        val = val.strip()
                    data[key] = val
                updated = AccountEntry.model_validate(data)
                candidate = self._accounts.copy()
                candidate[idx] = updated
                self._save(self._config, candidate)
                return updated.model_copy(deep=True)
            return None

    def delete_account(self, entry_id: str) -> bool:
        return bool(self.delete_accounts_batch({entry_id}))

    def delete_accounts_batch(self, entry_ids: list[str] | set[str]) -> list[str]:
        with self._lock:
            self.require_writable()
            target_ids = set(entry_ids)
            deleted_ids = [item.id for item in self._accounts if item.id in target_ids]
            if deleted_ids:
                candidate = [item for item in self._accounts if item.id not in target_ids]
                self._save(self._config, candidate)
            return deleted_ids

    def record_run_result(
        self,
        entry_id: str,
        *,
        status: str,
        message: str,
        sub2api_account_id: Optional[int] = None,
        result: Optional[RunResult] = None,
    ) -> Optional[AccountEntry]:
        now_iso = datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S")
        with self._lock:
            self.require_writable()
            for idx, item in enumerate(self._accounts):
                if item.id != entry_id:
                    continue
                data = item.model_dump()
                data["last_status"] = status
                data["last_message"] = message
                data["last_run_at"] = now_iso
                data["run_result"] = result.model_dump() if result is not None else None
                if sub2api_account_id is not None:
                    data["last_sub2api_account_id"] = sub2api_account_id
                updated = AccountEntry.model_validate(data)
                candidate = self._accounts.copy()
                candidate[idx] = updated
                self._save(self._config, candidate)
                return updated.model_copy(deep=True)
            return None
