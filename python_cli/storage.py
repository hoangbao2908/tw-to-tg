"""Persistent deduplication and account cursor storage (JSON and SQLite backends)."""

from __future__ import annotations

import json
import os
import sqlite3
from abc import ABC, abstractmethod
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .config import Config

DELIVERED_STATUSES = frozenset({"sent", "link"})


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _norm_user(username: str) -> str:
    return username.strip().lstrip("@").lower()


class StateStorage(ABC):
    """Abstract interface for persisting monitored account state and sent media IDs."""

    @abstractmethod
    def has_account(self, username: str) -> bool:
        """Return True if this account has already been initialized in state."""

    @abstractmethod
    def get_last_tweet_id(self, username: str) -> str | None:
        """Return the highest known non-repost tweet ID bookmark for username."""

    @abstractmethod
    def get_media_status(self, tweet_id: str, media_id: str) -> str | None:
        """Return 'sent', 'link', 'baseline', or None."""

    def is_media_delivered(self, tweet_id: str, media_id: str) -> bool:
        """Return True if this (tweet_id, media_id) was actually sent to Telegram."""
        return self.get_media_status(tweet_id, media_id) in DELIVERED_STATUSES

    def is_media_seen(self, tweet_id: str, media_id: str) -> bool:
        """Return True if this (tweet_id, media_id) was sent or recorded at baseline."""
        return self.get_media_status(tweet_id, media_id) is not None

    @abstractmethod
    def mark_media(self, username: str, tweet_id: str, media_id: str, status: str = "sent") -> None:
        """Record delivery status for a (tweet_id, media_id) pair."""

    @abstractmethod
    def mark_baseline(
        self,
        username: str,
        last_tweet_id: str | None,
        media_keys: list[tuple[str, str]],
    ) -> None:
        """Initialize an account on first run without delivering historical tweets."""

    @abstractmethod
    def update_account(
        self,
        username: str,
        last_tweet_id: str | None = None,
        last_error: str | None = None,
        increment_sent: int = 0,
    ) -> None:
        """Update bookmark, check timestamp, error string, and delivered count for username."""

    @abstractmethod
    def save(self) -> None:
        """Flush state to disk."""

    def close(self) -> None:
        """Release any open storage resources."""


