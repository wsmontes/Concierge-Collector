"""
File: concierge_events.py
Purpose: tell the Concierge bot that something it uses changed (spec A10), so it syncs now instead of at its next
    check. Best effort, in the background: the bot also compares the catalog revision at the start of conversations,
    so a lost event only delays the sync.
Dependencies: httpx, app.core.config.
"""

import logging
import threading

import httpx

from app.core.config import settings

logger = logging.getLogger(__name__)


def _post(kind: str) -> None:
    try:
        httpx.post(
            settings.concierge_events_url,
            json={"kind": kind},
            headers={"X-Collector-Events-Token": settings.concierge_events_token},
            timeout=5.0,
        ).raise_for_status()
    except Exception as exc:  # noqa: BLE001 - the bot's own revision check covers a lost event
        logger.warning("concierge event %s not delivered: %s", kind, type(exc).__name__)


def notify_concierge(kind: str) -> bool:
    """kind: catalog (a curation, entity, highlight or collection changed) or people. Never raises."""
    if not (settings.concierge_events_url and settings.concierge_events_token):
        return False
    threading.Thread(target=_post, args=(kind,), daemon=True).start()
    return True
