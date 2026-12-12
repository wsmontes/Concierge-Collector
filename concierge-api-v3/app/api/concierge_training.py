"""
File: concierge_training.py
Purpose: the Collector keeps each chatbot's training (spec A11/K1/K2): which collection is the bot's main one, and an
    append-only log of every training event (change, publish, undo, discard, back to original) with the live
    snapshot after each publication. The bot keeps a working copy and can be rebuilt from here; the Collector shows,
    per curation, what the training changed on it (Y3).
Dependencies: fastapi, pymongo, app.core.database, app.core.security (admin role or the service API key).
"""

from datetime import datetime, timezone

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from pymongo.database import Database
from pymongo.errors import DuplicateKeyError

from app.core.database import get_database
from app.core.security import require_role

router = APIRouter(prefix="/concierge", tags=["concierge"])

EVENT_TYPES = ("change", "publish", "undo", "discard", "original")


@router.put("/bots/{bot}")
def set_bot(
    bot: str,
    body: dict = Body(...),
    auth: dict = Depends(require_role("concierge")),
    db: Database = Depends(get_database),
) -> dict:
    """K1: a chatbot and its main collection (the one that keeps its training); other collections only add houses."""
    main = str(body.get("main_collection") or "").strip()
    if not main:
        raise HTTPException(status_code=422, detail="main_collection is required")
    fields = {
        "main_collection": main,
        "collections": sorted({main, *[str(c) for c in body.get("collections") or []]}),
        "application_id": body.get("application_id"),
        "updated_at": datetime.now(timezone.utc),
    }
    db.concierge_bots.update_one({"_id": bot}, {"$set": fields}, upsert=True)
    return {"bot": bot, **fields}


@router.get("/bots/{bot}")
def get_bot(bot: str, auth: dict = Depends(require_role("concierge")), db: Database = Depends(get_database)) -> dict:
    doc = db.concierge_bots.find_one({"_id": bot})
    if not doc:
        raise HTTPException(status_code=404, detail="bot not registered")
    return {"bot": bot, **{k: v for k, v in doc.items() if k != "_id"}}


def _collection_of(db: Database, bot: str) -> str:
    doc = db.concierge_bots.find_one({"_id": bot}) or {}
    return str(doc.get("main_collection") or "")


@router.post("/training/{bot}/events")
def append_event(
    bot: str,
    body: dict = Body(...),
    auth: dict = Depends(require_role("concierge")),
    db: Database = Depends(get_database),
) -> dict:
    """K2: one training event, idempotent by its id. A publish carries the live snapshot (spec C)."""
    event_id = str(body.get("event_id") or "").strip()
    kind = body.get("type")
    if not event_id or kind not in EVENT_TYPES:
        raise HTTPException(status_code=422, detail=f"event_id and type in {EVENT_TYPES} are required")
    collection = _collection_of(db, bot)
    if not collection:
        raise HTTPException(status_code=409, detail="bot has no main collection (PUT /concierge/bots/{bot})")
    existing = db.concierge_training_events.find_one({"_id": event_id})
    if existing:
        return {"ok": True, "duplicate": True, "sequence": existing.get("sequence")}
    last = db.concierge_training_events.find_one({"bot": bot}, sort=[("sequence", -1)]) or {}
    doc = {
        "_id": event_id,
        "bot": bot,
        "collection": collection,
        "sequence": int(last.get("sequence") or 0) + 1,
        "type": kind,
        "payload": body.get("payload") or {},
        "at": datetime.now(timezone.utc),
    }
    try:
        db.concierge_training_events.insert_one(doc)
    except DuplicateKeyError:
        existing = db.concierge_training_events.find_one({"_id": event_id}) or {}
        return {"ok": True, "duplicate": True, "sequence": existing.get("sequence")}
    if kind in ("publish", "undo", "original") and isinstance(doc["payload"].get("snapshot"), dict):
        db.concierge_training_live.update_one(
            {"_id": bot},
            {
                "$set": {
                    "collection": collection,
                    "version": doc["payload"].get("version"),
                    "snapshot": doc["payload"]["snapshot"],
                    "sequence": doc["sequence"],
                    "at": doc["at"],
                }
            },
            upsert=True,
        )
    return {"ok": True, "sequence": doc["sequence"]}


@router.get("/training/{bot}/events")
def list_events(
    bot: str,
    after: int = Query(default=0, ge=0),
    limit: int = Query(default=500, ge=1, le=2000),
    auth: dict = Depends(require_role("concierge")),
    db: Database = Depends(get_database),
) -> dict:
    """The events after a sequence, in order: the bot rebuilds its copy from here."""
    rows = list(db.concierge_training_events.find({"bot": bot, "sequence": {"$gt": after}}))
    rows.sort(key=lambda r: r["sequence"])
    return {
        "bot": bot,
        "events": [{k: v for k, v in r.items() if k != "_id"} | {"event_id": r["_id"]} for r in rows[:limit]],
    }


