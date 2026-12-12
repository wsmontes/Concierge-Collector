"""
File: concierge_people.py
Purpose: who the people of the Lotier team are on WhatsApp, for the Concierge bot: their name, their numbers and
    what they may do there. The bot reads the whole (short) list and keeps it, so guests' numbers never come here
    and an unknown number is simply a guest.
Dependencies: fastapi, pymongo, app.core.database, app.core.cms_database, app.core.security (admin role or the
    service API key).

GET /concierge/state (A2) gives, in one call, the people and the catalog revision of the Collections the bot reads:
the revision changes when a Collection publishes a new version, or when a member curation or its entity changes
(concepts, highlights, the house brief...). The bot compares it with the revision it applied and syncs when it moved.

Data: users.concierge = {"phones": ["<digits, with country code>"], "roles": ["admin", "training"]}.
Only authorized users count: taking away a user's authorization takes away their access in the bot too.
"""

import hashlib
import json
import re

from datetime import datetime, timezone

from fastapi import APIRouter, Body, Depends, Query, Response
from pymongo.database import Database

from app.core.cms_database import CmsReadOnlyDatabase, get_cms_read_database
from app.core.database import get_database
from app.core.security import require_role, verify_auth

router = APIRouter(prefix="/concierge", tags=["concierge"])

ROLES = ("admin", "training")


def _person(user: dict) -> dict | None:
    """The user as the bot needs it, or None when nothing usable is registered."""
    access = user.get("concierge")
    if not isinstance(access, dict):
        return None
    phones = [re.sub(r"\D", "", str(phone)) for phone in access.get("phones") or []]
    # A short fragment could never be a whole number; it must not name anyone.
    phones = list(dict.fromkeys(phone for phone in phones if len(phone) >= 10))
    if not phones:
        return None
    return {
        "name": user.get("name") or "",
        # The bot creates curations in the curator's name (plan "casa nova pelo WhatsApp").
        "email": str(user.get("email") or "").strip().lower(),
        "collector_role": user.get("role") or "viewer",
        "phones": phones,
        "roles": [role for role in ROLES if role in (access.get("roles") or [])],
    }


def _people(db: Database) -> list[dict]:
    users = db.users.find(
        {"authorized": True, "concierge": {"$exists": True}},
        {"_id": 0, "name": 1, "email": 1, "role": 1, "concierge": 1},
    )
    return [person for person in map(_person, users) if person]


@router.get("/people")
def list_concierge_people(
    response: Response,
    db: Database = Depends(get_database),
    auth: dict = Depends(require_role("concierge")),
) -> dict:
    """People the Concierge bot knows by their WhatsApp number (personal data: admin or service key only)."""
    response.headers["Cache-Control"] = "private, no-store"
    return {"people": _people(db)}


def _stamp(document: dict | None) -> str:
    if not document:
        return "-"
    updated = document.get("updatedAt") or document.get("updated_at")
    return f"{document.get('version')}|{updated.isoformat() if hasattr(updated, 'isoformat') else updated}"


def catalog_revision(cms_db, db: Database, slugs: list[str]) -> str:
    """A short hash of what the bot's catalog is made of: each Collection's published version and members, and
    each member curation and entity's version and last change. Same inputs, same revision."""
    parts: list = []
    for slug in sorted(set(slugs)):
        collection = cms_db.collection("collections").find_one({"slug": slug}) or {}
        version = collection.get("currentPublishedVersion")
        if collection.get("lifecycle") != "published" or not isinstance(version, int):
            parts.append([slug, None])
            continue
        collection_id = str(collection.get("_id"))
        members = sorted(
            row["curationId"]
            for row in cms_db.collection("collection_memberships").find(
                {
                    "$and": [
                        {"collectionId": collection_id},
                        {"addedInVersion": {"$lte": version}},
                        {"$or": [{"removedInVersion": None}, {"removedInVersion": {"$gt": version}}]},
                    ]
                },
                {"_id": 0, "curationId": 1},
            )
            if isinstance(row.get("curationId"), str)
        )
        curations = {
            c["curation_id"]: c
            for c in db.curations.find(
                {"curation_id": {"$in": members}},
                {"_id": 0, "curation_id": 1, "entity_id": 1, "version": 1, "updatedAt": 1, "status": 1},
            )
        }
        entity_ids = sorted({c.get("entity_id") for c in curations.values() if isinstance(c.get("entity_id"), str)})
        entities = {
            e["entity_id"]: e
            for e in db.entities.find(
                {"entity_id": {"$in": entity_ids}},
                {"_id": 0, "entity_id": 1, "version": 1, "updatedAt": 1, "status": 1},
            )
        }
        parts.append(
            [
                slug,
                version,
                [
                    [
                        cid,
                        (curations.get(cid) or {}).get("status"),
                        _stamp(curations.get(cid)),
                        _stamp(entities.get((curations.get(cid) or {}).get("entity_id"))),
                    ]
                    for cid in members
                ],
            ]
        )
    return hashlib.sha256(json.dumps(parts, sort_keys=True, default=str).encode()).hexdigest()[:16]


