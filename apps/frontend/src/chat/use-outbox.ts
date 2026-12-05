import { useEffect, useRef, useState } from 'preact/hooks'
import { sendSocketMessage } from './chat-socket.ts'
import type { SendError, SocketSession } from './chat-socket.ts'
import type { Message, PendingMessage } from './local-chat.ts'

type Entry = { message: PendingMessage; error?: SendError }
type Attempt = { message: PendingMessage; broadcasts: Map<string, Message> }

export function getSendableMessages(entries: readonly Entry[], active: ReadonlyMap<string, unknown>) {
  const rooms = new Set<string>()
  const ready: PendingMessage[] = []
  for (const { message, error } of entries) {
    const room = message.conversation_id
    if (rooms.has(room)) continue
    rooms.add(room)
    if (!error && !active.has(room)) ready.push(message)
  }
  return ready
}

export function useOutbox(
  session: SocketSession | undefined, available: boolean, onMessage: (message: Message) => void,
) {
  const [entries, setEntries] = useState<Entry[]>([])
  const active = useRef(new Map<string, Attempt>())
  const received = useRef(onMessage)
  received.current = onMessage

  useEffect(() => {
    const activeSends = active.current
    if (session && available) setEntries((items) => items.some((item) => item.error?.transient)
      ? items.map((item) => item.error?.transient ? { message: item.message } : item)
      : items)
    function releasePending() {
      for (const attempt of activeSends.values()) attempt.broadcasts.forEach((message) => received.current(message))
      activeSends.clear()
    }
    session?.signal.addEventListener('abort', releasePending)
    return () => {
      session?.signal.removeEventListener('abort', releasePending)
      releasePending()
    }
  }, [session, available])

  useEffect(() => {
    if (!session || !available || session.signal.aborted || !session.socket.connected) return
    for (const message of getSendableMessages(entries, active.current)) {
      const room = message.conversation_id
      const attempt: Attempt = { message, broadcasts: new Map() }
      active.current.set(room, attempt)
      function complete(result: Awaited<ReturnType<typeof sendSocketMessage>>) {
        if (session?.signal.aborted || active.current.get(room) !== attempt) return
        active.current.delete(room)
        if (result.message) {
          attempt.broadcasts.set(result.message.id, result.message)
          setEntries((items) => items.filter((item) => item.message.id !== message.id))
        } else {
          setEntries((items) => items.map((item) => item.message.id === message.id ? { ...item, error: result.error } : item))
        }
        attempt.broadcasts.forEach((confirmed) => received.current(confirmed))
      }
      void sendSocketMessage(session.socket, message).then(complete, () => {
        complete({ error: { text: 'Accusé d’envoi non reçu. Tu peux réessayer.', transient: true } })
      })
    }
  }, [session, available, entries])

  return {
    entries,
    receiveBroadcast(message: Message) {
      const attempt = active.current.get(message.conversation_id)
      // Le serveur peut diffuser à l’expéditeur avant de confirmer l’identifiant définitif.
      if (attempt?.message.auteur_id === message.auteur_id) attempt.broadcasts.set(message.id, message)
      else received.current(message)
    },
    enqueue: (message: PendingMessage) => setEntries((items) => [...items, { message }]),
    retry: (id: string) => setEntries((items) => items.map((item) => item.message.id === id && item.error?.transient
      ? { message: item.message } : item)),
    discard: (id: string) => setEntries((items) => items.filter((item) => item.message.id !== id || !item.error)),
    forgetRoom(room: string) {
      active.current.delete(room)
      setEntries((items) => items.filter((item) => item.message.conversation_id !== room))
    },
    clear() {
      active.current.clear()
      setEntries([])
    },
  }
}
