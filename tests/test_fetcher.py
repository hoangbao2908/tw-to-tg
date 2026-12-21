"""Unit tests for python_cli.fetcher."""

from __future__ import annotations

import httpx
import pytest

from python_cli.config import Config
from python_cli.fetcher import (
    FetchError,
    XFetcher,
    normalize_photo_url,
    parse_fxtwitter_status,
    video_candidates,
)
from python_cli.models import MediaItem, VideoVariant


def test_normalize_photo_url_preserves_format_and_extension() -> None:
    assert (
        normalize_photo_url("https://pbs.twimg.com/media/AbcDef.png?name=small", "orig")
        == "https://pbs.twimg.com/media/AbcDef.png?name=orig"
    )
    assert (
        normalize_photo_url("https://pbs.twimg.com/media/AbcDef?format=webp&name=medium", "large")
        == "https://pbs.twimg.com/media/AbcDef?format=webp&name=large"
    )
    assert (
        normalize_photo_url("https://pbs.twimg.com/media/AbcDef", "orig")
        == "https://pbs.twimg.com/media/AbcDef?format=jpg&name=orig"
    )
    # Non-pbs URLs stay untouched
    other = "https://example.com/media/foo.jpg?name=small"
    assert normalize_photo_url(other, "orig") == other


def test_video_candidates_sorts_highest_bitrate_and_filters_m3u8() -> None:
    media = MediaItem(
        media_id="v1",
        media_type="video",
        url="https://video.twimg.com/vid/1080.mp4?tag=16",
        variants=[
            VideoVariant(url="https://video.twimg.com/pl/master.m3u8", bitrate=0, container="m3u8"),
            VideoVariant(url="https://video.twimg.com/vid/360.mp4", bitrate=832_000, container="mp4"),
            VideoVariant(url="https://video.twimg.com/vid/720.mp4", bitrate=2_176_000, container="mp4"),
            VideoVariant(url="https://video.twimg.com/vid/720.mp4", bitrate=2_176_000, container="mp4"),
        ],
    )
    cands = video_candidates(media)
    urls = [c.url for c in cands]
    assert urls == [
        "https://video.twimg.com/vid/1080.mp4?tag=16",
        "https://video.twimg.com/vid/720.mp4",
        "https://video.twimg.com/vid/360.mp4",
    ]


def test_parse_fxtwitter_status_photo_video_gif_and_filter() -> None:
    raw = {
        "id": "200",
        "text": "Hello media",
        "url": "https://x.com/NASA/status/200",
        "created_timestamp": 1700000000,
        "author": {"screen_name": "NASA"},
        "reposted_by": None,
        "media": {
            "all": [
                {
                    "type": "photo",
                    "id": "p1",
                    "url": "https://pbs.twimg.com/media/Pic1.jpg?name=small",
                    "width": 8000,
                    "height": 4501,
                    "altText": "Poster",
                },
                {
                    "type": "video",
                    "id": "v1",
                    "url": "https://video.twimg.com/v1.mp4",
                    "thumbnail_url": "https://pbs.twimg.com/thumb.jpg",
                    "duration": 12.5,
                    "width": 1280,
                    "height": 720,
                    "formats": [
                        {"url": "https://video.twimg.com/v1_low.mp4", "bitrate": 500_000, "container": "mp4"},
                        {"url": "https://video.twimg.com/v1.mp4", "bitrate": 2_000_000, "container": "mp4"},
                    ],
                },
                {
                    "type": "gif",
                    "id": "g1",
                    "url": "https://video.twimg.com/tweet_video/g1.mp4",
                    "thumbnail_url": "https://pbs.twimg.com/tweet_video_thumb/g1.jpg",
                    "width": 600,
                    "height": 600,
                    "formats": [
                        {"url": "https://video.twimg.com/tweet_video/g1.mp4", "bitrate": 0, "container": "mp4"}
                    ],
                },
            ]
        },
    }

    tweet_all = parse_fxtwitter_status(raw, "NASA", frozenset({"photo", "video", "gif"}))
    assert tweet_all is not None
    assert [m.media_type for m in tweet_all.media] == ["photo", "video", "gif"]
    assert tweet_all.media[0].url == "https://pbs.twimg.com/media/Pic1.jpg?name=orig"
    assert tweet_all.media[0].width == 8000

    tweet_photo_only = parse_fxtwitter_status(raw, "NASA", frozenset({"photo"}))
    assert tweet_photo_only is not None
    assert len(tweet_photo_only.media) == 1
    assert tweet_photo_only.media[0].media_id == "p1"


