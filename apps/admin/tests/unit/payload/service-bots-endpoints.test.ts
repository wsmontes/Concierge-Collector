import { beforeEach, describe, expect, test, vi } from 'vitest'
import { AdminHttpError } from '../../../src/http/errors'
import { serviceBotEndpoints } from '../../../src/payload/endpoints/service-bots'

const COLLECTION_ID = '507f1f77bcf86cd799439011'
const JOB_ID = '507f1f77bcf86cd799439022'
const OP_ID = '507f1f77bcf86cd799439033'
const BASE = 'https://admin.example.test/api/admin/v1/service/bots/concierge-bot'

type Doc = Record<string, unknown>
const lean = <T,>(value: T) => ({ lean: async () => value })

function makeWorld(options: { member?: boolean; pendingAdd?: boolean; pendingRemove?: boolean; currentPublishedVersion?: number | null } = {}) {
  const state = {
    collection: { _id: COLLECTION_ID, slug: 'favorites', draftEpoch: 'e1', draftRevision: 3, revision: 9, currentPublishedVersion: options.currentPublishedVersion ?? 2 } as Doc,
    operations: new Map<string, Doc>(),
    items: [] as Doc[],
    jobs: new Map<string, Doc>(),
    member: options.member ?? false,
    pendingAdd: options.pendingAdd ?? false,
    pendingRemove: options.pendingRemove ?? false,
  }
  const models: Record<string, unknown> = {
    collections: {
      findOne: (query: Doc) => lean(query.slug === 'favorites' ? state.collection : null),
      findById: (id: string) => lean(id === COLLECTION_ID ? state.collection : null),
    },
    'collection-memberships': { findOne: () => lean(state.member ? { curationId: 'c1' } : null) },
    'collection-draft-changes': { findOne: () => lean(state.pendingAdd ? { curationId: 'c1', desiredState: 'add' } : state.pendingRemove ? { curationId: 'c1', desiredState: 'remove' } : null) },
    'collection-operations': {
      findOne: (query: Doc) => lean([...state.operations.values()].find((op) => op.idempotencyKey === query.idempotencyKey) ?? null),
      findById: (id: string) => lean(state.operations.get(id) ?? null),
    },
    'collection-operation-items': { find: () => lean(state.items) },
    'collection-publish-jobs': {
      findOne: (query: Doc) => {
        const found = [...state.jobs.values()].find((job) => query.idempotencyKey === undefined || job.idempotencyKey === query.idempotencyKey) ?? null
        return { ...lean(found), sort: () => lean(found) }
      },
      findById: (id: string) => lean(state.jobs.get(id) ?? null),
    },
  }
  const payload = { db: { collections: models } }
  return { state, payload }
}

type World = ReturnType<typeof makeWorld>

