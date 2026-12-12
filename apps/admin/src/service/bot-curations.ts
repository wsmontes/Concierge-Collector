import type { Model } from 'mongoose'
import type { Payload } from 'payload'
import { randomUUID } from 'node:crypto'
import { FastApiBotIntrospector, type BotIntrospector } from '../auth/bot-introspect-client'
import { isValidBotName, serviceActorId } from '../auth/service-actor'
import { AdminHttpError, adminErrorResponse } from '../http/errors'
import { applyDraftOperation } from '../operations/apply-draft-operation'
import { enqueueDraftOperation } from '../operations/enqueue'
import type { DraftOperationAction, DraftOperationRecord } from '../operations/types'
import { FastApiPublishAvailabilityClient } from '../publishing/availability-client'
import { enqueuePublish, runPublishJob } from '../publishing/publish-collection'
import { getPublishPreview, listVisibleDraftDeltas } from '../publishing/publish-preview'
import type { PublishAvailabilityClient, PublishJobRecord } from '../publishing/types'

type DocumentModel = Model<Record<string, unknown>>
type Doc = Record<string, unknown>

const WAIT_MS = 20_000
const POLL_MS = 400
const OPERATION_SUCCESS = ['committed', 'completed']
const OPERATION_TERMINAL = [...OPERATION_SUCCESS, 'completed_with_skips', 'failed', 'cancelled', 'stale', 'conflicted', 'authorization_revoked']
const PUBLISH_FAILED = ['failed', 'cancelled', 'stale', 'conflicted', 'authorization_revoked']
const WORKER_ID = 'cms-admin-service-route'

export interface ServiceBotDependencies {
  introspector: BotIntrospector
  enqueueDraftOperation: typeof enqueueDraftOperation
  applyDraftOperation: typeof applyDraftOperation
  enqueuePublish: typeof enqueuePublish
  runPublishJob: typeof runPublishJob
  getPublishPreview: typeof getPublishPreview
  listVisibleDraftDeltas: typeof listVisibleDraftDeltas
  availability: () => PublishAvailabilityClient
  sleep: (ms: number) => Promise<void>
  now: () => number
  waitMs: number
}

