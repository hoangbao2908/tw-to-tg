"""No-auth X (Twitter) media fetcher using FxTwitter public API and optional RSS fallback."""

from __future__ import annotations

import logging
import re
import time
import xml.etree.ElementTree as ET
from collections.abc import Callable
from typing import Any
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit

import httpx

from .config import Config
from .models import MediaItem, Tweet, VideoVariant, is_newer_id, tweet_id_int

logger = logging.getLogger(__name__)

USER_AGENT = "Mozilla/5.0 (compatible; TwitterHarvest/1.0)"
THUMBNAIL_MAX_BYTES = 200 * 1024
_IMAGE_EXTENSIONS = (".jpg", ".jpeg", ".png", ".webp", ".gif")
_STATUS_ID_RE = re.compile(r"/status/(\d+)")
_PBS_MEDIA_RE = re.compile(r"https?://pbs\.twimg\.com/media/[A-Za-z0-9_\-.]+(?:\?[^\s\"'<>]*)?")
_CONTENT_RANGE_TOTAL_RE = re.compile(r"/(\d+)\s*$")


class FetchError(RuntimeError):
    """Raised when fetching timeline or media data fails after retries."""


def normalize_photo_url(url: str, size: str = "orig") -> str:
    """Normalize a pbs.twimg.com/media URL to the requested Twitter size while preserving format."""
    if not url:
        return url
    parts = urlsplit(url)
    if parts.netloc.lower() != "pbs.twimg.com" or not parts.path.startswith("/media/"):
        return url

    params = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k != "name"]
    path_lower = parts.path.lower()
    if not path_lower.endswith(_IMAGE_EXTENSIONS):
        if not any(k == "format" for k, _ in params):
            params.append(("format", "jpg"))
    params.append(("name", size))
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(params), parts.fragment))


def _is_mp4_url(url: str) -> bool:
    if not url:
        return False
    return urlsplit(url).path.lower().endswith(".mp4")


def video_candidates(media: MediaItem) -> list[VideoVariant]:
    """Return deduplicated MP4 variants sorted highest-bitrate first."""
    seen: set[str] = set()
    candidates: list[VideoVariant] = []

    for variant in media.variants:
        if not variant.url or variant.url in seen:
            continue
        if variant.container.lower() != "mp4" and not _is_mp4_url(variant.url):
            continue
        seen.add(variant.url)
        candidates.append(variant)

    if media.url and media.url not in seen and _is_mp4_url(media.url):
        # FxTwitter sets media.url to its best MP4 URL by default.
        candidates.append(VideoVariant(url=media.url, bitrate=10**12, container="mp4"))

    candidates.sort(key=lambda v: v.bitrate, reverse=True)
    return candidates


def parse_fxtwitter_status(
    raw: dict[str, Any],
    monitored_username: str,
    allowed_types: frozenset[str] | set[str],
) -> Tweet | None:
    """Parse a single FxTwitter status object into a Tweet containing matching media items."""
    if not isinstance(raw, dict):
        return None
    tweet_id = str(raw.get("id") or "").strip()
    if not tweet_id:
        return None

    media_obj = raw.get("media") or {}
    if not isinstance(media_obj, dict):
        return None

    raw_items: list[dict[str, Any]] = []
    if isinstance(media_obj.get("all"), list) and media_obj["all"]:
        raw_items = media_obj["all"]
    else:
        for bucket in ("photos", "videos"):
            entries = media_obj.get(bucket)
            if isinstance(entries, list):
                raw_items.extend(entries)

    parsed_media: list[MediaItem] = []
    for idx, entry in enumerate(raw_items):
        if not isinstance(entry, dict):
            continue
        raw_type = str(entry.get("type") or "").lower()
        if raw_type not in allowed_types:
            continue
        raw_url = str(entry.get("url") or "").strip()
        if not raw_url:
            continue

        media_id = str(entry.get("id") or f"{idx}")
        if raw_type == "photo":
            parsed_media.append(
                MediaItem(
                    media_id=media_id,
                    media_type="photo",
                    url=normalize_photo_url(raw_url, size="orig"),
                    width=_safe_int(entry.get("width")),
                    height=_safe_int(entry.get("height")),
                    alt_text=str(entry.get("altText") or ""),
                )
            )
        elif raw_type in ("video", "gif"):
            variants: list[VideoVariant] = []
            for fmt in entry.get("formats") or []:
                if not isinstance(fmt, dict):
                    continue
                fmt_url = str(fmt.get("url") or "").strip()
                container = str(fmt.get("container") or "").lower()
                if fmt_url and (container == "mp4" or _is_mp4_url(fmt_url)):
                    variants.append(
                        VideoVariant(
                            url=fmt_url,
                            bitrate=_safe_int(fmt.get("bitrate")),
                            container="mp4",
                            codec=str(fmt.get("codec") or ""),
                        )
                    )
            parsed_media.append(
                MediaItem(
                    media_id=media_id,
                    media_type=raw_type,  # type: ignore[arg-type]
                    url=raw_url,
                    thumbnail_url=str(entry.get("thumbnail_url") or ""),
                    width=_safe_int(entry.get("width")),
                    height=_safe_int(entry.get("height")),
                    duration=_safe_float(entry.get("duration")),
                    variants=variants,
                )
            )

    if not parsed_media:
        return None

    author_obj = raw.get("author") or {}
    author_username = (
        str(author_obj.get("screen_name") or "").strip() if isinstance(author_obj, dict) else ""
    ) or monitored_username

    reposted_by_raw = raw.get("reposted_by")
    is_repost = bool(reposted_by_raw)
    reposted_by = ""
    if isinstance(reposted_by_raw, dict):
        reposted_by = str(reposted_by_raw.get("screen_name") or "")
    elif isinstance(reposted_by_raw, str):
        reposted_by = reposted_by_raw

    text = str(raw.get("text") or "")
    if not text and isinstance(raw.get("raw_text"), dict):
        text = str(raw["raw_text"].get("text") or "")

    tweet_url = str(raw.get("url") or f"https://x.com/{author_username}/status/{tweet_id}")
    return Tweet(
        tweet_id=tweet_id,
        username=monitored_username,
        author_username=author_username,
        text=text,
        url=tweet_url,
        created_timestamp=_safe_int(raw.get("created_timestamp")),
        is_repost=is_repost,
        reposted_by=reposted_by,
        media=parsed_media,
    )


