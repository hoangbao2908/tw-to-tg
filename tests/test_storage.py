"""Unit tests for JsonStateStorage and SqliteStateStorage."""

from __future__ import annotations

from pathlib import Path

import pytest

from python_cli.storage import JsonStateStorage, SqliteStateStorage, StateStorage


@pytest.fixture(params=["json", "sqlite"])
def storage_factory(request: pytest.FixtureRequest, tmp_path: Path):
    kind = request.param

    def make() -> StateStorage:
        if kind == "json":
            return JsonStateStorage(tmp_path / "state.json")
        return SqliteStateStorage(tmp_path / "state.db")

    return make


def test_baseline_dedupe_and_persistence(storage_factory) -> None:
    store = storage_factory()
    assert not store.has_account("NASA")
    assert store.get_last_tweet_id("NASA") is None

    store.mark_baseline("NASA", "200", [("200", "m1"), ("199", "m2")])
    store.save()
    store.close()

    # Reload from disk and verify case-insensitive lookup
    reloaded = storage_factory()
    assert reloaded.has_account("nasa")
    assert reloaded.get_last_tweet_id("nasa") == "200"
    assert reloaded.is_media_seen("200", "m1") is True
    assert reloaded.is_media_delivered("200", "m1") is False

    reloaded.mark_media("NASA", "200", "m1", status="sent")
    reloaded.mark_media("NASA", "201", "m3", status="link")
    reloaded.update_account("nasa", last_tweet_id="201", increment_sent=2)
    reloaded.save()
    reloaded.close()

    reloaded2 = storage_factory()
    assert reloaded2.get_last_tweet_id("NASA") == "201"
    assert reloaded2.is_media_delivered("200", "m1") is True
    assert reloaded2.is_media_delivered("201", "m3") is True
    assert reloaded2.get_media_status("201", "m3") == "link"
    assert reloaded2.is_media_seen("999", "mx") is False
    reloaded2.close()


def test_json_storage_prunes_oldest_entries(tmp_path: Path) -> None:
    path = tmp_path / "state.json"
    store = JsonStateStorage(path, max_sent_entries=100)
    for idx in range(130):
        store.mark_media("NASA", str(1000 + idx), "m1", status="sent")
    store.save()

    reloaded = JsonStateStorage(path, max_sent_entries=100)
    assert len(reloaded._data["sent_media"]) == 100
