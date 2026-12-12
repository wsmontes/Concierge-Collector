"""
File: concierge_houses.py
Purpose: a chatbot's trainer creates a new house for a curator: the entity from Google Places and the curation linked
    to it, in the curator's name, with the concepts the curator narrated. Publishing it in the bot's Collection is the
    Admin's job (service route); this module only writes entities and curations, through the usual services.
Dependencies: fastapi, httpx (Google Places API), app.services.entity_service, app.services.curation_service.
"""

import re
import secrets
from datetime import datetime, timezone

import httpx
from fastapi import APIRouter, Body, Depends, HTTPException
from pymongo.database import Database

from app.core.config import settings
from app.core.database import get_database
from app.core.security import require_role

router = APIRouter(prefix="/concierge", tags=["concierge"])

PLACE_ID = re.compile(r"^[A-Za-z0-9_\-]{10,200}$")
CATEGORY = re.compile(r"^[a-z][a-z0-9_]{1,40}$")
FIELDS = (
    "id,displayName,formattedAddress,location,rating,userRatingCount,types,primaryType,nationalPhoneNumber,"
    "internationalPhoneNumber,websiteUri,priceLevel,googleMapsUri,businessStatus"
)
PRICE = {
    "PRICE_LEVEL_FREE": 0,
    "PRICE_LEVEL_INEXPENSIVE": 1,
    "PRICE_LEVEL_MODERATE": 2,
    "PRICE_LEVEL_EXPENSIVE": 3,
    "PRICE_LEVEL_VERY_EXPENSIVE": 4,
}


async def fetch_place(place_id: str) -> dict:
    """The place from Google Places (New), with the fields an entity keeps."""
    if not (settings.google_places_api_key or "").strip():
        raise HTTPException(status_code=500, detail="Google Places API key not configured on server")
    async with httpx.AsyncClient(timeout=20.0) as client:
        response = await client.get(
            f"https://places.googleapis.com/v1/places/{place_id}",
            headers={"X-Goog-Api-Key": settings.google_places_api_key, "X-Goog-FieldMask": FIELDS},
        )
    if response.status_code == 404:
        raise HTTPException(status_code=404, detail="place not found on Google")
    if response.status_code != 200:
        raise HTTPException(status_code=502, detail=f"Google Places error {response.status_code}")
    return response.json()


def entity_data(place: dict, place_id: str) -> dict:
    """The entity's data in the shape the Collector already keeps for places (source google_places)."""
    location = place.get("location") or {}
    address = place.get("formattedAddress") or ""
    return {
        "place_id": place_id,
        "google_place_id": place_id,
        "name": (place.get("displayName") or {}).get("text") or "",
        "formatted_address": address,
        "location": {
            "type": "Point",
            "coordinates": [location.get("longitude"), location.get("latitude")],
            "city": "São Paulo",
        },
        "rating": place.get("rating"),
        "user_ratings_total": place.get("userRatingCount"),
        "types": place.get("types") or [],
        "source": "google_places",
        "address": {"street": address, "city": "São Paulo", "state": "", "country": "", "postal_code": ""},
        "contact": {
            "phone": place.get("nationalPhoneNumber") or place.get("internationalPhoneNumber") or "",
            "website": place.get("websiteUri") or "",
        },
        "price_level": PRICE.get(place.get("priceLevel") or ""),
        "google_maps_uri": place.get("googleMapsUri") or "",
        "business_status": place.get("businessStatus") or "",
    }


