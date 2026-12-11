/**
 * File: apiService.js
 * Purpose: API Service V3 - FastAPI Backend Client with OAuth Authentication
 * Dependencies: AppConfig, Logger, ModuleWrapper, AuthService
 * Last Updated: January 2025
 * 
 * Main Responsibilities:
 * - Handle all V3 API communications with OAuth Bearer token authentication
 * - Implement optimistic locking with If-Match headers
 * - Support entity and curation CRUD operations
 * - Provide AI service integrations (transcribe, concepts, vision)
 * - Provide Google Places integration
 * - Manage error handling and retries
 * - Handle token refresh on 401 errors
 */

const ApiServiceClass = ModuleWrapper.defineClass('ApiServiceClass', class {
    constructor() {
        this.log = Logger.module('ApiService');
        this.baseUrl = AppConfig.api.backend.baseUrl;
        this.timeout = AppConfig.api.backend.timeout;
        this.retryAttempts = AppConfig.api.backend.retryAttempts;
        this.retryDelay = AppConfig.api.backend.retryDelay;
        this.isInitialized = false;
    }

    async initialize() {
        try {
            this.log.debug('🚀 Initializing V3 API Service...');

            if (!this.baseUrl) {
                throw new Error('API base URL not configured');
            }

            // Check if user is authenticated
            if (typeof AuthService !== 'undefined' && AuthService.isAuthenticated()) {
                this.log.debug('✅ User authenticated with OAuth');
            } else {
                this.log.warn('⚠️ No authentication - write operations will fail');
            }

            try {
                await this.getInfo();
                this.log.debug('✅ API connection verified');
            } catch (error) {
                this.log.warn('⚠️ Could not connect to API:', error.message);
            }

            this.isInitialized = true;
            this.log.debug('✅ V3 API Service initialized');
            return this;

        } catch (error) {
            this.log.error('❌ Failed to initialize V3 API Service:', error);
            throw error;
        }
    }

    getAuthHeaders() {
        // Get OAuth token from AuthService
        if (typeof AuthService === 'undefined') {
            this.log.warn('AuthService not available');
            return {};
        }

        const token = AuthService.getToken();
        if (!token) {
            return {};
        }

        return { 'Authorization': `Bearer ${token}` };
    }

    async validateApiKey(apiKey = null) {
        // Deprecated: kept for backward compatibility
        // Now checks if OAuth token is valid
        try {
            if (typeof AuthService === 'undefined') {
                return false;
            }

            return AuthService.isAuthenticated();
        } catch (error) {
            this.log.debug('Validation error:', error);
            return false;
        }
    }

    async request(method, endpoint, options = {}) {
        // Extract endpoint name and query string if present
        const [endpointName, queryString] = endpoint.split('?');
        const endpointPath = AppConfig.api.backend.endpoints[endpointName] || endpointName;
        const fullPath = queryString ? `${endpointPath}?${queryString}` : endpointPath;
        const url = `${this.baseUrl}${fullPath}`;

        // Build headers - don't set Content-Type for FormData (browser sets it with boundary)
        const isFormData = options.body instanceof FormData;
        // Put custom headers FIRST, then auth headers LAST to ensure auth is never overridden
        const headers = {
            ...(options.headers || {}),     // Custom headers first (if any)
            ...this.getAuthHeaders()        // OAuth token LAST - never overridden
        };

        // Only add Content-Type for non-FormData requests
        if (!isFormData && !headers['Content-Type']) {
            headers['Content-Type'] = 'application/json';
        }

        const { headers: _customHeaders, silent, ...restOptions } = options;
        const fetchOptions = {
            method,
            headers,
            // cookie HttpOnly (auth aditivo): o access_token também flui via
            // cookie quando o header Bearer não está — CORS já tem allow_credentials
            credentials: 'include',
            ...restOptions
        };

        this.log.debug(`${method} ${url}`);

        try {
            const response = await fetch(url, fetchOptions);
            if (!response.ok) {
                const shouldRetry = await this.handleErrorResponse(response, { silent });
                if (shouldRetry) {
                    // Token was refreshed, retry with new token
                    this.log.debug('Retrying request with refreshed token...');

                    // Get fresh auth headers AFTER token refresh
                    const freshAuthHeaders = this.getAuthHeaders();
                    this.log.debug('Fresh auth headers:', Object.keys(freshAuthHeaders));

                    // Custom headers first, auth LAST
                    const retryHeaders = {
                        ...(options.headers || {}),
                        ...freshAuthHeaders  // Fresh OAuth token LAST
                    };

                    if (!isFormData && !retryHeaders['Content-Type']) {
                        retryHeaders['Content-Type'] = 'application/json';
                    }

                    const retryFetchOptions = {
                        method,
                        headers: retryHeaders,
                        credentials: 'include',
                        ...restOptions
                    };
                    const retryResponse = await fetch(url, retryFetchOptions);
                    if (!retryResponse.ok) {
                        // A logical request gets at most one automatic refresh.
                        // If the retried request is also 401, surface it instead
                        // of rotating the refresh session a second time.
                        await this.handleErrorResponse(retryResponse, { silent, allowRefresh: false });
                        const errRetry = new Error('Request failed after token refresh');
                        errRetry.status = retryResponse.status;
                        throw errRetry;
                    }
                    return retryResponse;
                }
            }
            return response;
        } catch (error) {
            // silent: falha ESPERADA (ex.: imagem OG 404) não vira log de erro
            if (!silent) this.log.error(`Request failed: ${method} ${url}`, error);
            throw error;
        }
    }

    async handleErrorResponse(response, options = {}) {
        const silent = !!options.silent;
        const allowRefresh = options.allowRefresh !== false;
        let errorMessage = `HTTP ${response.status}: ${response.statusText}`;

        // Check for 401 FIRST, before reading the body
        if (response.status === 401) {
            errorMessage = 'Authentication required or token expired';
            // Cookie-only sessions have no JS-visible access token, so a 401
            // attempts one refresh path when AuthService exists. A retry that
            // also returns 401 calls this method with allowRefresh=false.
            if (allowRefresh && typeof AuthService !== 'undefined') {
                this.log.debug('Token expired or cookie session needs refresh, attempting refresh...');
                const refreshed = await AuthService.refreshToken();
                if (refreshed === true) {
                    // Return true to signal caller to retry the request
                    return true;
                } else if (refreshed === 'offline') {
                    // sem rede: NÃO deslogar — o item fica pendente e re-tenta
                    this.log.warn('Refresh offline — mantendo sessão');
                    const errOffline = new Error(errorMessage);
                    errOffline.status = response.status;
                    throw errOffline;
                } else {
                    // Redirect to login
                    if (typeof AccessControl !== 'undefined') {
                        await AccessControl.logout();
                    }
                }
            }
            if (!silent) this.log.error(errorMessage);
            // status anexado também no caminho de 401 sem refresh — o
            // contrato error.status vale para TODOS os throws
            const err401 = new Error(errorMessage);
            err401.status = response.status;
            throw err401;
        }

        // For non-401 errors, try to get error details from body
        let errorDetails = null;
        try {
            errorDetails = await response.json();
            if (errorDetails.detail) errorMessage = errorDetails.detail;
        } catch (e) { }

        switch (response.status) {
            case 403:
                errorMessage = 'Access forbidden - user not authorized';
                break;
            case 404: errorMessage = 'Resource not found'; break;
            case 409: errorMessage = 'Version conflict - data was modified by another user'; break;
            case 422:
                // Log full validation error for debugging
                if (errorDetails && !silent) {
                    console.error('🔴 Validation error details:', JSON.stringify(errorDetails, null, 2));
                    this.log.error('Validation error details:', JSON.stringify(errorDetails, null, 2));
                }
                errorMessage = 'Validation error - check your input data';
                break;
            case 428: errorMessage = 'Version information required for update'; break;
            case 500:
                // Include server error details if available
                if (errorDetails?.detail) {
                    errorMessage = `Server error: ${errorDetails.detail}`;
                } else {
                    errorMessage = 'Server error - please try again later';
                }
                break;
        }

        if (!silent) this.log.error(errorMessage);
        // status ANEXADO ao erro — consumidores checam error.status === 404
        // em vez de grepar mensagens reescritas (três sites divergiam)
        const err = new Error(errorMessage);
        err.status = response.status;
        // O detalhe do servidor também é preservado: `errorMessage` é reescrito
        // por status ('Resource not found' para TODO 404), então sem isto o
        // chamador perde a diferença entre "a entity não existe" e "a entity
        // existe mas não tem imagem" — distinção que decide se vale a pena
        // tentar outra fonte (ver ogImageModule._resolveEntityImage).
        if (errorDetails && errorDetails.detail) {
            err.detail = errorDetails.detail;
        }
        throw err;
    }

    async getInfo() {
        const response = await this.request('GET', 'info');
        return await response.json();
    }

    async checkHealth() {
        const response = await this.request('GET', 'health');
        return await response.json();
    }

    async createEntity(entity) {
        const response = await this.request('POST', 'entities', {
            body: JSON.stringify(entity)
        });
        return await response.json();
    }

    async getEntity(entityId) {
        const endpoint = AppConfig.api.backend.endpoints.entityById.replace('{id}', entityId);
        const response = await this.request('GET', endpoint);
        return await response.json();
    }

    async listEntities(filters = {}) {
        const params = new URLSearchParams();
        if (filters.type) params.append('type', filters.type);
        if (filters.name) params.append('name', filters.name);
        if (filters.status) params.append('status', filters.status);
        if (filters.since) params.append('since', filters.since);  // ✅ Incremental sync support
        if (filters.limit) params.append('limit', filters.limit);
        if (filters.offset) params.append('offset', filters.offset);
        // CRÍTICO: sem repassar, o loop de cursor do pullLinkedEntities
        // receberia as MESMAS 200 entities para sempre (loop infinito)
        if (filters.after_id) params.append('after_id', filters.after_id);
        if (filters.city) params.append('city', filters.city);
        if (filters.q) params.append('q', filters.q);
        // Bug 2026-08-15: ids era SILENCIOSAMENTE descartado — o fast path do
        // pullLinkedEntities baixava as 500 primeiras entities do acervo
        // inteiro em vez das vinculadas às curadorias locais.
        //
        // Bug 2026-09-12: o parâmetro era um CSV único (`join(',')`) e o
        // servidor fazia split por vírgula. Os ids do pipeline
        // `rest_<slug>_<lat>,<lng>` CONTÊM vírgula (a que separa lat/lng — 408
        // entidades do acervo), então o split fragmentava o id e a entidade
        // nunca era devolvida: as curadorias que a referenciam ficavam órfãs
        // para sempre. Agora o parâmetro é REPETIDO (?ids=a&ids=b) — cada item
        // é um id completo, sem ambiguidade possível.
        if (filters.ids) {
            const idList = Array.isArray(filters.ids) ? filters.ids : [filters.ids];
            for (const id of idList) {
                if (id !== null && id !== undefined && String(id).trim()) {
                    params.append('ids', String(id));
                }
            }
        }

        const queryString = params.toString();
        const endpoint = queryString ? `entities?${queryString}` : 'entities';
        const response = await this.request('GET', endpoint);
        return await response.json();
    }

    async updateEntity(entityId, updates, currentVersion) {
        if (currentVersion === undefined) {
            throw new Error('Current version required for optimistic locking');
        }

        const endpoint = AppConfig.api.backend.endpoints.entityById.replace('{id}', entityId);

        const headers = {};
        if (currentVersion !== null && currentVersion !== undefined) {
            headers['If-Match'] = String(currentVersion);
        }

        const response = await this.request('PATCH', endpoint, {
            headers,
            body: JSON.stringify(updates)
        });
        return await response.json();
    }

    async deleteEntity(entityId) {
        const endpoint = AppConfig.api.backend.endpoints.entityById.replace('{id}', entityId);
        await this.request('DELETE', endpoint);
    }

    async searchEntities(filters = {}) {
        return await this.listEntities(filters);
    }

    async createCuration(curation) {
        const response = await this.request('POST', 'curations', {
            body: JSON.stringify(curation)
        });
        return await response.json();
    }

    async getCuration(curationId) {
        const endpoint = AppConfig.api.backend.endpoints.curationById.replace('{id}', curationId);
        const response = await this.request('GET', endpoint);
        return await response.json();
    }

    /**
     * Spec A11: where this curation is in each chatbot (active, pending, blocked with reason, out) and what the
     * training changed on it. Read only.
     */
    async getCurationFlags(curationId) {
        const response = await this.request('GET', `/concierge/curation-flags/${encodeURIComponent(curationId)}`);
        return await response.json();
    }

    async getCurationCollections(curationId) {
        const endpoint = `${AppConfig.api.backend.endpoints.curations}/${encodeURIComponent(curationId)}/collections`;
        const response = await this.request('GET', endpoint);
        return await response.json();
    }

    async listCurations(filters = {}) {
        const params = new URLSearchParams();
        if (filters.entity_id) params.append('entity_id', filters.entity_id);
        if (filters.curator_id) params.append('curator_id', filters.curator_id);
        if (filters.since) params.append('since', filters.since);  // ✅ Incremental sync support
        if (filters.limit) params.append('limit', filters.limit);
        if (filters.offset) params.append('offset', filters.offset);
        if (filters.after_id) params.append('after_id', filters.after_id);
        if (filters.include_deleted !== undefined) params.append('include_deleted', filters.include_deleted ? 'true' : 'false');
        if (filters.status) params.append('status', filters.status);
        if (filters.city) params.append('city', filters.city);
        if (filters.type) params.append('type', filters.type);
        if (filters.q) params.append('q', filters.q);

        // Use /search endpoint for curations list (rota vem do config — sem
        // hardcode; evita drift quando o endpoint mudar)
        const endpoint = `${AppConfig.api.backend.endpoints.curationsSearch}?${params.toString()}`;
        const response = await this.request('GET', endpoint);
        return await response.json();
    }

    async getEntityCurations(entityId) {
        const endpoint = AppConfig.api.backend.endpoints.entityCurations.replace('{id}', entityId);
        const response = await this.request('GET', endpoint);
        return await response.json();
    }

    async updateCuration(curationId, updates, currentVersion) {
        if (currentVersion === undefined) {
            throw new Error('Current version required for optimistic locking');
        }

        const endpoint = AppConfig.api.backend.endpoints.curationById.replace('{id}', curationId);

        const headers = {};
        if (currentVersion !== null && currentVersion !== undefined) {
            headers['If-Match'] = String(currentVersion);
        }

        const response = await this.request('PATCH', endpoint, {
            headers,
            body: JSON.stringify(updates)
        });
        return await response.json();
    }

    async deleteCuration(curationId) {
        const endpoint = AppConfig.api.backend.endpoints.curationById.replace('{id}', curationId);
        await this.request('DELETE', endpoint);
    }

    async searchCurations(filters = {}) {
        return await this.listCurations(filters);
    }

    async listCurators() {
        const endpoint = AppConfig.api.backend.endpoints.curators;
        const response = await this.request('GET', endpoint);
        return await response.json();
    }

    /**
     * Bulk upsert entities — sends items in chunks to respect the server-side
     * limit of 500 per call. Chunk size is controlled by AppConfig.api.backend.bulkChunkSize.
     *
     * @param {Array} entities - Full list of EntityCreate-shaped objects
     * @returns {Object} - Aggregated BulkOperationResponse { created, updated, skipped, errors, total_received }
     */
    async bulkUpsertEntities(entities) {
        const chunkSize = AppConfig?.api?.backend?.bulkChunkSize || 200;
        const aggregate = { created: 0, updated: 0, skipped: 0, errors: [], total_received: 0 };

        for (let i = 0; i < entities.length; i += chunkSize) {
            const chunk = entities.slice(i, i + chunkSize);
            try {
                const response = await this.request('POST', '/entities/bulk', {
                    body: JSON.stringify({ entities: chunk })
                });
                const result = await response.json();
                aggregate.created += result.created || 0;
                aggregate.updated += result.updated || 0;
                aggregate.skipped += result.skipped || 0;
                aggregate.errors.push(...(result.errors || []).map(e => ({ ...e, index: e.index + i })));
                aggregate.total_received += result.total_received || chunk.length;
            } catch (err) {
                this.log.error(`Bulk entity chunk ${i}–${i + chunk.length} failed:`, err);
                // Record all items in this chunk as errors
                chunk.forEach((_, j) => aggregate.errors.push({ index: i + j, error: err.message }));
                aggregate.total_received += chunk.length;
            }
        }

        return aggregate;
    }

    /**
     * Bulk upsert curations — sends items in chunks to respect the server-side
     * limit of 500 per call. Chunk size is controlled by AppConfig.api.backend.bulkChunkSize.
     *
     * @param {Array} curations - Full list of CurationCreate-shaped objects
     * @returns {Object} - Aggregated BulkOperationResponse { created, updated, skipped, errors, total_received }
     */
    async bulkUpsertCurations(curations) {
        const chunkSize = AppConfig?.api?.backend?.bulkChunkSize || 200;
        const aggregate = { created: 0, updated: 0, skipped: 0, errors: [], total_received: 0 };

        for (let i = 0; i < curations.length; i += chunkSize) {
            const chunk = curations.slice(i, i + chunkSize);
            try {
                const response = await this.request('POST', '/curations/bulk', {
                    body: JSON.stringify({ curations: chunk })
                });
                const result = await response.json();
                aggregate.created += result.created || 0;
                aggregate.updated += result.updated || 0;
                aggregate.skipped += result.skipped || 0;
                aggregate.errors.push(...(result.errors || []).map(e => ({ ...e, index: e.index + i })));
                aggregate.total_received += result.total_received || chunk.length;
            } catch (err) {
                this.log.error(`Bulk curation chunk ${i}–${i + chunk.length} failed:`, err);
                chunk.forEach((_, j) => aggregate.errors.push({ index: i + j, error: err.message }));
                aggregate.total_received += chunk.length;
            }
        }

        return aggregate;
    }

    // matchConcepts removido: a API v3 não tem POST /concepts/match (405) e
    // nenhum código chamava este método.

    async transcribeAudio(audioBlob, language = 'pt') {
        try {
            // Log authentication status for debugging
            this.log.debug('🎤 Starting audio transcription');
            this.log.debug(`📍 API URL: ${this.baseUrl}/ai/orchestrate`);
            this.log.debug(`🔑 Token available: ${!!AuthService.getToken()}`);
            this.log.debug(`🌐 Language: ${language || 'pt-BR'}`);

            // Convert Blob to base64 - API V3 expects JSON with base64 audio_file
            const base64Audio = await this.blobToBase64(audioBlob);
            this.log.debug(`📦 Audio converted to base64 (${base64Audio.length} chars)`);

            // API V3 orchestrate endpoint expects JSON, not FormData
            const requestBody = {
                audio_file: base64Audio,
                language: language || 'pt-BR',
                entity_type: 'restaurant'
            };

            this.log.debug('🚀 Sending transcription request...');
            const response = await this.request('POST', 'aiOrchestrate', {
                body: JSON.stringify(requestBody)
            });

            const result = await response.json();
            this.log.debug('✅ Transcription successful');
            return result;

        } catch (error) {
            this.log.error('❌ Transcription error:', error);

            // Provide more helpful error messages
            if (error.message.includes('Failed to fetch')) {
                throw new Error('Backend server is not responding. Please check if the API service is running on Render.com');
            } else if (error.message.includes('Authentication')) {
                throw new Error('Authentication failed. Please log in again.');
            } else if (error.message.includes('OPENAI_API_KEY')) {
                throw new Error('OpenAI API key not configured on backend. Please contact administrator.');
            }

            throw error;
        }
    }

    /**
     * Convert Blob to base64 string
     * @private
     */
    async blobToDataUrl(blob) {
        // Data URL COMPLETA (com prefixo e mime) — para imagens na Vision
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }

    async blobToBase64(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => {
                // Remove data URL prefix (data:audio/m4a;base64,)
                const base64 = reader.result.split(',')[1];
                resolve(base64);
            };
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
    }

    async extractConcepts(text, entityType = 'restaurant') {
        const response = await this.request('POST', 'aiExtractConcepts', {
            body: JSON.stringify({
                text,
                entity_type: entityType,
                // workflow_type will be auto-detected as 'audio_only' when text is present
                output: {
                    save_to_db: false,
                    return_results: true
                }
            })
        });
        return await response.json();
    }

    async extractRestaurantName(text) {
        const response = await this.request('POST', 'aiExtractRestaurantName', {
            body: JSON.stringify({ text })
        });
        return await response.json();
    }

    async analyzeImage(imageBlob, prompt) {
        // image_file precisa da data URL COMPLETA (prefixo + mime do blob):
        // o backend só repassa data URLs à OpenAI (base64 cru não é aceito)
        const base64Image = await this.blobToDataUrl(imageBlob);

        const requestBody = {
            image_file: base64Image,
            prompt: prompt,
            entity_type: 'restaurant'
        };

        const response = await this.request('POST', 'aiOrchestrate', {
            body: JSON.stringify(requestBody)
        });
        return await response.json();
    }

    async searchPlaces(query, location = null, radius = null, placeType = 'restaurant') {
        const params = new URLSearchParams();
        if (query) params.append('keyword', query);
        if (location) {
            params.append('latitude', location.latitude || location.lat);
            params.append('longitude', location.longitude || location.lng);
        }
        if (radius) params.append('radius', radius);
        // Default filter: only restaurants — a API espera 'place_type'
        // ('type' era silenciosamente ignorado pelo FastAPI)
        if (placeType) params.append('place_type', placeType);

        const endpoint = `places/nearby?${params.toString()}`;
        const response = await this.request('GET', endpoint);
        return await response.json();
    }

    async getPlaceDetails(placeId) {
        this.log.debug(`🔍 Getting place details for: ${placeId}`);

        if (!placeId) {
            throw new Error('Place ID is required');
        }

        // Build the full endpoint path with the place ID
        const endpointTemplate = AppConfig.api.backend.endpoints.placesDetails;
        const endpointPath = endpointTemplate.replace('{id}', placeId);

        this.log.debug(`📍 Endpoint template: ${endpointTemplate}`);
        this.log.debug(`📍 Endpoint path: ${endpointPath}`);

        const response = await this.request('GET', endpointPath);
        return await response.json();
    }

    async isApiAvailable() {
        try {
            await this.getInfo();
            return true;
        } catch (error) {
            return false;
        }
    }

    async getStatus() {
        try {
            const [info, health] = await Promise.all([
                this.getInfo(),
                this.checkHealth()
            ]);
            return {
                available: true,
                info,
                health,
                hasApiKey: (typeof AuthService !== 'undefined' && AuthService.isAuthenticated())
            };
        } catch (error) {
            return {
                available: false,
                error: error.message,
                hasApiKey: (typeof AuthService !== 'undefined' && AuthService.isAuthenticated())
            };
        }
    }
});

// Create singleton instance - ApiService is the instance, not the class
if (!window.ApiService) {
    window.ApiService = new ApiServiceClass();
    console.log('✅ ApiService instance created');
}

if (typeof Logger !== 'undefined' && typeof AppConfig !== 'undefined') {
    console.log('✅ ApiService V3 loaded successfully');
} else {
    console.warn('⚠️ ApiService V3 loaded but dependencies not ready');
}
