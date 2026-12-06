import type { ChatApi } from './chat-api.ts'
import type { Conversation } from './local-chat.ts'

/** Relit autant de salons qu’avant la coupure en repartant du premier curseur. */
export async function recoverConversations(api: Pick<ChatApi, 'conversations'>, minimum: number, signal: AbortSignal) {
  const items = new Map<string, Conversation>()
  const seen = new Set<string>()
  let cursor: string | null = null
  do {
    const page = await api.conversations(cursor, signal)
    for (const room of page.items) items.set(room.id, room)
    cursor = page.next_cursor
    if (cursor && seen.has(cursor)) throw new Error('Le serveur a renvoyé un curseur déjà utilisé.')
    if (cursor) seen.add(cursor)
  } while (cursor && items.size < minimum)
  return { items: [...items.values()], next_cursor: cursor }
}

export function removeRoomCache<T>(previous: ReadonlyMap<string, T>, ids: ReadonlySet<string>) {
  if (![...ids].some((id) => previous.has(id))) return previous
  const next = new Map(previous)
  for (const id of ids) next.delete(id)
  return next
}
