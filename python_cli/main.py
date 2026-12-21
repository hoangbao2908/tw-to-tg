"""Entry point, polling loop, and account orchestration for the Python CLI."""

from __future__ import annotations

import argparse
import logging
import signal
import sys
import threading
from dataclasses import dataclass
from typing import Sequence

import httpx

from .config import Config, load_config
from .fetcher import FetchError, XFetcher
from .models import Tweet, is_newer_id, tweet_id_int
from .storage import StateStorage, create_storage
from .telegram_sender import TelegramSender

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class AccountPollStats:
    username: str
    baseline: bool = False
    fetched_tweets: int = 0
    delivered_tweets: int = 0
    delivered_media: int = 0
    failed_media: int = 0
    deferred: bool = False
    error: str | None = None


def _max_tweet_id(tweets: Sequence[Tweet], *, non_repost_only: bool = True) -> str | None:
    pool = [t for t in tweets if not t.is_repost] if non_repost_only else list(tweets)
    if not pool:
        return None
    best = max(pool, key=lambda t: tweet_id_int(t.tweet_id))
    return best.tweet_id


def _newer_id(a: str | None, b: str | None) -> str | None:
    if not a:
        return b
    if not b:
        return a
    return a if is_newer_id(a, b) else b


def poll_account(
    username: str,
    config: Config,
    fetcher: XFetcher,
    storage: StateStorage,
    sender: TelegramSender,
    *,
    dry_run: bool = False,
    backfill: int = 0,
) -> AccountPollStats:
    """Poll one X account and deliver new media tweets to Telegram."""
    stats = AccountPollStats(username=username)
    try:
        is_new_account = not storage.has_account(username)
        last_id = storage.get_last_tweet_id(username)
        max_pages = max(config.max_pages_per_poll, 3) if backfill > 0 else config.max_pages_per_poll
        stop_before = None if (backfill > 0 or is_new_account) else last_id

        tweets = fetcher.fetch_user_media(username, stop_before_id=stop_before, max_pages=max_pages)
        stats.fetched_tweets = len(tweets)

        if not tweets:
            logger.info("@%s: no media tweets returned", username)
            if not dry_run and not is_new_account:
                storage.update_account(username, last_error=None)
                storage.save()
            return stats

        newest_non_repost = _max_tweet_id(tweets, non_repost_only=True)
        newest_any = _max_tweet_id(tweets, non_repost_only=False)
        baseline_bookmark = newest_non_repost or newest_any

        # First run for this account (when not explicitly backfilling): record baseline only.
        if is_new_account and backfill == 0:
            media_keys = [(t.tweet_id, m.media_id) for t in tweets for m in t.media]
            if not dry_run:
                storage.mark_baseline(username, baseline_bookmark, media_keys)
                storage.save()
            stats.baseline = True
            logger.info(
                "@%s: first-run baseline recorded (%d tweets, %d media items, last_id=%s) — skipped sending",
                username,
                len(tweets),
                len(media_keys),
                baseline_bookmark,
            )
            return stats

        # Backfill mode: re-send up to N most recent tweets with undelivered media.
        if backfill > 0:
            if is_new_account and not dry_run:
                storage.update_account(username, last_tweet_id=baseline_bookmark, last_error=None)
                storage.save()

            pending_pairs: list[tuple[Tweet, list]] = []
            for tweet in tweets:
                undelivered = [
                    m for m in tweet.media if not storage.is_media_delivered(tweet.tweet_id, m.media_id)
                ]
                if undelivered:
                    pending_pairs.append((tweet, undelivered))
                if len(pending_pairs) >= backfill:
                    break

            pending_pairs.reverse()  # oldest first
            for tweet, pending_media in pending_pairs:
                result = sender.deliver_tweet(tweet, fetcher, pending_media, dry_run=dry_run)
                stats.delivered_media += len(result.delivered)
                stats.failed_media += len(result.failed)
                if result.delivered:
                    stats.delivered_tweets += 1
                    if not dry_run:
                        for media_id, status in result.delivered.items():
                            storage.mark_media(username, tweet.tweet_id, media_id, status=status)
                        storage.update_account(
                            username,
                            last_error=None if not result.failed else "Partial media delivery failure",
                            increment_sent=len(result.delivered),
                        )
                        storage.save()
            logger.info(
                "@%s [backfill=%d]: fetched=%d, delivered=%d tweets (%d media), failed=%d",
                username,
                backfill,
                stats.fetched_tweets,
                stats.delivered_tweets,
                stats.delivered_media,
                stats.failed_media,
            )
            return stats

        # Normal incremental poll.
        candidates: list[tuple[Tweet, list]] = []
        for tweet in tweets:
            unseen = [m for m in tweet.media if not storage.is_media_seen(tweet.tweet_id, m.media_id)]
            if not unseen:
                continue
            if tweet.is_repost or is_newer_id(tweet.tweet_id, last_id):
                candidates.append((tweet, unseen))

        # Deliver oldest first.
        candidates.sort(key=lambda pair: tweet_id_int(pair[0].tweet_id))

        highest_completed_non_repost: str | None = last_id
        blocked_or_deferred = False

        for idx, (tweet, pending_media) in enumerate(candidates):
            if idx >= config.max_tweets_per_run:
                stats.deferred = True
                blocked_or_deferred = True
                break

            result = sender.deliver_tweet(tweet, fetcher, pending_media, dry_run=dry_run)
            stats.delivered_media += len(result.delivered)
            stats.failed_media += len(result.failed)

            if result.delivered:
                stats.delivered_tweets += 1
                if not dry_run:
                    for media_id, status in result.delivered.items():
                        storage.mark_media(username, tweet.tweet_id, media_id, status=status)
                    storage.update_account(
                        username,
                        increment_sent=len(result.delivered),
                    )
                    storage.save()

            if result.failed:
                # Do not advance bookmark past this tweet so failed media will be retried next cycle.
                blocked_or_deferred = True
                break

            if not tweet.is_repost:
                highest_completed_non_repost = _newer_id(highest_completed_non_repost, tweet.tweet_id)

        next_bookmark = (
            highest_completed_non_repost
            if blocked_or_deferred
            else _newer_id(highest_completed_non_repost, newest_non_repost)
        )
        error_note = "Partial media delivery failure — will retry" if stats.failed_media else None

        if not dry_run:
            storage.update_account(
                username,
                last_tweet_id=next_bookmark,
                last_error=error_note,
            )
            storage.save()

        logger.info(
            "@%s: fetched=%d, delivered=%d tweets (%d media), failed=%d, deferred=%s, last_id=%s",
            username,
            stats.fetched_tweets,
            stats.delivered_tweets,
            stats.delivered_media,
            stats.failed_media,
            stats.deferred,
            next_bookmark,
        )
        return stats

    except FetchError as exc:
        stats.error = str(exc)
        logger.error("@%s fetch failed: %s", username, exc)
    except Exception as exc:  # pragma: no cover - defensive isolation per account
        stats.error = str(exc)
        logger.exception("@%s unexpected error during poll", username)

    if not dry_run:
        try:
            storage.update_account(username, last_error=stats.error[:300] if stats.error else None)
            storage.save()
        except Exception:
            logger.exception("Failed persisting error state for @%s", username)
    return stats


