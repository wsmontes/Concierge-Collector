"""
Pydantic models for API V3 Entity-Curation architecture
Professional data validation and serialization
"""

from datetime import datetime, timezone
from typing import Optional, List, Dict, Any, Literal
from pydantic import (
    BaseModel,
    Field,
    EmailStr,
    ConfigDict,
    AliasChoices,
    field_validator,
)

# ============================================================================
# METADATA MODELS
# ============================================================================


class Metadata(BaseModel):
    """Extensible metadata from multiple sources"""

    type: str = Field(..., description="Metadata type (e.g., 'google_places', 'michelin')")
    source: str = Field(..., description="Data source identifier")
    importedAt: Optional[datetime] = Field(None, description="Import timestamp")
    data: Dict[str, Any] = Field(default_factory=dict, description="Flexible data storage")


class SyncInfo(BaseModel):
    """Client-server synchronization metadata"""

    serverId: Optional[int] = Field(None, description="Server-side ID")
    status: str = Field(default="pending", description="Sync status")
    lastSyncedAt: Optional[datetime] = Field(None, description="Last sync timestamp")


# ============================================================================
# ENTITY MODELS
# ============================================================================

EntityType = Literal["restaurant", "hotel", "venue", "bar", "cafe", "other"]
EntityStatus = Literal["active", "inactive", "draft"]


class EntityBase(BaseModel):
    """Base Entity model"""

    type: EntityType
    name: str = Field(..., min_length=1, max_length=500)
    status: EntityStatus = Field(default="active")
    externalId: Optional[str] = None
    metadata: List[Metadata] = Field(default_factory=list)
    sync: Optional[SyncInfo] = None
    data: Optional[Dict[str, Any]] = Field(
        default=None,
        description="Flexible data storage (location, contacts, media, attributes, etc.)",
    )


class EntityCreate(EntityBase):
    """Entity creation request"""

    entity_id: str = Field(..., description="Unique entity ID")
    createdBy: Optional[str] = Field(None, description="Curator ID who created this")


class EntityUpdate(BaseModel):
    """Entity update request (all optional for PATCH)"""

    name: Optional[str] = Field(None, min_length=1, max_length=500)
    type: Optional[EntityType] = None
    status: Optional[EntityStatus] = None
    externalId: Optional[str] = None
    metadata: Optional[List[Metadata]] = None
    sync: Optional[SyncInfo] = None
    data: Optional[Dict[str, Any]] = Field(None, description="Flexible data storage")
    updatedBy: Optional[str] = Field(None, description="Curator ID who updated this")


class Entity(EntityBase):
    """Complete Entity with system fields"""

    id: str = Field(..., alias="_id")
    entity_id: Optional[str] = None
    createdAt: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    updatedAt: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    createdBy: Optional[str] = None
    updatedBy: Optional[str] = None
    version: int = Field(default=1, description="Optimistic locking version")
    menu_summary: Optional[Dict[str, Any]] = Field(
        default=None,
        description="Read-only: price per person and other menu facts (app/services/menu_service.py).",
    )

    @field_validator("id", mode="before")
    @classmethod
    def _coerce_id_to_str(cls, v):
        """Mongo _id pode ser ObjectId (bulk imports) ou str (criadas via API)."""
        return str(v)

    model_config = ConfigDict(populate_by_name=True)


# ============================================================================
# CURATION MODELS
# ============================================================================


class CuratorInfo(BaseModel):
    """Curator information"""

    id: str
    name: str
    email: Optional[EmailStr] = None


class CurationNotes(BaseModel):
    """Public and private notes"""

    public: Optional[str] = None
    private: Optional[str] = None


class CurationCategories(BaseModel):
    """
    Concept categories - flexible structure loaded from MongoDB concepts collection
    Categories are NOT hardcoded - they come from database and can change dynamically
    """

    model_config = ConfigDict(extra="allow")  # Allow any additional fields from MongoDB


CurationStatus = Literal["draft", "linked", "active", "deleted", "archived"]

