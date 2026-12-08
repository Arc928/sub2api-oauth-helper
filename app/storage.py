"""Thread-safe JSON persistence for Sub2API config and account entries."""

from __future__ import annotations

import asyncio
import json
import os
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
    RunResult,
    Sub2APIConfig,
)
from app.totp_utils import normalize_totp_secret

DEFAULT_DATA_PATH = Path(__file__).resolve().parent.parent / "data" / "state.json"
_STORAGE_THREAD = ThreadPoolExecutor(max_workers=1, thread_name_prefix="state-store")
T = TypeVar("T")


class StorageError(Exception):
    """A local state operation that needs user attention."""


class StorageLoadError(StorageError):
    """The primary state needs recovery before regular writes can proceed."""


class StateStore:
    """Thread-safe local JSON state store with restrictive file permissions (0600)."""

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

    def recover(self, action: str) -> dict[str, Any]:
        with self._lock:
            if not self._load_error:
                raise StorageLoadError("当前状态正常，无需恢复或重置。")
            archive = None
            try:
                if action == "restore_backup":
                    config, accounts, batch = self._read(self.backup_path)
                else:
                    config, accounts, batch = Sub2APIConfig(), [], None
                archive = self.file_path.with_name(f"{self.file_path.name}.unreadable.{uuid.uuid4().hex}")
                try:
                    os.link(self.file_path, archive, follow_symlinks=False)
                except FileNotFoundError:
                    archive = None
                self._atomic_write(self.file_path, self._encode(config, accounts, batch))
            except (OSError, ValueError, KeyError) as exc:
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

    def export_state(self) -> dict[str, Any]:
        with self._lock:
            self.require_writable()
            return {
                "version": 1,
                "config": self._config.model_dump(),
                "accounts": [entry.model_dump() for entry in self._accounts],
            }

    def import_state(
        self, backup: dict[str, Any], strategy: str, preview: bool, restore_config: bool,
        pending_ids: set[str],
    ) -> dict[str, Any]:
        with self._lock:
            self.require_writable()
            version = backup.get("version", 1)  # Legacy state.json files had no version.
            if type(version) is not int or version != 1:
                raise ValueError("不支持此备份版本。")
            if not isinstance(backup.get("accounts"), list) or not isinstance(backup.get("config"), dict):
                raise ValueError("备份必须包含 config 和 accounts。")
            try:
                config_data = backup["config"]
                if config_data.get("default_proxy_id") == 0:
                    config_data = {**config_data, "default_proxy_id": None}
                imported_config = Sub2APIConfig.model_validate(config_data)
                incoming = [AccountEntry.model_validate(entry) for entry in backup["accounts"]]
                for item in incoming:
                    if not item.email.strip() or not item.password:
                        raise ValueError("missing account credentials")
                    item.email = item.email.strip()
                    item.totp_secret = normalize_totp_secret(item.totp_secret)
            except ValueError as exc:
                raise ValueError("备份包含无效的配置、账号字段或 2FA 密钥。") from exc
            candidate = self._accounts.copy()
            ids = {item.id for item in candidate}
            by_email = {item.email.casefold(): idx for idx, item in reversed(list(enumerate(candidate)))}
            report: dict[str, Any] = {"preview": preview, "added": 0, "overwritten": 0, "skipped": 0, "duplicates": [], "blocked": []}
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
                self._save(imported_config if restore_config else self._config, candidate)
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
