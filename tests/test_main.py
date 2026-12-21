"""Unit tests for python_cli.main polling orchestration."""

from __future__ import annotations

from pathlib import Path

from python_cli.config import Config
from python_cli.main import poll_account
from python_cli.models import MediaItem, Tweet
from python_cli.storage import JsonStateStorage
from python_cli.telegram_sender import DeliveryResult


def _photo_tweet(tweet_id: str, username: str = "NASA", is_repost: bool = False) -> Tweet:
    return Tweet(
        tweet_id=tweet_id,
        username=username,
        author_username="Other" if is_repost else username,
        text=f"Tweet {tweet_id}",
        url=f"https://x.com/{username}/status/{tweet_id}",
        is_repost=is_repost,
        media=[
            MediaItem(
                media_id=f"m_{tweet_id}",
                media_type="photo",
                url=f"https://pbs.twimg.com/media/{tweet_id}.jpg?name=orig",
            )
        ],
    )


class _FakeFetcher:
    def __init__(self, tweets: list[Tweet]) -> None:
        self.tweets = tweets

    def fetch_user_media(self, username: str, stop_before_id: str | None = None, max_pages: int | None = None) -> list[Tweet]:
        return list(self.tweets)


class _FakeSender:
    def __init__(self, fail_tweet_ids: set[str] | None = None) -> None:
        self.sent_order: list[str] = []
        self.fail_tweet_ids = fail_tweet_ids or set()

    def deliver_tweet(self, tweet: Tweet, fetcher, pending_media, dry_run: bool = False) -> DeliveryResult:
        self.sent_order.append(tweet.tweet_id)
        if dry_run:
            return DeliveryResult(delivered={m.media_id: "sent" for m in pending_media})
        if tweet.tweet_id in self.fail_tweet_ids:
            return DeliveryResult(failed=[m.media_id for m in pending_media])
        return DeliveryResult(delivered={m.media_id: "sent" for m in pending_media})


def test_first_run_records_baseline_and_sends_nothing(tmp_path: Path) -> None:
    store = JsonStateStorage(tmp_path / "state.json")
    fetcher = _FakeFetcher([_photo_tweet("300"), _photo_tweet("200")])
    sender = _FakeSender()
    config = Config(target_accounts=["NASA"])

    stats = poll_account("NASA", config, fetcher, store, sender)  # type: ignore[arg-type]

    assert stats.baseline is True
    assert sender.sent_order == []
    assert store.get_last_tweet_id("NASA") == "300"
    assert store.is_media_seen("300", "m_300") is True
    assert store.is_media_delivered("300", "m_300") is False


def test_normal_poll_delivers_oldest_first_and_respects_deferred_bookmark(tmp_path: Path) -> None:
    store = JsonStateStorage(tmp_path / "state.json")
    store.mark_baseline("NASA", "100", [("100", "m_100")])
    store.save()

    fetcher = _FakeFetcher([_photo_tweet("103"), _photo_tweet("102"), _photo_tweet("101"), _photo_tweet("100")])
    sender = _FakeSender()
    config = Config(target_accounts=["NASA"], max_tweets_per_run=2)

    stats1 = poll_account("NASA", config, fetcher, store, sender)  # type: ignore[arg-type]
    assert sender.sent_order == ["101", "102"]
    assert stats1.deferred is True
    assert store.get_last_tweet_id("NASA") == "102"  # NOT 103!

    stats2 = poll_account("NASA", config, fetcher, store, sender)  # type: ignore[arg-type]
    assert sender.sent_order == ["101", "102", "103"]
    assert stats2.deferred is False
    assert store.get_last_tweet_id("NASA") == "103"


def test_failed_delivery_does_not_advance_bookmark_past_failed_tweet(tmp_path: Path) -> None:
    store = JsonStateStorage(tmp_path / "state.json")
    store.mark_baseline("NASA", "100", [("100", "m_100")])
    store.save()

    fetcher = _FakeFetcher([_photo_tweet("103"), _photo_tweet("102"), _photo_tweet("101")])
    sender = _FakeSender(fail_tweet_ids={"102"})
    config = Config(target_accounts=["NASA"])

    stats = poll_account("NASA", config, fetcher, store, sender)  # type: ignore[arg-type]
    assert sender.sent_order == ["101", "102"]
    assert stats.failed_media == 1
    assert store.get_last_tweet_id("NASA") == "101"
    assert store.is_media_delivered("101", "m_101") is True
    assert store.is_media_delivered("102", "m_102") is False


def test_backfill_delivers_baseline_items_once(tmp_path: Path) -> None:
    store = JsonStateStorage(tmp_path / "state.json")
    store.mark_baseline("NASA", "200", [("200", "m_200"), ("199", "m_199"), ("198", "m_198")])
    store.save()

    fetcher = _FakeFetcher([_photo_tweet("200"), _photo_tweet("199"), _photo_tweet("198")])
    sender = _FakeSender()
    config = Config(target_accounts=["NASA"])

    stats = poll_account("NASA", config, fetcher, store, sender, backfill=2)  # type: ignore[arg-type]
    assert stats.delivered_tweets == 2
    assert sender.sent_order == ["199", "200"]
    assert store.is_media_delivered("200", "m_200") is True
    assert store.is_media_delivered("199", "m_199") is True
    assert store.is_media_delivered("198", "m_198") is False


def test_dry_run_leaves_storage_untouched(tmp_path: Path) -> None:
    state_path = tmp_path / "state.json"
    store = JsonStateStorage(state_path)
    fetcher = _FakeFetcher([_photo_tweet("300")])
    sender = _FakeSender()
    config = Config(target_accounts=["NASA"], state_file=state_path)

    stats = poll_account("NASA", config, fetcher, store, sender, dry_run=True)  # type: ignore[arg-type]
    assert stats.baseline is True
    assert not state_path.exists()
    assert not store.has_account("NASA")
