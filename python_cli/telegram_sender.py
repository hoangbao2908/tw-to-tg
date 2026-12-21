"""Telegram Bot API media delivery (photos, albums, videos, GIFs, link cards, documents)."""

from __future__ import annotations

import html
import json
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any
from urllib.parse import parse_qs, urlsplit

import httpx

from .config import Config
from .fetcher import FetchError, XFetcher, normalize_photo_url, video_candidates
from .models import MediaItem, Tweet

logger = logging.getLogger(__name__)

MAX_CAPTION_LENGTH = 1024
MAX_MEDIA_GROUP_SIZE = 10
_MIME_BY_EXT = {
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
    "gif": "image/gif",
    "mp4": "video/mp4",
}


class TelegramError(RuntimeError):
    """Raised when the Telegram Bot API returns an error response."""

    def __init__(self, status_code: int, description: str) -> None:
        super().__init__(f"Telegram API error ({status_code}): {description}")
        self.status_code = status_code
        self.description = description


@dataclass(slots=True)
class DeliveryResult:
    delivered: dict[str, str] = field(default_factory=dict)  # media_id -> "sent" | "link"
    failed: list[str] = field(default_factory=list)  # media_id list


@dataclass(slots=True)
class _PreparedPhoto:
    media: MediaItem
    preview_bytes: bytes
    preview_ext: str
    preview_is_orig: bool
    orig_bytes: bytes | None = None
    orig_ext: str = "jpg"


@dataclass(slots=True)
class _PreparedVideo:
    media: MediaItem
    data: bytes
    thumb_bytes: bytes | None
    play_url: str
    filename: str


@dataclass(slots=True)
class _OversizedVideo:
    media: MediaItem
    play_url: str
    size_bytes: int
    reason: str
    thumb_bytes: bytes | None = None


def guess_extension(url: str, media_type: str = "photo") -> str:
    """Infer file extension from a media URL path or ?format= query param."""
    if media_type in ("video", "gif"):
        return "mp4"
    parts = urlsplit(url)
    path_lower = parts.path.lower()
    for ext in ("jpg", "jpeg", "png", "webp", "gif", "mp4"):
        if path_lower.endswith(f".{ext}"):
            return "jpg" if ext == "jpeg" else ext
    fmt = parse_qs(parts.query).get("format", [""])[0].lower()
    if fmt in ("jpg", "jpeg", "png", "webp", "gif"):
        return "jpg" if fmt == "jpeg" else fmt
    return "jpg"


def _format_timestamp(ts: int) -> str:
    if not ts:
        return ""
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def _format_size(num_bytes: int) -> str:
    if num_bytes <= 0:
        return ""
    mb = num_bytes / (1024 * 1024)
    if mb >= 1:
        return f"{mb:.1f} MB"
    kb = num_bytes / 1024
    return f"{kb:.0f} KB"


def _format_duration(seconds: float) -> str:
    total = int(round(seconds))
    if total <= 0:
        return ""
    mins, secs = divmod(total, 60)
    hours, mins = divmod(mins, 60)
    if hours:
        return f"{hours}:{mins:02d}:{secs:02d}"
    return f"{mins}:{secs:02d}"


def needs_photo_downscale(media: MediaItem) -> bool:
    """Return True if a photo violates Telegram's sendPhoto dimension or aspect-ratio limits."""
    if media.width <= 0 or media.height <= 0:
        return False
    if media.width + media.height > 10_000:
        return True
    ratio = max(media.width, media.height) / min(media.width, media.height)
    return ratio > 20.0