class JsonStateStorage(StateStorage):
    """Git-friendly JSON state file with atomic writes and bounded history."""

    def __init__(self, path: Path, max_sent_entries: int = 5000) -> None:
        self.path = Path(path)
        self.max_sent_entries = max(100, max_sent_entries)
        self._data: dict[str, Any] = {"version": 1, "accounts": {}, "sent_media": {}}
        self._load()

    def _load(self) -> None:
        if not self.path.exists():
            return
        raw = json.loads(self.path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise ValueError(f"State file {self.path} must contain a JSON object")
        accounts = raw.get("accounts")
        sent_media = raw.get("sent_media")
        self._data = {
            "version": int(raw.get("version") or 1),
            "accounts": accounts if isinstance(accounts, dict) else {},
            "sent_media": sent_media if isinstance(sent_media, dict) else {},
        }

    def has_account(self, username: str) -> bool:
        return _norm_user(username) in self._data["accounts"]

    def get_last_tweet_id(self, username: str) -> str | None:
        acct = self._data["accounts"].get(_norm_user(username))
        if not isinstance(acct, dict):
            return None
        val = acct.get("last_tweet_id")
        return str(val) if val else None

    def get_media_status(self, tweet_id: str, media_id: str) -> str | None:
        entry = self._data["sent_media"].get(f"{tweet_id}:{media_id}")
        if not isinstance(entry, dict):
            return None
        status = entry.get("status")
        return str(status) if status else None

    def mark_media(self, username: str, tweet_id: str, media_id: str, status: str = "sent") -> None:
        key = f"{tweet_id}:{media_id}"
        self._data["sent_media"][key] = {
            "account": _norm_user(username),
            "status": status,
            "at": _utc_now_iso(),
        }

    def mark_baseline(
        self,
        username: str,
        last_tweet_id: str | None,
        media_keys: list[tuple[str, str]],
    ) -> None:
        acct_key = _norm_user(username)
        now = _utc_now_iso()
        self._data["accounts"][acct_key] = {
            "username": username,
            "last_tweet_id": str(last_tweet_id) if last_tweet_id else None,
            "last_checked_at": now,
            "last_error": None,
            "sent_count": 0,
        }
        for tweet_id, media_id in media_keys:
            key = f"{tweet_id}:{media_id}"
            if key not in self._data["sent_media"]:
                self._data["sent_media"][key] = {
                    "account": acct_key,
                    "status": "baseline",
                    "at": now,
                }

    def update_account(
        self,
        username: str,
        last_tweet_id: str | None = None,
        last_error: str | None = None,
        increment_sent: int = 0,
    ) -> None:
        acct_key = _norm_user(username)
        existing = self._data["accounts"].get(acct_key)
        if not isinstance(existing, dict):
            existing = {
                "username": username,
                "last_tweet_id": None,
                "last_checked_at": None,
                "last_error": None,
                "sent_count": 0,
            }
            self._data["accounts"][acct_key] = existing

        existing["username"] = username
        if last_tweet_id is not None:
            existing["last_tweet_id"] = str(last_tweet_id)
        existing["last_checked_at"] = _utc_now_iso()
        existing["last_error"] = last_error
        existing["sent_count"] = int(existing.get("sent_count") or 0) + max(0, int(increment_sent))

    def _prune_sent_media(self) -> None:
        sent_media: dict[str, Any] = self._data["sent_media"]
        if len(sent_media) <= self.max_sent_entries:
            return
        ordered = sorted(
            sent_media.items(),
            key=lambda kv: (
                str(kv[1].get("at") or "") if isinstance(kv[1], dict) else "",
                kv[0],
            ),
            reverse=True,
        )
        self._data["sent_media"] = dict(ordered[: self.max_sent_entries])

    def save(self) -> None:
        self._prune_sent_media()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = self.path.with_name(f"{self.path.name}.tmp")
        content = json.dumps(self._data, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
        tmp_path.write_text(content, encoding="utf-8")
        os.replace(tmp_path, self.path)


class SqliteStateStorage(StateStorage):
    """SQLite state backend recommended for long-running VPS/Docker deployments."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(self.path)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS accounts (
                account_key TEXT PRIMARY KEY,
                username TEXT NOT NULL,
                last_tweet_id TEXT,
                last_checked_at TEXT,
                last_error TEXT,
                sent_count INTEGER NOT NULL DEFAULT 0
            )
            """
        )
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS sent_media (
                tweet_id TEXT NOT NULL,
                media_id TEXT NOT NULL,
                account_key TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (tweet_id, media_id)
            )
            """
        )
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_sent_media_account ON sent_media (account_key)"
        )
        self._conn.commit()

    def has_account(self, username: str) -> bool:
        row = self._conn.execute(
            "SELECT 1 FROM accounts WHERE account_key = ?", (_norm_user(username),)
        ).fetchone()
        return row is not None

    def get_last_tweet_id(self, username: str) -> str | None:
        row = self._conn.execute(
            "SELECT last_tweet_id FROM accounts WHERE account_key = ?", (_norm_user(username),)
        ).fetchone()
        if not row or not row["last_tweet_id"]:
            return None
        return str(row["last_tweet_id"])

    def get_media_status(self, tweet_id: str, media_id: str) -> str | None:
        row = self._conn.execute(
            "SELECT status FROM sent_media WHERE tweet_id = ? AND media_id = ?",
            (str(tweet_id), str(media_id)),
        ).fetchone()
        return str(row["status"]) if row else None

    def mark_media(self, username: str, tweet_id: str, media_id: str, status: str = "sent") -> None:
        self._conn.execute(
            """
            INSERT INTO sent_media (tweet_id, media_id, account_key, status, created_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(tweet_id, media_id) DO UPDATE SET
                account_key = excluded.account_key,
                status = excluded.status,
                created_at = excluded.created_at
            """,
            (str(tweet_id), str(media_id), _norm_user(username), status, _utc_now_iso()),
        )

    def mark_baseline(
        self,
        username: str,
        last_tweet_id: str | None,
        media_keys: list[tuple[str, str]],
    ) -> None:
        acct_key = _norm_user(username)
        now = _utc_now_iso()
        self._conn.execute(
            """
            INSERT INTO accounts (account_key, username, last_tweet_id, last_checked_at, last_error, sent_count)
            VALUES (?, ?, ?, ?, NULL, 0)
            ON CONFLICT(account_key) DO UPDATE SET
                username = excluded.username,
                last_tweet_id = COALESCE(excluded.last_tweet_id, accounts.last_tweet_id),
                last_checked_at = excluded.last_checked_at,
                last_error = NULL
            """,
            (acct_key, username, str(last_tweet_id) if last_tweet_id else None, now),
        )
        self._conn.executemany(
            """
            INSERT OR IGNORE INTO sent_media (tweet_id, media_id, account_key, status, created_at)
            VALUES (?, ?, ?, 'baseline', ?)
            """,
            [(str(tid), str(mid), acct_key, now) for tid, mid in media_keys],
        )

    def update_account(
        self,
        username: str,
        last_tweet_id: str | None = None,
        last_error: str | None = None,
        increment_sent: int = 0,
    ) -> None:
        acct_key = _norm_user(username)
        now = _utc_now_iso()
        inc = max(0, int(increment_sent))
        self._conn.execute(
            """
            INSERT INTO accounts (account_key, username, last_tweet_id, last_checked_at, last_error, sent_count)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(account_key) DO UPDATE SET
                username = excluded.username,
                last_tweet_id = COALESCE(excluded.last_tweet_id, accounts.last_tweet_id),
                last_checked_at = excluded.last_checked_at,
                last_error = excluded.last_error,
                sent_count = accounts.sent_count + ?
            """,
            (
                acct_key,
                username,
                str(last_tweet_id) if last_tweet_id else None,
                now,
                last_error,
                inc,
                inc,
            ),
        )

    def save(self) -> None:
        self._conn.commit()

    def close(self) -> None:
        self._conn.commit()
        self._conn.close()


def create_storage(config: Config) -> StateStorage:
    """Instantiate the configured state storage backend."""
    if config.storage_backend == "sqlite":
        return SqliteStateStorage(config.state_file)
    return JsonStateStorage(config.state_file)
