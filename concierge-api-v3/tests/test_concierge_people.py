"""GET /api/v3/concierge/people: who the team is on WhatsApp, for the Concierge bot."""

import pytest

from app.core.config import settings

KEY = "test-people-key"
URL = "/api/v3/concierge/people"


@pytest.fixture
def api_key(monkeypatch):
    monkeypatch.setattr(settings, "admin_api_keys", KEY)
    return {"X-API-Key": KEY}


@pytest.fixture
def people(in_memory_db):
    ids = []

    def add(name, **fields):
        doc = {"email": f"{name}@people.test", "google_id": f"people-{name}", "name": name, **fields}
        ids.append(in_memory_db.users.insert_one(doc).inserted_id)

    yield add
    in_memory_db.users.delete_many({"_id": {"$in": ids}})


def test_only_authorized_people_with_a_number_are_listed(client, people, api_key):
    access = {"phones": ["+55 (11) 90000-0001"], "roles": ["training", "owner"]}
    people("ana", authorized=True, role="curator", concierge=access)
    people("bia", authorized=False, role="admin", concierge=access)
    people("caio", authorized=True, role="admin")
    people("davi", authorized=True, concierge={"phones": ["0001"], "roles": ["admin"]})
    response = client.get(URL, headers=api_key)
    assert response.status_code == 200
    assert response.json() == {
        "people": [
            {
                "name": "ana",
                "email": "ana@people.test",
                "collector_role": "curator",
                "phones": ["5511900000001"],
                "roles": ["training"],
            }
        ]
    }
    assert response.headers["cache-control"] == "private, no-store"


def test_the_list_needs_the_service_key(client):
    assert client.get(URL).status_code == 401
    assert client.get(URL, headers={"X-API-Key": "wrong"}).status_code == 401


# ── GET /concierge/state: people + catalog revision (A2) ───────────────────────────────────────────────────────────
from datetime import datetime, timezone  # noqa: E402

from app.api.concierge_people import catalog_revision  # noqa: E402
from tests.conftest import InMemoryDatabase  # noqa: E402


class _Cms:
    def __init__(self):
        self.db = InMemoryDatabase()

    def collection(self, name):
        return self.db[name]


def _catalog():
    cms, db = _Cms(), InMemoryDatabase()
    cms.db.collections.insert_one(
        {"_id": "col1", "slug": "curados-sp", "lifecycle": "published", "currentPublishedVersion": 2}
    )
    for cid, added, removed in (("c1", 1, None), ("c2", 2, None), ("c-old", 1, 2)):
        cms.db.collection_memberships.insert_one(
            {"collectionId": "col1", "curationId": cid, "addedInVersion": added, "removedInVersion": removed}
        )
    stamp = datetime(2026, 12, 1, tzinfo=timezone.utc)
    for cid, eid in (("c1", "e1"), ("c2", "e2"), ("c-old", "e3")):
        db.curations.insert_one(
            {"curation_id": cid, "entity_id": eid, "version": 1, "updatedAt": stamp, "status": "active"}
        )
        db.entities.insert_one({"entity_id": eid, "version": 1, "updatedAt": stamp, "status": "active"})
    return cms, db


def test_the_revision_is_stable_while_nothing_changes():
    cms, db = _catalog()
    assert catalog_revision(cms, db, ["curados-sp"]) == catalog_revision(cms, db, ["curados-sp"])


def test_the_revision_moves_with_a_curation_an_entity_or_a_new_publication():
    cms, db = _catalog()
    seen = {catalog_revision(cms, db, ["curados-sp"])}
    db.curations.update_one({"curation_id": "c1"}, {"$set": {"version": 2}})  # e.g. highlights marked
    seen.add(catalog_revision(cms, db, ["curados-sp"]))
    db.entities.update_one({"entity_id": "e2"}, {"$set": {"updatedAt": datetime(2026, 12, 2, tzinfo=timezone.utc)}})
    seen.add(catalog_revision(cms, db, ["curados-sp"]))
    cms.db.collections.update_one({"slug": "curados-sp"}, {"$set": {"currentPublishedVersion": 3}})
    seen.add(catalog_revision(cms, db, ["curados-sp"]))
    assert len(seen) == 4


def test_a_curation_outside_the_published_version_does_not_count():
    cms, db = _catalog()
    before = catalog_revision(cms, db, ["curados-sp"])
    db.curations.update_one({"curation_id": "c-old"}, {"$set": {"version": 9}})
    assert catalog_revision(cms, db, ["curados-sp"]) == before


def test_the_state_needs_the_service_key(client):
    assert client.get("/api/v3/concierge/state").status_code == 401


# ── Per-curation flags per chatbot (A11) and change events (A10) ─────────────────────────────────────────────────


def test_the_bot_reports_and_each_curation_gets_its_flag():
    from app.api.concierge_people import curation_flags, report_catalog_status

    db = InMemoryDatabase()
    db.curations.insert_one({"curation_id": "c-active", "updatedAt": datetime(2026, 12, 1, tzinfo=timezone.utc)})
    db.curations.insert_one({"curation_id": "c-changed", "updatedAt": datetime(2030, 1, 1, tzinfo=timezone.utc)})
    body = {
        "bot": "lotier-concierge",
        "collections": ["curados-sp"],
        "revision": "r1",
        "active": ["c-active", "c-changed"],
        "blocked": [{"curation_id": "c-robot", "reason": "synthetic_curator"}],
    }
    assert report_catalog_status(body=body, auth={}, db=db)["ok"]
    assert curation_flags(db, "c-active")[0]["flag"] == "active" and "pending" not in curation_flags(db, "c-active")[0]
    assert curation_flags(db, "c-changed")[0]["pending"] is True
    assert curation_flags(db, "c-robot")[0] == {
        **curation_flags(db, "c-robot")[0],
        "flag": "blocked",
        "reason": "synthetic_curator",
    }
    assert curation_flags(db, "c-other")[0]["flag"] == "out"


def test_events_are_sent_only_when_configured(monkeypatch):
    from app.services import concierge_events

    sent = []
    monkeypatch.setattr(concierge_events, "_post", lambda kind: sent.append(kind))
    monkeypatch.setattr(concierge_events.settings, "concierge_events_url", "")
    assert concierge_events.notify_concierge("catalog") is False
    monkeypatch.setattr(
        concierge_events.settings, "concierge_events_url", "https://bot.test/internal/tasks/collector-events"
    )
    monkeypatch.setattr(concierge_events.settings, "concierge_events_token", "t")

    class _Now:
        def __init__(self, target, args, daemon):
            self.target, self.args = target, args

        def start(self):
            self.target(*self.args)

    monkeypatch.setattr(concierge_events.threading, "Thread", _Now)
    assert concierge_events.notify_concierge("catalog") is True and sent == ["catalog"]


def test_the_people_list_reads_the_email_of_each_account():
    """The bot creates curations in the curator's name: the read must fetch the email (a projection that left it out
    sent every person with an empty email)."""
    from app.api.concierge_people import _people

    seen = {}

    class Users:
        def find(self, query, projection):
            seen["projection"] = projection
            return [
                {
                    "name": "Ana",
                    "email": "Ana@Example.com",
                    "role": "curator",
                    "concierge": {"phones": ["5511900000001"], "roles": ["training"]},
                }
            ]

    class Db:
        users = Users()

    (person,) = _people(Db())
    assert seen["projection"].get("email") == 1 and person["email"] == "ana@example.com"