_STRINGS: dict[str, dict[str, str]] = {
    "en": {
        "reposted_from": "reposted from",
        "view_original": "View on X",
        "view_short": "View post",
        "play_full_video": "▶️ Play full video",
        "open_on_x": "🔗 Open on X",
        "original_doc": "📎 Original uncompressed file",
        "video_too_big": "Video exceeds Telegram bot upload limit ({size} > 48 MB). Tap below to play directly.",
        "video_download_failed": "Could not download video for upload. Tap below to open directly.",
        "video_no_variant": "No suitable MP4 variant found. Tap below to open directly.",
        "video_rejected": "Telegram rejected the video upload. Tap below to play directly.",
        "gif_rejected": "Telegram rejected the GIF upload. Tap below to view directly.",
    },
    "vi": {
        "reposted_from": "đăng lại từ",
        "view_original": "Xem bài gốc trên X",
        "view_short": "Xem bài gốc",
        "play_full_video": "▶️ Xem video đầy đủ",
        "open_on_x": "🔗 Mở trên X",
        "original_doc": "📎 File gốc không nén",
        "video_too_big": "Video vượt quá giới hạn upload bot Telegram ({size} > 48 MB). Nhấn nút bên dưới để xem trực tiếp.",
        "video_download_failed": "Không tải được file video để upload. Nhấn nút bên dưới để mở trực tiếp.",
        "video_no_variant": "Không tìm thấy biến thể MP4 phù hợp. Nhấn nút bên dưới để mở trực tiếp.",
        "video_rejected": "Telegram từ chối upload video. Nhấn nút bên dưới để xem trực tiếp.",
        "gif_rejected": "Telegram từ chối upload GIF. Nhấn nút bên dưới để xem trực tiếp.",
    },
}


def _strings(language: str) -> dict[str, str]:
    return _STRINGS["vi" if language == "vi" else "en"]


def build_caption(
    tweet: Tweet,
    note: str = "",
    max_len: int = MAX_CAPTION_LENGTH,
    media_types: set[str] | None = None,
    language: str = "en",
) -> str:
    """Build a safe HTML caption strictly bounded by Telegram's 1024-char limit."""
    s = _strings(language)
    types = media_types or {m.media_type for m in tweet.media}
    if types == {"photo"}:
        icon = "📸"
    elif types == {"video"}:
        icon = "🎬"
    elif types == {"gif"}:
        icon = "🎞️"
    else:
        icon = "📦"

    ts_text = _format_timestamp(tweet.created_timestamp)
    header = f"{icon} <b>@{html.escape(tweet.username)}</b>"
    if ts_text:
        header += f" · {ts_text}"
    if tweet.is_repost and tweet.author_username.lower() != tweet.username.lower():
        header += f"\n🔁 {s['reposted_from']} <b>@{html.escape(tweet.author_username)}</b>"

    safe_url = html.escape(tweet.url, quote=True)
    footer = f'<a href="{safe_url}">🔗 {s["view_original"]}</a>'

    note_block = f"\n\n{note}" if note else ""
    body_raw = (tweet.text or "").strip()

    def compose(body_text: str) -> str:
        body_block = f"\n\n{html.escape(body_text)}" if body_text else ""
        return f"{header}{body_block}{note_block}\n\n{footer}"

    full = compose(body_raw)
    if len(full) <= max_len:
        return full

    # Binary search / trim raw text so escaped HTML never breaks an entity tag.
    if body_raw:
        lo, hi = 0, len(body_raw)
        best = compose("")
        while lo <= hi:
            mid = (lo + hi) // 2
            candidate = body_raw[:mid].rstrip()
            if mid < len(body_raw):
                candidate += "…"
            rendered = compose(candidate)
            if len(rendered) <= max_len:
                best = rendered
                lo = mid + 1
            else:
                hi = mid - 1
        if len(best) <= max_len:
            return best

    # Fallback if even header + note + footer exceeded max_len
    minimal = f"{header}\n\n{footer}"
    return minimal[:max_len]


def _is_dimension_or_size_error(exc: TelegramError) -> bool:
    desc = exc.description.upper()
    return any(
        token in desc
        for token in (
            "PHOTO_INVALID_DIMENSIONS",
            "PHOTO_SAVE_FILE_INVALID",
            "PHOTO_EXT_INVALID",
            "IMAGE_PROCESS_FAILED",
            "FILE_TOO_BIG",
        )
    )


