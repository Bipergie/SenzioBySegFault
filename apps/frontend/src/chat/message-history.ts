import { ChatApiError } from './chat-api.ts'
import type { ChatApi } from './chat-api.ts'
import { compareMessages, sortMessages } from './local-chat.ts'
import type { Message } from './local-chat.ts'

export type History = { messages: Message[]; hasMore: boolean; after?: string }
type HistoryUpdate = { history: History; replace: boolean }

export function mergeMessages(messages: Message[], additions: Message[]) {
  return sortMessages([...new Map([...messages, ...additions].map((message) => [message.id, message])).values()])
}

export async function recoverHistory(
  api: Pick<ChatApi, 'messages'>, roomId: string, previous: History | undefined, signal: AbortSignal,
): Promise<HistoryUpdate> {
  if (previous?.after) {
    try {
      let after = previous.after
      const messages: Message[] = []
      const seen = new Set([after])
      for (;;) {
        signal.throwIfAborted()
        const page = await api.messages(roomId, { after }, signal)
        messages.push(...page.items)
        const last = page.items.at(-1)?.id
        if (!page.has_more) return {
          history: { messages, hasMore: previous.hasMore, after: last ?? after },
          replace: false,
        }
        if (!last || seen.has(last)) throw new Error('Le curseur de rattrapage ne progresse pas.')
        seen.add(last)
        after = last
      }
    } catch (error) {
      // Une nouvelle adhésion peut rendre l’ancien repère et les pages en cache invisibles.
      if (!(error instanceof ChatApiError) || error.status !== 400 || error.code !== 'invalid_cursor') throw error
    }
  }

  signal.throwIfAborted()
  const page = await api.messages(roomId, {}, signal)
  let hasMore = page.has_more
  let messages = page.items
  if (previous && !previous.after) {
    // Sans repère d’envoi, un salon connu vide se rattrape depuis la page récente vers le début.
    const seen = new Set<string>()
    while (hasMore) {
      const before = messages[0]?.id
      if (!before || seen.has(before)) throw new Error('Le curseur historique ne progresse pas.')
      seen.add(before)
      signal.throwIfAborted()
      const older = await api.messages(roomId, { before }, signal)
      messages = mergeMessages(older.items, messages)
      hasMore = older.has_more
    }
  }
  return {
    history: { messages, hasMore, after: page.items.at(-1)?.id },
    replace: true,
  }
}

/** Recharge l’intervalle déjà affiché, y compris les réactions modifiées pendant une coupure. */
export async function refreshHistory(
  api: Pick<ChatApi, 'messages'>, roomId: string, previous: History, signal: AbortSignal,
): Promise<HistoryUpdate> {
  const update = await recoverHistory(api, roomId, undefined, signal)
  const { history } = update
  const oldest = previous.messages[0]
  while (oldest && history.hasMore && history.messages[0] && compareMessages(history.messages[0], oldest) > 0) {
    signal.throwIfAborted()
    const before = history.messages[0].id
    const page = await api.messages(roomId, { before }, signal)
    if (page.has_more && (!page.items.length || compareMessages(page.items[0]!, history.messages[0]) >= 0)) {
      throw new Error('Le curseur historique ne progresse pas.')
    }
    history.messages = mergeMessages(page.items, history.messages)
    history.hasMore = page.has_more
  }
  return update
}