function build(world: World, overrides: Record<string, unknown> = {}) {
  const introspectBot = vi.fn(async (apiKey: string) => apiKey === 'good-key'
    ? { authorized: true, bot: 'concierge-bot', collections: ['favorites'] }
    : { authorized: false, bot: null, collections: [] })
  const enqueueDraftOperation = vi.fn(async (_payload: unknown, command: Doc) => {
    const operation = { _id: OP_ID, id: OP_ID, action: command.action, idempotencyKey: command.idempotencyKey, status: 'queued', actorId: command.actorId }
    world.state.operations.set(OP_ID, operation)
    world.state.items = [{ curationId: (command.curationIds as string[])[0] }]
    return operation
  })
  const applyDraftOperation = vi.fn(async () => { world.state.operations.get(OP_ID)!.status = 'committed'; return null })
  const getPublishPreview = vi.fn(async () => ({ revision: 9, unavailableCount: 0, addCount: 1, removeCount: 0 }))
  const listVisibleDraftDeltas = vi.fn(async () => [{ curationId: 'c1', desiredState: 'add' }])
  const enqueuePublish = vi.fn(async (_payload: unknown, command: Doc) => {
    const job = { _id: JOB_ID, id: JOB_ID, idempotencyKey: command.idempotencyKey, targetVersion: 3, status: 'queued', collectionId: COLLECTION_ID }
    world.state.jobs.set(JOB_ID, job)
    return job
  })
  const runPublishJob = vi.fn(async () => null)
  const hydrateCurations = vi.fn(async () => ({ availableCount: 0, unavailableCount: 1 }))
  const endpoints = serviceBotEndpoints({
    introspector: { introspectBot },
    enqueueDraftOperation, applyDraftOperation, getPublishPreview, listVisibleDraftDeltas, enqueuePublish, runPublishJob,
    availability: () => ({ hydrateCurations, introspectAdmin: vi.fn() }),
    sleep: async () => undefined,
    ...overrides,
  } as never)
  const find = (method: string, suffix: string) => endpoints.find((endpoint) => endpoint.method === method && endpoint.path.endsWith(suffix))!
  function call(method: string, suffix: string, url: string, params: Record<string, string>, init: { key?: string | null; idem?: string | null; body?: unknown } = {}) {
    const headers = new Headers({ 'content-type': 'application/json', cookie: 'cms_session=human' })
    if (init.key !== null) headers.set('x-api-key', init.key ?? 'good-key')
    if (init.idem !== null && method === 'post') headers.set('idempotency-key', init.idem ?? 'idem-1')
    const request = Object.assign(new Request(url, { method: method.toUpperCase(), headers, ...(method === 'post' ? { body: JSON.stringify(init.body ?? {}) } : {}) }), {
      routeParams: { bot: 'concierge-bot', ...params }, payload: world.payload,
    })
    return find(method, suffix).handler(request as never) as Promise<Response>
  }
  const add = (init?: Parameters<typeof call>[4]) => call('post', ':slug/curations', `${BASE}/collections/favorites/curations`, { slug: 'favorites' }, init)
  const remove = (init?: Parameters<typeof call>[4], curationId = 'c1') =>
    call('post', '/remove', `${BASE}/collections/favorites/curations/${curationId}/remove`, { slug: 'favorites', curationId }, init)
  const publish = (init?: Parameters<typeof call>[4]) => call('post', '/publish', `${BASE}/collections/favorites/publish`, { slug: 'favorites' }, init)
  const state = (init?: Parameters<typeof call>[4]) => call('get', '/state', `${BASE}/collections/favorites/state`, { slug: 'favorites' }, init)
  const job = (jobId = JOB_ID, key?: string) => call('get', ':jobId', `${BASE}/publish-jobs/${jobId}`, { jobId }, key ? { key } : {})
  return { add, remove, publish, state, listVisibleDraftDeltas, job, introspectBot, enqueueDraftOperation, applyDraftOperation, getPublishPreview, enqueuePublish, runPublishJob, hydrateCurations, call, endpoints }
}

let world: World
beforeEach(() => { world = makeWorld() })