def test_fetch_user_media_pagination_and_stop_before_id() -> None:
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        if "cursor=page2" in str(request.url):
            return httpx.Response(
                200,
                json={
                    "code": 200,
                    "results": [
                        {
                            "id": "100",
                            "text": "Old",
                            "media": {"all": [{"type": "photo", "id": "p100", "url": "https://pbs.twimg.com/media/100.jpg"}]},
                        }
                    ],
                    "cursor": {"bottom": "page3"},
                },
            )
        return httpx.Response(
            200,
            json={
                "code": 200,
                "results": [
                    {
                        "id": "300",
                        "text": "Newest",
                        "media": {"all": [{"type": "photo", "id": "p300", "url": "https://pbs.twimg.com/media/300.jpg"}]},
                    },
                    {
                        "id": "200",
                        "text": "Mid",
                        "media": {"all": [{"type": "photo", "id": "p200", "url": "https://pbs.twimg.com/media/200.jpg"}]},
                    },
                ],
                "cursor": {"bottom": "page2"},
            },
        )

    config = Config(target_accounts=["NASA"], max_pages_per_poll=5)
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        fetcher = XFetcher(config, client=client, sleep_fn=lambda _: None)
        tweets = fetcher.fetch_user_media("NASA", stop_before_id="150")

    assert [t.tweet_id for t in tweets] == ["300", "200", "100"]
    assert len(calls) == 2
    assert "/2/profile/NASA/media" in calls[0]


def test_statuses_500_falls_back_to_media() -> None:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.path)
        if request.url.path.endswith("/statuses"):
            return httpx.Response(500, json={"code": 500, "results": []})
        return httpx.Response(
            200,
            json={
                "code": 200,
                "results": [
                    {
                        "id": "501",
                        "text": "From media",
                        "media": {"all": [{"type": "photo", "id": "pm", "url": "https://pbs.twimg.com/media/m.jpg"}]},
                    }
                ],
                "cursor": {"bottom": None},
            },
        )

    config = Config(target_accounts=["NASA"], include_reposts=True)
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        fetcher = XFetcher(config, client=client, sleep_fn=lambda _: None)
        tweets = fetcher.fetch_user_media("NASA")

    assert [t.tweet_id for t in tweets] == ["501"]
    assert any(p.endswith("/statuses") for p in seen)
    assert any(p.endswith("/media") for p in seen)


def test_rss_fallback_when_fxtwitter_down() -> None:
    rss_xml = """<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><item>
      <title>Photo tweet</title>
      <link>https://x.com/NASA/status/777</link>
      <description><![CDATA[<img src="https://pbs.twimg.com/media/RssImg.png?name=small" />]]></description>
    </item></channel></rss>"""

    def handler(request: httpx.Request) -> httpx.Response:
        if "rss.example.com" in str(request.url):
            return httpx.Response(200, text=rss_xml, headers={"Content-Type": "application/xml"})
        return httpx.Response(503, json={"code": 503, "message": "down"})

    config = Config(
        target_accounts=["NASA"],
        fallback_rss_templates=("https://rss.example.com/twitter/user/{username}",),
    )
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        fetcher = XFetcher(config, client=client, sleep_fn=lambda _: None)
        tweets = fetcher.fetch_user_media("NASA")

    assert len(tweets) == 1
    assert tweets[0].tweet_id == "777"
    assert tweets[0].media[0].url == "https://pbs.twimg.com/media/RssImg.png?name=orig"


def test_retry_on_429_respects_retry_after() -> None:
    attempts = 0
    sleeps: list[float] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return httpx.Response(429, headers={"Retry-After": "3"}, text="rate limited")
        return httpx.Response(200, json={"code": 200, "results": [], "cursor": {}})

    config = Config(target_accounts=["NASA"])
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        fetcher = XFetcher(config, client=client, sleep_fn=sleeps.append)
        tweets = fetcher.fetch_user_media("NASA")

    assert tweets == []
    assert attempts == 2
    assert sleeps == [3.0]


def test_download_bytes_aborts_when_head_exceeds_limit() -> None:
    get_called = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal get_called
        if request.method == "HEAD":
            return httpx.Response(200, headers={"Content-Length": str(60 * 1024 * 1024)})
        get_called = True
        return httpx.Response(200, content=b"x")

    config = Config(target_accounts=["NASA"])
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        fetcher = XFetcher(config, client=client, sleep_fn=lambda _: None)
        data, size, too_big = fetcher.download_bytes("https://video.twimg.com/huge.mp4", 48 * 1024 * 1024)

    assert data is None
    assert size == 60 * 1024 * 1024
    assert too_big is True
    assert get_called is False


def test_fetch_error_raised_on_404() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(404, json={"code": 404, "message": "not found"})

    config = Config(target_accounts=["NoSuchUser"])
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        fetcher = XFetcher(config, client=client, sleep_fn=lambda _: None)
        with pytest.raises(FetchError):
            fetcher.fetch_user_media("NoSuchUser")
