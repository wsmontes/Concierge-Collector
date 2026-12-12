/**
 * Actor identity for machine callers (chatbots). Humans carry the CMS user id;
 * a bot is recorded as `service:<bot>` in operations, publish jobs and audit
 * events. The prefix is the only marker: authorization of the bot is decided by
 * FastAPI at the service route (`introspect-bot`), never from this string.
 */
export const SERVICE_ACTOR_PREFIX = 'service:'

const BOT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

export function isValidBotName(bot: unknown): bot is string {
  return typeof bot === 'string' && BOT_PATTERN.test(bot)
}

export function serviceActorId(bot: string): string {
  return `${SERVICE_ACTOR_PREFIX}${bot}`
}

export function isServiceActor(actorId: string): boolean {
  return actorId.startsWith(SERVICE_ACTOR_PREFIX)
}
