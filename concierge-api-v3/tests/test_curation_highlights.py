"""Highlights of a curation: the concepts the curator marked as what the place does best.

Pure tests (no MongoDB): the rules shared by create, PATCH, bulk and the public distribution.
"""

from app.models.distribution_api import PublicCurationItemV1
from app.models.schemas import CurationCreate, CurationUpdate
from app.services.curation_highlights import clean_highlights, resolve_highlights
from app.services.curation_service import _store_highlights_on_create

CATEGORIES = {"Mood": ["Cozy", "Lively"], "Cuisine": ["Japanese"], "Drinks": ["Sake list"]}


def test_only_concepts_of_the_curation_count_in_its_spelling():
    marked = {"Mood": [" cozy ", "Romantic", "Cozy"], "Cuisine": ["japanese"], "Unknown": ["X"], "Drinks": []}
    assert clean_highlights(marked, CATEGORIES) == {"Mood": ["Cozy"], "Cuisine": ["Japanese"]}


def test_a_concept_marked_under_another_category_does_not_count():
    assert clean_highlights({"Cuisine": ["Cozy"]}, CATEGORIES) == {}


def test_garbage_is_ignored():
    assert clean_highlights(None, CATEGORIES) == {}
    assert clean_highlights({"Mood": "Cozy"}, CATEGORIES) == {}
    assert clean_highlights({"Mood": [1, None, "Cozy"]}, CATEGORIES) == {"Mood": ["Cozy"]}


def test_a_client_that_does_not_send_highlights_never_erases_them():
    stored = {"Mood": ["Cozy"]}
    assert resolve_highlights(sent=False, incoming=None, categories=CATEGORIES, stored=stored) is None


def test_removing_a_concept_drops_only_its_highlight():
    stored = {"Mood": ["Cozy", "Lively"], "Cuisine": ["Japanese"]}
    categories = {"Mood": ["Lively"], "Cuisine": ["Japanese"]}
    assert resolve_highlights(sent=False, incoming=None, categories=categories, stored=stored) == {
        "Mood": ["Lively"],
        "Cuisine": ["Japanese"],
    }


def test_never_marked_stays_not_marked():
    assert resolve_highlights(sent=False, incoming=None, categories=CATEGORIES, stored=None) is None


def test_an_empty_mapping_clears_on_purpose():
    assert resolve_highlights(sent=True, incoming={}, categories=CATEGORIES, stored={"Mood": ["Cozy"]}) == {}


def test_sent_highlights_are_cleaned_against_the_categories_after_the_write():
    new_categories = {"Mood": ["Lively"]}
    assert resolve_highlights(
        sent=True, incoming={"Mood": ["Cozy", "Lively"]}, categories=new_categories, stored=None
    ) == {"Mood": ["Lively"]}


def test_create_without_the_field_stores_no_key():
    doc = CurationCreate(curation_id="c1", curator_id="u", curator={"id": "u", "name": "U"}, categories=CATEGORIES)
    dumped = doc.model_dump()
    _store_highlights_on_create(dumped)
    assert "highlights" not in dumped


def test_create_with_the_field_keeps_only_valid_highlights():
    doc = CurationCreate(
        curation_id="c1",
        curator_id="u",
        curator={"id": "u", "name": "U"},
        categories=CATEGORIES,
        highlights={"Mood": ["Cozy", "Quiet"]},
    )
    dumped = doc.model_dump()
    _store_highlights_on_create(dumped)
    assert dumped["highlights"] == {"Mood": ["Cozy"]}


def test_patch_distinguishes_absent_from_empty():
    assert "highlights" not in CurationUpdate(categories=CATEGORIES).model_dump(exclude_unset=True)
    assert CurationUpdate(highlights={}).model_dump(exclude_unset=True)["highlights"] == {}


def _item(curation_extra: dict) -> PublicCurationItemV1:
    curation = {"curation_id": "c1", "entity_id": "e1", "categories": CATEGORIES, **curation_extra}
    return PublicCurationItemV1.from_documents(curation, {"entity_id": "e1", "name": "Place"})