def training_on_house(db: Database, bot: str, house_ids: set[str]) -> list[dict]:
    """Y3: what the live training changes on these houses (the bot's restaurant ids), read only."""
    live = db.concierge_training_live.find_one({"_id": bot}) or {}
    concepts = (live.get("snapshot") or {}).get("concepts") or []
    return [
        {**c, "version": live.get("version")} for c in concepts if isinstance(c, dict) and c.get("house") in house_ids
    ]


@router.get("/training/{bot}/live")
def get_live(bot: str, auth: dict = Depends(require_role("concierge")), db: Database = Depends(get_database)) -> dict:
    live = db.concierge_training_live.find_one({"_id": bot}) or {}
    return {
        "bot": bot,
        "version": live.get("version"),
        "snapshot": live.get("snapshot") or {},
        "collection": live.get("collection"),
    }


TO_FICHA_FIELDS = ("categories", "highlights", "sources")


@router.post("/training/{bot}/to-ficha")
def training_to_ficha(
    bot: str,
    body: dict = Body(...),
    auth: dict = Depends(require_role("concierge")),
    db: Database = Depends(get_database),
) -> dict:
    """Spec A5/Y4: a training change taken into the curation, through the normal update pipeline (CAS, audit),
    limited to concepts, highlights and the origin. The bot's key never edits a curation any other way. The fields
    as they were before are kept with the event, so the change can be reverted (plan treino-anwar F6.1)."""
    from app.api.curations import update_curation_document
    from app.services.curation_service import find_curation
    from app.models.schemas import CurationUpdate

    curation_id = str(body.get("curation_id") or "")
    changes = {k: v for k, v in (body.get("changes") or {}).items() if k in TO_FICHA_FIELDS}
    if not curation_id or not changes or not body.get("change_id"):
        raise HTTPException(status_code=422, detail="curation_id, change_id and changes are required")
    current = find_curation(db, curation_id) or {}
    before = {k: current.get(k) for k in changes}
    service = {"method": "api_key", "user": None, "role": "admin"}  # the pipeline's service identity
    stored = update_curation_document(
        db, curation_id, CurationUpdate(**changes), service, if_match=str(body.get("expected_version") or "") or None
    )
    db.concierge_training_events.update_one(
        {"_id": f"ficha-{body['change_id']}"},
        {
            "$set": {
                "bot": bot,
                "type": "to_ficha",
                "curation_id": curation_id,
                "change_id": body["change_id"],
                "before": before,
                "after": changes,
                "version_after": stored.get("version"),
                "at": datetime.now(timezone.utc),
            }
        },
        upsert=True,
    )
    return {"ok": True, "curation_id": curation_id, "version": stored.get("version")}


@router.post("/training/{bot}/to-ficha/{change_id}/revert")
def training_to_ficha_revert(
    bot: str,
    change_id: str,
    auth: dict = Depends(require_role("concierge")),
    db: Database = Depends(get_database),
) -> dict:
    """Plan F6.1: put back the fields a training change took into the curation, as they were before it. Refused when
    someone changed those fields since (the curation would lose their work): then it is a person's call."""
    from app.api.curations import update_curation_document
    from app.services.curation_service import find_curation
    from app.models.schemas import CurationUpdate

    event = db.concierge_training_events.find_one({"_id": f"ficha-{change_id}", "bot": bot})
    if not event or "before" not in event:
        raise HTTPException(status_code=404, detail="no reversible change for this id")
    if event.get("reverted_at"):
        raise HTTPException(status_code=409, detail="already reverted")
    current = find_curation(db, event["curation_id"])
    if not current:
        raise HTTPException(status_code=404, detail="Curation not found")
    moved = [k for k, v in (event.get("after") or {}).items() if current.get(k) != v]
    if moved:
        raise HTTPException(
            status_code=409, detail=f"the curation changed since in: {', '.join(sorted(moved))}; revert by hand"
        )
    restore = {k: (v if v is not None else {}) for k, v in (event.get("before") or {}).items()}
    service = {"method": "api_key", "user": None, "role": "admin"}
    stored = update_curation_document(
        db, event["curation_id"], CurationUpdate(**restore), service, if_match=str(current.get("version") or 1)
    )
    db.concierge_training_events.update_one(
        {"_id": f"ficha-{change_id}"},
        {"$set": {"reverted_at": datetime.now(timezone.utc), "version_reverted": stored.get("version")}},
    )
    return {"ok": True, "curation_id": event["curation_id"], "version": stored.get("version")}
