"""Unit tests for python_cli.telegram_sender."""

from __future__ import annotations

import json
import httpx

from python_cli.config import Config
from python_cli.fetcher import XFetcher
from python_cli.models import MediaItem, Tweet, VideoVariant
from python_cli.telegram_sender import (
    TelegramSender,
    build_caption,
    needs_photo_downscale,
)


def _make_config(**overrides) -> Config:
    defaults = dict(
        telegram_bot_token="123:TEST",
        telegram_chat_id="-100999",
        target_accounts=["NASA"],
        send_delay_seconds=0.0,
    )
    defaults.update(overrides)
    return Config(**defaults)


def test_build_caption_escapes_html_and_respects_limit() -> None:
    tweet = Tweet(
        tweet_id="123",
        username="NASA",
        author_username="OtherUser",
        text="<script>alert('x')</script> " + ("A" * 1500),
        url="https://x.com/NASA/status/123",
        created_timestamp=1700000000,
        is_repost=True,
        reposted_by="NASA",
        media=[MediaItem(media_id="p1", media_type="photo", url="https://pbs.twimg.com/media/1.jpg")],
    )
    caption = build_caption(tweet)
    assert len(caption) <= 1024
    assert "<script>" not in caption
    assert "&lt;script&gt;" in caption
    assert "reposted from <b>@OtherUser</b>" in caption
    assert "View on X" in caption
    assert '<a href="https://x.com/NASA/status/123">' in caption

    vi_caption = build_caption(tweet, language="vi")
    assert "đăng lại từ <b>@OtherUser</b>" in vi_caption
    assert "Xem bài gốc trên X" in vi_caption


def test_needs_photo_downscale_detects_nasa_8000x4501() -> None:
    huge = MediaItem(media_id="p1", media_type="photo", url="x", width=8000, height=4501)
    normal = MediaItem(media_id="p2", media_type="photo", url="x", width=1920, height=1080)
    tall = MediaItem(media_id="p3", media_type="photo", url="x", width=100, height=2500)
    assert needs_photo_downscale(huge) is True
    assert needs_photo_downscale(normal) is False
    assert needs_photo_downscale(tall) is True


def test_multi_photo_uses_media_group_and_sends_orig_documents() -> None:
    requests_log: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        requests_log.append((request.method, url))
        if request.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": "100"})
        if "pbs.twimg.com" in url:
            if "name=large" in url:
                return httpx.Response(200, content=b"LARGE_BYTES")
            return httpx.Response(200, content=b"ORIG_BYTES")
        if "api.telegram.org" in url:
            return httpx.Response(200, json={"ok": True, "result": []})
        return httpx.Response(404)

    tweet = Tweet(
        tweet_id="500",
        username="NASA",
        author_username="NASA",
        text="Two pics",
        url="https://x.com/NASA/status/500",
        media=[
            MediaItem(
                media_id="p1",
                media_type="photo",
                url="https://pbs.twimg.com/media/P1.jpg?name=orig",
                width=8000,
                height=4501,
            ),
            MediaItem(
                media_id="p2",
                media_type="photo",
                url="https://pbs.twimg.com/media/P2.png?name=orig",
                width=1200,
                height=800,
            ),
        ],
    )

    config = _make_config(send_as_document=True)
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        fetcher = XFetcher(config, client=client, sleep_fn=lambda _: None)
        sender = TelegramSender(config, client=client, sleep_fn=lambda _: None)
        res = sender.deliver_tweet(tweet, fetcher, tweet.media)

    assert res.delivered == {"p1": "sent", "p2": "sent"}
    assert res.failed == []
    tg_methods = [url.rsplit("/", 1)[-1] for m, url in requests_log if "api.telegram.org" in url]
    assert tg_methods == ["sendMediaGroup", "sendMediaGroup"]
    assert any("P1.jpg?name=large" in url for m, url in requests_log if m == "GET")
    assert any("P1.jpg?name=orig" in url for m, url in requests_log if m == "GET")