CuratorType = Literal["human", "synthetic"]
# synthetic = curador de automação (pipeline de pesquisa IA, imports bulk).
# Curadorias sintéticas editadas por um humano viram humanas (takeover) —
# o curador sintético nunca está no mesmo nível de um curador humano.


class CurationBase(BaseModel):
    """Base Curation model"""

    restaurant_name: Optional[str] = Field(
        default=None, description="Display name of the curation before/after linking"
    )
    status: CurationStatus = Field(default="draft", description="Curation lifecycle status")
    notes: Optional[CurationNotes] = None
    city: Optional[str] = Field(default=None, description="City (denormalized from entity)")
    type: Optional[str] = Field(default=None, description="Entity type (denormalized from entity)")
    categories: CurationCategories = Field(default_factory=CurationCategories)
    highlights: Optional[Dict[str, List[str]]] = Field(
        default=None,
        description=(
            "Concepts the curator marked as what the place does best, {category: [concept]}. Only concepts "
            "present in categories count. Absent/null = not marked (never erases stored highlights); {} clears."
        ),
    )
    transcript: Optional[str] = Field(
        default=None,
        validation_alias=AliasChoices("transcript", "unstructured_text"),
        description="Transcription text associated with the curation",
    )
    sources: Dict[str, Any] = Field(
        default_factory=dict,
        description="Structured sources grouped by source type (audio, image, google_places, etc.)",
    )
    items: Optional[List[Dict[str, Any]]] = Field(default=None, description="Detailed items/concepts list")

    @field_validator("sources", mode="before")
    @classmethod
    def normalize_legacy_sources(cls, value: Any) -> Dict[str, Any]:
        """Normalize legacy list-based sources into structured source dictionary."""
        if value is None:
            return {}

        if isinstance(value, dict):
            return value

        if isinstance(value, list):
            normalized: Dict[str, Any] = {}
            for source in value:
                if not isinstance(source, str):
                    continue
                source_key = source.strip()
                if not source_key:
                    continue
                normalized[source_key] = normalized.get(source_key, [])
                if not normalized[source_key]:
                    normalized[source_key].append({"legacy": True})

            if not normalized:
                return {"manual": [{"legacy": True}]}

            return normalized

        return {}


class CurationCreate(CurationBase):
    """Curation creation request"""

    curation_id: str = Field(..., description="Unique curation ID")
    entity_id: Optional[str] = Field(None, description="Entity this curation is about (null for orphaned curations)")
    curator_id: str = Field(..., description="Curator ID for filtering")
    curator: CuratorInfo
    curator_type: CuratorType = Field(
        default="human",
        description=(
            "Natureza do curador: human (pessoa) ou synthetic (pipeline IA/imports). "
            "Pipelines de automação devem declarar 'synthetic'. Em PATCH o valor é "
            "gerido pelo servidor (takeover de curadoria sintética por humano)."
        ),
    )
    createdBy: Optional[str] = Field(None, description="Curator ID who originally created this curation")
    expected_version: Optional[int] = Field(
        None,
        description=(
            "Optimistic locking no bulk: se a curation JÁ existe no servidor, "
            "o update só aplica quando a versão bate — stale client recebe "
            "conflito por item, nunca sobrescreve silenciosamente."
        ),
    )


class CurationUpdate(BaseModel):
    """Curation update request (all optional for PATCH)"""

    restaurant_name: Optional[str] = None
    entity_id: Optional[str] = None
    curator_id: Optional[str] = None
    curator: Optional[CuratorInfo] = None
    status: Optional[CurationStatus] = None
    notes: Optional[CurationNotes] = None
    categories: Optional[CurationCategories] = None
    highlights: Optional[Dict[str, List[str]]] = None
    transcript: Optional[str] = Field(default=None, validation_alias=AliasChoices("transcript", "unstructured_text"))
    sources: Optional[Dict[str, Any]] = None
    embeddings: Optional[List[Dict]] = None
    embeddings_metadata: Optional[Dict] = None
    items: Optional[List[Dict[str, Any]]] = None
    updatedBy: Optional[str] = None


