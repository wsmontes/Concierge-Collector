"""K1/K2/Y3: the Collector keeps each chatbot's training as an append-only log, tied to its main collection."""

import pytest
from fastapi import HTTPException

from app.api.concierge_people import curation_flags, report_catalog_status
from app.api.concierge_training import append_event, get_bot, get_live, list_events, set_bot
from tests.conftest import InMemoryDatabase

BOT = "lotier-concierge"


def _db():
    db = InMemoryDatabase()
    set_bot(BOT, body={"main_collection": "curados-sp"}, auth={}, db=db)
    return db


def test_a_bot_needs_its_main_collection_before_training_is_kept():
    db = InMemoryDatabase()
    with pytest.raises(HTTPException):
        append_event(BOT, body={"event_id": "e1", "type": "change"}, auth={}, db=db)
    set_bot(BOT, body={"main_collection": "curados-sp", "collections": ["extra"]}, auth={}, db=db)
    assert get_bot(BOT, auth={}, db=db)["collections"] == ["curados-sp", "extra"]


def test_events_are_ordered_idempotent_and_a_publication_updates_the_live_copy():
    db = _db()
    change = {"change_id": "t-1", "kind": "concept", "target": "r_kino|mood -> quiet", "operation": "add"}
    assert (
        append_event(BOT, body={"event_id": "t-1", "type": "change", "payload": change}, auth={}, db=db)["sequence"]
        == 1
    )
    assert append_event(BOT, body={"event_id": "t-1", "type": "change", "payload": change}, auth={}, db=db)["duplicate"]
    snapshot = {"concepts": [{"house": "r_kino", "concept": "mood -> quiet", "op": "add", "change_id": "t-1"}]}
    append_event(
        BOT,
        body={"event_id": "p-1", "type": "publish", "payload": {"version": "v1", "snapshot": snapshot}},
        auth={},
        db=db,
    )
    events = list_events(BOT, after=0, limit=10, auth={}, db=db)["events"]
    assert [e["sequence"] for e in events] == [1, 2] and events[0]["collection"] == "curados-sp"
    assert list_events(BOT, after=1, limit=10, auth={}, db=db)["events"][0]["type"] == "publish"
    assert get_live(BOT, auth={}, db=db)["version"] == "v1"


def test_a_curation_shows_what_the_training_changed_on_it():
    db = _db()
    snapshot = {"concepts": [{"house": "r_kino", "concept": "mood -> quiet", "op": "add", "change_id": "t-1"}]}
    append_event(
        BOT,
        body={"event_id": "p-1", "type": "publish", "payload": {"version": "v1", "snapshot": snapshot}},
        auth={},
        db=db,
    )
    report_catalog_status(body={"bot": BOT, "active": ["c-kino"], "houses": {"c-kino": "r_kino"}}, auth={}, db=db)
    flag = curation_flags(db, "c-kino")[0]
    assert (
        flag["flag"] == "active"
        and flag["training"][0]["change_id"] == "t-1"
        and flag["training"][0]["version"] == "v1"
    )


# ── A6: the bot's own key ─────────────────────────────────────────────────────────────────────────────────────────


def test_the_concierge_key_reads_and_writes_only_its_routes(client, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "concierge_service_keys", "bot-key")
    headers = {"X-API-Key": "bot-key"}
    assert client.get("/api/v3/concierge/bots/none", headers=headers).status_code == 404  # reached the route
    assert client.patch("/api/v3/curations/c1", json={"status": "active"}, headers=headers).status_code == 403
    assert client.post("/api/v3/curations", json={}, headers=headers).status_code == 403
    assert client.get("/api/v3/concierge/bots/none", headers={"X-API-Key": "wrong"}).status_code == 401


def test_to_ficha_changes_only_concepts_highlights_and_origin():
    from app.api.concierge_training import training_to_ficha

    db = _db()
    db.curations.insert_one(
        {
            "_id": "c1",
            "curation_id": "c1",
            "curator_id": "u",
            "curator": {"id": "u", "name": "U"},
            "categories": {"Mood": ["Lively"]},
            "status": "active",
            "version": 1,
        }
    )
    out = training_to_ficha(
        BOT,
        body={
            "curation_id": "c1",
            "change_id": "t-9",
            "expected_version": 1,
            "changes": {
                "categories": {"Mood": ["Lively", "quiet"]},
                "highlights": {"Mood": ["quiet"]},
                "status": "deleted",
                "sources": {"concierge_training": [{"change_id": "t-9"}]},
            },
        },
        auth={},
        db=db,
    )
    stored = db.curations.find_one({"_id": "c1"})
    assert (
        out["ok"]
        and stored["categories"]["Mood"] == ["Lively", "quiet"]
        and stored["highlights"] == {"Mood": ["quiet"]}
    )
    assert stored["status"] == "active"  # fields outside the allowed three never pass
    assert stored["sources"]["concierge_training"][0]["change_id"] == "t-9"


def _ficha(db):
    from app.api.concierge_training import training_to_ficha

    db.curations.insert_one(
        {
            "_id": "c1",
            "curation_id": "c1",
            "curator_id": "u",
            "curator": {"id": "u", "name": "U"},
            "categories": {"Mood": ["Lively"]},
            "status": "active",
            "version": 1,
        }
    )
    return training_to_ficha(
        BOT,
        body={
            "curation_id": "c1",
            "change_id": "t-9",
            "expected_version": 1,
            "changes": {"categories": {"Mood": ["Lively", "quiet"]}, "highlights": {"Mood": ["quiet"]}},
        },
        auth={},
        db=db,
    )


def test_a_change_taken_to_the_ficha_keeps_the_before_and_can_be_reverted_once():
    from app.api.concierge_training import training_to_ficha_revert

    db = _db()
    _ficha(db)
    event = db.concierge_training_events.find_one({"_id": "ficha-t-9"})
    assert event["before"] == {"categories": {"Mood": ["Lively"]}, "highlights": None}
    out = training_to_ficha_revert(BOT, "t-9", auth={}, db=db)
    stored = db.curations.find_one({"_id": "c1"})
    assert out["ok"] and stored["categories"] == {"Mood": ["Lively"]} and not stored.get("highlights")
    with pytest.raises(HTTPException) as again:
        training_to_ficha_revert(BOT, "t-9", auth={}, db=db)
    assert again.value.status_code == 409


def test_a_ficha_edited_since_is_not_reverted_over_someones_work():
    from app.api.concierge_training import training_to_ficha_revert

    db = _db()
    _ficha(db)
    db.curations.update_one({"_id": "c1"}, {"$set": {"highlights": {"Mood": ["Lively"]}}})
    with pytest.raises(HTTPException) as refused:
        training_to_ficha_revert(BOT, "t-9", auth={}, db=db)
    assert refused.value.status_code == 409 and "highlights" in refused.value.detail
    with pytest.raises(HTTPException) as unknown:
        training_to_ficha_revert(BOT, "t-nope", auth={}, db=db)
    assert unknown.value.status_code == 404