def test_oversized_video_sends_link_card_with_inline_button() -> None:
    tg_calls: list[tuple[str, bytes]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if request.method == "HEAD" and "video.twimg.com" in url:
            return httpx.Response(200, headers={"Content-Length": str(70 * 1024 * 1024)})
        if request.method == "HEAD" and "pbs.twimg.com" in url:
            return httpx.Response(200, headers={"Content-Length": "500"})
        if request.method == "GET" and "pbs.twimg.com" in url:
            return httpx.Response(200, content=b"THUMB")
        if "api.telegram.org" in url:
            tg_calls.append((url.rsplit("/", 1)[-1], request.content))
            return httpx.Response(200, json={"ok": True, "result": {}})
        return httpx.Response(404)

    tweet = Tweet(
        tweet_id="600",
        username="NASA",
        author_username="NASA",
        text="Big rocket launch",
        url="https://x.com/NASA/status/600",
        media=[
            MediaItem(
                media_id="v1",
                media_type="video",
                url="https://video.twimg.com/launch.mp4",
                thumbnail_url="https://pbs.twimg.com/thumb.jpg",
                duration=120.0,
                variants=[
                    VideoVariant(url="https://video.twimg.com/launch.mp4", bitrate=5_000_000, container="mp4")
                ],
            )
        ],
    )

    config = _make_config()
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        fetcher = XFetcher(config, client=client, sleep_fn=lambda _: None)
        sender = TelegramSender(config, client=client, sleep_fn=lambda _: None)
        res = sender.deliver_tweet(tweet, fetcher, tweet.media)

    assert res.delivered == {"v1": "link"}
    assert res.failed == []
    assert len(tg_calls) == 1
    assert tg_calls[0][0] == "sendPhoto"
    assert b"inline_keyboard" in tg_calls[0][1]
    assert b"https://video.twimg.com/launch.mp4" in tg_calls[0][1]


def test_gif_uses_send_animation_not_media_group() -> None:
    tg_methods: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if request.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": "100"})
        if "video.twimg.com" in url:
            return httpx.Response(200, content=b"GIF_MP4")
        if "pbs.twimg.com" in url:
            return httpx.Response(200, content=b"THUMB")
        if "api.telegram.org" in url:
            tg_methods.append(url.rsplit("/", 1)[-1])
            return httpx.Response(200, json={"ok": True, "result": {}})
        return httpx.Response(404)

    tweet = Tweet(
        tweet_id="700",
        username="NASA",
        author_username="NASA",
        text="Looping GIF",
        url="https://x.com/NASA/status/700",
        media=[
            MediaItem(
                media_id="g1",
                media_type="gif",
                url="https://video.twimg.com/tweet_video/loop.mp4",
                thumbnail_url="https://pbs.twimg.com/tweet_video_thumb/loop.jpg",
                variants=[
                    VideoVariant(url="https://video.twimg.com/tweet_video/loop.mp4", bitrate=0, container="mp4")
                ],
            )
        ],
    )

    config = _make_config()
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        fetcher = XFetcher(config, client=client, sleep_fn=lambda _: None)
        sender = TelegramSender(config, client=client, sleep_fn=lambda _: None)
        res = sender.deliver_tweet(tweet, fetcher, tweet.media)

    assert res.delivered == {"g1": "sent"}
    assert tg_methods == ["sendAnimation"]


def test_telegram_429_retries_after_sleep() -> None:
    attempts = 0
    sleeps: list[float] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        url = str(request.url)
        if request.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": "50"})
        if "pbs.twimg.com" in url:
            return httpx.Response(200, content=b"IMG")
        attempts += 1
        if attempts == 1:
            return httpx.Response(
                429,
                json={"ok": False, "description": "Too Many Requests", "parameters": {"retry_after": 4}},
            )
        return httpx.Response(200, json={"ok": True, "result": {}})

    tweet = Tweet(
        tweet_id="800",
        username="NASA",
        author_username="NASA",
        text="Rate test",
        url="https://x.com/NASA/status/800",
        media=[MediaItem(media_id="p1", media_type="photo", url="https://pbs.twimg.com/media/1.jpg")],
    )

    config = _make_config()
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        fetcher = XFetcher(config, client=client, sleep_fn=lambda _: None)
        sender = TelegramSender(config, client=client, sleep_fn=sleeps.append)
        res = sender.deliver_tweet(tweet, fetcher, tweet.media)

    assert res.delivered == {"p1": "sent"}
    assert attempts == 2
    assert sleeps == [5.0]
