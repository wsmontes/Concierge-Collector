"""A chatbot's trainer creates a new house: the entity from Google Places and the curation linked to it, in the
curator's name; the Admin asks the Collector whether a key is the bot's and which Collections it may publish."""

import asyncio

import pytest
from fastapi import HTTPException

from app.api import concierge_houses
from app.api.concierge_training import set_bot
from tests.conftest import InMemoryDatabase

BOT = "lotier-concierge"
PLACE = {
    "id": "ChIJRafulCentro0001",
    "displayName": {"text": "Raful Cozinha Árabe"},
    "formattedAddress": "R. Comendador Abdo Schahin, 118 - Centro Histórico de São Paulo, São Paulo - SP",
    "location": {"latitude": -23.54, "longitude": -46.63},
    "rating": 4.5,
    "userRatingCount": 3200,
    "types": ["middle_eastern_restaurant", "restaurant"],
    "nationalPhoneNumber": "(11) 3229-3355",
    "websiteUri": "https://raful.com.br",
    "priceLevel": "PRICE_LEVEL_MODERATE",
}
BODY = {
    "place_id": "ChIJRafulCentro0001",
    "bot": BOT,
    "curator": {"email": "Curator@example.com", "name": "Curadora Teste"},
    "categories": {"cuisine": ["arabic", "lebanese"], "mood": ["lively"], "suitable_for": ["families"]},
    "highlights": {"cuisine": ["arabic"]},
    "narration": "Casa árabe tradicional no Centro, animada, ótima para família.",
    "change_id": "h-1",
}


@pytest.fixture
def db(monkeypatch):
    database = InMemoryDatabase()
    set_bot(BOT, body={"main_collection": "curados-sp"}, auth={}, db=database)

    async def place(place_id):
        return PLACE

    monkeypatch.setattr(concierge_houses, "fetch_place", place)
    return database


def _create(db, **over):
    return asyncio.run(concierge_houses.create_house(body={**BODY, **over}, auth={}, db=db))


def test_a_house_gets_its_entity_and_an_active_curation_in_the_curators_name(db):
    out = _create(db)
    assert out["status"] == "created" and out["entity_id"] == "entity_ChIJRafulCentro0001"
    entity = db.entities.find_one({"_id": out["entity_id"]})
    assert entity["status"] == "active" and entity["data"]["place_id"] == "ChIJRafulCentro0001"
    assert entity["data"]["location"]["coordinates"] == [-46.63, -23.54] and entity["data"]["price_level"] == 2
    curation = db.curations.find_one({"_id": out["curation_id"]})
    assert curation["entity_id"] == out["entity_id"] and curation["status"] == "active"
    assert curation["curator_id"] == "curator@example.com" and curation["curator"]["name"] == "Curadora Teste"
    assert curation["categories"]["cuisine"] == ["arabic", "lebanese"]
    assert curation["sources"]["concierge_training"][0]["bot"] == BOT
    # asking again does not make a second curation
    again = _create(db)
    assert again["status"] == "exists" and again["curation_id"] == out["curation_id"]


def test_what_a_house_needs(db):
    with pytest.raises(HTTPException) as no_bot:
        _create(db, bot="other-bot")
    assert no_bot.value.status_code == 404
    with pytest.raises(HTTPException):
        _create(db, categories={})
    with pytest.raises(HTTPException) as stray:
        _create(db, highlights={"mood": ["quiet"]})
    assert stray.value.status_code == 422 and "quiet" in stray.value.detail
    with pytest.raises(HTTPException):
        _create(db, categories={"Bad Category": ["x"]})
    with pytest.raises(HTTPException):
        _create(db, curator={"email": "nobody"})


def test_only_a_house_the_bot_created_can_be_retired_by_it(db):
    out = _create(db)
    with pytest.raises(HTTPException):
        concierge_houses.retire_house(out["curation_id"], body={"bot": "someone-else"}, auth={}, db=db)
    done = concierge_houses.retire_house(out["curation_id"], body={"bot": BOT}, auth={}, db=db)
    assert done["status"] == "archived" and db.curations.find_one({"_id": out["curation_id"]})["status"] == "archived"


def test_the_admin_learns_whether_a_key_is_the_bots_and_what_it_may_publish(db, monkeypatch):
    from app.api import cms_auth
    from app.core.config import settings

    monkeypatch.setattr(type(settings), "concierge_service_key_list", property(lambda self: ["bot-key"]))
    allowed = cms_auth.introspect_bot(cms_auth.BotIntrospectionRequest(api_key="bot-key", bot=BOT), None, db)
    assert allowed == {"authorized": True, "bot": BOT, "collections": ["curados-sp"]}
    wrong = cms_auth.introspect_bot(cms_auth.BotIntrospectionRequest(api_key="nope", bot=BOT), None, db)
    assert wrong["authorized"] is False and wrong["collections"] == []
    unknown = cms_auth.introspect_bot(cms_auth.BotIntrospectionRequest(api_key="bot-key", bot="ghost"), None, db)
    assert unknown["authorized"] is False


def test_the_bot_sees_its_collection_with_the_unavailable_members_and_why(db, monkeypatch):
    from app.core import cms_database

    cms = InMemoryDatabase()
    cms.collections.insert_one(
        {"_id": "col-1", "slug": "curados-sp", "title": "Curados SP", "currentPublishedVersion": 3}
    )
    for curation_id, added, removed in (("c-ok", 1, None), ("c-closed", 2, None), ("c-gone", 1, 3)):
        cms.collection_memberships.insert_one(
            {"collectionId": "col-1", "curationId": curation_id, "addedInVersion": added, "removedInVersion": removed}
        )
    monkeypatch.setattr(cms_database, "get_cms_read_database", lambda: cms_database.CmsReadOnlyDatabase(cms))
    db.entities.insert_one(
        {"_id": "e-ok", "entity_id": "e-ok", "name": "Casa Boa", "status": "active", "type": "restaurant"}
    )
    db.entities.insert_one(
        {"_id": "e-closed", "entity_id": "e-closed", "name": "Fechou", "status": "inactive", "type": "restaurant"}
    )
    db.curations.insert_one(
        {"_id": "c-ok", "curation_id": "c-ok", "entity_id": "e-ok", "status": "active", "restaurant_name": "Casa Boa"}
    )
    db.curations.insert_one(
        {
            "_id": "c-closed",
            "curation_id": "c-closed",
            "entity_id": "e-closed",
            "status": "active",
            "restaurant_name": "Fechou",
        }
    )
    made = _create(db)  # a house this bot created, not a member yet
    state = concierge_houses.bot_collection_state(BOT, auth={}, db=db)
    assert state["slug"] == "curados-sp" and state["published_version"] == 3
    assert state["members"] == 2 and state["available"] == 1  # c-gone left in version 3
    assert state["unavailable"] == [
        {
            "curation_id": "c-closed",
            "reason": "entity_not_public",
            "name": "Fechou",
            "curation_status": "active",
            "entity_id": "e-closed",
        }
    ]
    assert [h["curation_id"] for h in state["bot_houses_outside"]] == [made["curation_id"]]
