"""Data models and Snowflake ID helpers for the Python CLI."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

MediaType = Literal["photo", "video", "gif"]


@dataclass(slots=True)
class VideoVariant:
    url: str
    bitrate: int = 0
    container: str = "mp4"
    codec: str = ""


@dataclass(slots=True)
class MediaItem:
    media_id: str
    media_type: MediaType
    url: str
    thumbnail_url: str = ""
    width: int = 0
    height: int = 0
    duration: float = 0.0
    alt_text: str = ""
    variants: list[VideoVariant] = field(default_factory=list)


@dataclass(slots=True)
class Tweet:
    tweet_id: str
    username: str
    author_username: str
    text: str
    url: str
    created_timestamp: int = 0
    is_repost: bool = False
    reposted_by: str = ""
    media: list[MediaItem] = field(default_factory=list)


def tweet_id_int(tweet_id: str | None) -> int:
    """Safely parse a numeric Twitter/X Snowflake ID, returning 0 if invalid."""
    if not tweet_id:
        return 0
    try:
        return int(str(tweet_id).strip())
    except (TypeError, ValueError):
        return 0


def is_newer_id(candidate_id: str, reference_id: str | None) -> bool:
    """Return True if candidate_id is strictly newer than reference_id."""
    if not reference_id:
        return True
    cand_val = tweet_id_int(candidate_id)
    ref_val = tweet_id_int(reference_id)
    if cand_val and ref_val:
        return cand_val > ref_val
    return str(candidate_id) > str(reference_id)
