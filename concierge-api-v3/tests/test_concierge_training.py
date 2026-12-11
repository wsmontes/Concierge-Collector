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
