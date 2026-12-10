/**
 * File: syncManagerV3.js
 * Purpose: V3 Synchronization Manager with Optimistic Locking
 * Dependencies: DataStore, ApiService, Logger
 * 
 * Main Responsibilities:
 * - Bi-directional sync using V3 API with optimistic locking
 * - Pull: Server → Client (compare versions, update if server newer)
 * - Push: Client → Server (use If-Match headers for conflict detection)
 * - Conflict resolution UI for version mismatches
 * - Background sync with retry logic
 * - Sync metadata tracking (lastPullAt, lastPushAt)
 */

// Debug: Verify dependencies are available
if (typeof ModuleWrapper === 'undefined') {
    console.error('[SyncManagerV3] ❌ ModuleWrapper not available - cannot define class');
} else {
    console.log('[SyncManagerV3] ✅ ModuleWrapper available, defining class...');
}

/**
 * Contrato tri-state do processamento de itens vindos do servidor — usado
 * por pullCurations/pullLinkedEntities para decidir o watermark.
 */
const PULL_RESULT = Object.freeze({
    APPLIED: 'applied',  // doc local criado/atualizado/deletado
    NOOP: 'noop',        // nada a fazer (up-to-date, pending, inválido)
    FAILED: 'failed',    // falha REAL de aplicação local — bloqueia o watermark
});

const CURRENT_SYNC_VERSION = 4; // Increment this to force all clients to full re-sync