class TelegramSender:
    """Delivers X media items to a Telegram chat/channel with pacing and retries."""

    def __init__(
        self,
        config: Config,
        client: httpx.Client | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
        monotonic_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        self.config = config
        self._owns_client = client is None
        self.client = client or httpx.Client(
            timeout=httpx.Timeout(max(60.0, config.request_timeout_seconds))
        )
        self._sleep = sleep_fn
        self._monotonic = monotonic_fn
        self._last_call_at: float | None = None

    def close(self) -> None:
        if self._owns_client:
            self.client.close()

    def _pace(self) -> None:
        if self._last_call_at is None or self.config.send_delay_seconds <= 0:
            return
        elapsed = self._monotonic() - self._last_call_at
        remaining = self.config.send_delay_seconds - elapsed
        if remaining > 0:
            self._sleep(remaining)

    def _call_api(
        self,
        method: str,
        data: dict[str, Any] | None = None,
        files: dict[str, Any] | None = None,
        max_attempts: int = 4,
    ) -> dict[str, Any]:
        url = f"https://api.telegram.org/bot{self.config.telegram_bot_token}/{method}"
        last_error: Exception | None = None

        for attempt in range(max_attempts):
            self._pace()
            wait_seconds = float(2**attempt)
            try:
                response = self.client.post(url, data=data, files=files)
                self._last_call_at = self._monotonic()
            except (httpx.TimeoutException, httpx.NetworkError) as exc:
                last_error = TelegramError(0, f"Network error calling {method}: {exc}")
                logger.warning(
                    "Telegram %s network error (attempt %d/%d): %s",
                    method,
                    attempt + 1,
                    max_attempts,
                    exc,
                )
            else:
                try:
                    payload = response.json()
                except ValueError:
                    payload = {}

                if response.status_code == 200 and payload.get("ok"):
                    return payload

                description = str(payload.get("description") or response.text or f"HTTP {response.status_code}")

                if response.status_code == 429:
                    params = payload.get("parameters") or {}
                    retry_after = float(params.get("retry_after") or 5)
                    wait_seconds = retry_after + 1.0
                    last_error = TelegramError(429, description)
                    logger.warning(
                        "Telegram 429 on %s (attempt %d/%d), sleeping %.1fs",
                        method,
                        attempt + 1,
                        max_attempts,
                        wait_seconds,
                    )
                elif response.status_code >= 500:
                    last_error = TelegramError(response.status_code, description)
                    logger.warning(
                        "Telegram HTTP %d on %s (attempt %d/%d): %s",
                        response.status_code,
                        method,
                        attempt + 1,
                        max_attempts,
                        description,
                    )
                else:
                    raise TelegramError(response.status_code, description)

            if attempt + 1 < max_attempts:
                self._sleep(wait_seconds)

        raise last_error or TelegramError(0, f"Telegram {method} failed after retries")

    def _prepare_photo(self, media: MediaItem, fetcher: XFetcher) -> _PreparedPhoto | None:
        orig_url = normalize_photo_url(media.url, size="orig")
        large_url = normalize_photo_url(media.url, size="large")
        ext = guess_extension(orig_url, "photo")

        preview_bytes: bytes | None = None
        preview_is_orig = False
        orig_bytes: bytes | None = None

        if needs_photo_downscale(media):
            logger.info(
                "Photo %s (%dx%d) exceeds Telegram photo limits; using ?name=large for preview",
                media.media_id,
                media.width,
                media.height,
            )
            try:
                data, _, too_big = fetcher.download_bytes(large_url, self.config.max_photo_preview_bytes)
                if not too_big and data:
                    preview_bytes = data
            except FetchError as exc:
                logger.warning("Failed downloading large preview for %s: %s", media.media_id, exc)
        else:
            try:
                data, size, too_big = fetcher.download_bytes(orig_url, self.config.max_photo_preview_bytes)
                if not too_big and data:
                    preview_bytes = data
                    preview_is_orig = True
                    if self.config.send_as_document:
                        orig_bytes = data
                elif too_big:
                    logger.info(
                        "Photo %s orig (%s) exceeds preview cap; trying ?name=large",
                        media.media_id,
                        _format_size(size),
                    )
            except FetchError as exc:
                logger.warning("Failed downloading orig photo %s: %s", media.media_id, exc)

            if preview_bytes is None:
                try:
                    data, _, too_big = fetcher.download_bytes(
                        large_url, self.config.max_photo_preview_bytes
                    )
                    if not too_big and data:
                        preview_bytes = data
                except FetchError as exc:
                    logger.warning("Failed downloading large fallback for %s: %s", media.media_id, exc)

        if self.config.send_as_document and orig_bytes is None:
            try:
                data, _, too_big = fetcher.download_bytes(orig_url, self.config.max_upload_bytes)
                if not too_big and data:
                    orig_bytes = data
            except FetchError as exc:
                logger.warning("Failed downloading orig document for %s: %s", media.media_id, exc)

        if preview_bytes is None:
            if orig_bytes is None:
                return None
            # Reuse orig bytes only for document fallback if preview couldn't fit
            preview_bytes = orig_bytes
            preview_is_orig = True

        return _PreparedPhoto(
            media=media,
            preview_bytes=preview_bytes,
            preview_ext=ext,
            preview_is_orig=preview_is_orig,
            orig_bytes=orig_bytes,
            orig_ext=ext,
        )

    def _prepare_video_or_gif(
        self,
        tweet: Tweet,
        media: MediaItem,
        fetcher: XFetcher,
    ) -> _PreparedVideo | _OversizedVideo:
        candidates = video_candidates(media)
        play_url = candidates[0].url if candidates else media.url
        thumb_bytes = fetcher.download_thumbnail(media.thumbnail_url)
        max_too_big_size = 0
        had_download_error = False

        for variant in candidates[:4]:
            try:
                data, size, too_big = fetcher.download_bytes(variant.url, self.config.max_upload_bytes)
            except FetchError as exc:
                had_download_error = True
                logger.warning("Failed downloading video variant %s: %s", variant.url, exc)
                continue
            if too_big:
                max_too_big_size = max(max_too_big_size, size)
                continue
            if data:
                filename = f"{tweet.username}_{tweet.tweet_id}_{media.media_id}.mp4"
                return _PreparedVideo(
                    media=media,
                    data=data,
                    thumb_bytes=thumb_bytes,
                    play_url=play_url,
                    filename=filename,
                )

        s = _strings(self.config.bot_language)
        if max_too_big_size > 0:
            reason = s["video_too_big"].format(size=_format_size(max_too_big_size))
        elif had_download_error:
            reason = s["video_download_failed"]
        else:
            reason = s["video_no_variant"]

        return _OversizedVideo(
            media=media,
            play_url=play_url,
            size_bytes=max_too_big_size,
            reason=reason,
            thumb_bytes=thumb_bytes,
        )

    def _send_single_photo(
        self,
        tweet: Tweet,
        item: _PreparedPhoto,
        caption: str,
        fetcher: XFetcher,
    ) -> None:
        filename = f"{tweet.username}_{tweet.tweet_id}_{item.media.media_id}.{item.preview_ext}"
        mime = _MIME_BY_EXT.get(item.preview_ext, "image/jpeg")
        data: dict[str, Any] = {"chat_id": self.config.telegram_chat_id}
        if caption:
            data["caption"] = caption
            data["parse_mode"] = "HTML"

        try:
            self._call_api("sendPhoto", data=data, files={"photo": (filename, item.preview_bytes, mime)})
            return
        except TelegramError as exc:
            if not _is_dimension_or_size_error(exc):
                raise
            logger.warning(
                "sendPhoto rejected %s (%s); retrying with ?name=large or sendDocument",
                item.media.media_id,
                exc.description,
            )

        if item.preview_is_orig:
            large_url = normalize_photo_url(item.media.url, size="large")
            try:
                large_bytes, _, too_big = fetcher.download_bytes(
                    large_url, self.config.max_photo_preview_bytes
                )
                if not too_big and large_bytes:
                    self._call_api(
                        "sendPhoto",
                        data=data,
                        files={"photo": (filename, large_bytes, mime)},
                    )
                    return
            except (FetchError, TelegramError) as exc:
                logger.warning("Retry sendPhoto(large) failed for %s: %s", item.media.media_id, exc)

        # Last resort for unusual images: send as document
        self._call_api(
            "sendDocument",
            data=data,
            files={"document": (filename, item.orig_bytes or item.preview_bytes, mime)},
        )

    def _send_single_video(
        self,
        item: _PreparedVideo,
        caption: str,
    ) -> None:
        data: dict[str, Any] = {
            "chat_id": self.config.telegram_chat_id,
            "supports_streaming": "true",
        }
        if caption:
            data["caption"] = caption
            data["parse_mode"] = "HTML"
        if item.media.width > 0 and item.media.height > 0:
            data["width"] = str(item.media.width)
            data["height"] = str(item.media.height)
        if item.media.duration > 0:
            data["duration"] = str(int(round(item.media.duration)))

        files: dict[str, Any] = {"video": (item.filename, item.data, "video/mp4")}
        if item.thumb_bytes:
            files["thumbnail"] = ("thumb.jpg", item.thumb_bytes, "image/jpeg")

        self._call_api("sendVideo", data=data, files=files)

    def _send_animation(self, item: _PreparedVideo, caption: str) -> None:
        data: dict[str, Any] = {"chat_id": self.config.telegram_chat_id}
        if caption:
            data["caption"] = caption
            data["parse_mode"] = "HTML"
        if item.media.width > 0 and item.media.height > 0:
            data["width"] = str(item.media.width)
            data["height"] = str(item.media.height)
        if item.media.duration > 0:
            data["duration"] = str(int(round(item.media.duration)))

        files: dict[str, Any] = {"animation": (item.filename, item.data, "video/mp4")}
        if item.thumb_bytes:
            files["thumbnail"] = ("thumb.jpg", item.thumb_bytes, "image/jpeg")

        self._call_api("sendAnimation", data=data, files=files)

    def _send_oversized_card(self, tweet: Tweet, item: _OversizedVideo) -> None:
        s = _strings(self.config.bot_language)
        facts = [f for f in (_format_size(item.size_bytes), _format_duration(item.media.duration)) if f]
        note_lines = []
        if facts:
            note_lines.append(f"📦 {' · '.join(facts)}")
        note_lines.append(f"⚠️ {html.escape(item.reason)}")
        caption = build_caption(
            tweet,
            note="\n".join(note_lines),
            media_types={item.media.media_type},
            language=self.config.bot_language,
        )

        keyboard = []
        if item.play_url:
            label = s["play_full_video"]
            if item.size_bytes:
                label += f" ({_format_size(item.size_bytes)})"
            keyboard.append([{"text": label, "url": item.play_url}])
        keyboard.append([{"text": s["open_on_x"], "url": tweet.url}])
        reply_markup = json.dumps({"inline_keyboard": keyboard}, ensure_ascii=False)

        if item.thumb_bytes:
            self._call_api(
                "sendPhoto",
                data={
                    "chat_id": self.config.telegram_chat_id,
                    "caption": caption,
                    "parse_mode": "HTML",
                    "reply_markup": reply_markup,
                },
                files={"photo": ("thumb.jpg", item.thumb_bytes, "image/jpeg")},
            )
        else:
            self._call_api(
                "sendMessage",
                data={
                    "chat_id": self.config.telegram_chat_id,
                    "text": caption,
                    "parse_mode": "HTML",
                    "reply_markup": reply_markup,
                    "disable_web_page_preview": "true",
                },
            )

    def _send_media_group_chunk(
        self,
        tweet: Tweet,
        items: list[_PreparedPhoto | _PreparedVideo],
        caption: str,
    ) -> None:
        media_payload: list[dict[str, Any]] = []
        files: dict[str, Any] = {}

        for idx, item in enumerate(items):
            attach_name = f"media_{idx}"
            if isinstance(item, _PreparedPhoto):
                filename = f"{tweet.username}_{tweet.tweet_id}_{item.media.media_id}.{item.preview_ext}"
                mime = _MIME_BY_EXT.get(item.preview_ext, "image/jpeg")
                files[attach_name] = (filename, item.preview_bytes, mime)
                entry: dict[str, Any] = {"type": "photo", "media": f"attach://{attach_name}"}
            else:
                files[attach_name] = (item.filename, item.data, "video/mp4")
                entry = {
                    "type": "video",
                    "media": f"attach://{attach_name}",
                    "supports_streaming": True,
                }
                if item.media.width > 0 and item.media.height > 0:
                    entry["width"] = item.media.width
                    entry["height"] = item.media.height
                if item.media.duration > 0:
                    entry["duration"] = int(round(item.media.duration))
                if item.thumb_bytes:
                    thumb_name = f"thumb_{idx}"
                    files[thumb_name] = (f"thumb_{idx}.jpg", item.thumb_bytes, "image/jpeg")
                    entry["thumbnail"] = f"attach://{thumb_name}"

            if idx == 0 and caption:
                entry["caption"] = caption
                entry["parse_mode"] = "HTML"
            media_payload.append(entry)

        self._call_api(
            "sendMediaGroup",
            data={
                "chat_id": self.config.telegram_chat_id,
                "media": json.dumps(media_payload, ensure_ascii=False),
            },
            files=files,
        )

    def _send_photo_documents(self, tweet: Tweet, photos: list[_PreparedPhoto]) -> None:
        valid = [p for p in photos if p.orig_bytes]
        if not valid:
            return
        s = _strings(self.config.bot_language)
        doc_caption = f"{s['original_doc']} — @{html.escape(tweet.username)}"

        for start in range(0, len(valid), MAX_MEDIA_GROUP_SIZE):
            chunk = valid[start : start + MAX_MEDIA_GROUP_SIZE]
            if len(chunk) == 1:
                photo = chunk[0]
                filename = f"{tweet.username}_{tweet.tweet_id}_{start + 1}.{photo.orig_ext}"
                mime = _MIME_BY_EXT.get(photo.orig_ext, "application/octet-stream")
                try:
                    self._call_api(
                        "sendDocument",
                        data={
                            "chat_id": self.config.telegram_chat_id,
                            "caption": doc_caption,
                        },
                        files={"document": (filename, photo.orig_bytes, mime)},
                    )
                except TelegramError as exc:
                    logger.warning(
                        "Failed sending original document for %s/%s: %s",
                        tweet.tweet_id,
                        photo.media.media_id,
                        exc,
                    )
                continue

            media_payload: list[dict[str, Any]] = []
            files: dict[str, Any] = {}
            for idx, photo in enumerate(chunk):
                attach_name = f"doc_{idx}"
                filename = f"{tweet.username}_{tweet.tweet_id}_{start + idx + 1}.{photo.orig_ext}"
                mime = _MIME_BY_EXT.get(photo.orig_ext, "application/octet-stream")
                files[attach_name] = (filename, photo.orig_bytes, mime)
                entry: dict[str, Any] = {"type": "document", "media": f"attach://{attach_name}"}
                if idx == 0 and start == 0:
                    entry["caption"] = doc_caption
                media_payload.append(entry)

            try:
                self._call_api(
                    "sendMediaGroup",
                    data={
                        "chat_id": self.config.telegram_chat_id,
                        "media": json.dumps(media_payload, ensure_ascii=False),
                    },
                    files=files,
                )
            except TelegramError as exc:
                logger.warning(
                    "Failed sending document group for %s (%s); sending individually",
                    tweet.tweet_id,
                    exc.description,
                )
                for idx, photo in enumerate(chunk):
                    filename = f"{tweet.username}_{tweet.tweet_id}_{start + idx + 1}.{photo.orig_ext}"
                    mime = _MIME_BY_EXT.get(photo.orig_ext, "application/octet-stream")
                    try:
                        self._call_api(
                            "sendDocument",
                            data={"chat_id": self.config.telegram_chat_id},
                            files={"document": (filename, photo.orig_bytes, mime)},
                        )
                    except TelegramError as single_exc:
                        logger.warning(
                            "Failed sending fallback document %s/%s: %s",
                            tweet.tweet_id,
                            photo.media.media_id,
                            single_exc,
                        )

    def deliver_tweet(
        self,
        tweet: Tweet,
        fetcher: XFetcher,
        pending_media: list[MediaItem],
        dry_run: bool = False,
    ) -> DeliveryResult:
        """Download and deliver pending media items for a single tweet."""
        result = DeliveryResult()
        if not pending_media:
            return result

        if dry_run:
            summary = ", ".join(f"{m.media_type}:{m.media_id}" for m in pending_media)
            logger.info("[DRY-RUN] @%s tweet %s -> [%s] %s", tweet.username, tweet.tweet_id, summary, tweet.url)
            for m in pending_media:
                result.delivered[m.media_id] = "sent"
            return result

        prepared_photos: list[_PreparedPhoto] = []
        group_items: list[_PreparedPhoto | _PreparedVideo] = []
        ready_gifs: list[_PreparedVideo] = []
        oversized_videos: list[_OversizedVideo] = []

        for media in pending_media:
            if media.media_type == "photo":
                photo = self._prepare_photo(media, fetcher)
                if photo is None:
                    result.failed.append(media.media_id)
                else:
                    prepared_photos.append(photo)
                    group_items.append(photo)
            elif media.media_type == "video":
                outcome = self._prepare_video_or_gif(tweet, media, fetcher)
                if isinstance(outcome, _PreparedVideo):
                    group_items.append(outcome)
                else:
                    oversized_videos.append(outcome)
            elif media.media_type == "gif":
                outcome = self._prepare_video_or_gif(tweet, media, fetcher)
                if isinstance(outcome, _PreparedVideo):
                    ready_gifs.append(outcome)
                else:
                    oversized_videos.append(outcome)

        main_caption_sent = False

        # 1) Photos + videos (single send or album chunks of up to 10)
        s = _strings(self.config.bot_language)
        if group_items:
            group_types = {item.media.media_type for item in group_items}
            full_caption = build_caption(
                tweet, media_types=group_types, language=self.config.bot_language
            )

            for start in range(0, len(group_items), MAX_MEDIA_GROUP_SIZE):
                chunk = group_items[start : start + MAX_MEDIA_GROUP_SIZE]
                chunk_caption = full_caption if not main_caption_sent else ""

                if len(chunk) == 1:
                    item = chunk[0]
                    try:
                        if isinstance(item, _PreparedPhoto):
                            self._send_single_photo(tweet, item, chunk_caption, fetcher)
                        else:
                            self._send_single_video(item, chunk_caption)
                        result.delivered[item.media.media_id] = "sent"
                        main_caption_sent = True
                    except TelegramError as exc:
                        if isinstance(item, _PreparedVideo):
                            logger.warning(
                                "sendVideo failed for %s/%s (%s); falling back to link card",
                                tweet.tweet_id,
                                item.media.media_id,
                                exc.description,
                            )
                            oversized_videos.append(
                                _OversizedVideo(
                                    media=item.media,
                                    play_url=item.play_url,
                                    size_bytes=len(item.data),
                                    reason=s["video_rejected"],
                                    thumb_bytes=item.thumb_bytes,
                                )
                            )
                        else:
                            logger.error(
                                "Failed sending photo %s/%s: %s",
                                tweet.tweet_id,
                                item.media.media_id,
                                exc,
                            )
                            result.failed.append(item.media.media_id)
                    continue

                try:
                    self._send_media_group_chunk(tweet, chunk, chunk_caption)
                    for item in chunk:
                        result.delivered[item.media.media_id] = "sent"
                    main_caption_sent = True
                except TelegramError as exc:
                    logger.warning(
                        "sendMediaGroup failed for %s (%s); falling back to individual items",
                        tweet.tweet_id,
                        exc.description,
                    )
                    for idx, item in enumerate(chunk):
                        item_caption = chunk_caption if (idx == 0 and not main_caption_sent) else ""
                        try:
                            if isinstance(item, _PreparedPhoto):
                                self._send_single_photo(tweet, item, item_caption, fetcher)
                            else:
                                self._send_single_video(item, item_caption)
                            result.delivered[item.media.media_id] = "sent"
                            if item_caption:
                                main_caption_sent = True
                        except TelegramError as single_exc:
                            if isinstance(item, _PreparedVideo):
                                oversized_videos.append(
                                    _OversizedVideo(
                                        media=item.media,
                                        play_url=item.play_url,
                                        size_bytes=len(item.data),
                                        reason=s["video_rejected"],
                                        thumb_bytes=item.thumb_bytes,
                                    )
                                )
                            else:
                                logger.error(
                                    "Failed sending individual photo %s/%s: %s",
                                    tweet.tweet_id,
                                    item.media.media_id,
                                    single_exc,
                                )
                                result.failed.append(item.media.media_id)

        # 2) GIFs (sent via sendAnimation; Telegram forbids animations in sendMediaGroup)
        for gif in ready_gifs:
            caption = (
                build_caption(tweet, media_types={"gif"}, language=self.config.bot_language)
                if not main_caption_sent
                else f"🎞️ @{html.escape(tweet.username)} · <a href=\"{html.escape(tweet.url, quote=True)}\">{s['view_short']}</a>"
            )
            try:
                self._send_animation(gif, caption)
                result.delivered[gif.media.media_id] = "sent"
                main_caption_sent = True
            except TelegramError as exc:
                logger.warning(
                    "sendAnimation failed for %s/%s (%s); falling back to link card",
                    tweet.tweet_id,
                    gif.media.media_id,
                    exc.description,
                )
                oversized_videos.append(
                    _OversizedVideo(
                        media=gif.media,
                        play_url=gif.play_url,
                        size_bytes=len(gif.data),
                        reason=s["gif_rejected"],
                        thumb_bytes=gif.thumb_bytes,
                    )
                )

        # 3) Oversized / un-uploadable videos -> poster + inline play button
        for card in oversized_videos:
            try:
                self._send_oversized_card(tweet, card)
                result.delivered[card.media.media_id] = "link"
                main_caption_sent = True
            except TelegramError as exc:
                logger.error(
                    "Failed sending link card for %s/%s: %s",
                    tweet.tweet_id,
                    card.media.media_id,
                    exc,
                )
                result.failed.append(card.media.media_id)

        # 4) Optional uncompressed original photo documents
        if self.config.send_as_document and prepared_photos:
            delivered_photos = [p for p in prepared_photos if p.media.media_id in result.delivered]
            if delivered_photos:
                self._send_photo_documents(tweet, delivered_photos)

        return result
