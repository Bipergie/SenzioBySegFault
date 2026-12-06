import { useEffect, useRef, useState } from 'preact/hooks'
import { io } from 'socket.io-client'
import type { ChatApi } from './chat-api.ts'
import { isMessage } from './chat-socket.ts'
import type { ChatSocket, SocketSession } from './chat-socket.ts'
import type { Message } from './local-chat.ts'

type UserStatus = { user_id: string; online: boolean | null }

function isUserStatus(value: unknown): value is UserStatus {
  return typeof value === 'object' && value !== null &&
    'user_id' in value && typeof value.user_id === 'string' && value.user_id.length > 0 &&
    'online' in value && (typeof value.online === 'boolean' || value.online === null)
}

export function usePresence(connection: ChatApi['presenceConnection'] | undefined, onReconnect: () => void,
  onMessage: (message: Message) => void) {
  const [statuses, setStatuses] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const [session, setSession] = useState<SocketSession>()
  const reconnect = useRef(onReconnect)
  reconnect.current = onReconnect
  const receive = useRef(onMessage)
  receive.current = onMessage

  useEffect(() => {
    function clear() { setStatuses((current) => current.size ? new Map() : current) }
    clear()
    setSession(undefined)
    if (!connection) return

    let active = true
    let connectedBefore = false
    let controller: AbortController | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let delay = 1000
    const socket: ChatSocket = io(connection.origin, {
      autoConnect: false,
      auth: (callback) => {
        void connection.getAccessToken().then((token) => {
          if (active) callback({ token })
        }).catch(() => {
          if (active) callback({})
        })
      },
    })

    function retryConnect() {
      if (retry !== undefined) return
      retry = setTimeout(() => {
        retry = undefined
        if (active && !socket.active) socket.connect()
      }, delay)
      delay = Math.min(delay * 2, 30_000)
    }

    socket.on('connect', () => {
      delay = 1000
      controller = new AbortController()
      setSession({ socket, signal: controller.signal })
      if (connectedBefore) reconnect.current()
      connectedBefore = true
    })
    socket.on('connect_error', (error: Error & { data?: { statusCode?: number } }) => {
      // Socket.IO relance les erreurs de transport. Les refus du handshake sont traités à part.
      if (!socket.active && error.data?.statusCode !== 403) retryConnect()
    })
    socket.on('user_status', (status: unknown) => {
      if (!socket.connected || !isUserStatus(status)) return
      setStatuses((current) => {
        const next = new Map(current)
        if (status.online === null) next.delete(status.user_id)
        else next.set(status.user_id, status.online)
        return next
      })
    })
    socket.on('presence_snapshot', (statuses: unknown) => {
      if (!socket.connected || !Array.isArray(statuses)) return
      const next = new Map<string, boolean>()
      for (const status of statuses) if (isUserStatus(status) && status.online !== null) next.set(status.user_id, status.online)
      setStatuses(next)
    })
    socket.on('new_message', (message) => {
      if (active && isMessage(message)) receive.current(message)
    })
    socket.on('disconnect', (reason) => {
      controller?.abort()
      setSession(undefined)
      clear()
      if (reason === 'io server disconnect') retryConnect()
    })
    socket.connect()

    return () => {
      active = false
      clearTimeout(retry)
      controller?.abort()
      socket.removeAllListeners()
      socket.disconnect()
    }
  }, [connection])

  return { statuses, session }
}