const SyncManagerV3 = ModuleWrapper.defineClass('SyncManagerV3', class {
    constructor() {
        this.log = Logger.module('SyncManagerV3');
        this.syncVersion = 0; // Loaded from metadata

        // State
        this.isOnline = navigator.onLine;
        this.isSyncing = false;
        this.isPushing = false; // true APENAS na fase de PUSH — o pull não bloqueia mutações
        this.syncInterval = null;
        this.retryTimeout = null;
        this._rerunQueued = false; // P8: sync re-agendado após o atual terminar

        // Configuration — batchSize read from AppConfig so a single change propagates everywhere
        this.config = {
            maxRetries: 3,
            retryDelay: 2000,           // 2 seconds
            backgroundSyncInterval: 60000, // 60 seconds
            batchSize: (AppConfig?.api?.backend?.syncBatchSize) || 50,  // Pull N items at a time
            conflictRetryDelay: 5000    // 5 seconds before retrying conflict
        };

        // Sync statistics
        this.stats = {
            lastPullAt: null,
            lastPushAt: null,
            entitiesPulled: 0,
            entitiesPushed: 0,
            curationsPulled: 0,
            curationsPushed: 0,
            // Ids tombstoned pelo pull no ciclo corrente (server-deleted →
            // linha local removida) — o uiManager filtra esses ids do
            // curationsCache para o fantasma não voltar no re-render
            // pós-sync (2026-08-18).
            curationsDeletedThisCycle: [],
            conflicts: 0,
            // Contadores do ÚLTIMO ciclo (zerados a cada fullSync/quickSync) —
            // alimentam o status 'partial' do sync-complete (2026-08-15).
            attempted: 0,
            failed: 0,
            skipped: 0,
            cycleConflicts: 0,
            pendingAfter: 0,
            lastCycle: null
        };
    }

    /**
     * Zera os contadores do ciclo corrente — chamado no início de cada
     * fullSync/quickSync. 'conflicts' acumulado é histórico e permanece.
     */
    _resetCycleCounters() {
        this.stats.attempted = 0;
        this.stats.failed = 0;
        this.stats.skipped = 0;
        this.stats.cycleConflicts = 0;
        this.stats.pendingAfter = 0;
        this.stats.curationsDeletedThisCycle = [];
    }

    /**
     * Itens ainda pendentes APÓS o push (entities/curations pending +
     * syncQueue) — base do status 'partial': "sync completo" com trabalho
     * não enviado não é sucesso (propriedade de integridade offline-first).
     */
    async _countPendingAfter() {
        try {
            const db = window.DataStore?.db;
            if (!db?.entities?.where || !db?.curations?.where || !db?.syncQueue?.count) {
                return 0;
            }
            const [e, c, q] = await Promise.all([
                db.entities.where('sync.status').equals('pending').count(),
                db.curations.where('sync.status').equals('pending').count(),
                db.syncQueue.count()
            ]);
            return e + c + q;
        } catch (error) {
            this.log.warn('Falha ao contar pendências pós-sync:', error?.message);
            return 0;
        }
    }

    /**
     * Helper: Emit sync event for UI updates
     */
    emitSyncEvent(name, detail = {}) {
        const event = new CustomEvent(`concierge:${name}`, {
            detail: { ...detail, timestamp: new Date() }
        });
        window.dispatchEvent(event);
    }

    /**
     * Initialize SyncManager
     */
    async initialize() {
        this.log.debug('Initializing SyncManagerV3...');

        // Check dependencies
        if (!window.DataStore) {
            throw new Error('DataStore not available');
        }

        if (!window.ApiService) {
            throw new Error('ApiService not available');
        }

        // Setup event listeners
        this.setupEventListeners();

        // Load sync metadata
        await this.loadSyncMetadata();

        // Start background sync if online
        if (this.isOnline) {
            this.startBackgroundSync();
        }

        this.log.debug('✅ SyncManagerV3 initialized');
        return this;
    }

    /**
     * Setup network event listeners
     */
    setupEventListeners() {
        window.addEventListener('online', () => {
            this.isOnline = true;
            this.log.debug('🌐 Network online - resuming sync');
            this.startBackgroundSync();
        });

        window.addEventListener('offline', () => {
            this.isOnline = false;
            this.log.debug('📴 Network offline - pausing sync');
            this.stopBackgroundSync();
        });
    }

    /**
     * Extract only changed fields from an entity/curation
     * @param {Object} item - Current item (entity or curation)
     * @param {Object} original - Original item from last sync
     * @returns {Object} - Only the fields that changed
     */
    extractChangedFields(item, original = null) {
        // Se NÃO há snapshot do último estado sincronizado, envia o item
        // inteiro (primeiro push). O snapshot É o original — o parâmetro
        // `original` só existia para comparação externa e nunca era passado
        // pelos callers, o que matava o diff (push inteiro a cada sync).
        if (!item._lastSyncedState) {
            // Remove internal fields before sending
            const cleaned = { ...item };
            delete cleaned._lastSyncedState;
            delete cleaned.sync;
            delete cleaned.id;

            // Clean curation-specific fields
            if (cleaned.curation_id) {
                return this.cleanCurationForSync(cleaned);
            }

            return this.cleanEntityForSync(cleaned);
        }

        const changes = {};
        const lastState = item._lastSyncedState || {};

        // Chaves client-only que SEMPRE diferem do snapshot (PK do Dexie,
        // etag, timestamps Date vs ISO) — fora do diff para o PATCH não
        // carregar lixo e bump de versão em edit sem mudança
        const JUNK_KEYS = new Set(['id', 'etag', 'createdAt', 'updatedAt',
                                   'created_at', 'updated_at']);

        // Compare all fields except internal ones
        for (const [key, value] of Object.entries(item)) {
            // Skip internal fields
            if (key.startsWith('_')) continue;
            if (key === 'sync') continue;  // Sync metadata is client-only
            if (JUNK_KEYS.has(key)) continue;

            // Deep comparison for objects/arrays
            const oldValue = lastState[key];
            const hasChanged = JSON.stringify(oldValue) !== JSON.stringify(value);

            if (hasChanged) {
                changes[key] = value;
            }
        }

        // Always include ID and version for API routing
        if (!changes.entity_id && item.entity_id) {
            changes.entity_id = item.entity_id;
        }
        if (!changes.curation_id && item.curation_id) {
            changes.curation_id = item.curation_id;
        }

        this.log.debug(`Extracted changes: ${Object.keys(changes).length} fields modified`);

        if (changes.entity_id) {
            return this.cleanEntityForSync(changes);
        }

        return changes;
    }

    /**
     * Clean entity object for backend sync
     * Removes local-only fields that backend schemas do not accept
     */
    cleanEntityForSync(entity) {
        const cleaned = { ...entity };

        delete cleaned.sync;
        delete cleaned.id;
        delete cleaned.etag;
        delete cleaned._lastSyncedState;

        return cleaned;
    }

    /**
     * Normalize patch payload for entity updates
     * Removes client-only/internal fields and unsupported keys
     * @param {Object} payload - Candidate payload
     * @returns {Object}
     */
    sanitizeEntityPatchPayload(payload) {
        const sanitized = { ...(payload || {}) };

        delete sanitized.id;
        delete sanitized.sync;
        delete sanitized._lastSyncedState;
        delete sanitized.etag;
        delete sanitized.version;

        return this.cleanEntityForSync(sanitized);
    }

    /**
     * Clean curation object for backend sync
     * Removes fields that are not in CurationCreate schema
     */
    /**
     * Resolve o CuratorInfo obrigatório (id E name) — síntese ÚNICA usada em
     * todo o sync: curator PARCIAL ({id} ou {name}) é COMPLETADO (o backend
     * exige os dois; o bulk upsert dava 422). Usa o usuário autenticado
     * quando disponível (o /auth/verify responde email/name).
     */
    buildCuratorPayload(curation) {
        const user = window.AuthService?.getCurrentUser?.();
        const raw = curation.curator && typeof curation.curator === 'object' ? curation.curator : {};
        // o placeholder 'unknown' (sintetizado em sync anterior sem usuário)
        // NUNCA sombreia um curator_id explícito — senão o bulk re-gravaria
        // 'unknown' por cima do valor real a cada push
        const rawId = raw.id && raw.id !== 'unknown' ? raw.id : null;
        const rawCuratorId = curation.curator_id && curation.curator_id !== 'unknown'
            ? curation.curator_id
            : null;
        const id = rawId || rawCuratorId || user?.email || 'unknown';
        const name = raw.name || user?.name || id;
        return { id, name, email: raw.email || user?.email || null };
    }

    /**
     * Clean curation object for backend sync — remove client-only fields e
     * garante os campos obrigatórios do CurationCreate (curator_id + curator).
     */
    cleanCurationForSync(curation) {
        const rawStatus = typeof curation.status === 'string' ? curation.status.toLowerCase() : '';
        const hasEntityLink = typeof curation.entity_id === 'string' && curation.entity_id.trim().length > 0;
        const normalizedStatus = hasEntityLink
            ? (!rawStatus || rawStatus === 'draft' ? 'linked' : curation.status)
            : (curation.status || 'draft');

        const normalizedSources = (() => {
            const currentSources = curation.sources;

            if (currentSources && typeof currentSources === 'object' && !Array.isArray(currentSources)) {
                return currentSources;
            }

            if (Array.isArray(currentSources)) {
                const mapped = {};
                if (currentSources.includes('audio')) {
                    mapped.audio = [{
                        source_id: curation.transcription_id || null,
                        transcript: curation.transcript || curation.unstructured_text || curation.transcription || null,
                        created_at: new Date().toISOString()
                    }];
                }
                if (currentSources.includes('image')) mapped.image = [{ created_at: new Date().toISOString() }];
                if (currentSources.includes('google_places')) mapped.google_places = [{ created_at: new Date().toISOString() }];
                if (currentSources.includes('import')) mapped.import = [{ created_at: new Date().toISOString() }];
                if (currentSources.includes('manual') || Object.keys(mapped).length === 0) mapped.manual = [{ created_at: new Date().toISOString() }];
                return mapped;
            }

            return window.SourceUtils.buildSourcesPayloadFromContext({
                hasAudio: !!(curation.transcript || curation.unstructured_text || curation.transcription),
                transcript: curation.transcript || curation.unstructured_text || curation.transcription || null,
                transcriptionId: curation.transcription_id || null,
                hasPhotos: Array.isArray(curation.images) && curation.images.length > 0,
                hasPlaceId: !!curation.entity_id,
                isImport: false
            });
        })();

        const synthesizedCurator = this.buildCuratorPayload(curation);

        const cleaned = {
            curation_id: curation.curation_id,
            // CurationCreate exige curator_id E curator: synthesizedCurator.id
            // já deriva de curator.id (autoritativo, regra do PATCH) ou cai
            // para curator_id explícito — UMA fonte só, sem branch morta
            curator_id: synthesizedCurator.id,
            curator: synthesizedCurator,
            createdBy: curation.createdBy,
            updatedBy: curation.updatedBy,
            restaurant_name: curation.restaurant_name || curation.name || null,
            status: normalizedStatus,
            categories: curation.categories || {},
            notes: curation.notes || {},
            transcript: curation.transcript || curation.unstructured_text || curation.transcription || null,
            sources: normalizedSources,
            items: curation.items || []
        };

        // Only include entity_id if it has a value (not null)
        if (curation.entity_id) {
            cleaned.entity_id = curation.entity_id;
        }

        // Curator highlights only when known locally: absent means "not marked" and never erases them
        if (curation.highlights && typeof curation.highlights === 'object') {
            cleaned.highlights = curation.highlights;
        }

        // Include version if present (for updates)
        if (curation.version !== undefined) {
            cleaned.version = curation.version;
        }

        return cleaned;
    }

    /**
     * Normalize patch payload for curation updates
     * Removes client-only/internal fields and unsupported keys
     * @param {Object} payload - Candidate payload
     * @returns {Object}
     */
    sanitizeCurationPatchPayload(payload) {
        const sanitized = { ...(payload || {}) };

        delete sanitized.id;
        delete sanitized.sync;
        delete sanitized._lastSyncedState;
        delete sanitized.etag;
        delete sanitized.version;

        if (!sanitized.curator_id && sanitized.curator?.id) {
            sanitized.curator_id = sanitized.curator.id;
        }

        const hasEntityLink = typeof sanitized.entity_id === 'string' && sanitized.entity_id.trim().length > 0;
        const hasStatusField = Object.prototype.hasOwnProperty.call(sanitized, 'status');
        const rawStatus = typeof sanitized.status === 'string' ? sanitized.status.toLowerCase() : '';

        if (hasEntityLink && (!hasStatusField || rawStatus === 'draft' || !rawStatus)) {
            sanitized.status = 'linked';
        }

        return sanitized;
    }

    /**
     * Detects if an error represents an optimistic-lock/version conflict
     * @param {Error|string} error - Caught error
     * @returns {boolean}
     */
    isVersionConflictError(error) {
        const message = String(error?.message || error || '').toLowerCase();
        return message.includes('409') || message.includes('conflict') || message.includes('if-match')
            || message.includes('428') || message.includes('version information required');
    }

    /**
     * Rebase local entity changes on latest server version and retry once.
     * @param {Object} entity - Local entity record
     * @returns {Promise<boolean>} true when conflict was resolved automatically
     */
    async tryResolveEntityVersionConflict(entity) {
        try {
            const serverEntity = await window.ApiService.getEntity(entity.entity_id);
            const localChanges = this.extractChangedFields(entity);
            const payload = this.sanitizeEntityPatchPayload(localChanges);

            const hasChanges = Object.keys(payload).some(
                key => !['entity_id', 'curation_id'].includes(key)
            );

            if (!hasChanges) {
                await this.storeItemState('entity', entity.id, serverEntity);
                await window.DataStore.db.entities.update(entity.id, {
                    version: serverEntity.version || entity.version,
                    sync: {
                        ...(entity.sync || {}),
                        serverId: serverEntity._id || entity.sync?.serverId || entity.entity_id,
                        status: 'synced',
                        error: null,
                        lastAttempt: null,
                        lastSyncedAt: new Date().toISOString()
                    }
                });
                return true;
            }

            if (!payload.updatedBy) {
                payload.updatedBy = entity.updatedBy || serverEntity.updatedBy || null;
            }

            if (!serverEntity.createdBy && !payload.createdBy) {
                payload.createdBy = entity.createdBy || null;
            }

            const updated = await window.ApiService.updateEntity(
                entity.entity_id,
                payload,
                serverEntity.version || 1
            );

            await this.storeItemState('entity', entity.id, updated);
            await window.DataStore.db.entities.update(entity.id, {
                version: updated.version,
                sync: {
                    ...(entity.sync || {}),
                    serverId: updated._id || serverEntity._id || entity.sync?.serverId || entity.entity_id,
                    status: 'synced',
                    error: null,
                    lastAttempt: null,
                    lastSyncedAt: new Date().toISOString()
                }
            });

            this.log.info(`✅ Auto-resolved entity conflict with rebase: ${entity.entity_id}`);
            return true;
        } catch (error) {
            this.log.warn(`Auto-resolve failed for entity ${entity.entity_id}: ${error.message}`);
            return false;
        }
    }

    /**
     * Rebase local curation changes on latest server version and retry once.
     * @param {Object} curation - Local curation record
     * @returns {Promise<boolean>} true when conflict was resolved automatically
     */
    async tryResolveCurationVersionConflict(curation) {
        try {
            const serverCuration = await window.ApiService.getCuration(curation.curation_id);
            const localChanges = this.extractChangedFields(curation);
            const payload = this.sanitizeCurationPatchPayload(localChanges);

            const hasChanges = Object.keys(payload).some(
                key => !['curation_id'].includes(key)
            );

            if (!hasChanges) {
                await this.storeItemState('curation', curation.id, serverCuration);
                await window.DataStore.db.curations.update(curation.id, {
                    version: serverCuration.version || curation.version,
                    sync: {
                        ...(curation.sync || {}),
                        serverId: serverCuration._id || curation.sync?.serverId || curation.curation_id,
                        status: 'synced',
                        error: null,
                        lastAttempt: null,
                        lastSyncedAt: new Date().toISOString()
                    }
                });
                return true;
            }

            if (!payload.updatedBy) {
                payload.updatedBy = curation.updatedBy || payload.curator_id || payload.curator?.id ||
                    serverCuration.updatedBy || serverCuration.curator_id || serverCuration.curator?.id || null;
            }

            if (!serverCuration.createdBy && !payload.createdBy) {
                payload.createdBy = curation.createdBy || serverCuration.curator_id || serverCuration.curator?.id || null;
            }

            const updated = await window.ApiService.updateCuration(
                curation.curation_id,
                payload,
                serverCuration.version || 1
            );

            await this.storeItemState('curation', curation.id, updated);
            await window.DataStore.db.curations.update(curation.id, {
                version: updated.version,
                sync: {
                    ...(curation.sync || {}),
                    serverId: updated._id || serverCuration._id || curation.sync?.serverId || curation.curation_id,
                    status: 'synced',
                    error: null,
                    lastAttempt: null,
                    lastSyncedAt: new Date().toISOString()
                }
            });

            this.log.info(`✅ Auto-resolved curation conflict with rebase: ${curation.curation_id}`);
            return true;
        } catch (error) {
            this.log.warn(`Auto-resolve failed for curation ${curation.curation_id}: ${error.message}`);
            return false;
        }
    }

    /**
     * Store item state for change tracking
     * @param {string} type - 'entity' or 'curation'
     * @param {string} id - Item ID
     * @param {Object} item - Current item state
     */
    async storeItemState(type, id, item) {
        try {
            // Create a snapshot of current state (excluding internal fields)
            const state = {};
            for (const [key, value] of Object.entries(item)) {
                if (!key.startsWith('_') && key !== 'sync') {
                    state[key] = JSON.parse(JSON.stringify(value));  // Deep clone
                }
            }

            // Store in the item itself
            const table = type === 'entity' ? 'entities' : 'curations';
            await window.DataStore.db[table].update(id, {
                _lastSyncedState: state
            });
        } catch (error) {
            this.log.warn(`Failed to store ${type} state:`, error);
        }
    }

    /**
     * Load sync metadata from IndexedDB
     */
    async loadSyncMetadata() {
        try {
            const metadata = await window.DataStore.getSetting('sync_metadata', {});
            this.stats.lastPullAt = metadata.lastPullAt || null;
            this.stats.lastPushAt = metadata.lastPushAt || null;
            this.stats.lastEntityPullAt = metadata.lastEntityPullAt || null;
            this.stats.lastCurationPullAt = metadata.lastCurationPullAt || null;
            this.stats.failedCurationIds = metadata.failedCurationIds || [];
            this.syncVersion = metadata.syncVersion || 1; // Default to 1 if not present

            this.log.debug('Sync metadata loaded:', { ...this.stats, syncVersion: this.syncVersion });

            // Detect version mismatch and trigger automatic reset
            if (this.syncVersion < CURRENT_SYNC_VERSION) {
                this.log.info(`🔄 Sync version mismatch (${this.syncVersion} < ${CURRENT_SYNC_VERSION}). Resetting metadata...`);
                await this.resetSyncMetadata();
                this.syncVersion = CURRENT_SYNC_VERSION;
                await this.saveSyncMetadata();
            }
        } catch (error) {
            this.log.error('Failed to load sync metadata:', error);
        }
    }

    /**
     * Save sync metadata to IndexedDB
     */
    async saveSyncMetadata() {
        try {
            await window.DataStore.setSetting('sync_metadata', {
                lastPullAt: this.stats.lastPullAt,
                lastPushAt: this.stats.lastPushAt,
                lastEntityPullAt: this.stats.lastEntityPullAt,
                lastCurationPullAt: this.stats.lastCurationPullAt,
                failedCurationIds: this.stats.failedCurationIds || [],
                syncVersion: this.syncVersion || CURRENT_SYNC_VERSION
            });
        } catch (error) {
            this.log.error('Failed to save sync metadata:', error);
        }
    }

    /**
     * Start background synchronization
     */
    startBackgroundSync() {
        if (this.syncInterval) {
            clearInterval(this.syncInterval);
        }

        this.syncInterval = setInterval(() => {
            if (this.isOnline && !this.isSyncing) {
                this.quickSync().catch(error => {
                    this.log.warn('Background sync failed:', error.message);
                });
            }
        }, this.config.backgroundSyncInterval);

        this.log.debug('🔄 Background sync started');
    }

    /**
     * Stop background synchronization
     */
    stopBackgroundSync() {
        if (this.syncInterval) {
            clearInterval(this.syncInterval);
            this.syncInterval = null;
        }

        if (this.retryTimeout) {
            clearTimeout(this.retryTimeout);
            this.retryTimeout = null;
        }

        this.log.debug('⏸️ Background sync stopped');
    }

    /**
     * Perform startup sync (push-only; navigation/cache is on-demand via CurationBrowser/OfflineCache)
     */
    async fullSync() {
        if (window.DataStore?._degraded) {
            this.log.warn('DataStore in degraded mode — skipping sync');
            return { status: 'degraded' };
        }
        if (this.isSyncing) {
            this.log.debug('Sync already in progress — re-agendando (P8)');
            this._queueSyncRerun();
            return { status: 'already_syncing' };
        }

        if (!this.isOnline) {
            this.log.warn('Cannot sync while offline');
            return { status: 'offline' };
        }

        try {
            this.isSyncing = true;
            this.isPushing = true;  // trava de mutação SÓ durante o push
            this._resetCycleCounters();
            this.emitSyncEvent('sync-start');
            this.log.info('🔄 Starting full sync...');

            // 1. Push to server (client → server)
            // CURATIONS PRIMEIRO: o soft-delete das curations vinculadas precisa
            // chegar ao servidor antes do delete da entity (DELETE de entity é
            // admin-only com 409 quando há curadorias ativas — 2026-08-15).
            this.emitSyncEvent('sync-progress', { stage: 'push-curations', message: 'Uploading local curation updates...' });
            await this.pushCurations();

            this.emitSyncEvent('sync-progress', { stage: 'push-entities', message: 'Uploading local entity updates...' });
            await this.pushEntities();
            this.isPushing = false;  // pull não trava edições (guards de pending protegem)

            // 2. Pull incremental (server → client) — dados de outros dispositivos/curadores
            this.emitSyncEvent('sync-progress', { stage: 'pull-curations', message: 'Downloading curations from server...' });
            await this.pullCurations();

            this.emitSyncEvent('sync-progress', { stage: 'pull-entities', message: 'Downloading linked entities...' });
            await this.pullLinkedEntities();

            // 3. Fechamento HONESTO do ciclo (2026-08-15): 'success' só quando
            // nada falhou e nada ficou pendente — caso contrário 'partial'.
            const pendingAfter = await this._countPendingAfter();
            this.stats.pendingAfter = pendingAfter;
            this.stats.lastCycle = {
                attempted: this.stats.attempted,
                failed: this.stats.failed,
                skipped: this.stats.skipped,
                conflicts: this.stats.cycleConflicts,
                pendingAfter
            };
            const status = this.stats.failed > 0 || pendingAfter > 0 ? 'partial' : 'success';
            // Ciclo vazio (sem push aplicado, sem pull aplicado, sem falha)
            // não muda nada localmente — o uiManager usa a flag para NÃO
            // re-renderizar a lista (rebuild re-aplicava todas as imagens →
            // piscada). fullSync conta push E pull (2026-08-18).
            const changed = this.stats.attempted > 0 || this.stats.failed > 0
                || this.stats.curationsPulled > 0 || this.stats.entitiesPulled > 0;

            this.log.info(`✅ Full sync complete (${status})`, this.stats);
            this.emitSyncEvent('sync-complete', {
                status,
                stats: this.stats,
                failed: this.stats.failed,
                pending: pendingAfter,
                mode: 'full',
                changed
            });

            return {
                status,
                stats: { ...this.stats }
            };
        } catch (error) {
            this.log.error('❌ Full sync failed:', error);
            this.emitSyncEvent('sync-error', { error: error.message });
            return {
                status: 'error',
                error: error.message
            };
        } finally {
            this.isSyncing = false;
            this.isPushing = false;
        }
    }

    /**
     * Checkout (own) a curation — no-op since OfflineCache was removed.
     * @deprecated OfflineCache was removed in the server-driven browsing refactor.
     */
    async checkoutCuration(_curationId) {
        // No-op: ownership tracking was managed by OfflineCache, now removed.
        // Callers have if-guards so this returning undefined is safe.
    }

    /**
     * Alias for fullSync() - used by main.js initialization
     */
    async syncAll() {
        return await this.fullSync();
    }

    /**
     * P8: re-agenda um sync quando chamadas chegam durante um sync em andamento.
     * Antes eram descartadas — mudanças ficavam esperando o próximo ciclo de 60s.
     */
    _queueSyncRerun() {
        if (this._rerunQueued) {
            return;
        }
        this._rerunQueued = true;
        setTimeout(() => {
            this._rerunQueued = false;
            if (this.isOnline && !this.isSyncing) {
                this.quickSync().catch(err => this.log.warn('Sync re-agendado falhou:', err.message));
            }
        }, 500);
    }

    /**
     * Quick sync (push pending items only)
     */
    async quickSync() {
        if (this.isSyncing) {
            this._queueSyncRerun();
            return;
        }
        if (!this.isOnline) {
            return;
        }

        try {
            this.isSyncing = true;
            this._resetCycleCounters();
            this.emitSyncEvent('sync-start');
            this.emitSyncEvent('sync-progress', { stage: 'quick-sync', message: 'Syncing pending local updates...' });
            // curations antes de entities: soft-delete de curations vinculadas
            // precede o delete da entity (409 — ver fullSync)
            await this.pushCurations();
            await this.pushEntities();

            // Fechamento honesto: 'partial' quando sobrou falha/pendência
            const pendingAfter = await this._countPendingAfter();
            this.stats.pendingAfter = pendingAfter;
            this.stats.lastCycle = {
                attempted: this.stats.attempted,
                failed: this.stats.failed,
                skipped: this.stats.skipped,
                conflicts: this.stats.cycleConflicts,
                pendingAfter
            };
            const status = this.stats.failed > 0 || pendingAfter > 0 ? 'partial' : 'success';
            this.emitSyncEvent('sync-complete', {
                status,
                stats: this.stats,
                failed: this.stats.failed,
                pending: pendingAfter,
                mode: 'quick',
                // Ciclo vazio (60s sem nada pendente) não muda nada no banco —
                // o uiManager usa a flag para NÃO re-renderizar a lista
                // (rebuild re-aplicava todas as imagens → piscada a cada minuto)
                changed: this.stats.attempted > 0 || this.stats.failed > 0
            });
        } catch (error) {
            this.log.warn('Quick sync failed:', error.message);
            this.emitSyncEvent('sync-error', { error: error.message, mode: 'quick' });
        } finally {
            this.isSyncing = false;
            this.isPushing = false;
        }
    }

    // ── Legacy pull helpers ────────────────────────────────────────────────
    // These are NOT called during normal startup (fullSync is push-only).
    // Kept for potential manual/scheduled use (admin force-refresh, migration).
    // DO NOT call these in hot paths — they scan the entire local collection.

    /**
     * Collect linked entity IDs from local curations
     * @deprecated Not called in normal flow; startup is push-only.
     */
    async collectLinkedEntityIdsFromCurations() {
        const linkedIds = new Set();

        const allCurations = await window.DataStore.db.curations.toArray();
        for (const curation of allCurations) {
            if (curation && typeof curation.entity_id === 'string' && curation.entity_id.trim()) {
                linkedIds.add(curation.entity_id.trim());
            }
        }

        return linkedIds;
    }

    /**
     * Remove synced entities that are no longer linked to any curation
     */
    async pruneUnlinkedSyncedEntities(linkedEntityIds) {
        const allEntities = await window.DataStore.db.entities.toArray();
        let removed = 0;

        for (const entity of allEntities) {
            if (!entity || !entity.entity_id) {
                continue;
            }

            // Keep entities currently referenced by curations
            if (linkedEntityIds.has(entity.entity_id)) {
                continue;
            }

            // Keep local working states to avoid data loss
            const syncStatus = entity.sync?.status;
            if (syncStatus === 'pending' || syncStatus === 'conflict') {
                continue;
            }

            await window.DataStore.db.entities.delete(entity.id);
            removed++;
        }

        if (removed > 0) {
            this.log.info(`🧹 Pruned ${removed} unlinked synced entities from IndexedDB`);
        }

        return removed;
    }

    /**
     * Interpreta o retorno tri-state de processServerCuration.
     * @returns {{ pulled: boolean, failed: boolean }}
     */
    interpretPullResult(saved) {
        return {
            pulled: saved === PULL_RESULT.APPLIED,
            failed: saved === PULL_RESULT.FAILED,
        };
    }

    /**
     * Continua um walk por cursor SOMENTE com cursor presente e página não
     * vazia. Página curta NÃO termina: com tipos mistos de _id, a cauda curta
     * de um segmento é seguida pelo próximo (string → ObjectId).
     */
    shouldContinuePull(items, afterId) {
        return Boolean(afterId) && Array.isArray(items) && items.length > 0;
    }

    /**
     * Pull only entities linked to curations from server
     */
    async pullLinkedEntities() {
        try {
            const linkedEntityIds = await this.collectLinkedEntityIdsFromCurations();
            this.log.debug(`⬇️ Pulling entidades vinculadas (${linkedEntityIds.size} ids locais)`);

            // Watermark no INÍCIO (mesma regra do pullCurations): edições de
            // outro device DURANTE o pull voltam no próximo ?since
            const entityPullStartedAt = new Date().toISOString();
            const since = this.stats.lastEntityPullAt;
            let totalPulled = 0;

            // FAST PATH: filtro `ids` do servidor — busca SÓ as entidades
            // vinculadas a curadorias locais (1-2 requests) em vez de paginar
            // as ~21.6k do acervo (108 requests × pacing = minutos de sync,
            // e o watermark nunca salvava se o usuário fechasse antes do fim)
            const idList = Array.from(linkedEntityIds);
            if (idList.length) {
                // Duas passadas, porque `?since` responde a duas perguntas
                // diferentes e só uma delas é incremental:
                //
                //   BACKFILL — vinculadas que NÃO existem no cache local.
                //     Precisam ser buscadas SEM `since`. O filtro é por
                //     updatedAt, então uma entidade antiga e nunca puxada ficava
                //     excluída PARA SEMPRE: era a causa das "curadorias órfãs"
                //     que apareciam em todo boot ("27 issues found, 0 repaired").
                //     A referência é válida no servidor (verificado: 1035/1035
                //     existem) e a entidade simplesmente nunca chegava ao cache.
                //   REFRESH — as já presentes: aí sim só o que mudou.
                const localIds = await this.collectLocalEntityIds(idList);
                const missingIds = idList.filter((id) => !localIds.has(id));
                const refreshIds = idList.filter((id) => localIds.has(id));

                if (missingIds.length) {
                    this.log.info(
                        `⬇️ Backfill de ${missingIds.length} entidade(s) vinculada(s) ausente(s) no cache local (sem filtro incremental)`
                    );
                }

                // Lotes por CONTAGEM **e TAMANHO DE URL** (RequestChunking): o
                // cap do servidor é 500 ids, mas 500 ids longos (overture_… tem
                // 38 chars) produzem ~21KB de URL e o edge responde `414 URI Too
                // Long`. Como a resposta de erro não traz CORS, o browser
                // reportava "bloqueado por CORS" e o pull falhava inteiro.
                // Falha de um chunk não derruba o pull: loga e segue.
                totalPulled += await this.pullEntityIdBatches(missingIds, null);
                totalPulled += await this.pullEntityIdBatches(refreshIds, since);
            }

            // FALLBACK (sem ids locais): paginação por CURSOR como antes
            if (!idList.length) {
                const batchLimit = 200;
                let afterId = null;
                let hasMore = true;

                while (hasMore) {
                    const params = { limit: batchLimit };
                    if (since) {
                        params.since = since;
                    }
                    if (afterId) {
                        params.after_id = afterId;
                    }
                    const response = await window.ApiService.listEntities(params);
                    const items = response.items || [];
                    if (!items.length) {
                        hasMore = false;
                        break;
                    }
                    for (const serverEntity of items) {
                        // curation.entity_id pode referenciar slug OU _id (hex) — aceitar ambos
                        const slug = serverEntity.entity_id;
                        const oid = typeof serverEntity._id === 'object'
                            ? String(serverEntity._id?.$oid || '')
                            : String(serverEntity._id || '');
                        const id = typeof serverEntity.id === 'object'
                            ? String(serverEntity.id?.$oid || '')
                            : String(serverEntity.id || '');
                        if (linkedEntityIds.has(slug) || linkedEntityIds.has(oid) || linkedEntityIds.has(id)) {
                            await this.processServerEntity(serverEntity);
                            totalPulled++;
                        }
                    }
                    const last = items[items.length - 1];
                    const rawId = last?._id ?? last?.id ?? '';
                    afterId = typeof rawId === 'object'
                        ? String(rawId?.$oid || '')
                        : String(rawId || '');
                    if (!this.shouldContinuePull(items, afterId)) {
                        hasMore = false;
                    } else {
                        const delayMs = window.AppConfig?.api?.backend?.syncBatchDelayMs || 200;
                        await new Promise(resolve => setTimeout(resolve, delayMs));
                    }
                }
            }

            await this.pruneUnlinkedSyncedEntities(linkedEntityIds);

            this.stats.entitiesPulled = totalPulled;
            this.stats.lastPullAt = new Date().toISOString();
            this.stats.lastEntityPullAt = entityPullStartedAt;
            await this.saveSyncMetadata();
        } catch (error) {
            this.log.error('Failed to pull linked entities:', error);
            throw error;
        }
    }

    /**
     * Ids vinculados que já existem no cache local.
     *
     * Consulta INDEXADA em lotes (`where('entity_id').anyOf`) em vez de carregar
     * a tabela inteira — o cache local pode ter milhares de entidades e o pull
     * roda a cada ciclo.
     *
     * @param {string[]} ids
     * @returns {Promise<Set<string>>}
     */
    async collectLocalEntityIds(ids) {
        const found = new Set();
        const CHUNK = 500;
        for (let i = 0; i < ids.length; i += CHUNK) {
            const rows = await window.DataStore.db.entities
                .where('entity_id')
                .anyOf(ids.slice(i, i + CHUNK))
                .toArray();
            for (const row of rows) {
                if (row && row.entity_id) found.add(row.entity_id);
            }
        }
        return found;
    }

    /**
     * Busca lotes de entidades por `?ids=` e persiste cada uma.
     *
     * @param {string[]} ids
     * @param {string|null} since  Watermark incremental; `null` = sem filtro
     *                             (usado no backfill de ausentes no cache).
     * @returns {Promise<number>} quantas foram processadas
     */
    async pullEntityIdBatches(ids, since) {
        if (!ids || !ids.length) return 0;

        const chunks = window.RequestChunking.chunkIds(ids);
        let pulled = 0;

        for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i];
            // `ids` vai como ARRAY: o ApiService envia o parâmetro repetido
            // (?ids=a&ids=b). Um id pode conter vírgula (rest_<slug>_<lat>,<lng>),
            // então juntar num CSV fazia o servidor fragmentar o id e nunca
            // devolver a entidade.
            const params = { limit: chunk.length, ids: chunk };
            if (since) {
                params.since = since;
            }
            try {
                const response = await window.ApiService.listEntities(params);
                for (const serverEntity of response.items || []) {
                    await this.processServerEntity(serverEntity);
                    pulled++;
                }
            } catch (chunkError) {
                this.stats.failed++;
                this.log.warn(
                    `Chunk ${i + 1}/${chunks.length} do pull de entities falhou (${chunkError?.message}) — será re-tentado no próximo sync`
                );
            }
        }

        return pulled;
    }

    /**
     * Process a server entity (compare version and update if needed)
     */
    async processServerEntity(serverEntity) {
        try {
            // Get local entity
            const localEntity = await window.DataStore.getEntity(serverEntity.entity_id);

            if (!localEntity) {
                // New entity from server - save locally
                await window.DataStore.db.entities.put({
                    ...serverEntity,
                    sync: {
                        serverId: serverEntity._id || null,
                        status: 'synced',
                        lastSyncedAt: new Date().toISOString()
                    }
                });
                this.log.debug(`Created local entity: ${serverEntity.name}`);
            } else {
                // Entity exists - compare versions
                const serverVersion = serverEntity.version || 0;
                const localVersion = localEntity.version || 0;
                const localStatus = localEntity.sync?.status;

                // P7b fix: nunca sobrescrever mudanças locais não enviadas
                if (localStatus === 'pending' || localStatus === 'conflict') {
                    this.log.debug(`Local entity pending/conflict — mantendo local: ${serverEntity.name}`);
                    return;
                }

                if (serverVersion > localVersion) {
                    // Server is newer - update local
                    await window.DataStore.db.entities.put({
                        ...serverEntity,
                        id: localEntity.id, // ✅ Critical: Use local primary key to update existing record
                        sync: {
                            serverId: serverEntity._id || localEntity.sync?.serverId || null,
                            status: 'synced',
                            lastSyncedAt: new Date().toISOString()
                        }
                    });
                    this.log.debug(`Updated local entity: ${serverEntity.name} (v${localVersion} → v${serverVersion})`);
                } else if (localVersion > serverVersion) {
                    // Local is newer - mark for push
                    await window.DataStore.db.entities.update(localEntity.id, {
                        sync: {
                            ...(localEntity.sync || {}),
                            status: 'pending'
                        }
                    });
                    this.log.debug(`Local entity newer: ${serverEntity.name} (v${localVersion} > v${serverVersion})`);
                }
                // If versions equal, already synced
            }
        } catch (error) {
            this.log.error('Failed to process server entity:', error);
        }
    }

    /**
     * Pull curations from server
     */
    async pullCurations() {
        try {
            // ✅ INCREMENTAL SYNC: Only fetch curations updated after last pull
            // Watermark capturado no INÍCIO do pull: docs atualizados por outro
            // device DURANTE o pull têm updatedAt >= este instante e voltam no
            // próximo ?since — salvar o watermark do FIM perdia essas edições
            // para sempre (janela alargada pelo pacing de 200ms por página)
            const pullStartedAt = new Date().toISOString();
            const since = this.stats.lastCurationPullAt;

            // Retry da QUARENTENA: itens que falharam no pull anterior são
            // re-tentados por point-query (o ?since os excluiria para sempre)
            const quarantined = this.stats.failedCurationIds || [];
            if (quarantined.length) {
                this.log.info(`Re-tentando ${quarantined.length} item(ns) em quarentena`);
                const stillFailed = [];
                for (const cid of quarantined) {
                    if (!cid) continue;  // id inválido nunca entra
                    // pacing SEMPRE (o continue de 404 não pode virar rajada)
                    const delayMs = window.AppConfig?.api?.backend?.syncBatchDelayMs || 200;
                    await new Promise(resolve => setTimeout(resolve, delayMs));
                    try {
                        const doc = await window.ApiService.getCuration(cid);
                        if (!doc) {
                            // 404/deletada no servidor: nada a re-tentar
                            this.log.debug(`Quarentena: ${cid} não existe mais no servidor — resolvida`);
                            continue;
                        }
                        if (this.interpretPullResult(
                            await this.processServerCuration(doc)
                        ).failed) {
                            stillFailed.push(cid);
                        }
                    } catch (e) {
                        // 404 (deletada/inexistente) RESOLVE a quarentena —
                        // getCuration lança em 404, mas o ApiService reescreve
                        // a mensagem para 'Resource not found'
                        if (e?.status === 404) {
                            this.log.debug(`Quarentena: ${cid} 404 no servidor — resolvida`);
                            continue;
                        }
                        stillFailed.push(cid);
                    }
                }
                this.stats.failedCurationIds = stillFailed;
                await this.saveSyncMetadata();
            }

            if (since) {
                this.log.info(`⏱️ Incremental sync: fetching curations updated after ${since}`);
            } else {
                this.log.info('⬇️ Full sync: fetching all curations');
            }

            let afterId = null;
            let totalPulled = 0;
            let totalProcessed = 0;
            let allApplied = true;  // item que falhou localmente NÃO avança o watermark
            let hasMore = true;
            let batchCount = 0;

            while (hasMore) {
                batchCount++;

                // Cursor (after_id) em vez de offset: o offset pagava um
                // count_documents real + skip crescente (~11.5k walks de
                // índice por full sync) e 500ms de sleep por página
                const params = { limit: this.config.batchSize, include_deleted: true };
                if (since) {
                    params.since = since;
                }
                if (afterId) {
                    params.after_id = afterId;
                }

                this.log.debug(`Fetching batch ${batchCount}: after_id=${afterId}, limit=${this.config.batchSize}`);

                const response = await window.ApiService.listCurations(params);

                if (!response.items || response.items.length === 0) {
                    this.log.debug(`No more curations to fetch (batch ${batchCount})`);
                    hasMore = false;
                    break;
                }

                this.log.debug(`Received ${response.items.length} curations in batch ${batchCount}`);

                // Process each curation
                for (const serverCuration of response.items) {
                    totalProcessed++;
                    const saved = await this.processServerCuration(serverCuration);
                    const outcome = this.interpretPullResult(saved);
                    if (outcome.pulled) {
                        totalPulled++;
                    } else if (outcome.failed) {
                        allApplied = false;  // falha REAL de aplicação: quarentena
                        this.stats.failedCurationIds = this.stats.failedCurationIds || [];
                        if (!this.stats.failedCurationIds.includes(serverCuration.curation_id)) {
                            this.stats.failedCurationIds.push(serverCuration.curation_id);
                        }
                    }
                    // 'noop' = já processado com sucesso (up-to-date/pending/
                    // local-newer) — avança o watermark normalmente
                }

                this.log.debug(`Processed ${response.items.length} curations, ${totalPulled} saved so far`);

                const last = response.items[response.items.length - 1];
                const rawId = last?._id ?? last?.curation_id ?? '';
                afterId = typeof rawId === 'object'
                    ? String(rawId?.$oid || '')
                    : String(rawId || '');

                if (!this.shouldContinuePull(response.items, afterId)) {
                    hasMore = false;
                } else {
                    // pacing: evita rajada que estoura o rate limit 300/min
                    const delayMs = window.AppConfig?.api?.backend?.syncBatchDelayMs || 200;
                    await new Promise(resolve => setTimeout(resolve, delayMs));
                }
            }

            this.stats.curationsPulled = totalPulled;
            this.stats.lastPullAt = new Date().toISOString();

            // P7a fix: avança o marcador SEMPRE que a paginação completar com sucesso —
            // se não avançar quando não há mudanças, o próximo pull faz full scan
            // Quarentena + avanço: itens que FALHARAM são registrados em
            // stats.failedCurationIds e re-tentados por point-query no
            // próximo pull — o watermark avança SEMPRE (um item
            // permanentemente falho não pode congelar o ?since e virar
            // re-scan ilimitado da janela inteira)
            if (!allApplied) {
                this.log.warn('Pull com falhas de aplicação — itens em quarentena serão re-tentados');
            }
            this.stats.lastCurationPullAt = pullStartedAt;

            await this.saveSyncMetadata();

            this.log.info(`✅ Pulled ${totalPulled} curations (${totalProcessed} processed in ${batchCount} batches)`);
        } catch (error) {
            this.log.error('Failed to pull curations:', error);
            this.log.error('Error details:', error.message);
            this.log.error('Stack:', error.stack);
            throw error;
        }
    }


    /**
     * Process a server curation (compare version and update if needed).
     * CONTRATO TRI-STATE do retorno (o caller decide o watermark):
     * - 'applied': doc local criado/atualizado/deletado — conta em totalPulled
     * - 'noop':    nada a fazer (up-to-date, pending local, inválido) — o
     *              watermark avança normalmente
     * - 'failed':  falha REAL de aplicação local — o watermark NÃO avança
     *              (senão o item nunca seria re-puxado pelo ?since)
     */
    async processServerCuration(serverCuration) {
        try {
            if (!serverCuration || !serverCuration.curation_id) {
                this.log.warn('Invalid curation received (missing curation_id):', serverCuration);
                return PULL_RESULT.FAILED;  // quarentena: doc malformado não é 'nada a fazer'
            }

            const localCuration = await window.DataStore.getCuration(serverCuration.curation_id);

            // P7b guard PRIMEIRO: edição local não enviada (pending/conflict)
            // NUNCA é destruída — nem pela propagação de deleção do servidor
            const localPending = localCuration?.sync?.status;
            if (localPending === 'pending' || localPending === 'conflict') {
                this.log.debug(`Local curation pending/conflict — mantendo local: ${serverCuration.curation_id}`);
                return PULL_RESULT.NOOP;
            }

            // NORMALIZE: Ensure top-level curator_id exists for Dexie filtering
            // IMPORTANT: We do this before the version check to ensure older local records are corrected
            const normalizedCuration = { ...serverCuration };
            if (!normalizedCuration.curator_id && normalizedCuration.curator && normalizedCuration.curator.id) {
                normalizedCuration.curator_id = normalizedCuration.curator.id;
            }

            if (!localCuration) {
                // If the server says it's deleted but we don't have it, just skip
                if (serverCuration.status === 'deleted') {
                    this.log.debug(`Skipping deleted curation from server: ${serverCuration.curation_id}`);
                    return PULL_RESULT.NOOP;
                }

                // New curation from server
                await window.DataStore.db.curations.put({
                    ...normalizedCuration,
                    sync: {
                        serverId: serverCuration._id || null,
                        status: 'synced',
                        lastSyncedAt: new Date().toISOString()
                    }
                });
                this.log.debug(`Created local curation: ${serverCuration.curation_id}`);
                return PULL_RESULT.APPLIED;
            } else {
                // If server says it's deleted, remove it locally
                if (serverCuration.status === 'deleted') {
                    await window.DataStore.db.curations.delete(localCuration.id);
                    this.stats.curationsDeletedThisCycle = this.stats.curationsDeletedThisCycle || [];
                    if (!this.stats.curationsDeletedThisCycle.includes(serverCuration.curation_id)) {
                        this.stats.curationsDeletedThisCycle.push(serverCuration.curation_id);
                    }
                    this.log.debug(`Deleted local curation (server mark as deleted): ${serverCuration.curation_id}`);
                    return PULL_RESULT.APPLIED;
                }

                const serverVersion = Number(serverCuration.version) || 0;
                const localVersion = Number(localCuration.version) || 0;

                if (serverVersion > localVersion) {
                    await window.DataStore.db.curations.put({
                        ...normalizedCuration,
                        id: localCuration.id, // ✅ Critical: Use local primary key
                        sync: {
                            serverId: serverCuration._id || localCuration.sync?.serverId || null,
                            status: 'synced',
                            lastSyncedAt: new Date().toISOString()
                        }
                    });
                    this.log.debug(`Updated local curation: ${serverCuration.curation_id} (force update for normalization or version)`);
                    return PULL_RESULT.APPLIED;
                } else if (localVersion > serverVersion) {
                    // Mark as pending for push
                    const current = await window.DataStore.db.curations
                        .where('curation_id')
                        .equals(serverCuration.curation_id)
                        .first();

                    if (current && current.id) {
                        await window.DataStore.db.curations.update(current.id, {
                            sync: {
                                ...(current.sync || {}),
                                status: 'pending'
                            }
                        });
                        this.log.debug(`Local curation newer: ${serverCuration.curation_id}`);
                    }
                    return PULL_RESULT.NOOP;  // local vai para push — não é falha de aplicação
                } else {
                    // Versões iguais: repara SÓ o curator_id ausente (legado)
                    // — sem clobber de conteúdo mais novo
                    if (!localCuration.curator_id && normalizedCuration.curator_id) {
                        await window.DataStore.db.curations.update(localCuration.id, {
                            curator_id: normalizedCuration.curator_id,
                        });
                        this.log.debug(`Curation curator_id repaired: ${serverCuration.curation_id}`);
                        return PULL_RESULT.APPLIED;
                    }
                    // Same version, no action needed
                    this.log.debug(`Curation up to date: ${serverCuration.curation_id}`);
                    return PULL_RESULT.NOOP;  // já atualizado — não bloqueia o watermark
                }
            }
        } catch (error) {
            this.log.error(`Failed to process curation ${serverCuration?.curation_id}:`, error);
            this.log.error('Error details:', error.message);
            // Don't throw - continue processing other curations.
            // 'failed' (não false): o caller usa comparação ESTRITA — um
            // booleano cairia entre os ramos e avançaria o watermark
            return PULL_RESULT.FAILED;
        }
    }

    /**
     * Push pending entities to server
     */
    async pushEntities() {
        try {
            this.log.debug('⬆️ Pushing pending entities to server...');

            // P2 fix: deleções locais (docs já removidos do IndexedDB) via syncQueue
            // Delete de entity agora é admin-only com 409 quando há curadorias
            // ativas (2026-08-15) — 403 é permanente (sai da fila + restaura a
            // entity local); 409 para de retry automático após 3 tentativas e
            // notifica (antes: retry infinito com só log.warn, sem UI).
            const deleteOps = await window.DataStore.db.syncQueue.where('action').equals('delete').toArray();
            for (const op of deleteOps) {
                const retryCount = op.retryCount || 0;
                const lastError = String(op.lastError || '');
                if (retryCount >= 3 && lastError.includes('409')) {
                    this.log.warn(`Delete de ${op.entity_id} estagnado (409 após ${retryCount} tentativas) — aguardando ação do usuário`);
                    continue;
                }
                this.stats.attempted++;
                try {
                    await window.ApiService.deleteEntity(op.entity_id);
                    await window.DataStore.removeFromSyncQueue(op.id);
                    this.log.debug(`✅ Deletado no servidor: ${op.entity_id}`);
                } catch (error) {
                    const status = error?.status;
                    const msg = String(error?.message || '');
                    if (status === 404 || msg.includes('404') || msg.includes('not found')) {
                        // já não existe no servidor — tira da fila
                        this.stats.skipped++;
                        await window.DataStore.removeFromSyncQueue(op.id);
                    } else if (status === 403 || msg.includes('403') || msg.includes('forbidden')) {
                        // permissão permanente: o servidor nunca vai aceitar —
                        // sai da fila e a entity volta a existir localmente
                        this.stats.failed++;
                        this.log.warn(`Delete de ${op.entity_id} recusado (403) — entity restaurada localmente`);
                        await window.DataStore.removeFromSyncQueue(op.id);
                        try {
                            const serverEntity = await window.ApiService.getEntity(op.entity_id);
                            if (serverEntity) {
                                await window.DataStore.db.entities.put({
                                    ...serverEntity,
                                    sync: {
                                        serverId: serverEntity._id || null,
                                        status: 'synced',
                                        lastSyncedAt: new Date().toISOString()
                                    }
                                });
                            }
                        } catch (refetchError) {
                            this.log.warn(`Entity ${op.entity_id} não re-materializável: ${refetchError?.message}`);
                        }
                        window.uiUtils?.showNotification?.(`Delete not authorized for ${op.entity_id} — entity restored`, 'error');
                    } else if (status === 409 || msg.includes('409')) {
                        // bloqueio por curadorias ativas: retry controlado
                        this.stats.failed++;
                        const next = retryCount + 1;
                        await window.DataStore.db.syncQueue.update(op.id, { retryCount: next, lastError: msg });
                        if (next >= 3) {
                            this.log.error(`Delete de ${op.entity_id} bloqueado (409) após ${next} tentativas — sem retry automático`);
                            window.uiUtils?.showNotification?.(`Cannot delete ${op.entity_id}: ${msg}`, 'error');
                        } else {
                            this.log.warn(`Falha ao deletar ${op.entity_id}: ${msg} (tentativa ${next}/3)`);
                        }
                    } else {
                        this.stats.failed++;
                        this.log.warn(`Falha ao deletar ${op.entity_id}: ${msg}`);
                    }
                }
            }

            const pendingEntities = await window.DataStore.db.entities
                .where('sync.status').equals('pending')
                .toArray();

            if (pendingEntities.length === 0) {
                this.log.debug('No pending entities to push');
                return;
            }

            let pushed = 0;
            let conflicts = 0;

            // ── Fast path: bulk upsert for NEW items (no serverId yet) ──────────
            const newEntities = pendingEntities.filter(e => !e.sync?.serverId);
            const existingEntities = pendingEntities.filter(e => !!e.sync?.serverId);

            if (newEntities.length > 0) {
                this.log.debug(`Bulk creating ${newEntities.length} new entities...`);
                const payloads = newEntities.map(e => this.cleanEntityForSync(e));
                let bulkResult;
                try {
                    bulkResult = await window.ApiService.bulkUpsertEntities(payloads);
                } catch (bulkErr) {
                    this.log.error('Bulk entity push failed, falling back to individual creates:', bulkErr);
                    bulkResult = { errors: newEntities.map((_, i) => ({ index: i, error: String(bulkErr) })) };
                }

                const errorIndexes = new Set((bulkResult.errors || []).map(e => e.index));
                this.stats.attempted += newEntities.length;

                for (let i = 0; i < newEntities.length; i++) {
                    const entity = newEntities[i];
                    if (errorIndexes.has(i)) {
                        this.stats.failed++;
                        this.log.warn(`Bulk create failed for entity ${entity.entity_id}: ${bulkResult.errors.find(e => e.index === i)?.error}`);
                        // Leave as pending — will retry on next sync
                    } else {
                        await window.DataStore.db.entities.update(entity.id, {
                            sync: {
                                ...(entity.sync || {}),
                                serverId: entity.entity_id,
                                status: 'synced',
                                lastSyncedAt: new Date().toISOString()
                            }
                        });
                        // limpa a syncQueue correspondente (senão acumula para sempre)
                        await window.DataStore.db.syncQueue.where('entity_id').equals(entity.entity_id).delete();
                        pushed++;
                    }
                }

                this.log.debug(`✅ Bulk pushed ${bulkResult.created || 0} created, ${bulkResult.updated || 0} updated entities`);
            }

            // ── Careful path: PATCH em chunks paralelos (P5 — antes era serial, 1 request por vez) ─
            const PATCH_CHUNK = 4;
            this.stats.attempted += existingEntities.length;
            for (let i = 0; i < existingEntities.length; i += PATCH_CHUNK) {
                const results = await Promise.all(
                    existingEntities.slice(i, i + PATCH_CHUNK).map(e => this.pushExistingEntity(e))
                );
                for (const r of results) {
                    if (r === 'pushed') pushed++;
                    else if (r === 'conflict') conflicts++;
                    else if (r === 'failed') this.stats.failed++;
                    else if (r === 'skipped') this.stats.skipped++;
                }
            }

            this.stats.entitiesPushed = pushed;
            this.stats.conflicts += conflicts;
            this.stats.cycleConflicts += conflicts;
            this.stats.lastPushAt = new Date().toISOString();
            await this.saveSyncMetadata();

            this.log.debug(`✅ Pushed ${pushed} entities, ${conflicts} conflicts`);
        } catch (error) {
            this.log.error('Failed to push entities:', error);
            throw error;
        }
    }

    /**
     * Push de UMA entidade existente (PATCH com If-Match + auto-resolve de conflito).
     * Extraído do loop serial para permitir chunks paralelos (P5).
     * @returns {Promise<'pushed'|'conflict'|'skipped'|'failed'>}
     */
    async pushExistingEntity(entity) {
        try {
            const changedFields = this.extractChangedFields(entity);

            const hasChanges = Object.keys(changedFields).some(
                key => !['entity_id', 'curation_id', 'version'].includes(key)
            );

            if (!hasChanges) {
                this.log.debug(`No changes for entity ${entity.name}, skipping`);
                await window.DataStore.db.entities.update(entity.id, {
                    sync: { ...(entity.sync || {}), status: 'synced' }
                });
                return 'skipped';
            }

            const updated = await window.ApiService.updateEntity(
                entity.entity_id,
                changedFields,
                entity.version
            );

            await this.storeItemState('entity', entity.id, updated);
            await window.DataStore.db.entities.update(entity.id, {
                version: updated.version,
                sync: {
                    ...(entity.sync || {}),
                    status: 'synced',
                    lastSyncedAt: new Date().toISOString()
                }
            });
            await window.DataStore.db.syncQueue.where('entity_id').equals(entity.entity_id).delete();
            this.log.debug(`✅ Pushed entity ${entity.name} (${Object.keys(changedFields).length} fields)`);
            return 'pushed';
        } catch (error) {
            const msg = String(error?.message || error || '');
            if (msg.includes('already exists')) {
                this.log.warn(`Entity ${entity.name} already exists on server, marking as synced`);
                await window.DataStore.db.entities.update(entity.id, {
                    sync: {
                        ...(entity.sync || {}),
                        status: 'synced',
                        lastSyncedAt: new Date().toISOString()
                    }
                });
                return 'pushed';
            }

            if (this.isVersionConflictError(error)) {
                const resolved = await this.tryResolveEntityVersionConflict(entity);
                if (resolved) { return 'pushed'; }

                await window.DataStore.db.entities.update(entity.id, {
                    sync: { ...(entity.sync || {}), status: 'conflict' }
                });
                this.log.warn(`Conflict detected for entity: ${entity.name}`);
                this.emitSyncEvent('sync-conflict', { type: 'entity', id: entity.entity_id, name: entity.name });
                return 'conflict';
            }

            this.log.warn(`Push failed for entity ${entity.name}: ${msg}`);
            return PULL_RESULT.FAILED;
        }
    }

    /**
     * Push pending curations to server
     */
    async pushCurations() {
        try {
            this.log.debug('⬆️ Pushing pending curations to server...');

            const pendingCurations = await window.DataStore.db.curations
                .where('sync.status').equals('pending')
                .toArray();

            if (pendingCurations.length === 0) {
                this.log.debug('No pending curations to push');
                return;
            }

            let pushed = 0;
            let conflicts = 0;

            // ── Fast path: bulk upsert for items without a known serverId ────────
            // The server bulk endpoint does a true upsert (create OR update), so
            // it handles the "might already exist on server" ambiguity automatically.
            const noServerIdCurations = pendingCurations.filter(c => !c.sync?.serverId);
            const hasServerIdCurations = pendingCurations.filter(c => !!c.sync?.serverId);

            if (noServerIdCurations.length > 0) {
                this.log.debug(`Bulk upserting ${noServerIdCurations.length} curations (no serverId)...`);
                const payloads = noServerIdCurations.map(c => this.cleanCurationForSync(c));
                let bulkResult;
                try {
                    bulkResult = await window.ApiService.bulkUpsertCurations(payloads);
                } catch (bulkErr) {
                    this.log.error('Bulk curation push failed, will retry individually next sync:', bulkErr);
                    bulkResult = { errors: noServerIdCurations.map((_, i) => ({ index: i, error: String(bulkErr) })) };
                }

                const errorIndexes = new Set((bulkResult.errors || []).map(e => e.index));
                this.stats.attempted += noServerIdCurations.length;

                for (let i = 0; i < noServerIdCurations.length; i++) {
                    const curation = noServerIdCurations[i];
                    if (errorIndexes.has(i)) {
                        this.stats.failed++;
                        this.log.warn(`Bulk upsert failed for curation ${curation.curation_id}: ${bulkResult.errors.find(e => e.index === i)?.error}`);
                        // Leave as pending — will retry next sync
                    } else {
                        await window.DataStore.db.curations.update(curation.id, {
                            sync: {
                                ...(curation.sync || {}),
                                serverId: curation.curation_id,
                                status: 'synced',
                                lastSyncedAt: new Date().toISOString()
                            }
                        });
                        // limpa a syncQueue do item empurrado (senão acumula
                        // snapshots inteiros para sempre — storage creep)
                        await this._clearCurationQueueRows(curation.curation_id);
                        pushed++;
                    }
                }

                this.log.debug(`✅ Bulk pushed ${bulkResult.created || 0} created, ${bulkResult.updated || 0} updated curations`);
            }

            // ── Careful path: PATCH em chunks paralelos (P5 — antes era serial) ─
            const PATCH_CHUNK = 4;
            this.stats.attempted += hasServerIdCurations.length;
            for (let i = 0; i < hasServerIdCurations.length; i += PATCH_CHUNK) {
                const results = await Promise.all(
                    hasServerIdCurations.slice(i, i + PATCH_CHUNK).map(c => this.pushExistingCuration(c))
                );
                for (const r of results) {
                    if (r === 'pushed') pushed++;
                    else if (r === 'conflict') conflicts++;
                    else if (r === PULL_RESULT.FAILED) this.stats.failed++;
                    else if (r === 'skipped') this.stats.skipped++;
                }
            }

            this.stats.curationsPushed = pushed;
            this.stats.conflicts += conflicts;
            this.stats.cycleConflicts += conflicts;
            this.stats.lastPushAt = new Date().toISOString();
            await this.saveSyncMetadata();

            this.log.debug(`✅ Pushed ${pushed} curations, ${conflicts} conflicts`);
        } catch (error) {
            this.log.error('Failed to push curations:', error);
            throw error;
        }
    }

    /**
     * Remove as linhas da syncQueue de uma curation (type=curation) — o push
     * usa sync.status, não a queue; sem limpeza os snapshots inteiros
     * acumulam para sempre e poluem getStats().pendingSync.
     */
    async _clearCurationQueueRows(curationId) {
        try {
            await window.DataStore.db.syncQueue
                .where('entity_id').equals(curationId).delete();
        } catch (error) {
            this.log.warn(`Failed to clean syncQueue rows for ${curationId}:`, error);
        }
    }

    /**
     * Push de UMA curation existente (PATCH com If-Match + auto-resolve de conflito).
     * Extraído do loop serial para permitir chunks paralelos (P5).
     * @returns {Promise<'pushed'|'conflict'|'skipped'|'failed'>}
     */
    async pushExistingCuration(curation) {
        try {
            const changedFields = this.extractChangedFields(curation);

            const hasChanges = Object.keys(changedFields).some(
                key => !['curation_id', 'version'].includes(key)
            );

            if (!hasChanges) {
                this.log.debug(`No changes for curation ${curation.curation_id}, skipping`);
                await window.DataStore.db.curations.update(curation.id, {
                    sync: {
                        ...(curation.sync || {}),
                        status: 'synced',
                        lastSyncedAt: new Date().toISOString()
                    }
                });
                await this._clearCurationQueueRows(curation.curation_id);
                return 'skipped';
            }

            const updated = await window.ApiService.updateCuration(
                curation.curation_id,
                changedFields,
                curation.version || 1
            );

            await this.storeItemState('curation', curation.id, updated);
            await window.DataStore.db.curations.update(curation.id, {
                version: updated.version,
                sync: {
                    ...(curation.sync || {}),
                    status: 'synced',
                    lastSyncedAt: new Date().toISOString()
                }
            });
            await this._clearCurationQueueRows(curation.curation_id);
            this.log.debug(`✅ Pushed curation ${curation.curation_id} (${Object.keys(changedFields).length} fields)`);
            return 'pushed';
        } catch (error) {
            const msg = String(error?.message || error || '');
            if (msg.includes('already exists')) {
                this.log.warn(`Curation ${curation.curation_id} already exists, marking synced`);
                await window.DataStore.db.curations.update(curation.id, {
                    sync: {
                        ...(curation.sync || {}),
                        status: 'synced',
                        lastSyncedAt: new Date().toISOString()
                    }
                });
                await this._clearCurationQueueRows(curation.curation_id);
                return 'pushed';
            }

            if (this.isVersionConflictError(error)) {
                const resolved = await this.tryResolveCurationVersionConflict(curation);
                if (resolved) { return 'pushed'; }

                await window.DataStore.db.curations.update(curation.id, {
                    sync: { ...(curation.sync || {}), status: 'conflict' }
                });
                this.log.warn(`Conflict detected for curation: ${curation.curation_id}`);
                // Emitir o mesmo evento do branch de entity — o badge de
                // conflito do header só reage a 'sync-conflict'; sem isso o
                // conflito de curation fica invisível para o usuário
                this.emitSyncEvent('sync-conflict', {
                    type: 'curation',
                    id: curation.curation_id,
                    name: curation.restaurant_name || curation.name || curation.curation_id
                });
                return 'conflict';
            }

            this.log.error(`Failed to push curation ${curation.curation_id}:`, msg);
            return PULL_RESULT.FAILED;
        }
    }

    /**
     * Get sync status for UI display
     */
    async getSyncStatus() {
        const fallbackStatus = {
            isOnline: this.isOnline,
            isSyncing: this.isSyncing,
            pending: { entities: 0, curations: 0, total: 0 },
            conflicts: { entities: 0, curations: 0, total: 0 },
            lastSync: {
                pull: this.stats.lastPullAt,
                push: this.stats.lastPushAt
            }
        };

        const countBySyncStatus = async (table, statusValue) => {
            // Guard: if table or its backing IndexedDB store doesn't exist, return 0
            if (!table || !table.schema) return 0;

            try {
                return await table.where('sync.status').equals(statusValue).count();
            } catch (indexError) {
                this.log.warn(`Sync status index unavailable for '${statusValue}', using collection scan fallback.`);
                try {
                    return await table
                        .toCollection()
                        .filter((item) => item?.sync?.status === statusValue)
                        .count();
                } catch (scanError) {
                    this.log.warn(`Fallback sync status scan failed for '${statusValue}':`, scanError);
                    return 0;
                }
            }
        };

        try {
            const db = window.DataStore?.db;
            if (!db?.entities?.schema || !db?.curations?.schema) {
                return fallbackStatus;
            }

            const pendingEntities = await countBySyncStatus(db.entities, 'pending');
            const conflictEntities = await countBySyncStatus(db.entities, 'conflict');
            const pendingCurations = await countBySyncStatus(db.curations, 'pending');
            const conflictCurations = await countBySyncStatus(db.curations, 'conflict');

            return {
                isOnline: this.isOnline,
                isSyncing: this.isSyncing,
                pending: {
                    entities: pendingEntities,
                    curations: pendingCurations,
                    total: pendingEntities + pendingCurations
                },
                conflicts: {
                    entities: conflictEntities,
                    curations: conflictCurations,
                    total: conflictEntities + conflictCurations
                },
                lastSync: {
                    pull: this.stats.lastPullAt,
                    push: this.stats.lastPushAt
                },
                // Contadores do último ciclo — alimentam o badge 'Partial'
                lastCycle: this.stats.lastCycle
            };
        } catch (error) {
            this.log.error('Failed to get sync status:', error);
            return fallbackStatus;
        }
    }

    /**
     * Reset all sync metadata (timestamps) to force a full re-pull on next sync
     */
    async resetSyncMetadata() {
        try {
            this.log.info('🔄 Resetting sync metadata...');

            // Reset local stats
            this.stats.lastPullAt = null;
            this.stats.lastEntityPullAt = null;
            this.stats.lastCurationPullAt = null;
            this.stats.lastPushAt = null;

            // Save to database
            await this.saveSyncMetadata();

            this.log.info('✅ Sync metadata reset successfully');
            return true;
        } catch (error) {
            this.log.error('Failed to reset sync metadata:', error);
            return false;
        }
    }

    /**
     * Get all items with conflicts
     */
    async getConflicts() {
        try {
            const conflictEntities = await window.DataStore.db.entities
                .where('sync.status').equals('conflict')
                .toArray();

            const conflictCurations = await window.DataStore.db.curations
                .where('sync.status').equals('conflict')
                .toArray();

            return {
                entities: conflictEntities,
                curations: conflictCurations
            };
        } catch (error) {
            this.log.error('Failed to get conflicts:', error);
            return { entities: [], curations: [] };
        }
    }

    /**
     * Helper to clean up any duplicate records causing sync issues
     * @param {string} type - 'entity' or 'curation'
     * @param {string} id - Business ID string
     * @returns {Promise<Object>} - The surviving record to use as base mechanism
     */
    async cleanupDuplicates(type, id) {
        const table = type === 'entity' ? window.DataStore.db.entities : window.DataStore.db.curations;
        const keyField = type === 'entity' ? 'entity_id' : 'curation_id';

        const records = await table.where(keyField).equals(id).toArray();

        if (records.length <= 1) return records[0];

        this.log.warn(`Found ${records.length} duplicates for ${type} ${id}. Cleaning up...`);

        // Keep the one with the lowest ID (oldest) as it's likely the original
        // Or keep the one that is NOT 'synced' if we want to resolve conflict? 
        // Actually, simple FIFO by numeric ID is safest for Dexie.
        records.sort((a, b) => a.id - b.id);

        const survivor = records[0];
        const toDelete = records.slice(1);

        await table.bulkDelete(toDelete.map(r => r.id));
        this.log.info(`Deleted ${toDelete.length} duplicates, keeping id=${survivor.id}`);

        return survivor;
    }

    /**
     * Resolve conflict by choosing local or server version
     * @param {string} type - 'entity' or 'curation'
     * @param {string} id - entity_id or curation_id
     * @param {string} resolution - 'local', 'server', or 'merge' (optional if UI modal)
     */
    async resolveConflict(type, id, resolution) {
        try {
            this.log.debug(`Resolving ${type} conflict: ${id}`);

            // Get local and server versions
            let local, server;

            if (type === 'entity') {
                local = await window.DataStore.getEntity(id);
                try {
                    server = await window.ApiService.getEntity(id);
                } catch (error) {
                    this.log.warn(`Server version not found for ${id}, forcing local`);
                    resolution = 'local';
                }
            } else if (type === 'curation') {
                local = await window.DataStore.getCuration(id);
                try {
                    server = await window.ApiService.getCuration(id);
                } catch (error) {
                    this.log.warn(`Server version not found for ${id}, forcing local`);
                    resolution = 'local';
                }
            }

            // If no resolution provided, show UI modal for user to decide
            if (!resolution && window.ConflictResolutionModal) {
                this.log.debug('Showing conflict resolution modal to user');

                resolution = await window.ConflictResolutionModal.show({
                    type,
                    id,
                    local,
                    server
                });

                if (!resolution) {
                    this.log.warn('User cancelled conflict resolution');
                    return; // User cancelled
                }
            }

            // Ensure we are working with a clean state (no duplicates)
            await this.cleanupDuplicates(type, id);

            // Apply resolution
            if (resolution === 'local') {
                // Force push local version to server
                this.log.debug(`Applying local version for ${type} ${id}`);

                if (type === 'entity') {
                    // "Keep Mine": sobrescreve o servidor — mas o servidor EXIGE
                    // If-Match (sem ele retorna 428), então usar a versão do servidor
                    let updated;
                    if (server?.version != null) {
                        updated = await window.ApiService.updateEntity(id, local, server.version);
                    } else {
                        // Ainda não existe no servidor — criar via bulk
                        await window.ApiService.bulkUpsertEntities([this.cleanEntityForSync(local)]);
                        updated = { ...local, version: 1 };
                    }

                    // Store synced state
                    await this.storeItemState('entity', id, updated);

                    const currentEntity = await window.DataStore.db.entities.where('entity_id').equals(id).first();
                    if (currentEntity) {
                        await window.DataStore.db.entities.where('entity_id').equals(id).modify({
                            sync: {
                                ...currentEntity.sync,
                                status: 'synced',
                                lastSyncedAt: new Date().toISOString()
                            },
                            version: updated.version
                        });
                    } else {
                        this.log.warn(`Entity ${id} not found locally after resolution`);
                    }
                } else if (type === 'curation') {
                    // "Keep Mine": o servidor EXIGE If-Match (sem versão
                    // retorna 428) — mesmo contrato do branch de entity
                    let updated;
                    if (server?.version != null) {
                        updated = await window.ApiService.updateCuration(
                            id,
                            local,
                            server.version
                        );
                    } else {
                        // Ainda não existe no servidor — criar via bulk
                        await window.ApiService.bulkUpsertCurations([this.cleanCurationForSync(local)]);
                        updated = { ...local, version: 1 };
                    }

                    await this.storeItemState('curation', id, updated);

                    const currentCuration = await window.DataStore.db.curations.where('curation_id').equals(id).first();
                    if (currentCuration) {
                        await window.DataStore.db.curations.where('curation_id').equals(id).modify({
                            sync: {
                                ...currentCuration.sync,
                                status: 'synced',
                                lastSyncedAt: new Date().toISOString()
                            },
                            version: updated.version
                        });
                    } else {
                        this.log.warn(`Curation ${id} not found locally after resolution`);
                    }
                }

            } else if (resolution === 'server') {
                // Accept server version and overwrite local
                this.log.debug(`Applying server version for ${type} ${id}`);

                if (type === 'entity') {
                    const currentEntity = await window.DataStore.db.entities.where('entity_id').equals(id).first();
                    const entityToSave = {
                        ...server,
                        entity_id: id,  // Preserve local ID
                        sync: {
                            serverId: server._id,
                            status: 'synced',
                            lastSyncedAt: new Date().toISOString()
                        }
                    };

                    if (currentEntity) {
                        entityToSave.id = currentEntity.id; // Preserve local PK
                    }

                    await window.DataStore.db.entities.put(entityToSave);
                    await this.storeItemState('entity', id, server);

                } else if (type === 'curation') {
                    const currentCuration = await window.DataStore.db.curations.where('curation_id').equals(id).first();
                    const curationToSave = {
                        ...server,
                        curation_id: id,  // Preserve local ID
                        sync: {
                            serverId: server._id,
                            status: 'synced',
                            lastSyncedAt: new Date().toISOString()
                        }
                    };

                    if (currentCuration) {
                        curationToSave.id = currentCuration.id; // Preserve local PK
                    }

                    await window.DataStore.db.curations.put(curationToSave);
                    await this.storeItemState('curation', id, server);
                }

            } else if (resolution === 'merge') {
                // Smart merge: take server version but keep local changes using Deep Merge
                this.log.debug(`Merging versions for ${type} ${id}`);

                // Helper for deep merging objects
                const deepMerge = (target, source) => {
                    const output = Object.assign({}, target);
                    if (isObject(target) && isObject(source)) {
                        Object.keys(source).forEach(key => {
                            if (isObject(source[key])) {
                                if (!(key in target))
                                    Object.assign(output, { [key]: source[key] });
                                else
                                    output[key] = deepMerge(target[key], source[key]);
                            } else {
                                Object.assign(output, { [key]: source[key] });
                            }
                        });
                    }
                    return output;
                };

                const isObject = (item) => {
                    return (item && typeof item === 'object' && !Array.isArray(item));
                };

                // Merge: Server is base, Local overrides (deeply)
                const merged = deepMerge(server, local);

                // Ensure critical fields are preserved from server
                merged.version = server.version;
                merged.updatedAt = new Date().toISOString();

                // Remove internal fields
                delete merged._id;
                delete merged._lastSyncedState;

                if (type === 'entity') {
                    const updated = await window.ApiService.updateEntity(
                        id,
                        merged,
                        server.version  // Use server version for optimistic lock
                    );

                    const currentEntity = await window.DataStore.db.entities.where('entity_id').equals(id).first();
                    const entityToSave = {
                        ...updated,
                        entity_id: id,
                        sync: {
                            serverId: updated._id,
                            status: 'synced',
                            lastSyncedAt: new Date().toISOString()
                        }
                    };

                    if (currentEntity) {
                        entityToSave.id = currentEntity.id; // Preserve local PK
                    }

                    await window.DataStore.db.entities.put(entityToSave);
                    await this.storeItemState('entity', id, updated);

                } else if (type === 'curation') {
                    const updated = await window.ApiService.updateCuration(
                        id,
                        merged,
                        server.version
                    );

                    const currentCuration = await window.DataStore.db.curations.where('curation_id').equals(id).first();
                    const curationToSave = {
                        ...updated,
                        curation_id: id,
                        sync: {
                            serverId: updated._id,
                            status: 'synced',
                            lastSyncedAt: new Date().toISOString()
                        }
                    };

                    if (currentCuration) {
                        curationToSave.id = currentCuration.id; // Preserve local PK
                    }

                    await window.DataStore.db.curations.put(curationToSave);
                    await this.storeItemState('curation', id, updated);
                }
            }

            this.log.info(`✅ Conflict resolved: ${type} ${id} → ${resolution}`);

            // Update stats
            this.stats.conflicts = Math.max(0, this.stats.conflicts - 1);
            await this.saveSyncMetadata();

        } catch (error) {
            this.log.error('Failed to resolve conflict:', error);
            throw error;
        }
    }
});

// Export for use in other modules  
console.log('[SyncManagerV3] Exporting class to window.SyncManagerV3');
window.SyncManagerV3 = SyncManagerV3;
console.log('[SyncManagerV3] ✅ Class exported, window.SyncManagerV3 =', typeof window.SyncManagerV3);
