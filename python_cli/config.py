"""Configuration loading and validation from environment variables / .env."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv

DEFAULT_MAX_UPLOAD_BYTES = 48 * 1024 * 1024  # 48 MB safe cap under Telegram 50 MB limit
DEFAULT_MAX_PHOTO_PREVIEW_BYTES = 9 * 1024 * 1024  # 9 MB safe cap under Telegram 10 MB limit
VALID_MEDIA_TYPES = frozenset({"photo", "video", "gif"})
VALID_STORAGE_BACKENDS = frozenset({"json", "sqlite"})


def _parse_bool(value: str | None, default: bool = False) -> bool:
    if value is None or value.strip() == "":
        return default
    return value.strip().lower() in {"true", "1", "yes", "on"}


def _parse_int(value: str | None, default: int, minimum: int | None = None) -> int:
    if value is None or value.strip() == "":
        parsed = default
    else:
        try:
            parsed = int(value.strip())
        except ValueError:
            parsed = default
    if minimum is not None:
        parsed = max(minimum, parsed)
    return parsed


def _parse_float(value: str | None, default: float, minimum: float | None = None) -> float:
    if value is None or value.strip() == "":
        parsed = default
    else:
        try:
            parsed = float(value.strip())
        except ValueError:
            parsed = default
    if minimum is not None:
        parsed = max(minimum, parsed)
    return parsed


def parse_accounts(raw: str | list[str] | None) -> list[str]:
    """Parse account list, strip leading '@', remove empties, deduplicate case-insensitively."""
    if not raw:
        return []
    items = raw.split(",") if isinstance(raw, str) else list(raw)
    seen: set[str] = set()
    result: list[str] = []
    for item in items:
        clean = item.strip().lstrip("@").strip()
        if not clean:
            continue
        key = clean.lower()
        if key in seen:
            continue
        seen.add(key)
        result.append(clean)
    return result


def parse_media_types(raw: str | None) -> frozenset[str]:
    """Parse comma-separated media types, defaulting to all supported types."""
    if not raw or not raw.strip():
        return VALID_MEDIA_TYPES
    chosen = {part.strip().lower() for part in raw.split(",") if part.strip()}
    valid = frozenset(chosen & VALID_MEDIA_TYPES)
    if not valid:
        raise ValueError(
            f"Invalid MEDIA_TYPES={raw!r}. Expected a comma-separated subset of photo,video,gif."
        )
    return valid


def parse_csv_list(raw: str | None) -> tuple[str, ...]:
    if not raw or not raw.strip():
        return ()
    return tuple(part.strip() for part in raw.split(",") if part.strip())


@dataclass(slots=True)
class Config:
    telegram_bot_token: str = ""
    telegram_chat_id: str = ""
    target_accounts: list[str] = field(default_factory=list)
    media_types: frozenset[str] = VALID_MEDIA_TYPES
    include_reposts: bool = False
    send_as_document: bool = False
    bot_language: str = "en"
    poll_interval_seconds: int = 300
    send_delay_seconds: float = 1.5
    request_timeout_seconds: float = 30.0
    max_pages_per_poll: int = 2
    max_tweets_per_run: int = 10
    storage_backend: str = "json"
    state_file: Path = Path("data/state.json")
    fxtwitter_base_url: str = "https://api.fxtwitter.com"
    fallback_rss_templates: tuple[str, ...] = ()
    log_level: str = "INFO"
    max_upload_bytes: int = DEFAULT_MAX_UPLOAD_BYTES
    max_photo_preview_bytes: int = DEFAULT_MAX_PHOTO_PREVIEW_BYTES

    def validate(self, dry_run: bool = False) -> None:
        """Validate required configuration fields."""
        if not self.target_accounts:
            raise ValueError(
                "No target accounts configured. Set TARGET_ACCOUNTS in .env or pass --account."
            )
        if self.storage_backend not in VALID_STORAGE_BACKENDS:
            raise ValueError(
                f"Invalid STORAGE_BACKEND={self.storage_backend!r}. Use 'json' or 'sqlite'."
            )
        if not dry_run:
            if not self.telegram_bot_token:
                raise ValueError("Missing TELEGRAM_BOT_TOKEN in environment or .env.")
            if not self.telegram_chat_id:
                raise ValueError("Missing TELEGRAM_CHAT_ID in environment or .env.")


def load_config(
    env_file: str | Path | None = None,
    accounts_override: list[str] | None = None,
) -> Config:
    """Load configuration from optional .env file and process environment variables."""
    if env_file is not None:
        load_dotenv(dotenv_path=Path(env_file), override=False)
    else:
        load_dotenv(override=False)

    accounts = (
        parse_accounts(accounts_override)
        if accounts_override is not None
        else parse_accounts(os.getenv("TARGET_ACCOUNTS"))
    )
    media_types = parse_media_types(os.getenv("MEDIA_TYPES"))
    storage_backend = (os.getenv("STORAGE_BACKEND") or "json").strip().lower()
    state_file_raw = (os.getenv("STATE_FILE") or "").strip()
    if not state_file_raw:
        state_file_raw = "data/state.db" if storage_backend == "sqlite" else "data/state.json"

    base_url = (os.getenv("FXTWITTER_BASE_URL") or "https://api.fxtwitter.com").strip().rstrip("/")
    log_level = (os.getenv("LOG_LEVEL") or "INFO").strip().upper()
    raw_lang = (os.getenv("BOT_LANGUAGE") or "en").strip().lower()
    bot_language = "vi" if raw_lang in {"vi", "vn", "vietnamese"} else "en"

    return Config(
        telegram_bot_token=(os.getenv("TELEGRAM_BOT_TOKEN") or "").strip(),
        telegram_chat_id=(os.getenv("TELEGRAM_CHAT_ID") or "").strip(),
        target_accounts=accounts,
        media_types=media_types,
        include_reposts=_parse_bool(os.getenv("INCLUDE_REPOSTS"), default=False),
        send_as_document=_parse_bool(os.getenv("SEND_AS_DOCUMENT"), default=False),
        bot_language=bot_language,
        poll_interval_seconds=_parse_int(os.getenv("POLL_INTERVAL_SECONDS"), default=300, minimum=30),
        send_delay_seconds=_parse_float(os.getenv("SEND_DELAY_SECONDS"), default=1.5, minimum=0.0),
        request_timeout_seconds=_parse_float(
            os.getenv("REQUEST_TIMEOUT_SECONDS"), default=30.0, minimum=5.0
        ),
        max_pages_per_poll=_parse_int(os.getenv("MAX_PAGES_PER_POLL"), default=2, minimum=1),
        max_tweets_per_run=_parse_int(os.getenv("MAX_TWEETS_PER_RUN"), default=10, minimum=1),
        storage_backend=storage_backend,
        state_file=Path(state_file_raw),
        fxtwitter_base_url=base_url,
        fallback_rss_templates=parse_csv_list(os.getenv("FALLBACK_RSS_TEMPLATES")),
        log_level=log_level,
    )
