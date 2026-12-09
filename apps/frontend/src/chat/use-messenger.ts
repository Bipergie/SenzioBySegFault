import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { ChatApiError, describeError, isTransientError } from './chat-api.ts'
import type { ChatApi, CreateConversation, ProfileUpdate } from './chat-api.ts'
import { recoverConversations, removeRoomCache } from './conversation-list.ts'
import { clearLegacyChat, compareMessages, loadPreferences, MAX_MESSAGE_LENGTH, savePreferences, toMicrosecondTimestamp } from './local-chat.ts'
import type { Conversation, FileMeta, Identity, Message, PendingMessage, ReactionUpdate, UserProfile } from './local-chat.ts'
import { withLiveMessages } from './live-messages.ts'
import { mergeMessages, recoverHistory, refreshHistory } from './message-history.ts'
import type { History } from './message-history.ts'
import { useOutbox } from './use-outbox.ts'
import { usePresence } from './use-presence.ts'
import { useRoomSocket } from './use-room-socket.ts'

export function useMessenger(identity: Identity, api: ChatApi | undefined, current: string | undefined) {
  const [preferences, setPreferences] = useState(() => loadPreferences(identity.id))
  const [stored, setStored] = useState(true)
  const [networkAvailable, setNetworkAvailable] = useState(navigator.onLine)
  const [listed, setConversations] = useState<Conversation[]>([])
  const [liveMessages, setLiveMessages] = useState<ReadonlyMap<string, ReadonlyMap<string, Message>>>(() => new Map())
  const [readThrough, setReadThrough] = useState<ReadonlyMap<string, Message>>(() => new Map())
  const [contacts, setContacts] = useState<UserProfile[]>([])
  const [contactsError, setContactsError] = useState<string>()
  const [contactsRefresh, setContactsRefresh] = useState(0)
  const [user, setUser] = useState<Awaited<ReturnType<ChatApi['currentUser']>>>()
  const [profileRefresh, setProfileRefresh] = useState(0)
  const [reactionUpdates, setReactionUpdates] = useState<ReadonlyMap<string, ReactionUpdate>>(() => new Map())
  const [cursor, setCursor] = useState<string | null>(null)
  const [histories, setHistories] = useState<ReadonlyMap<string, History>>(() => new Map())
  const [loadingHistoryRoom, setLoadingHistoryRoom] = useState<string>()
  const [loadingOlderRoom, setLoadingOlderRoom] = useState<string>()
  const [directoryError, setDirectoryError] = useState<string>()
  const [listRetry, setListRetry] = useState(0)
  const [reconnections, setReconnections] = useState(0)
  const [serviceError, setServiceError] = useState<string>()
  const [closing, setClosing] = useState(false)
  const ending = useRef(false)
  const olderRequest = useRef<AbortController | undefined>(undefined)
  const departures = useRef(new Map<string, number>())
  const roomUpdates = useRef(new Map<string, number>())
  const missingRooms = useRef(new Set<string>())
  const revision = useRef(0)
  const reconciledConnection = useRef(0)
  const listEpoch = useRef(0)
  const listedSnapshot = useRef(listed)
  listedSnapshot.current = listed
  const openRoom = useRef(current)
  openRoom.current = current
  const profileRevision = useRef(0)
  const historyConnection = useRef(new Map<string, number>())
  const pendingReactions = useRef(new Set<string>())
  const lastReadRequest = useRef(new Map<string, Message>())
  const historySnapshot = useRef(histories)
  historySnapshot.current = histories
  const liveSnapshot = useRef(liveMessages)
  liveSnapshot.current = liveMessages
  const conversations = useMemo(() => listed.map((room) =>
    withLiveMessages(room, liveMessages.get(room.id)?.values(), user?.id, readThrough.get(room.id))),
  [listed, liveMessages, user?.id, readThrough])
  const baseHistory = current ? histories.get(current) : undefined
  const arrivals = current ? liveMessages.get(current) : undefined
  // Le curseur REST reste celui de l'historique récupéré : un événement peut arriver avant le rattrapage.
  const activeHistory = useMemo(() => baseHistory && {
    ...baseHistory,
    messages: (arrivals ? mergeMessages([...arrivals.values()], baseHistory.messages) : baseHistory.messages).map((message) => {
      const update = reactionUpdates.get(message.id)
      return update && (update.reactions_version ?? 0) > (message.reactions_version ?? 0) ? { ...message, ...update } : message
    }),
  }, [baseHistory, arrivals, reactionUpdates])
  const loadingHistory = !!current && (loadingHistoryRoom === current || loadingOlderRoom === current)
  const { statuses, session } = usePresence(closing ? undefined : api?.presenceConnection, () => {
    setReconnections((number) => number + 1)
    lastReadRequest.current.clear()
  }, (message) => outbox.receiveBroadcast(message))
  const outbox = useOutbox(session, networkAvailable && !closing, receiveMessage)
  const roomSocket = useRoomSocket(session, listed.some((room) => room.id === current) ? current : undefined)

  function receiveMessage(message: Message) {
    if (ending.current) return
    const id = message.conversation_id
    const known = listed.some((room) => room.id === id)
    if (!known && departures.current.has(id)) return
    setLiveMessages((rooms) => {
      const current = rooms.get(id)
      if (current?.has(message.id)) return rooms
      return new Map(rooms).set(id, new Map(current).set(message.id, message))
    })
    if (!known && !missingRooms.current.has(id)) {
      missingRooms.current.add(id)
      setListRetry((count) => count + 1)
    }
  }

  function changeHistory(id: string, update: (previous: History | undefined) => History | undefined) {
    setHistories((list) => {
      const previous = list.get(id)
      const next = update(previous)
      if (previous === next) return list
      const updated = new Map(list)
      if (next) updated.set(id, next)
      else updated.delete(id)
      return updated
    })
  }

  useLayoutEffect(() => {
    if (ending.current) return
    setStored(savePreferences(identity.id, preferences))
  }, [identity.id, preferences])

  useEffect(() => {
    function updateNetwork() { setNetworkAvailable(navigator.onLine) }
    window.addEventListener('offline', updateNetwork)
    window.addEventListener('online', updateNetwork)
    return () => {
      window.removeEventListener('offline', updateNetwork)
      window.removeEventListener('online', updateNetwork)
    }
  }, [])

  useEffect(() => {
    if (!api || !networkAvailable || closing) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let delay = 1_000
    async function reload() {
      if (!api || signal.aborted) return
      const snapshot = revision.current
      const reconcile = reconciledConnection.current !== reconnections
      const previousRooms = new Set(listedSnapshot.current.map(({ id }) => id))
      const isRecent = (id: string) => (roomUpdates.current.get(id) ?? 0) > snapshot
      ++listEpoch.current
      try {
        const page = await recoverConversations(api, reconcile ? previousRooms.size : 0, signal)
        if (signal.aborted) return
        const opened = openRoom.current
        if (reconcile && opened && previousRooms.has(opened) && !page.items.some(({ id }) => id === opened)) {
          try {
            const conversation = await api.conversation(opened, signal)
            if (!conversation.archivee_le) page.items.push(conversation)
            else if (!signal.aborted && !isRecent(opened)) membershipChange.current(opened, undefined)
          } catch (error) {
            if (!(error instanceof ChatApiError) || error.status !== 404) throw error
            if (!signal.aborted && !isRecent(opened)) membershipChange.current(opened, undefined)
          }
        }
        if (signal.aborted) return
        const visible = page.items.filter((room) => (departures.current.get(room.id) ?? 0) <= snapshot)
        for (const room of visible) {
          departures.current.delete(room.id)
          missingRooms.current.delete(room.id)
        }
        if (reconcile) {
          const returnedIds = new Set(visible.map(({ id }) => id))
          const missing = new Set([...previousRooms].filter((id) => !returnedIds.has(id) && !isRecent(id)))
          clearRoomCaches(missing)
          // Une page suivante peut contenir un salon simplement déplacé. Ses envois
          // restent en attente jusqu’à un retrait confirmé ou un refus de l’API.
          if (!page.next_cursor) {
            for (const id of missing) recordDeparture(id)
          }
        }
        setConversations((list) => {
          const retained = list.filter(({ id }) => isRecent(id) || (reconcile ? !previousRooms.has(id) : !!page.next_cursor))
          const updated = new Map(retained.map((room) => [room.id, room]))
          for (const room of visible) if (!updated.has(room.id) || !isRecent(room.id)) updated.set(room.id, room)
          return [...updated.values()]
        })
        reconciledConnection.current = reconnections
        ++listEpoch.current
        setCursor(page.next_cursor)
        setDirectoryError(undefined)
      } catch (error) {
        if (signal.aborted) return
        setDirectoryError(describeError(error))
        if (isTransientError(error)) {
          timer = setTimeout(() => { void reload() }, delay)
          delay = Math.min(delay * 2, 30_000)
        }
      }
    }

    void reload()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [api, closing, listRetry, networkAvailable, reconnections])

  useEffect(() => {
    if (!api || !networkAvailable || closing) return
    const controller = new AbortController()
    const { signal } = controller
    void api.contacts(signal).then((profiles) => {
      if (signal.aborted) return
      const collator = new Intl.Collator('fr', { sensitivity: 'base' })
      setContacts(profiles.sort((a, b) => collator.compare(a.nom, b.nom) || collator.compare(a.prenom, b.prenom)))
      setContactsError(undefined)
    }).catch((failure: unknown) => {
      if (!signal.aborted) setContactsError(describeError(failure))
    })
    return () => controller.abort()
  }, [api, closing, contactsRefresh, networkAvailable, reconnections])

  const membershipChange = useRef(applyMembershipChange)
  membershipChange.current = applyMembershipChange

  function applyMembershipChange(id: string, conversation: Conversation | undefined) {
    if (conversation) {
      const wasRemoved = departures.current.delete(id)
      updateConversation(conversation)
      if (wasRemoved && current === id) setReconnections((number) => number + 1)
    } else {
      forgetGroup(id)
    }
  }

  useEffect(() => {
    if (!api || !session) return
    const pending = new Map<string, AbortController>()
    const { socket } = session
    const changed = ({ conversation_id: id }: { conversation_id: string }) => {
      pending.get(id)?.abort()
      const controller = new AbortController()
      const { signal } = controller
      pending.set(id, controller)
      void api.conversation(id, signal).then((conversation) => {
        if (!signal.aborted) membershipChange.current(id, conversation.archivee_le ? undefined : conversation)
      }).catch((failure: unknown) => {
        if (!signal.aborted && failure instanceof ChatApiError && failure.status === 404) membershipChange.current(id, undefined)
      }).finally(() => {
        if (pending.get(id) === controller) pending.delete(id)
      })
    }
    const refresh = () => setContactsRefresh((number) => number + 1)
    const refreshOwn = () => setProfileRefresh((number) => number + 1)
    socket.on('conversation_changed', changed)
    socket.on('profile_changed', refresh)
    socket.on('own_profile_changed', refreshOwn)
    socket.on('reactions_changed', applyReactions)
    return () => {
      socket.off('conversation_changed', changed)
      socket.off('profile_changed', refresh)
      socket.off('own_profile_changed', refreshOwn)
      socket.off('reactions_changed', applyReactions)
      for (const controller of pending.values()) controller.abort()
    }
  }, [api, session])

  useEffect(() => {
    if (!api || !networkAvailable || closing) return
    const controller = new AbortController()
    const { signal } = controller
    const version = profileRevision.current
    let retry: ReturnType<typeof setTimeout>
    let delay = 1_000

    async function load() {
      if (!api || signal.aborted || version !== profileRevision.current) return
      try {
        const profile = await api.currentUser(signal)
        if (!signal.aborted && version === profileRevision.current) setUser(profile)
      } catch (error) {
        if (!signal.aborted && isTransientError(error)) {
          retry = setTimeout(() => { void load() }, delay)
          delay = Math.min(delay * 2, 30_000)
        }
      }
    }

    void load()
    return () => { controller.abort(); clearTimeout(retry) }
  }, [api, closing, listRetry, networkAvailable, profileRefresh, reconnections])

  async function updateProfile(update: ProfileUpdate) {
    if (!api || !user || ending.current) return
    const profile = await api.updateProfile(update)
    if (ending.current) return
    ++profileRevision.current
    setUser((previous) => previous && { ...previous, ...profile })
    setProfileRefresh((number) => number + 1)
  }

  async function changeAvatar(file: File | null) {
    if (!api || !user || ending.current) return
    const uploaded = file && await api.uploadAvatar(file)
    await updateProfile({ avatar_file_id: uploaded?.id ?? null })
  }

  useEffect(() => {
    olderRequest.current?.abort()
    olderRequest.current = undefined
    setLoadingOlderRoom(undefined)
    if (!api || !current || !networkAvailable || closing) {
      setLoadingHistoryRoom(undefined)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    const snapshot = historySnapshot.current.get(current)
    const liveAtStart = liveSnapshot.current.get(current)
    const revisionAtStart = revision.current
    setLoadingHistoryRoom(current)
    const refresh = snapshot && historyConnection.current.get(current) !== reconnections
    const request = refresh ? refreshHistory(api, current, snapshot, signal) : recoverHistory(api, current, snapshot, signal)
    void request.then(({ history, replace }) => {
      if (signal.aborted || (departures.current.get(current) ?? 0) > revisionAtStart) return
      if (replace && snapshot?.after) {
        // Le repère n'est plus visible. Les événements antérieurs à cette requête ne sont plus fiables.
        setLiveMessages((rooms) => {
          const cached = rooms.get(current)
          if (!cached || !liveAtStart) return rooms
          const recent = new Map([...cached].filter(([id]) => !liveAtStart.has(id)))
          return new Map(rooms).set(current, recent)
        })
        setReadThrough((rooms) => {
          const next = new Map(rooms)
          next.delete(current)
          return next
        })
      }
      historyConnection.current.set(current, reconnections)
      changeHistory(current, (previous) => ({
        ...history,
        messages: mergeMessages(
          replace && snapshot?.after ? [] : previous?.messages ?? [],
          history.messages,
        ),
      }))
    }).catch((error: unknown) => {
      if (signal.aborted) return
      if (error instanceof ChatApiError && error.status === 404) forgetGroup(current)
      else setServiceError(describeError(error))
    }).finally(() => {
      if (!signal.aborted) {
        setLoadingHistoryRoom(undefined)
      }
    })
    return () => controller.abort()
  }, [api, closing, current, networkAvailable, reconnections])

  function clearRoomCaches(ids: ReadonlySet<string>) {
    if (!ids.size) return
    setHistories((rooms) => removeRoomCache(rooms, ids))
    setLiveMessages((rooms) => removeRoomCache(rooms, ids))
    setReadThrough((rooms) => removeRoomCache(rooms, ids))
    setReactionUpdates((updates) => new Map([...updates].filter(([, update]) => !ids.has(update.conversation_id))))
    for (const id of ids) {
      historyConnection.current.delete(id)
      lastReadRequest.current.delete(id)
    }
  }

  function recordDeparture(id: string) {
    departures.current.set(id, ++revision.current)
    roomUpdates.current.delete(id)
    outbox.forgetRoom(id)
  }

  function forgetGroup(id: string) {
    recordDeparture(id)
    setConversations((list) => list.filter((room) => room.id !== id))
    clearRoomCaches(new Set([id]))
  }

  function updateConversation(room: Conversation) {
    if (ending.current || room.archivee_le) return
    roomUpdates.current.set(room.id, ++revision.current)
    setConversations((list) => [...list.filter((item) => item.id !== room.id), room])
  }

  async function updateNotifications(id: string, enabled: boolean) {
    if (!api || ending.current) return
    const follow = await api.updateFollow(id, { notifications_actives: enabled })
    if (ending.current || departures.current.has(id)) return
    roomUpdates.current.set(id, ++revision.current)
    setConversations((list) => list.map((room) => room.id === id
      ? { ...room, notifications_actives: follow.notifications_actives } : room))
  }

  async function loadMoreConversations() {
    if (!api || !cursor) return
    const snapshot = revision.current
    const epoch = listEpoch.current
    try {
      const page = await api.conversations(cursor)
      if (ending.current || epoch !== listEpoch.current) return
      const visible = page.items.filter(({ id }) =>
        (departures.current.get(id) ?? 0) <= snapshot && (roomUpdates.current.get(id) ?? 0) <= snapshot)
      setConversations((list) => [...new Map([...list, ...visible].map((room) => [room.id, room])).values()])
      setCursor(page.next_cursor)
    } catch (error) {
      if (!ending.current) setServiceError(describeError(error))
    }
  }

  async function loadOlder() {
    const first = activeHistory?.messages[0]
    if (!api || !current || !first || loadingHistory || olderRequest.current) return
    const controller = new AbortController()
    const { signal } = controller
    olderRequest.current = controller
    setLoadingOlderRoom(current)
    try {
      const page = await api.messages(current, { before: first.id }, signal)
      if (ending.current || signal.aborted) return
      changeHistory(current, (previous) => previous && {
        ...previous, messages: mergeMessages(page.items, previous.messages), hasMore: page.has_more,
      })
    } catch (error) {
      if (!ending.current && !signal.aborted) setServiceError(describeError(error))
    } finally {
      if (olderRequest.current === controller) {
        olderRequest.current = undefined
        setLoadingOlderRoom(undefined)
      }
    }
  }

  async function createConversation(body: CreateConversation) {
    if (!api) throw new Error('Messagerie indisponible.')
    const room = await api.createConversation(body)
    updateConversation(room)
    return room
  }

  function sendMessage(conversation_id: string, texte: string, repond_a_id: string | undefined, files: FileMeta[]) {
    if (!api || !user || ending.current || (!texte.trim() && !files.length) || texte.length > MAX_MESSAGE_LENGTH) return false
    const id = crypto.randomUUID()
    const message: PendingMessage = {
      id, id_envoi_client: id, conversation_id, texte, repond_a_id, pieces_jointes: files,
      auteur_id: user.id, envoye_le: toMicrosecondTimestamp(new Date()), pending: true,
    }
    outbox.enqueue(message)
    return true
  }

  function applyReactions(update: ReactionUpdate) {
    if (ending.current || !update || typeof update.reactions_version !== 'number' ||
      !Array.isArray(update.reactions) || departures.current.has(update.conversation_id)) return
    if (openRoom.current !== update.conversation_id && !historySnapshot.current.has(update.conversation_id)) return
    const version = update.reactions_version
    setReactionUpdates((updates) => (updates.get(update.id)?.reactions_version ?? -1) >= version
      ? updates : new Map(updates).set(update.id, update))
  }

  async function react(messageId: string, emoji: string) {
    const message = activeHistory?.messages.find((item) => item.id === messageId)
    if (!api || !user || !message || message.retire_le || pendingReactions.current.has(messageId)) return
    const summary = message.reactions?.find((item) => item.emoji === emoji)
    pendingReactions.current.add(messageId)
    try {
      applyReactions(await api.react(messageId, emoji, !summary?.user_ids.includes(user.id)))
    } catch (error) {
      if (!ending.current) setServiceError(describeError(error))
    } finally {
      pendingReactions.current.delete(messageId)
    }
  }

  async function markRead(id: string, message: Message) {
    const pending = lastReadRequest.current.get(id)
    if (!api || !networkAvailable || ending.current || (pending && compareMessages(pending, message) >= 0)) return
    lastReadRequest.current.set(id, message)
    try {
      await api.updateFollow(id, { dernier_message_lu_id: message.id })
      if (ending.current || departures.current.has(id)) return
      setReadThrough((rooms) => {
        const previous = rooms.get(id)
        return previous && compareMessages(previous, message) >= 0 ? rooms : new Map(rooms).set(id, message)
      })
    } catch {
      if (lastReadRequest.current.get(id) === message) lastReadRequest.current.delete(id)
    }
  }

  function clearSession() {
    ending.current = true
    setClosing(true)
    clearLegacyChat(identity.id)
    setConversations([])
    setContacts([])
    setContactsError(undefined)
    setUser(undefined)
    setReactionUpdates(new Map())
    setHistories(new Map())
    setLiveMessages(new Map())
    setReadThrough(new Map())
    outbox.clear()
    setCursor(null)
    setServiceError(undefined)
    setDirectoryError(undefined)
  }

  return {
    preferences, setPreferences, stored, networkAvailable, conversations, contacts, user, updateProfile, changeAvatar,
    contactsError, refreshContacts: () => setContactsRefresh((number) => number + 1),
    cursor, history: activeHistory, loadingHistory, outbox, serviceError, directoryError, updateConversation, forgetGroup,
    loadMoreConversations, loadOlder, createConversation, sendMessage, react, markRead, updateNotifications, clearSession,
    presence: networkAvailable ? statuses : undefined,
    socketSession: session,
    realtimeConnected: networkAvailable && !!session,
    typingUsers: roomSocket.typingUsers, setTyping: roomSocket.setTyping,
    retryConversations: () => setListRetry((number) => number + 1),
  }
}
