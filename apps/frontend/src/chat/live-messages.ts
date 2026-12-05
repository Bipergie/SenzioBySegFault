import { compareMessages } from './local-chat.ts'
import type { Conversation, Message } from './local-chat.ts'

export function withLiveMessages(room: Conversation, messages: Iterable<Message> | undefined,
  userId: string | undefined, readThrough: Message | undefined): Conversation {
  const last = room.dernier_message
  const snapshot = last ?? { id: '', envoye_le: room.derniere_activite }
  let latest = last
  let unread = readThrough && compareMessages(snapshot, readThrough) <= 0 ? 0 : room.non_lus
  for (const message of messages ?? []) {
    // La liste REST compte déjà ce qui était arrivé jusqu'à son dernier message.
    if (compareMessages(message, snapshot) <= 0) continue
    if (!latest || compareMessages(message, latest) > 0) latest = message
    if (userId && message.auteur_id !== userId && (!readThrough || compareMessages(message, readThrough) > 0)) unread++
  }
  return latest === last && unread === room.non_lus ? room : {
    ...room, non_lus: unread, dernier_message: latest, derniere_activite: latest?.envoye_le ?? room.derniere_activite,
  }
}