def run_once(
    config: Config,
    *,
    dry_run: bool = False,
    backfill: int = 0,
) -> list[AccountPollStats]:
    """Execute one polling cycle across all configured target accounts."""
    storage = create_storage(config)
    timeout = httpx.Timeout(max(60.0, config.request_timeout_seconds))
    results: list[AccountPollStats] = []
    try:
        with httpx.Client(timeout=timeout, follow_redirects=True) as client:
            fetcher = XFetcher(config, client=client)
            sender = TelegramSender(config, client=client)
            for username in config.target_accounts:
                stats = poll_account(
                    username,
                    config,
                    fetcher,
                    storage,
                    sender,
                    dry_run=dry_run,
                    backfill=backfill,
                )
                results.append(stats)
    finally:
        storage.close()
    return results


def run_loop(config: Config, *, dry_run: bool = False) -> None:
    """Continuously poll target accounts until interrupted by SIGINT/SIGTERM."""
    stop_event = threading.Event()

    def _handle_stop(signum: int, _frame: object) -> None:
        logger.info("Received signal %s; shutting down cleanly...", signum)
        stop_event.set()

    signal.signal(signal.SIGINT, _handle_stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_stop)

    logger.info(
        "Starting tw-to-tg Python CLI loop: accounts=%s interval=%ds media=%s send_as_document=%s storage=%s",
        ",".join(config.target_accounts),
        config.poll_interval_seconds,
        ",".join(sorted(config.media_types)),
        config.send_as_document,
        config.storage_backend,
    )

    while not stop_event.is_set():
        run_once(config, dry_run=dry_run)
        if stop_event.is_set():
            break
        logger.debug("Sleeping %ds until next poll cycle...", config.poll_interval_seconds)
        stop_event.wait(config.poll_interval_seconds)

    logger.info("tw-to-tg Python CLI stopped.")


def configure_logging(level_name: str) -> None:
    level = getattr(logging, level_name.upper(), logging.INFO)
    logging.basicConfig(
        level=level,
        format="%(asctime)s | %(levelname)-7s | %(name)s | %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
        stream=sys.stdout,
    )


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python_cli",
        description="Monitor X (Twitter) accounts without login/API keys and archive photos/videos/GIFs to Telegram.",
    )
    parser.add_argument(
        "--once",
        action="store_true",
        help="Run a single poll cycle and exit (for cron jobs).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Fetch and log only without sending to Telegram or writing state.",
    )
    parser.add_argument(
        "--backfill",
        type=int,
        default=0,
        metavar="N",
        help="Deliver up to N most recent undelivered media tweets per account.",
    )
    parser.add_argument(
        "--account",
        action="append",
        dest="accounts",
        metavar="USERNAME",
        help="Override target accounts list (repeatable).",
    )
    parser.add_argument(
        "--env-file",
        default=None,
        metavar="PATH",
        help="Path to a custom .env file.",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    try:
        config = load_config(env_file=args.env_file, accounts_override=args.accounts)
        configure_logging(config.log_level)
        config.validate(dry_run=args.dry_run)
    except ValueError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return 2

    if args.backfill < 0:
        print("Configuration error: --backfill must be >= 0", file=sys.stderr)
        return 2

    if args.once or args.backfill > 0:
        results = run_once(config, dry_run=args.dry_run, backfill=args.backfill)
        if results and all(r.error for r in results):
            return 1
        return 0

    run_loop(config, dry_run=args.dry_run)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