describe('service bot curation routes', () => {
  test('mounts under the same admin/v1 prefix as the human endpoints', () => {
    const paths = build(world).endpoints.map((endpoint) => `${endpoint.method} ${endpoint.path}`)
    expect(paths).toEqual([
      'post /admin/v1/service/bots/:bot/collections/:slug/curations',
      'post /admin/v1/service/bots/:bot/collections/:slug/curations/:curationId/remove',
      'post /admin/v1/service/bots/:bot/collections/:slug/publish',
      'get /admin/v1/service/bots/:bot/collections/:slug/state',
      'get /admin/v1/service/bots/:bot/publish-jobs/:jobId',
    ])
  })

  test('rejects a missing or unauthorized key with 401 and ignores the human session cookie', async () => {
    const t = build(world)
    expect((await t.add({ key: null, body: { curation_id: 'c1' } })).status).toBe(401)
    expect((await t.add({ key: 'bad-key', body: { curation_id: 'c1' } })).status).toBe(401)
    expect(t.enqueueDraftOperation).not.toHaveBeenCalled()
  })

  test('forwards key and bot to FastAPI introspection', async () => {
    const t = build(world)
    await t.add({ body: { curation_id: 'c1', publish: false } })
    expect(t.introspectBot).toHaveBeenCalledWith('good-key', 'concierge-bot')
  })

  test('rejects a slug outside the bot collections with 403', async () => {
    const t = build(world)
    const response = await t.call('post', ':slug/curations', `${BASE}/collections/other/curations`, { slug: 'other' }, { body: { curation_id: 'c1' } })
    expect(response.status).toBe(403)
    expect(t.enqueueDraftOperation).not.toHaveBeenCalled()
  })

  test('requires Idempotency-Key and a valid curation_id', async () => {
    const t = build(world)
    expect((await t.add({ idem: null, body: { curation_id: 'c1' } })).status).toBe(400)
    expect((await t.add({ body: { curation_id: '  ' } })).status).toBe(400)
    expect((await t.add({ body: { curation_id: 'c1', publish: 'yes' } })).status).toBe(400)
  })

  test('returns already_published when the curation is a current published member', async () => {
    world = makeWorld({ member: true })
    const t = build(world)
    const response = await t.add({ body: { curation_id: 'c1' } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'already_published', version: 2 })
    expect(t.enqueueDraftOperation).not.toHaveBeenCalled()
  })

  test('add + publish enqueues as the service actor, applies the operation and returns 202 with the job', async () => {
    const t = build(world)
    const response = await t.add({ body: { curation_id: 'c1' } })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ status: 'publishing', publish_job_id: JOB_ID, target_version: 3, operation_id: OP_ID })
    expect(t.enqueueDraftOperation).toHaveBeenCalledWith(world.payload, expect.objectContaining({
      collectionId: COLLECTION_ID, action: 'add', curationIds: ['c1'], baseDraftRevision: 3,
      actorId: 'service:concierge-bot', idempotencyKey: 'svc:concierge-bot:idem-1',
    }))
    expect(t.applyDraftOperation).toHaveBeenCalledWith(world.payload, OP_ID, expect.any(String))
    expect(t.enqueuePublish).toHaveBeenCalledWith(world.payload, expect.objectContaining({
      collectionId: COLLECTION_ID, ifMatch: 9, confirmUnavailable: false, actorId: 'service:concierge-bot',
    }), expect.anything())
    expect(t.runPublishJob).toHaveBeenCalled()
  })

  test('publish=false stops after the draft commit', async () => {
    const t = build(world)
    const response = await t.add({ body: { curation_id: 'c1', publish: false } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'draft_only', operation_id: OP_ID })
    expect(t.enqueuePublish).not.toHaveBeenCalled()
  })

  test('polls until the operation commits when another worker holds it', async () => {
    let polls = 0
    const t = build(world, {
      applyDraftOperation: vi.fn(async () => null),
      sleep: async () => { polls += 1; if (polls === 2) world.state.operations.get(OP_ID)!.status = 'committed' },
    })
    expect((await t.add({ body: { curation_id: 'c1', publish: false } })).status).toBe(200)
    expect(polls).toBe(2)
  })

  test('times out with 503 when the operation never finishes', async () => {
    let clock = 0
    const t = build(world, { applyDraftOperation: vi.fn(async () => null), now: () => clock, sleep: async () => { clock += 10_000 }, waitMs: 20_000 })
    expect((await t.add({ body: { curation_id: 'c1' } })).status).toBe(503)
    expect(t.enqueuePublish).not.toHaveBeenCalled()
  })

  test('reports an ineligible curation instead of publishing', async () => {
    const t = build(world, { applyDraftOperation: vi.fn(async () => { world.state.operations.get(OP_ID)!.status = 'completed_with_skips'; return null }) })
    const response = await t.add({ body: { curation_id: 'c1' } })
    expect(response.status).toBe(409)
    expect((await response.json()).status).toBe('rejected')
    expect(t.enqueuePublish).not.toHaveBeenCalled()
  })

  test('retries the draft enqueue once on a stale revision', async () => {
    const t = build(world)
    t.enqueueDraftOperation.mockRejectedValueOnce(new AdminHttpError(412, 'revision_conflict'))
    expect((await t.add({ body: { curation_id: 'c1', publish: false } })).status).toBe(200)
    expect(t.enqueueDraftOperation).toHaveBeenCalledTimes(2)
  })

  test('retries the publish once on a stale revision', async () => {
    const t = build(world)
    t.enqueuePublish.mockRejectedValueOnce(new AdminHttpError(412, 'revision_conflict'))
    expect((await t.add({ body: { curation_id: 'c1' } })).status).toBe(202)
    expect(t.enqueuePublish).toHaveBeenCalledTimes(2)
  })

  test('returns 409 unavailable from the preflight without enqueueing the publish', async () => {
    const t = build(world, { getPublishPreview: vi.fn(async () => ({ revision: 9, unavailableCount: 1, addCount: 1, removeCount: 0 })) })
    const response = await t.add({ body: { curation_id: 'c1' } })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ status: 'unavailable', unavailable: ['c1'], unavailable_count: 1 })
    expect(t.enqueuePublish).not.toHaveBeenCalled()
  })

  test('same Idempotency-Key replays the same result without a second operation or job', async () => {
    const t = build(world)
    const first = await (await t.add({ body: { curation_id: 'c1' } })).json()
    const second = await t.add({ body: { curation_id: 'c1' } })
    expect(second.status).toBe(202)
    expect(await second.json()).toEqual(first)
    expect(t.enqueueDraftOperation).toHaveBeenCalledTimes(1)
    expect(t.enqueuePublish).toHaveBeenCalledTimes(1)
  })

  test('same Idempotency-Key with a different curation is an idempotency conflict', async () => {
    const t = build(world)
    await t.add({ body: { curation_id: 'c1' } })
    const response = await t.add({ body: { curation_id: 'c2' } })
    expect(response.status).toBe(409)
    expect((await response.json()).error.code).toBe('idempotency_conflict')
  })

  test('remove enqueues a remove for the member and publishes', async () => {
    world = makeWorld({ member: true })
    const t = build(world)
    const response = await t.remove({ body: {} })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ status: 'publishing', publish_job_id: JOB_ID, target_version: 3, operation_id: OP_ID })
    expect(t.enqueueDraftOperation).toHaveBeenCalledWith(world.payload, expect.objectContaining({
      action: 'remove', curationIds: ['c1'], actorId: 'service:concierge-bot',
    }))
  })

  test('remove of a non-member is a no-op, and remove honours publish=false', async () => {
    const noop = build(world)
    const skipped = await noop.remove({ body: {} })
    expect(skipped.status).toBe(200)
    expect((await skipped.json()).status).toBe('already_removed')
    expect(noop.enqueueDraftOperation).not.toHaveBeenCalled()

    world = makeWorld({ member: true })
    const draftOnly = build(world)
    const response = await draftOnly.remove({ body: { publish: false } })
    expect(await response.json()).toEqual({ status: 'draft_only', operation_id: OP_ID })
  })

  test('remove requires auth and an allowed slug', async () => {
    const t = build(world)
    expect((await t.remove({ key: 'bad-key' })).status).toBe(401)
    const other = await t.call('post', '/remove', `${BASE}/collections/other/curations/c1/remove`, { slug: 'other', curationId: 'c1' }, {})
    expect(other.status).toBe(403)
  })

  test('publish job status requires auth and exposes status, version and error', async () => {
    const t = build(world)
    world.state.jobs.set(JOB_ID, { _id: JOB_ID, collectionId: COLLECTION_ID, status: 'completed', targetVersion: 3 })
    expect((await t.job(JOB_ID, 'bad-key')).status).toBe(401)
    const done = await t.job()
    expect(done.status).toBe(200)
    expect(await done.json()).toEqual({ status: 'completed', version: 3, error: null })

    world.state.jobs.set(JOB_ID, { _id: JOB_ID, collectionId: COLLECTION_ID, status: 'conflicted', targetVersion: 3, checkpoint: 'unavailable_count_changed' })
    expect(await (await t.job()).json()).toEqual({ status: 'conflicted', version: null, error: 'unavailable_count_changed' })

    world.state.jobs.set(JOB_ID, { _id: JOB_ID, collectionId: COLLECTION_ID, status: 'running', targetVersion: 3 })
    expect(await (await t.job()).json()).toEqual({ status: 'running', version: null, error: null })
  })

  test('publish job of a collection the bot may not publish is 404', async () => {
    const t = build(world)
    world.state.collection.slug = 'other'
    world.state.jobs.set(JOB_ID, { _id: JOB_ID, collectionId: COLLECTION_ID, status: 'completed', targetVersion: 3 })
    expect((await t.job()).status).toBe(404)
    expect((await t.job('not-an-id')).status).toBe(404)
  })

  const unavailablePreview = (count: number) => vi.fn(async () => ({ revision: 9, unavailableCount: count, addCount: 1, removeCount: 0 }))

  test('confirm_unavailable with a matching expected count is passed to enqueuePublish', async () => {
    const t = build(world, { getPublishPreview: unavailablePreview(4) })
    const response = await t.add({ body: { curation_id: 'c1', confirm_unavailable: true, expected_unavailable_count: 4 } })
    expect(response.status).toBe(202)
    expect(t.enqueuePublish).toHaveBeenCalledWith(world.payload, expect.objectContaining({ confirmUnavailable: true, expectedUnavailableCount: 4 }), expect.anything())
  })

  test('confirm_unavailable with a mismatching or missing expected count is 409 with the live count', async () => {
    const t = build(world, { getPublishPreview: unavailablePreview(4) })
    const wrong = await t.add({ body: { curation_id: 'c1', confirm_unavailable: true, expected_unavailable_count: 3 } })
    expect(wrong.status).toBe(409)
    expect(await wrong.json()).toEqual({ status: 'unavailable', unavailable: ['c1'], unavailable_count: 4 })
    const missing = await t.add({ idem: 'idem-2', body: { curation_id: 'c1', confirm_unavailable: true } })
    expect(missing.status).toBe(409)
    expect(t.enqueuePublish).not.toHaveBeenCalled()
  })

  test('rejects invalid confirm_unavailable / expected_unavailable_count types', async () => {
    const t = build(world)
    expect((await t.add({ body: { curation_id: 'c1', confirm_unavailable: 'yes' } })).status).toBe(400)
    expect((await t.add({ body: { curation_id: 'c1', expected_unavailable_count: -1 } })).status).toBe(400)
  })

  test('remove passes confirm_unavailable through too', async () => {
    world = makeWorld({ member: true })
    const t = build(world, { getPublishPreview: unavailablePreview(2) })
    expect((await t.remove({ body: {} })).status).toBe(409)
    const ok = await t.remove({ idem: 'idem-2', body: { confirm_unavailable: true, expected_unavailable_count: 2 } })
    expect(ok.status).toBe(202)
    expect(t.enqueuePublish).toHaveBeenCalledWith(world.payload, expect.objectContaining({ confirmUnavailable: true, expectedUnavailableCount: 2 }), expect.anything())
  })

  test('add already in the draft (new key) skips the enqueue and publishes', async () => {
    world = makeWorld({ pendingAdd: true })
    const t = build(world)
    const response = await t.add({ idem: 'idem-new', body: { curation_id: 'c1' } })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ status: 'publishing', publish_job_id: JOB_ID, target_version: 3 })
    expect(t.enqueueDraftOperation).not.toHaveBeenCalled()
    expect(t.enqueuePublish).toHaveBeenCalledTimes(1)
  })

  test('add already in the draft with publish=false reports draft_only without an operation', async () => {
    world = makeWorld({ pendingAdd: true })
    const t = build(world)
    const response = await t.add({ body: { curation_id: 'c1', publish: false } })
    expect(await response.json()).toEqual({ status: 'draft_only' })
  })

  test('re-adding a published member with a pending remove enqueues the add', async () => {
    world = makeWorld({ member: true, pendingRemove: true })
    const t = build(world)
    expect((await t.add({ body: { curation_id: 'c1' } })).status).toBe(202)
    expect(t.enqueueDraftOperation).toHaveBeenCalledWith(world.payload, expect.objectContaining({ action: 'add' }))
  })

  test('remove already pending in the draft skips the enqueue and publishes', async () => {
    world = makeWorld({ member: true, pendingRemove: true })
    const t = build(world)
    expect((await t.remove({ body: {} })).status).toBe(202)
    expect(t.enqueueDraftOperation).not.toHaveBeenCalled()
  })

  test('publish route: 202 with job, requires auth, slug and Idempotency-Key', async () => {
    const t = build(world)
    expect((await t.publish({ key: 'bad-key' })).status).toBe(401)
    expect((await t.publish({ idem: null })).status).toBe(400)
    const other = await t.call('post', '/publish', `${BASE}/collections/other/publish`, { slug: 'other' }, {})
    expect(other.status).toBe(403)
    const response = await t.publish({ body: {} })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ status: 'publishing', publish_job_id: JOB_ID, target_version: 3 })
    expect(t.enqueuePublish).toHaveBeenCalledWith(world.payload, expect.objectContaining({
      collectionId: COLLECTION_ID, ifMatch: 9, confirmUnavailable: false, actorId: 'service:concierge-bot', idempotencyKey: 'svc:concierge-bot:idem-1',
    }), expect.anything())
    expect(t.enqueueDraftOperation).not.toHaveBeenCalled()
  })

  test('publish route: nothing_to_publish when the draft has no pending change', async () => {
    const t = build(world, { getPublishPreview: vi.fn(async () => ({ revision: 9, unavailableCount: 0, addCount: 0, removeCount: 0 })) })
    const response = await t.publish({ body: {} })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'nothing_to_publish' })
    expect(t.enqueuePublish).not.toHaveBeenCalled()
  })

  test('publish route: 409 unavailable, then confirmed publish, and replay conflict on a different body', async () => {
    const t = build(world, { getPublishPreview: unavailablePreview(5) })
    const blocked = await t.publish({ body: {} })
    expect(blocked.status).toBe(409)
    expect(await blocked.json()).toEqual({ status: 'unavailable', unavailable: [], unavailable_count: 5 })
    const mismatch = await t.publish({ idem: 'idem-2', body: { confirm_unavailable: true, expected_unavailable_count: 4 } })
    expect(mismatch.status).toBe(409)
    expect((await mismatch.json()).unavailable_count).toBe(5)
    const ok = await t.publish({ idem: 'idem-3', body: { confirm_unavailable: true, expected_unavailable_count: 5 } })
    expect(ok.status).toBe(202)
    world.state.jobs.get(JOB_ID)!.confirmedUnavailableCount = 5
    expect((await t.publish({ idem: 'idem-1', body: {} })).status).toBe(409) // not the same key: just ensures no crash
    const replayDifferent = await t.publish({ idem: 'idem-3', body: {} })
    expect(replayDifferent.status).toBe(409)
    expect((await replayDifferent.json()).error.code).toBe('idempotency_conflict')
    const replaySame = await t.publish({ idem: 'idem-3', body: { confirm_unavailable: true, expected_unavailable_count: 5 } })
    expect(replaySame.status).toBe(202)
    expect(t.enqueuePublish).toHaveBeenCalledTimes(1)
  })

  test('state route returns the collection state, pending changes, unavailable count and last job', async () => {
    Object.assign(world.state.collection, { title: 'Favorites', draftState: 'dirty' })
    world.state.jobs.set(JOB_ID, { _id: JOB_ID, collectionId: COLLECTION_ID, status: 'conflicted', targetVersion: 3, checkpoint: 'unavailable_count_changed' })
    const t = build(world, { getPublishPreview: unavailablePreview(2) })
    expect((await t.state({ key: 'bad-key' })).status).toBe(401)
    const response = await t.state()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      slug: 'favorites', title: 'Favorites', current_published_version: 2, draft_state: 'dirty', revision: 9, draft_revision: 3,
      pending: [{ curation_id: 'c1', desired_state: 'add' }], unavailable_count: 2,
      last_publish_job: { id: JOB_ID, status: 'conflicted', target_version: 3, checkpoint: 'unavailable_count_changed' },
    })
  })

  test('state route: unavailable_count is null when the preview cannot be computed, last_publish_job null without jobs', async () => {
    const t = build(world, { getPublishPreview: vi.fn(async () => { throw new AdminHttpError(423, 'draft_locked') }) })
    const body = await (await t.state()).json()
    expect(body.unavailable_count).toBeNull()
    expect(body.last_publish_job).toBeNull()
    const other = await t.call('get', '/state', `${BASE}/collections/other/state`, { slug: 'other' }, {})
    expect(other.status).toBe(403)
  })
})