class Curation(CurationBase):
    """Complete Curation with system fields"""

    id: str = Field(..., alias="_id")

    @field_validator("id", mode="before")
    @classmethod
    def _coerce_id_to_str(cls, v):
        """Mongo _id pode ser ObjectId (bulk imports) ou str — a resposta
        serializa como string (mesma regra do modelo Entity). None NÃO vira
        'None': um doc sem _id é erro de dados, não um id válido."""
        if v is None:
            raise ValueError("_id não pode ser None")
        return str(v)

    curation_id: str
    entity_id: Optional[str] = None
    curator_id: Optional[str] = None
    curator: CuratorInfo
    curator_type: CuratorType = Field(
        default="human",
        description=(
            "human = curadoria de pessoa; synthetic = gerada por pipeline IA/import "
            "(curador não está no mesmo nível de um humano; edição humana assume a "
            "curadoria). Ausente em docs legados = human."
        ),
    )
    createdBy: Optional[str] = None
    updatedBy: Optional[str] = None
    embeddings: Optional[List[Dict]] = None
    embeddings_metadata: Optional[Dict] = None
    createdAt: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    updatedAt: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    version: int = Field(default=1)
    catalog_sequence: Optional[int] = Field(default=None, ge=1)

    model_config = ConfigDict(populate_by_name=True)


# ============================================================================
# RESPONSE MODELS
# ============================================================================


class HealthResponse(BaseModel):
    """Health check response"""

    status: str
    timestamp: datetime
    database: str


class ReadyResponse(BaseModel):
    """Readiness response — /ready (2026-08-15).

    /health permanece LIVENESS (200 sempre — contrato do health check do
    Render); /ready é para monitoramento: 503 quando o Mongo está
    inacessível ou algum índice estrutural falhou no startup.
    """

    status: str
    database: str
    indexes: Dict[str, Any]


class APIInfo(BaseModel):
    """API information"""

    name: str
    version: str
    description: str
    # Nome do banco (2026-08-18): o guard de integração do frontend
    # (tests/helpers.js) consulta este campo para recusar testes contra
    # o banco de produção — sem ele o guard dependia do .env do teste,
    # que não reflete MONGODB_DB_NAME sobrescrito no processo da API.
    database: str


class ErrorResponse(BaseModel):
    """Error response"""

    error: str
    message: str
    details: Optional[Dict[str, Any]] = None


class PaginatedResponse(BaseModel):
    """Paginated list response"""

    items: List[Any]
    total: int
    limit: int
    offset: int


# ============================================================================
# BULK OPERATION MODELS
# ============================================================================


class BulkEntityCreate(BaseModel):
    """Bulk entity upsert request — max 500 items per call"""

    entities: List[EntityCreate] = Field(..., min_length=1, max_length=500)


class BulkCurationCreate(BaseModel):
    """Bulk curation upsert request — max 500 items per call"""

    curations: List[CurationCreate] = Field(..., min_length=1, max_length=500)


class BulkItemError(BaseModel):
    """Error detail for a single item in a bulk operation."""

    index: int = Field(..., description="Zero-based position in the request array")
    id: Optional[str] = Field(None, description="entity_id or curation_id if available")
    error: str = Field(..., description="Error message")
    code: Optional[str] = Field(None, description="Stable machine-readable domain error code")

    def model_post_init(self, __context) -> None:
        # Existing-Curation ownership rejection is currently emitted by the
        # bulk route as a string rather than an HTTPException. Upgrade only
        # that exact server-owned message at the response-model boundary; do
        # not classify generic 403/authorization text or create attribution.
        if self.code is None and self.error == "ownership violation: curator_id does not match authenticated user":
            self.code = "curation_owner_mismatch"


class BulkOperationResponse(BaseModel):
    """Result of a bulk create/upsert operation"""

    created: int = Field(default=0, description="Items newly inserted")
    updated: int = Field(default=0, description="Items updated (upsert)")
    skipped: int = Field(default=0, description="Items skipped (duplicate, no change)")
    errors: List[BulkItemError] = Field(default_factory=list, description="Per-item errors")
    total_received: int = Field(..., description="Total items received in this request")


