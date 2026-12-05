import { useEffect, useRef, useState } from 'preact/hooks'
import { ACK_TIMEOUT, isTransientSocketCode } from './chat-socket.ts'
import type { SocketSession, TypingEvent } from './chat-socket.ts'

const TYPING_IDLE = 3000
const TYPING_REFRESH = 2000
const TYPING_EXPIRY = 6000
type Timer = ReturnType<typeof setTimeout>
type OpenRoom = {
  id: string
  session: SocketSession
  requested: boolean
  joined: boolean
  typing: boolean
  lastTyping?: number
  idle?: Timer
}

function sendTyping(room: OpenRoom) {
  const { socket, signal } = room.session
  if (!room.joined || signal.aborted || !socket.connected) return
  const now = Date.now()
  if (room.typing ? room.lastTyping !== undefined && now - room.lastTyping < TYPING_REFRESH : room.lastTyping === undefined) return
  socket.emit('typing', { conversation_id: room.id, typing: room.typing })
  room.lastTyping = room.typing ? now : undefined
}

export function useRoomSocket(session: SocketSession | undefined, id: string | undefined) {
  const active = useRef<OpenRoom | undefined>(undefined)
  const operations = useRef<{ session: SocketSession; pending: Promise<void> } | undefined>(undefined)
  const [typing, setTyping] = useState<{ id: string; users: readonly string[] }>()

  useEffect(() => {
    setTyping(undefined)
    if (!session || !id || session.signal.aborted) return
    const { socket, signal } = session
    const room: OpenRoom = { id, session, requested: false, joined: false, typing: false }
    active.current = room
    const queue = operations.current?.session === session ? operations.current : { session, pending: Promise.resolve() }
    operations.current = queue
    const expiry = new Map<string, Timer>()
    let retry: Timer | undefined

    function stopShowing(userId: string) {
      clearTimeout(expiry.get(userId))
      expiry.delete(userId)
      setTyping((current) => current?.id === room.id && current.users.includes(userId)
        ? { id: room.id, users: current.users.filter((user) => user !== userId) } : current)
    }

    function onTyping(event: TypingEvent) {
      if (active.current !== room || signal.aborted || event?.conversation_id !== id ||
        typeof event.user_id !== 'string' || typeof event.typing !== 'boolean') return
      if (!event.typing) {
        stopShowing(event.user_id)
        return
      }
      clearTimeout(expiry.get(event.user_id))
      expiry.set(event.user_id, setTimeout(() => stopShowing(event.user_id), TYPING_EXPIRY))
      setTyping((current) => {
        const users = current?.id === id ? current.users : []
        return users.includes(event.user_id) ? current : { id, users: [...users, event.user_id] }
      })
    }

    function join() {
      queue.pending = queue.pending.then(async () => {
        if (active.current !== room || signal.aborted || !socket.connected) return
        room.requested = true
        try {
          const response = await socket.timeout(ACK_TIMEOUT).emitWithAck('join_room', { conversation_id: room.id })
          if (response?.ok) {
            room.joined = true
            if (active.current === room) sendTyping(room)
            return
          }
          if (response?.ok === false && !isTransientSocketCode(response.error.code)) return
        } catch {
          // Un accusé perdu peut être suivi d'un nouveau join sans dupliquer l'adhésion au salon.
        }
        if (active.current === room && !signal.aborted) retry = setTimeout(join, 3000)
      })
    }

    socket.on('typing', onTyping)
    join()
    return () => {
      active.current = undefined
      clearTimeout(retry)
      clearTimeout(room.idle)
      expiry.forEach(clearTimeout)
      socket.off('typing', onTyping)
      // Attend le join précédent pour qu'un changement rapide de fil ne laisse pas un salon rejoint.
      queue.pending = queue.pending.then(async () => {
        if (!room.requested || signal.aborted || !socket.connected) return
        room.typing = false
        sendTyping(room)
        await socket.timeout(ACK_TIMEOUT).emitWithAck('leave_room', { conversation_id: room.id }).catch(() => undefined)
      })
    }
  }, [session, id])

  return {
    typingUsers: session && typing?.id === id ? typing?.users ?? [] : [],
    setTyping(activeTyping: boolean) {
      const room = active.current
      if (!room || room.id !== id || room.session !== session) return
      clearTimeout(room.idle)
      room.typing = activeTyping
      sendTyping(room)
      if (activeTyping) room.idle = setTimeout(() => {
        room.typing = false
        sendTyping(room)
      }, TYPING_IDLE)
    },
  }
}
