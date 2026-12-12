import { readEnv } from '../env'
import { AdminHttpError } from '../http/errors'

export interface BotAuthorization {
  authorized: boolean
  bot: string | null
  collections: string[]
}

export interface BotIntrospector {
  introspectBot(apiKey: string, bot: string): Promise<BotAuthorization>
}

/** Service-key call to FastAPI; the bot's API key is only forwarded, never stored or logged. */
export class FastApiBotIntrospector implements BotIntrospector {
  async introspectBot(apiKey: string, bot: string): Promise<BotAuthorization> {
    const env = readEnv()
    let response: Response
    try {
      response = await fetch(`${env.fastApiBaseUrl}/api/v3/auth/cms/introspect-bot`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-CMS-Service-Key': env.cmsServiceKey },
        body: JSON.stringify({ api_key: apiKey, bot }),
      })
    } catch {
      throw new AdminHttpError(503, 'authorization_unavailable')
    }
    // A rejected service key is our misconfiguration, not the bot's fault.
    if (!response.ok) throw new AdminHttpError(503, 'authorization_unavailable')
    const body = await response.json().catch(() => null) as Record<string, unknown> | null
    if (!body || typeof body.authorized !== 'boolean') throw new AdminHttpError(503, 'authorization_unavailable')
    const collections = Array.isArray(body.collections) ? body.collections.filter((slug): slug is string => typeof slug === 'string') : []
    return { authorized: body.authorized, bot: typeof body.bot === 'string' ? body.bot : null, collections }
  }
}