# ============================================================================
# SEMANTIC SEARCH MODELS
# ============================================================================


class SemanticSearchRequest(BaseModel):
    """Request para busca semântica por embeddings"""

    query: str = Field(..., min_length=1, max_length=500, description="Query text for semantic search")
    limit: int = Field(default=10, ge=1, le=100, description="Maximum number of results")
    min_similarity: float = Field(
        default=0.0,
        ge=0.0,
        le=1.0,
        description="Minimum cosine similarity threshold (0.0 returns all results ranked)",
    )
    entity_types: Optional[List[str]] = Field(None, description="Filter by entity types (e.g., ['restaurant'])")
    categories: Optional[List[str]] = Field(None, description="Filter by specific categories")
    include_entity: bool = Field(default=True, description="Include entity data in response")


class ConceptMatch(BaseModel):
    """Individual concept match with similarity score"""

    text: str = Field(..., description="Full text of the match (e.g., 'cuisine japanese')")
    category: str = Field(..., description="Category of the concept")
    concept: str = Field(..., description="Concept value")
    similarity: float = Field(..., description="Cosine similarity score (0-1)")


class SemanticSearchResult(BaseModel):
    """Individual result from semantic search"""

    entity_id: str
    entity: Optional[Dict] = None
    curation: Dict
    matches: List[ConceptMatch]
    avg_similarity: float
    max_similarity: float
    match_count: int


class SemanticSearchResponse(BaseModel):
    """Complete semantic search response"""

    results: List[SemanticSearchResult]
    query: str
    query_embedding_time: float
    search_time: float
    total_results: int
    search_mode: str = Field(
        default="fallback_exhaustive",
        description="'atlas_vector' (native index) or 'fallback_exhaustive' (all eligible Curations scored)",
    )
    partial: bool = Field(
        default=False,
        description="False for the exhaustive fallback; no eligible Curation is omitted by a recency candidate window",
    )
    candidate_count: int = Field(default=0, description="Número de curadorias candidatas pontuadas")


class HybridSearchRequest(BaseModel):
    """Request para busca híbrida (entities + semantic curations)"""

    query: str = Field(..., min_length=1, max_length=500, description="Search query text")
    location: Optional[str] = Field(None, description="Location filter (city, neighborhood)")
    limit: int = Field(default=10, ge=1, le=100, description="Maximum number of results")
    min_similarity: float = Field(
        default=0.5,
        ge=0.0,
        le=1.0,
        description="Minimum cosine similarity for semantic matches",
    )
    categories: Optional[List[str]] = Field(None, description="Filter by specific categories")
    boost_semantic: float = Field(default=0.7, ge=0.0, le=1.0, description="Weight for semantic score (0-1)")


class HybridSearchResult(BaseModel):
    """Resultado combinado de busca híbrida"""

    entity_id: str = Field(..., description="Entity ID")
    entity: dict = Field(..., description="Entity data")
    curation: Optional[dict] = Field(None, description="Curation data if available")
    score: float = Field(..., description="Combined score (0-1)")
    match_type: str = Field(..., description="Type of match: 'entity', 'semantic', 'hybrid'")
    entity_score: float = Field(default=0.0, description="Entity match score")
    semantic_score: float = Field(default=0.0, description="Semantic score")
    semantic_matches: Optional[List[ConceptMatch]] = Field(None, description="Top semantic matches")


class HybridSearchResponse(BaseModel):
    """Response da busca híbrida"""

    results: List[HybridSearchResult] = Field(..., description="Ranked results")
    query: str = Field(..., description="Original query")
    entity_search_time: float = Field(..., description="Time for entity search (seconds)")
    semantic_search_time: float = Field(..., description="Time for semantic search (seconds)")
    total_time: float = Field(..., description="Total time (seconds)")
    total_results: int = Field(..., description="Total number of results")
