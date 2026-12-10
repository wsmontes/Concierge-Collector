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
        "people": [{"name": "ana", "collector_role": "curator", "phones": ["5511900000001"], "roles": ["training"]}]
    }
    assert response.headers["cache-control"] == "private, no-store"


def test_the_list_needs_the_service_key(client):
    assert client.get(URL).status_code == 401
    assert client.get(URL, headers={"X-API-Key": "wrong"}).status_code == 401