export function defaultServiceBotDependencies(): ServiceBotDependencies {
  return {
    introspector: new FastApiBotIntrospector(),
    enqueueDraftOperation, applyDraftOperation, enqueuePublish, runPublishJob, getPublishPreview, listVisibleDraftDeltas,
    availability: () => new FastApiPublishAvailabilityClient(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    waitMs: WAIT_MS,
  }
}

function modelFor(payload: Payload, slug: string): DocumentModel {
  const model = payload.db.collections[slug]
  if (!model) throw new Error(`Missing CMS collection model: ${slug}`)
  return model as unknown as DocumentModel
}

const idOf = (value: Doc) => String(value.id ?? value._id)

function json(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

async function readJson(request: Request, allowed: string[]): Promise<Doc> {
  let value: unknown
  try { value = await request.json() } catch { throw new AdminHttpError(400, 'invalid_request') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AdminHttpError(400, 'invalid_request')
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new AdminHttpError(400, 'invalid_request')
  return value as Doc
}

function readPublish(value: Doc): boolean {
  if (value.publish === undefined) return true
  if (typeof value.publish !== 'boolean') throw new AdminHttpError(400, 'invalid_request')
  return value.publish
}

interface PublishConfirmation { confirm: boolean; expected?: number }

function readConfirmation(value: Doc): PublishConfirmation {
  const confirm = value.confirm_unavailable
  const expected = value.expected_unavailable_count
  if (confirm !== undefined && typeof confirm !== 'boolean') throw new AdminHttpError(400, 'invalid_request')
  if (expected !== undefined && (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 0)) throw new AdminHttpError(400, 'invalid_request')
  return { confirm: confirm === true, ...(expected === undefined ? {} : { expected }) }
}

function readCurationId(value: unknown): string {
  // Same rule as normalizeExplicitCurationIds: non-empty string after trim.
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200) throw new AdminHttpError(400, 'invalid_request')
  return value.trim()
}

function param(request: Request & { routeParams?: Record<string, unknown> }, name: string): string {
  const value = request.routeParams?.[name]
  if (typeof value !== 'string' || !value) throw new AdminHttpError(404, 'not_found')
  return value
}

export function createServiceBotHandlers(overrides: Partial<ServiceBotDependencies> = {}) {
  const deps: ServiceBotDependencies = { ...defaultServiceBotDependencies(), ...overrides }

  /** Machine-only auth: X-API-Key introspected by FastAPI. Cookies/sessions are never read. */
  async function authorizeBot(request: Request & { routeParams?: Record<string, unknown> }) {
    const bot = param(request, 'bot')
    if (!isValidBotName(bot)) throw new AdminHttpError(400, 'invalid_request')
    const apiKey = request.headers.get('x-api-key')?.trim()
    if (!apiKey) throw new AdminHttpError(401, 'authentication_required')
    const result = await deps.introspector.introspectBot(apiKey, bot)
    if (!result.authorized) throw new AdminHttpError(401, 'authentication_required')
    return { bot, actorId: serviceActorId(bot), collections: result.collections }
  }

  function requireSlug(allowed: string[], slug: string): void {
    if (!allowed.includes(slug)) throw new AdminHttpError(403, 'authorization_denied')
  }

  async function isPublishedMember(payload: Payload, collection: Doc, curationId: string): Promise<boolean> {
    const version = collection.currentPublishedVersion
    if (typeof version !== 'number') return false
    const row = await modelFor(payload, 'collection-memberships').findOne({
      collectionId: idOf(collection), curationId, addedInVersion: { $lte: version },
      $or: [{ removedInVersion: null }, { removedInVersion: { $gt: version } }],
    }).lean()
    return Boolean(row)
  }

  /** Desired state of a still-live committed draft change for the curation, if any. */
  async function pendingDraftState(payload: Payload, collection: Doc, curationId: string): Promise<'add' | 'remove' | null> {
    const row = await modelFor(payload, 'collection-draft-changes').findOne({
      collectionId: idOf(collection), draftEpoch: String(collection.draftEpoch), curationId,
      stageState: 'committed', validUntilDraftRevision: null,
    }).lean() as Doc | null
    if (!row) return null
    return row.desiredState === 'remove' ? 'remove' : 'add'
  }

  async function sameIntent(payload: Payload, operation: Doc, action: DraftOperationAction, curationId: string): Promise<boolean> {
    if (operation.action !== action) return false
    const items = await modelFor(payload, 'collection-operation-items').find({ operationId: idOf(operation) }).lean() as Doc[]
    return items.length === 1 && String(items[0].curationId) === curationId
  }

  async function loadCollection(payload: Payload, slug: string): Promise<Doc> {
    const collection = await modelFor(payload, 'collections').findOne({ slug }).lean() as Doc | null
    if (!collection) throw new AdminHttpError(404, 'not_found')
    return collection
  }

  async function enqueueWithRetry(payload: Payload, collectionId: string, action: DraftOperationAction, curationId: string, key: string, actorId: string, requestId: string): Promise<DraftOperationRecord> {
    for (let attempt = 0; ; attempt += 1) {
      const current = await modelFor(payload, 'collections').findById(collectionId).lean() as Doc | null
      if (!current) throw new AdminHttpError(404, 'not_found')
      try {
        return await deps.enqueueDraftOperation(payload, {
          collectionId, action, curationIds: [curationId], baseDraftRevision: Number(current.draftRevision),
          idempotencyKey: key, actorId, requestId,
        })
      } catch (error) {
        if (!(error instanceof AdminHttpError && error.status === 412 && attempt === 0)) throw error
      }
    }
  }

  /**
   * The add/remove runs as a queued job that the in-process runner only drains
   * once a minute. We apply it right here with the same function the job uses
   * (lease/fencing make that safe next to the worker) and then poll its state.
   */
  async function awaitOperation(payload: Payload, operationId: string): Promise<Doc> {
    const deadline = deps.now() + deps.waitMs
    void deps.applyDraftOperation(payload, operationId, WORKER_ID).catch(() => null)
    const operations = modelFor(payload, 'collection-operations')
    for (;;) {
      const operation = await operations.findById(operationId).lean() as Doc | null
      if (!operation) throw new AdminHttpError(404, 'not_found')
      if (OPERATION_TERMINAL.includes(String(operation.status))) return operation
      if (deps.now() >= deadline) throw new AdminHttpError(503, 'service_unavailable')
      await deps.sleep(POLL_MS)
    }
  }

  async function unavailableBody(curationId: string | null, count: number): Promise<Response> {
    let unavailable: string[] = []
    if (curationId) try {
      const probe = await deps.availability().hydrateCurations([curationId])
      if (probe.unavailableCount > 0) unavailable = [curationId]
    } catch { /* the count above is authoritative; the list is best effort */ }
    return json({ status: 'unavailable', unavailable, unavailable_count: count }, 409)
  }

  function startPublish(payload: Payload, job: PublishJobRecord): void {
    // The Payload job still exists and the worker will no-op on a finished job.
    void deps.runPublishJob(payload, job.id, WORKER_ID).catch(() => null)
  }

  function publishingResponse(job: PublishJobRecord | Doc, operationId: string | null): Response {
    return json({ status: 'publishing', publish_job_id: idOf(job as Doc), target_version: Number(job.targetVersion), ...(operationId ? { operation_id: operationId } : {}) }, 202)
  }

  /** `curationId` only feeds the best-effort `unavailable` list; `operationId` is echoed in the 202. */
  async function publishCollection(payload: Payload, collection: Doc, curationId: string | null, key: string, actorId: string, requestId: string, operationId: string | null, confirmation: PublishConfirmation, nothingToPublish: boolean): Promise<Response> {
    const collectionId = idOf(collection)
    const replay = await modelFor(payload, 'collection-publish-jobs').findOne({ collectionId, idempotencyKey: key }).lean() as Doc | null
    if (replay) {
      const jobCount = Number(replay.confirmedUnavailableCount ?? 0)
      if (jobCount > 0 && !(confirmation.confirm && confirmation.expected === jobCount)) throw new AdminHttpError(409, 'idempotency_conflict')
      return publishingResponse(replay, operationId)
    }

    for (let attempt = 0; ; attempt += 1) {
      const preview = await deps.getPublishPreview(payload, { collectionId, actorId }, deps.availability())
      if (nothingToPublish && preview.addCount + preview.removeCount === 0) return json({ status: 'nothing_to_publish' }, 200)
      if (preview.unavailableCount > 0 && (!confirmation.confirm || confirmation.expected !== preview.unavailableCount)) {
        return unavailableBody(curationId, preview.unavailableCount)
      }
      try {
        const job = await deps.enqueuePublish(payload, {
          collectionId, ifMatch: preview.revision, idempotencyKey: key, requestId, actorId,
          confirmUnavailable: confirmation.confirm,
          ...(confirmation.expected === undefined ? {} : { expectedUnavailableCount: confirmation.expected }),
        }, deps.availability())
        startPublish(payload, job)
        return publishingResponse(job, operationId)
      } catch (error) {
        if (error instanceof AdminHttpError && error.code === 'unavailable_confirmation_required') {
          // The live count moved between preview and enqueue: report the current one.
          const live = await deps.getPublishPreview(payload, { collectionId, actorId }, deps.availability())
          return unavailableBody(curationId, live.unavailableCount)
        }
        if (!(error instanceof AdminHttpError && error.status === 412 && attempt === 0)) throw error
      }
    }
  }

  async function mutate(request: Request & { payload: Payload; routeParams?: Record<string, unknown> }, action: DraftOperationAction, curationIdInput: unknown, publish: boolean, confirmation: PublishConfirmation, allowed: string[], actorId: string, bot: string): Promise<Response> {
    const payload = request.payload
    const slug = param(request, 'slug')
    requireSlug(allowed, slug)
    const curationId = readCurationId(curationIdInput)
    const idempotencyKey = request.headers.get('idempotency-key')?.trim()
    if (!idempotencyKey || idempotencyKey.length > 200) throw new AdminHttpError(400, 'invalid_request')
    const key = `svc:${bot}:${idempotencyKey}`
    const requestId = request.headers.get('x-request-id')?.trim() || randomUUID()
    const collection = await loadCollection(payload, slug)
    const collectionId = idOf(collection)

    const existing = await modelFor(payload, 'collection-operations').findOne({ collectionId, idempotencyKey: key }).lean() as Doc | null
    let operation: Doc | null
    if (existing) {
      if (!await sameIntent(payload, existing, action, curationId)) throw new AdminHttpError(409, 'idempotency_conflict')
      operation = existing
    } else {
      const version = typeof collection.currentPublishedVersion === 'number' ? collection.currentPublishedVersion : null
      const member = await isPublishedMember(payload, collection, curationId)
      const pending = await pendingDraftState(payload, collection, curationId)
      if (action === 'add' && member && pending !== 'remove') return json({ status: 'already_published', version }, 200)
      if (action === 'remove' && !member && pending !== 'add') return json({ status: 'already_removed', version }, 200)
      // Already committed to the draft by an earlier call whose publish failed: do not enqueue it again.
      const inDraft = pending === action
      operation = inDraft ? null : await enqueueWithRetry(payload, collectionId, action, curationId, key, actorId, requestId) as unknown as Doc
    }

    let operationId: string | null = null
    if (operation) {
      operationId = idOf(operation)
      const settled = await awaitOperation(payload, operationId)
      const status = String(settled.status)
      if (status === 'completed_with_skips') return json({ status: 'rejected', operation_id: operationId, error: 'curation_not_eligible' }, 409)
      if (!OPERATION_SUCCESS.includes(status)) {
        return json({ status: 'operation_failed', operation_id: operationId, error: typeof settled.errorCode === 'string' ? settled.errorCode : status }, 409)
      }
    }
    if (!publish) return json({ status: 'draft_only', ...(operationId ? { operation_id: operationId } : {}) }, 200)
    return publishCollection(payload, await loadCollection(payload, slug), curationId, key, actorId, requestId, operationId, confirmation, false)
  }

  type Req = Request & { payload: Payload; routeParams?: Record<string, unknown> }
  const guarded = (work: (request: Req) => Promise<Response>) => async (request: Req): Promise<Response> => {
    try {
      return await work(request)
    } catch (error) {
      if (!(error instanceof AdminHttpError)) console.error('[service-bots] unexpected failure', error instanceof Error ? error.message : 'unknown')
      return adminErrorResponse(error)
    }
  }

  return {
    addCuration: guarded(async (request) => {
      const { bot, actorId, collections } = await authorizeBot(request)
      requireSlug(collections, param(request, 'slug'))
      const value = await readJson(request, ['curation_id', 'publish', 'confirm_unavailable', 'expected_unavailable_count'])
      return mutate(request, 'add', value.curation_id, readPublish(value), readConfirmation(value), collections, actorId, bot)
    }),
    removeCuration: guarded(async (request) => {
      const { bot, actorId, collections } = await authorizeBot(request)
      requireSlug(collections, param(request, 'slug'))
      const value = await readJson(request, ['publish', 'confirm_unavailable', 'expected_unavailable_count'])
      return mutate(request, 'remove', param(request, 'curationId'), readPublish(value), readConfirmation(value), collections, actorId, bot)
    }),
    publishCollection: guarded(async (request) => {
      const { bot, actorId, collections } = await authorizeBot(request)
      const slug = param(request, 'slug')
      requireSlug(collections, slug)
      const value = await readJson(request, ['confirm_unavailable', 'expected_unavailable_count'])
      const confirmation = readConfirmation(value)
      const idempotencyKey = request.headers.get('idempotency-key')?.trim()
      if (!idempotencyKey || idempotencyKey.length > 200) throw new AdminHttpError(400, 'invalid_request')
      const requestId = request.headers.get('x-request-id')?.trim() || randomUUID()
      const collection = await loadCollection(request.payload, slug)
      return publishCollection(request.payload, collection, null, `svc:${bot}:${idempotencyKey}`, actorId, requestId, null, confirmation, true)
    }),
    getState: guarded(async (request) => {
      const { collections, actorId } = await authorizeBot(request)
      const slug = param(request, 'slug')
      requireSlug(collections, slug)
      const payload = request.payload
      const collection = await loadCollection(payload, slug)
      const collectionId = idOf(collection)
      const deltas = await deps.listVisibleDraftDeltas({
        changes: modelFor(payload, 'collection-draft-changes'), collectionId,
        draftEpoch: String(collection.draftEpoch), draftRevision: Number(collection.draftRevision),
      })
      let unavailableCount: number | null = null
      try {
        unavailableCount = (await deps.getPublishPreview(payload, { collectionId, actorId }, deps.availability())).unavailableCount
      } catch { /* e.g. publishing in progress or FastAPI down: not computable */ }
      const job = await modelFor(payload, 'collection-publish-jobs').findOne({ collectionId }).sort({ createdAt: -1 }).lean() as Doc | null
      return json({
        slug: String(collection.slug),
        title: collection.title ?? null,
        current_published_version: typeof collection.currentPublishedVersion === 'number' ? collection.currentPublishedVersion : null,
        draft_state: collection.draftState ?? null,
        revision: Number(collection.revision),
        draft_revision: Number(collection.draftRevision),
        pending: deltas.map((delta) => ({ curation_id: delta.curationId, desired_state: delta.desiredState })),
        unavailable_count: unavailableCount,
        last_publish_job: job ? { id: idOf(job), status: String(job.status), target_version: Number(job.targetVersion), checkpoint: job.checkpoint ?? null } : null,
      }, 200)
    }),
    getPublishJob: guarded(async (request) => {
      const { collections } = await authorizeBot(request)
      const jobId = param(request, 'jobId')
      if (!/^[a-f\d]{24}$/i.test(jobId)) throw new AdminHttpError(404, 'not_found')
      const job = await modelFor(request.payload, 'collection-publish-jobs').findById(jobId).lean() as Doc | null
      const collection = job ? await modelFor(request.payload, 'collections').findById(String(job.collectionId)).lean() as Doc | null : null
      if (!job || !collection || !collections.includes(String(collection.slug))) throw new AdminHttpError(404, 'not_found')
      const status = String(job.status)
      return json({
        status,
        version: status === 'completed' ? Number(job.targetVersion) : null,
        error: PUBLISH_FAILED.includes(status) ? String(job.checkpoint ?? status) : null,
      }, 200)
    }),
  }
}