def _concepts(raw, name: str) -> dict:
    """{category: [values]} with slug categories and non-empty, short, unique values."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise HTTPException(status_code=422, detail=f"{name} must be an object of category -> list of values")
    out = {}
    for category, values in raw.items():
        if not CATEGORY.match(str(category)):
            raise HTTPException(status_code=422, detail=f"invalid category {category!r} in {name}")
        if not isinstance(values, list):
            raise HTTPException(status_code=422, detail=f"{name}.{category} must be a list")
        clean = list(dict.fromkeys(" ".join(str(v).split()).strip() for v in values if str(v).strip()))
        if any(len(v) > 80 for v in clean):
            raise HTTPException(status_code=422, detail=f"a value in {name}.{category} is too long")
        if clean:
            out[str(category)] = clean
    return out


@router.post("/houses")
async def create_house(
    body: dict = Body(...),
    auth: dict = Depends(require_role("concierge")),
    db: Database = Depends(get_database),
) -> dict:
    """A new house for a curator (plan "casa nova pelo WhatsApp"): the entity from the Google place (created or
    refreshed) and an active curation linked to it, in the curator's name. Idempotent per (entity, curator): asking
    again returns the curation already there instead of a second one."""
    from app.models.schemas import CurationCreate, EntityCreate
    from app.services.curation_service import create_curation_doc
    from app.services.entity_service import upsert_entity

    place_id = str(body.get("place_id") or "").strip()
    bot = str(body.get("bot") or "").strip()
    curator = body.get("curator") or {}
    email = str(curator.get("email") or "").strip().lower()
    if not PLACE_ID.match(place_id) or not bot or "@" not in email:
        raise HTTPException(status_code=422, detail="place_id, bot and curator.email are required")
    if not db.concierge_bots.find_one({"_id": bot}):
        raise HTTPException(status_code=404, detail="bot not registered")
    categories = _concepts(body.get("categories"), "categories")
    if not categories:
        raise HTTPException(status_code=422, detail="a curation needs its concepts (categories)")
    highlights = _concepts(body.get("highlights"), "highlights")
    for category, values in highlights.items():
        missing = [v for v in values if v not in categories.get(category, [])]
        if missing:
            raise HTTPException(
                status_code=422, detail=f"highlights not among the concepts: {category}: {', '.join(missing)}"
            )

    place = await fetch_place(place_id)
    data = entity_data(place, place_id)
    entity_id = f"entity_{place_id}"
    upsert_entity(
        db,
        EntityCreate(
            entity_id=entity_id,
            name=data["name"] or str(body.get("name") or "")[:500] or place_id,
            type="restaurant",
            status="active",
            externalId=place_id,
            data=data,
            createdBy=email,
        ),
    )
    existing = db.curations.find_one(
        {"entity_id": entity_id, "curator_id": email, "status": {"$nin": ["deleted", "archived"]}}
    )
    if existing:
        return {
            "status": "exists",
            "entity_id": entity_id,
            "curation_id": existing.get("curation_id") or str(existing["_id"]),
            "name": data["name"],
            "address": data["formatted_address"],
        }
    curation_id = f"curation-{secrets.token_hex(6)}"
    now = datetime.now(timezone.utc).isoformat()
    created = create_curation_doc(
        db,
        CurationCreate(
            curation_id=curation_id,
            entity_id=entity_id,
            curator_id=email,
            curator={"id": email, "name": str(curator.get("name") or email), "email": email},
            restaurant_name=data["name"],
            status="active",
            notes={"public": str(body.get("public_note") or "")[:2000] or None, "private": None},
            categories=categories,
            highlights=highlights or None,
            transcript=str(body.get("narration") or "")[:20000] or None,
            sources={"concierge_training": [{"bot": bot, "change_id": body.get("change_id"), "at": now}]},
        ),
        # The bot acts with the service identity of the pipeline, for the curator named in the body.
        {"method": "api_key", "user": None, "role": "admin"},
    )
    return {
        "status": "created",
        "entity_id": entity_id,
        "curation_id": getattr(created, "curation_id", None) or curation_id,
        "name": data["name"],
        "address": data["formatted_address"],
    }


@router.post("/houses/{curation_id}/retire")
def retire_house(
    curation_id: str,
    body: dict = Body(default={}),
    auth: dict = Depends(require_role("concierge")),
    db: Database = Depends(get_database),
) -> dict:
    """Undo of a house created by a bot: the curation it created is archived (only one the bot created)."""
    doc = db.curations.find_one({"_id": curation_id}) or db.curations.find_one({"curation_id": curation_id})
    if not doc:
        raise HTTPException(status_code=404, detail="Curation not found")
    bot = str(body.get("bot") or "")
    made_by_bot = any(s.get("bot") == bot for s in (doc.get("sources") or {}).get("concierge_training") or [])
    if not bot or not made_by_bot:
        raise HTTPException(status_code=403, detail="only a curation this bot created can be retired here")
    db.curations.update_one(
        {"_id": doc["_id"]},
        {"$set": {"status": "archived", "updatedAt": datetime.now(timezone.utc)}, "$inc": {"version": 1}},
    )
    return {"ok": True, "curation_id": curation_id, "status": "archived"}


@router.get("/bots/{bot}/collection")
def bot_collection_state(
    bot: str,
    auth: dict = Depends(require_role("concierge")),
    db: Database = Depends(get_database),
) -> dict:
    """What the bot's Collection holds now (plan "coleção pelo WhatsApp"): the published version, its members with
    their names, which are unavailable and why (the reason the Admin blocks a publish until someone confirms), and the
    houses this bot created that are not members. Read-only over the CMS projection."""
    from app.api.distribution import _membership_query
    from app.core.cms_database import get_cms_read_database
    from app.services.distribution_service import hydrate_public_batch

    doc = db.concierge_bots.find_one({"_id": bot})
    if not doc or not doc.get("main_collection"):
        raise HTTPException(status_code=404, detail="bot not registered")
    slug = doc["main_collection"]
    cms = get_cms_read_database()
    collection = cms.collection("collections").find_one({"slug": slug})
    if not collection:
        raise HTTPException(status_code=404, detail="Collection not found")
    collection_id = str(collection.get("_id"))
    version = int(collection.get("currentPublishedVersion") or 0)
    ids = (
        [
            row["curationId"]
            for row in cms.collection("collection_memberships").find(
                _membership_query(collection_id, version, None), {"_id": 0, "curationId": 1}
            )
            if isinstance(row.get("curationId"), str)
        ]
        if version
        else []
    )
    available, unavailable = [], []
    for start in range(0, len(ids), 500):
        batch = hydrate_public_batch(db, ids[start : start + 500])
        available += batch.items
        unavailable += batch.unavailable
    names = {
        str(c.get("curation_id") or c["_id"]): c
        for c in db.curations.find(
            {
                "$or": [
                    {"curation_id": {"$in": [u.curation_id for u in unavailable]}},
                    {"_id": {"$in": [u.curation_id for u in unavailable]}},
                ]
            },
            {"curation_id": 1, "restaurant_name": 1, "status": 1, "entity_id": 1, "curator_id": 1},
        )
    }
    members = set(ids)
    mine = [
        {
            "curation_id": str(c.get("curation_id") or c["_id"]),
            "name": c.get("restaurant_name"),
            "status": c.get("status"),
        }
        for c in db.curations.find(
            {"sources.concierge_training": {"$exists": True}, "status": {"$nin": ["deleted", "archived"]}},
            {"curation_id": 1, "restaurant_name": 1, "status": 1, "sources": 1},
        )
        if str(c.get("curation_id") or c["_id"]) not in members
        and any(s.get("bot") == bot for s in (c.get("sources") or {}).get("concierge_training") or [])
    ]
    return {
        "bot": bot,
        "slug": slug,
        "title": collection.get("title"),
        "published_version": version or None,
        "draft_state": collection.get("draftState"),
        "members": len(ids),
        "available": len(available),
        "unavailable": [
            {
                "curation_id": u.curation_id,
                "reason": u.reason,
                "name": (names.get(u.curation_id) or {}).get("restaurant_name"),
                "curation_status": (names.get(u.curation_id) or {}).get("status"),
                "entity_id": (names.get(u.curation_id) or {}).get("entity_id"),
            }
            for u in unavailable
        ],
        "bot_houses_outside": mine,
    }
