import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { FastApiBotIntrospector } from '../../../src/auth/bot-introspect-client'
import { FastApiCatalogClient } from '../../../src/operations/catalog-client'
import { FastApiPublishAvailabilityClient } from '../../../src/publishing/availability-client'

beforeEach(() => {
  vi.stubEnv('CMS_SERVICE_KEY', 'service-key')
  vi.stubEnv('FASTAPI_BASE_URL', 'http://fastapi.test')
  vi.stubEnv('CMS_MONGODB_URL', 'mongodb://localhost/x')
  vi.stubEnv('PAYLOAD_SECRET', 'secret')
  vi.stubEnv('CMS_PUBLIC_SERVER_URL', 'http://localhost:3000')
})
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

test('introspect-bot sends the service key and the bot credentials and parses the answer', async () => {
  const fetchMock = vi.fn(async () => Response.json({ authorized: true, bot: 'b', collections: ['favorites'] }))
  vi.stubGlobal('fetch', fetchMock)
  const result = await new FastApiBotIntrospector().introspectBot('k', 'b')
  expect(result).toEqual({ authorized: true, bot: 'b', collections: ['favorites'] })
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toMatch(/\/api\/v3\/auth\/cms\/introspect-bot$/)
  expect((init.headers as Record<string, string>)['X-CMS-Service-Key']).toBe('service-key')
  expect(JSON.parse(String(init.body))).toEqual({ api_key: 'k', bot: 'b' })
})

test('a FastAPI failure is 503, never an authorization decision', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('x', { status: 500 })))
  await expect(new FastApiBotIntrospector().introspectBot('k', 'b')).rejects.toMatchObject({ status: 503 })
})

test('service actors skip the human-admin re-introspection in both clients', async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  await new FastApiCatalogClient().introspectAdmin('service:b')
  await new FastApiPublishAvailabilityClient().introspectAdmin('service:b')
  expect(fetchMock).not.toHaveBeenCalled()
})
