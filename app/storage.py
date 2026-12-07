"""Thread-safe JSON persistence for Sub2API config and account entries."""

from __future__ import annotations

import json
import os
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from app.models import (
    AccountCreateRequest,
    AccountEntry,
    AccountUpdateRequest,
    Sub2APIConfig,
)
from app.totp_utils import normalize_totp_secret

DEFAULT_DATA_PATH = Path(__file__).resolve().parent.parent / "data" / "state.json"


class StateStore:
    """Thread-safe local JSON state store with restrictive file permissions (0600)."""

    def __init__(self, file_path: Path | str = DEFAULT_DATA_PATH) -> None:
        self.file_path = Path(file_path)
        self._lock = threading.RLock()
        self._config = Sub2APIConfig()
        self._accounts: list[AccountEntry] = []
        self._load()

    def _ensure_dir(self) -> None:
        self.file_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.file_path.parent, 0o700)
        except OSError:
            pass

    def _load(self) -> None:
        with self._lock:
            if not self.file_path.exists():
                return
            try:
                raw = json.loads(self.file_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                return
            if isinstance(raw, dict):
                if "config" in raw and isinstance(raw["config"], dict):
                    self._config = Sub2APIConfig.model_validate(raw["config"])
                if "accounts" in raw and isinstance(raw["accounts"], list):
                    self._accounts = [
                        AccountEntry.model_validate(item) for item in raw["accounts"]
                    ]

    def _save(self) -> None:
        self._ensure_dir()
        payload = {
            "config": self._config.model_dump(),
            "accounts": [item.model_dump() for item in self._accounts],
        }
        tmp_path = self.file_path.with_suffix(f".tmp.{os.getpid()}")
        data_text = json.dumps(payload, ensure_ascii=False, indent=2)
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(data_text)
        except Exception:
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
            raise
        os.replace(tmp_path, self.file_path)
        try:
            os.chmod(self.file_path, 0o600)
        except OSError:
            pass

    def get_config(self) -> Sub2APIConfig:
        with self._lock:
            return self._config.model_copy(deep=True)

    def update_config(self, config: Sub2APIConfig) -> Sub2APIConfig:
        with self._lock:
            self._config = config.model_copy(deep=True)
            self._save()
            return self.get_config()

    def list_accounts(self) -> list[AccountEntry]:
        with self._lock:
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
            self._accounts.append(entry)
            self._save()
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
                self._accounts.append(entry)
                created.append(entry.model_copy(deep=True))
            self._save()
        return created

    def update_account(self, entry_id: str, req: AccountUpdateRequest) -> Optional[AccountEntry]:
        with self._lock:
            for idx, item in enumerate(self._accounts):
                if item.id != entry_id:
                    continue
                data = item.model_dump()
                updates = req.model_dump(exclude_unset=True)
                if "totp_secret" in updates:
                    raw = (updates["totp_secret"] or "").strip()
                    updates["totp_secret"] = normalize_totp_secret(raw) if raw else ""
                for key, val in updates.items():
                    if isinstance(val, str) and key != "password":
                        val = val.strip()
                    data[key] = val
                updated = AccountEntry.model_validate(data)
                self._accounts[idx] = updated
                self._save()
                return updated.model_copy(deep=True)
            return None

    def delete_account(self, entry_id: str) -> bool:
        with self._lock:
            before = len(self._accounts)
            self._accounts = [item for item in self._accounts if item.id != entry_id]
            if len(self._accounts) == before:
                return False
            self._save()
            return True

    def record_run_result(
        self,
        entry_id: str,
        *,
        status: str,
        message: str,
        sub2api_account_id: Optional[int] = None,
    ) -> Optional[AccountEntry]:
        now_iso = datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%d %H:%M:%S")
        with self._lock:
            for idx, item in enumerate(self._accounts):
                if item.id != entry_id:
                    continue
                data = item.model_dump()
                data["last_status"] = status
                data["last_message"] = message
                data["last_run_at"] = now_iso
                if sub2api_account_id is not None:
                    data["last_sub2api_account_id"] = sub2api_account_id
                updated = AccountEntry.model_validate(data)
                self._accounts[idx] = updated
                self._save()
                return updated.model_copy(deep=True)
            return None