@router.get("/state")
def concierge_state(
    response: Response,
    collections: str = Query(default="curados-sp", description="Comma-separated Collection slugs the bot reads"),
    auth: dict = Depends(require_role("concierge")),  # first: an unauthenticated call never reaches the databases
    db: Database = Depends(get_database),
    cms_db: CmsReadOnlyDatabase = Depends(get_cms_read_database),
) -> dict:
    """What the bot checks at the start of a conversation: who the team is, and whether its catalog is current."""
    response.headers["Cache-Control"] = "private, no-store"
    slugs = [s.strip() for s in collections.split(",") if s.strip()][:10]
    return {"people": _people(db), "catalog_revision": catalog_revision(cms_db, db, slugs)}


# ── Per-curation flags per chatbot (spec A11): the bot reports after each sync ────────────────────────────────────


@router.post("/catalog-status")
def report_catalog_status(
    body: dict = Body(...),
    auth: dict = Depends(require_role("concierge")),
    db: Database = Depends(get_database),
) -> dict:
    """The bot says which curations are active there and which are blocked (with why), and the revision applied."""
    bot = str(body.get("bot") or "").strip()
    if not bot:
        return {"ok": False, "error": "bot is required"}
    doc = {
        "_id": bot,
        "collections": [str(c) for c in body.get("collections") or []],
        "revision": body.get("revision"),
        "active": sorted({str(c) for c in body.get("active") or []}),
        "blocked": [
            {"curation_id": str(b.get("curation_id")), "reason": str(b.get("reason") or "")}
            for b in body.get("blocked") or []
            if isinstance(b, dict) and b.get("curation_id")
        ],
        "houses": {str(k): str(v) for k, v in (body.get("houses") or {}).items()},
        "applied_at": datetime.now(timezone.utc),
    }
    fields = {k: v for k, v in doc.items() if k != "_id"}
    db.concierge_catalog_status.update_one({"_id": bot}, {"$set": fields}, upsert=True)
    return {"ok": True, "active": len(doc["active"]), "blocked": len(doc["blocked"])}


def curation_flags(db: Database, curation_id: str) -> list[dict]:
    """For each chatbot: active, pending (changed after the bot's last sync), blocked (why) or out."""
    curation = db.curations.find_one({"curation_id": curation_id}, {"_id": 0, "updatedAt": 1}) or {}
    updated = curation.get("updatedAt")
    out = []
    for status in db.concierge_catalog_status.find({}):
        blocked = next((b for b in status.get("blocked") or [] if b["curation_id"] == curation_id), None)
        applied = status.get("applied_at")
        if applied is not None and applied.tzinfo is None:
            applied = applied.replace(tzinfo=timezone.utc)
        if updated is not None and getattr(updated, "tzinfo", None) is None:
            updated = updated.replace(tzinfo=timezone.utc)
        if blocked:
            flag = {"flag": "blocked", "reason": blocked["reason"]}
        elif curation_id in (status.get("active") or []):
            flag = {"flag": "active"}
        else:
            flag = {"flag": "out"}
        if updated is not None and applied is not None and updated > applied and flag["flag"] != "out":
            flag["pending"] = True
        house = (status.get("houses") or {}).get(curation_id)
        if house:
            from app.api.concierge_training import training_on_house

            trained = training_on_house(db, status["_id"], {house})
            if trained:
                flag["training"] = trained
        out.append({"bot": status["_id"], **flag, "bot_synced_at": applied})
    return out


@router.get("/curation-flags/{curation_id}")
def get_curation_flags(
    curation_id: str,
    auth: dict = Depends(verify_auth),  # any signed-in person of the team sees where a curation is
    db: Database = Depends(get_database),
) -> dict:
    return {"curation_id": curation_id, "bots": curation_flags(db, curation_id)}