def test_distribution_carries_highlights_and_tells_not_marked_apart():
    assert _item({"highlights": {"Mood": ["Cozy", "Quiet"]}}).curation.highlights == {"Mood": ["Cozy"]}
    assert _item({"highlights": {}}).curation.highlights == {}
    assert _item({}).curation.highlights is None


# ── Through the real PATCH pipeline, on the in-memory database ─────────────────────────────────────────────────────
from tests.conftest import InMemoryDatabase  # noqa: E402

from app.api.curations import update_curation_document  # noqa: E402

ADMIN = {"method": "api_key", "user": None, "role": "admin"}


def _seeded(highlights=None):
    db = InMemoryDatabase()
    doc = {
        "_id": "c1",
        "curation_id": "c1",
        "curator_id": "u",
        "curator": {"id": "u", "name": "U"},
        "categories": CATEGORIES,
        "version": 1,
    }
    if highlights is not None:
        doc["highlights"] = highlights
    db.curations.insert_one(doc)
    return db


def test_patch_from_an_older_app_keeps_the_highlights():
    db = _seeded({"Mood": ["Cozy"]})
    stored = update_curation_document(db, "c1", CurationUpdate(status="active"), ADMIN)
    assert stored["highlights"] == {"Mood": ["Cozy"]}


def test_patch_that_removes_a_concept_drops_its_highlight():
    db = _seeded({"Mood": ["Cozy"], "Cuisine": ["Japanese"]})
    categories = {"Mood": ["Lively"], "Cuisine": ["Japanese"]}
    stored = update_curation_document(db, "c1", CurationUpdate(categories=categories), ADMIN)
    assert stored["highlights"] == {"Cuisine": ["Japanese"]}


def test_patch_marks_and_clears_highlights():
    db = _seeded()
    stored = update_curation_document(db, "c1", CurationUpdate(highlights={"Mood": ["lively", "Nope"]}), ADMIN)
    assert stored["highlights"] == {"Mood": ["Lively"]}
    stored = update_curation_document(db, "c1", CurationUpdate(highlights={}), ADMIN)
    assert stored["highlights"] == {}


def test_patch_never_marked_stays_without_the_key():
    db = _seeded()
    stored = update_curation_document(db, "c1", CurationUpdate(status="active"), ADMIN)
    assert "highlights" not in stored


# ── Through the bulk upsert (offline sync and imports) ─────────────────────────────────────────────────────────────
from unittest.mock import MagicMock  # noqa: E402

from app.api.curations import bulk_upsert_curations  # noqa: E402
from app.models.schemas import BulkCurationCreate  # noqa: E402


def _bulk(db, **fields):
    item = {"curation_id": "c1", "curator_id": "u", "curator": {"id": "u", "name": "U"}, **fields}
    payload = BulkCurationCreate(curations=[item])
    result = bulk_upsert_curations(request=MagicMock(), payload=payload, db=db, auth=ADMIN)
    assert not result.errors, result.errors
    return db.curations.find_one({"_id": "c1"})


def test_bulk_from_an_older_app_keeps_the_highlights():
    db = _seeded({"Mood": ["Cozy"]})
    assert _bulk(db, categories=CATEGORIES)["highlights"] == {"Mood": ["Cozy"]}


def test_bulk_that_removes_a_concept_drops_its_highlight():
    db = _seeded({"Mood": ["Cozy"], "Cuisine": ["Japanese"]})
    stored = _bulk(db, categories={"Mood": ["Lively"], "Cuisine": ["Japanese"]})
    assert stored["highlights"] == {"Cuisine": ["Japanese"]}


def test_bulk_creates_with_valid_highlights_only():
    db = InMemoryDatabase()
    stored = _bulk(db, categories=CATEGORIES, highlights={"Mood": ["Cozy", "Quiet"]})
    assert stored["highlights"] == {"Mood": ["Cozy"]}


def test_bulk_creates_without_the_field_as_not_marked():
    db = InMemoryDatabase()
    assert "highlights" not in _bulk(db, categories=CATEGORIES)
