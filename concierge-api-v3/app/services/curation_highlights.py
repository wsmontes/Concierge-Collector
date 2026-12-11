"""
File: curation_highlights.py
Purpose: the curator's highlights — the concepts of a curation the curator marked as what the place does best.
Dependencies: none (pure functions, shared by create, PATCH, bulk and distribution).

Shape: ``highlights = {category: [concept, ...]}``, kept apart from ``categories`` so the concept lists keep their
plain string shape for every older client and reader.

Rules:
- A highlight only counts when the same concept is in ``categories`` under the same category (compared without
  case or surrounding spaces; the stored spelling is the one in ``categories``).
- ``highlights`` absent means "not marked": a client that does not know the field (an older app in cache) never
  erases what was marked. Only highlights whose concept was removed from ``categories`` fall.
- ``{}`` sent on purpose clears them.
"""

from typing import Any, Mapping


def _key(value: str) -> str:
    return " ".join(value.split()).casefold()


def clean_highlights(highlights: Any, categories: Any) -> dict[str, list[str]]:
    """Only the highlights whose concept is in the curation, in the categories' spelling, without repeats."""
    if not isinstance(highlights, Mapping) or not isinstance(categories, Mapping):
        return {}
    result: dict[str, list[str]] = {}
    for category, marked in highlights.items():
        concepts = categories.get(category)
        if not isinstance(category, str) or not isinstance(marked, list) or not isinstance(concepts, list):
            continue
        spelling = {_key(c): c for c in concepts if isinstance(c, str) and c.strip()}
        kept: list[str] = []
        for concept in marked:
            if not isinstance(concept, str):
                continue
            stored = spelling.get(_key(concept))
            if stored is not None and stored not in kept:
                kept.append(stored)
        if kept:
            result[category] = kept
    return result


def resolve_highlights(
    *,
    sent: bool,
    incoming: Any,
    categories: Any,
    stored: Any,
) -> dict[str, list[str]] | None:
    """The highlights to store after a write, or None to leave the stored value untouched.

    sent: the client sent the ``highlights`` field (``{}`` included). categories: the curation's categories after
    the write. stored: the highlights before the write (None when never marked).
    """
    if sent:
        return clean_highlights(incoming, categories)
    if stored is None:
        return None
    cleaned = clean_highlights(stored, categories)
    return None if cleaned == stored else cleaned
