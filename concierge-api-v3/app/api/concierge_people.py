"""
File: concierge_people.py
Purpose: who the people of the Lotier team are on WhatsApp, for the Concierge bot: their name, their numbers and
    what they may do there. The bot reads the whole (short) list and keeps it, so guests' numbers never come here
    and an unknown number is simply a guest.
Dependencies: fastapi, pymongo, app.core.database, app.core.security (admin role or the service API key).

Data: users.concierge = {"phones": ["<digits, with country code>"], "roles": ["admin", "training"]}.
Only authorized users count: taking away a user's authorization takes away their access in the bot too.
"""

import re

from fastapi import APIRouter, Depends, Response
from pymongo.database import Database

from app.core.database import get_database
from app.core.security import require_role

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
        "collector_role": user.get("role") or "viewer",
        "phones": phones,
        "roles": [role for role in ROLES if role in (access.get("roles") or [])],
    }


@router.get("/people")
def list_concierge_people(
    response: Response,
    db: Database = Depends(get_database),
    auth: dict = Depends(require_role("admin")),
) -> dict:
    """People the Concierge bot knows by their WhatsApp number (personal data: admin or service key only)."""
    response.headers["Cache-Control"] = "private, no-store"
    users = db.users.find(
        {"authorized": True, "concierge": {"$exists": True}},
        {"_id": 0, "name": 1, "role": 1, "concierge": 1},
    )
    return {"people": [person for person in map(_person, users) if person]}