def _safe_int(value: Any) -> int:
    try:
        return int(value) if value is not None else 0
    except (TypeError, ValueError):
        return 0


def _safe_float(value: Any) -> float:
    try:
        return float(value) if value is not None else 0.0
    except (TypeError, ValueError):
        return 0.0


def _parse_retry_after(header_value: str | None) -> float | None:
    if not header_value:
        return None
    try:
        return max(0.0, min(30.0, float(header_value.strip())))
    except ValueError:
        return None


def _media_id_from_url(url: str, fallback: str) -> str:
    stem = urlsplit(url).path.rsplit("/", 1)[-1].split(".", 1)[0]
    return stem or fallback


class XFetcher:
    """Fetches public X media timelines and downloads media assets without authentication."""

    def __init__(
        self,
        config: Config,
        client: httpx.Client | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self.config = config
        self._owns_client = client is None
        self.client = client or httpx.Client(
            timeout=httpx.Timeout(config.request_timeout_seconds),
            follow_redirects=True,
            headers={"User-Agent": USER_AGENT},
        )
        self._sleep = sleep_fn

    def close(self) -> None:
        if self._owns_client:
            self.client.close()

    def _get_json_with_retry(self, url: str, max_attempts: int = 3) -> dict[str, Any]:
        last_error: Exception | None = None
        headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}

        for attempt in range(max_attempts):
            wait_seconds = float(2**attempt)
            try:
                response = self.client.get(url, headers=headers)
            except (httpx.TimeoutException, httpx.NetworkError) as exc:
                last_error = FetchError(f"Network error fetching {url}: {exc}")
                logger.warning(
                    "Attempt %d/%d failed for %s: %s", attempt + 1, max_attempts, url, exc
                )
            else:
                if response.status_code == 429:
                    retry_after = _parse_retry_after(response.headers.get("Retry-After"))
                    wait_seconds = retry_after if retry_after is not None else min(30.0, 2.0 * (attempt + 1))
                    last_error = FetchError(f"HTTP 429 rate-limited on {url}")
                    logger.warning(
                        "HTTP 429 on %s (attempt %d/%d), sleeping %.1fs",
                        url,
                        attempt + 1,
                        max_attempts,
                        wait_seconds,
                    )
                elif response.status_code >= 500:
                    last_error = FetchError(f"HTTP {response.status_code} on {url}")
                    logger.warning(
                        "HTTP %d on %s (attempt %d/%d)",
                        response.status_code,
                        url,
                        attempt + 1,
                        max_attempts,
                    )
                elif response.status_code >= 400:
                    raise FetchError(f"HTTP {response.status_code} on {url}")
                else:
                    try:
                        payload = response.json()
                    except ValueError as exc:
                        last_error = FetchError(f"Invalid JSON from {url}: {exc}")
                        logger.warning("Invalid JSON from %s (attempt %d/%d)", url, attempt + 1, max_attempts)
                    else:
                        if not isinstance(payload, dict):
                            raise FetchError(f"Unexpected JSON root from {url}")
                        code = payload.get("code")
                        if code is not None and code != 200:
                            msg = payload.get("message") or f"API code {code}"
                            last_error = FetchError(f"FxTwitter error on {url}: {msg}")
                            logger.warning(
                                "FxTwitter returned code=%s on %s (attempt %d/%d): %s",
                                code,
                                url,
                                attempt + 1,
                                max_attempts,
                                msg,
                            )
                        else:
                            return payload

            if attempt + 1 < max_attempts:
                self._sleep(wait_seconds)

        raise last_error or FetchError(f"Failed to fetch {url}")

    def _fetch_fxtwitter_endpoint(
        self,
        username: str,
        endpoint_kind: str,
        stop_before_id: str | None,
        max_pages: int,
    ) -> list[Tweet]:
        encoded_user = quote(username, safe="")
        cursor: str | None = None
        seen_ids: set[str] = set()
        collected: list[Tweet] = []

        for page in range(max(1, max_pages)):
            url = f"{self.config.fxtwitter_base_url}/2/profile/{encoded_user}/{endpoint_kind}"
            if cursor:
                url += f"?cursor={quote(cursor, safe='')}"

            data = self._get_json_with_retry(url)
            results = data.get("results")
            if not isinstance(results, list) or not results:
                break

            oldest_non_repost_id: str | None = None
            for raw in results:
                if not isinstance(raw, dict):
                    continue
                raw_id = str(raw.get("id") or "").strip()
                if raw_id and not raw.get("reposted_by"):
                    if oldest_non_repost_id is None or tweet_id_int(raw_id) < tweet_id_int(
                        oldest_non_repost_id
                    ):
                        oldest_non_repost_id = raw_id

                tweet = parse_fxtwitter_status(raw, username, self.config.media_types)
                if tweet and tweet.tweet_id not in seen_ids:
                    seen_ids.add(tweet.tweet_id)
                    collected.append(tweet)

            logger.debug(
                "@%s [%s] page %d: %d raw statuses, %d media tweets total",
                username,
                endpoint_kind,
                page + 1,
                len(results),
                len(collected),
            )

            if stop_before_id and oldest_non_repost_id and not is_newer_id(
                oldest_non_repost_id, stop_before_id
            ):
                break

            cursor_obj = data.get("cursor") or {}
            next_cursor = cursor_obj.get("bottom") if isinstance(cursor_obj, dict) else None
            if not next_cursor or next_cursor == cursor:
                break
            cursor = str(next_cursor)

        collected.sort(key=lambda t: tweet_id_int(t.tweet_id), reverse=True)
        return collected

    def _fetch_single_status(self, username: str, tweet_id: str) -> Tweet | None:
        url = f"{self.config.fxtwitter_base_url}/{quote(username, safe='')}/status/{quote(tweet_id, safe='')}"
        try:
            payload = self._get_json_with_retry(url, max_attempts=2)
        except FetchError as exc:
            logger.debug("Single status lookup failed for %s: %s", tweet_id, exc)
            return None
        raw = payload.get("tweet")
        if not isinstance(raw, dict):
            return None
        return parse_fxtwitter_status(raw, username, self.config.media_types)

    def _fetch_via_rss(self, username: str, template: str) -> list[Tweet]:
        url = template.format(username=quote(username, safe=""))
        try:
            response = self.client.get(
                url,
                headers={"User-Agent": USER_AGENT, "Accept": "application/rss+xml, application/xml, text/xml"},
            )
        except (httpx.TimeoutException, httpx.NetworkError) as exc:
            raise FetchError(f"RSS fallback network error for {url}: {exc}") from exc

        if response.status_code >= 400:
            raise FetchError(f"RSS fallback HTTP {response.status_code} for {url}")

        try:
            root = ET.fromstring(response.text)
        except ET.ParseError as exc:
            raise FetchError(f"RSS fallback invalid XML from {url}: {exc}") from exc

        items = root.findall(".//item")
        seen_ids: set[str] = set()
        tweets: list[Tweet] = []

        for item in items:
            link = (item.findtext("link") or "").strip()
            guid = (item.findtext("guid") or "").strip()
            description = item.findtext("description") or ""
            title = (item.findtext("title") or "").strip()

            match = _STATUS_ID_RE.search(link) or _STATUS_ID_RE.search(guid)
            if not match:
                continue
            tweet_id = match.group(1)
            if tweet_id in seen_ids:
                continue
            seen_ids.add(tweet_id)

            enriched = self._fetch_single_status(username, tweet_id)
            if enriched:
                tweets.append(enriched)
                continue

            if "photo" not in self.config.media_types:
                continue
            photo_urls: list[str] = []
            seen_photos: set[str] = set()
            for raw_img in _PBS_MEDIA_RE.findall(description):
                norm = normalize_photo_url(raw_img, size="orig")
                if norm not in seen_photos:
                    seen_photos.add(norm)
                    photo_urls.append(norm)
            if not photo_urls:
                continue

            media = [
                MediaItem(
                    media_id=_media_id_from_url(img_url, str(idx)),
                    media_type="photo",
                    url=img_url,
                )
                for idx, img_url in enumerate(photo_urls)
            ]
            tweets.append(
                Tweet(
                    tweet_id=tweet_id,
                    username=username,
                    author_username=username,
                    text=title,
                    url=f"https://x.com/{username}/status/{tweet_id}",
                    media=media,
                )
            )

        tweets.sort(key=lambda t: tweet_id_int(t.tweet_id), reverse=True)
        return tweets

    def fetch_user_media(
        self,
        username: str,
        stop_before_id: str | None = None,
        max_pages: int | None = None,
    ) -> list[Tweet]:
        """Fetch recent media tweets for a username, newest first."""
        pages = max_pages if max_pages is not None else self.config.max_pages_per_poll
        last_error: FetchError | None = None

        if self.config.include_reposts:
            try:
                return self._fetch_fxtwitter_endpoint(username, "statuses", stop_before_id, pages)
            except FetchError as exc:
                logger.warning(
                    "@%s /statuses unavailable (%s); falling back to /media",
                    username,
                    exc,
                )
                last_error = exc

        try:
            return self._fetch_fxtwitter_endpoint(username, "media", stop_before_id, pages)
        except FetchError as exc:
            last_error = exc
            logger.warning("@%s FxTwitter /media failed: %s", username, exc)

        for template in self.config.fallback_rss_templates:
            try:
                tweets = self._fetch_via_rss(username, template)
                logger.info("@%s fetched %d media tweets via RSS fallback %s", username, len(tweets), template)
                return tweets
            except FetchError as exc:
                logger.warning("@%s RSS fallback %s failed: %s", username, template, exc)
                last_error = exc

        raise last_error or FetchError(f"Unable to fetch media timeline for @{username}")

    def probe_content_length(self, url: str) -> int:
        """Probe remote asset size via HEAD, falling back to a 1-byte Range GET."""
        try:
            head_resp = self.client.head(url, headers={"User-Agent": USER_AGENT})
            if head_resp.is_success:
                raw_len = head_resp.headers.get("Content-Length")
                if raw_len and raw_len.isdigit():
                    return int(raw_len)
        except (httpx.TimeoutException, httpx.NetworkError):
            pass

        try:
            with self.client.stream(
                "GET", url, headers={"User-Agent": USER_AGENT, "Range": "bytes=0-0"}
            ) as range_resp:
                if range_resp.status_code in (200, 206):
                    match = _CONTENT_RANGE_TOTAL_RE.search(range_resp.headers.get("Content-Range", ""))
                    if match:
                        return int(match.group(1))
                    raw_len = range_resp.headers.get("Content-Length")
                    if range_resp.status_code == 200 and raw_len and raw_len.isdigit():
                        return int(raw_len)
        except (httpx.TimeoutException, httpx.NetworkError):
            pass

        return 0

    def download_bytes(self, url: str, max_bytes: int) -> tuple[bytes | None, int, bool]:
        """Download URL bytes up to max_bytes. Returns (data, size, too_big)."""
        probed_size = self.probe_content_length(url)
        if probed_size > max_bytes:
            return None, probed_size, True

        try:
            with self.client.stream("GET", url, headers={"User-Agent": USER_AGENT}) as response:
                if response.status_code >= 400:
                    raise FetchError(f"HTTP {response.status_code} downloading {url}")

                header_len = response.headers.get("Content-Length")
                if header_len and header_len.isdigit() and int(header_len) > max_bytes:
                    return None, int(header_len), True

                chunks: list[bytes] = []
                total = 0
                for chunk in response.iter_bytes():
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > max_bytes:
                        return None, total, True
                    chunks.append(chunk)
                return b"".join(chunks), total, False
        except (httpx.TimeoutException, httpx.NetworkError) as exc:
            raise FetchError(f"Network error downloading {url}: {exc}") from exc

    def download_thumbnail(self, url: str) -> bytes | None:
        """Download a small thumbnail JPEG/PNG (<= 200 KB) for Telegram videos/link cards."""
        if not url:
            return None
        thumb_url = normalize_photo_url(url, size="thumb")
        try:
            data, _, too_big = self.download_bytes(thumb_url, THUMBNAIL_MAX_BYTES)
            if too_big or not data:
                return None
            return data
        except FetchError:
            return None
