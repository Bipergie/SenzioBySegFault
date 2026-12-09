import type { AccountUpdate, AdminAccount, Conversation, FileMeta, Membership, Message, ReactionUpdate, UserProfile } from './local-chat.ts'

export type CreateConversation =
  | { type: 'privee'; participant_id: string }
  | { type: 'groupe'; titre: string; member_ids: string[] }

type ConversationPage = { items: Conversation[]; next_cursor: string | null }
type MessagePage = { items: Message[]; has_more: boolean }
type Collection<T> = T[] | { items: T[]; next_cursor?: string | null }
type AccountPage = { items: AdminAccount[]; next_cursor: string | null }
type Follow = { notifications_actives: boolean; dernier_message_lu_id: string | null }
export type ProfileUpdate = Pick<UserProfile, 'avatar_file_id' | 'presence_visibility' | 'nom_affiche'>
export type RecentCall = {
  id: string
  initiateur_id: string
  lance_le: string
  issue: 'abouti' | 'refuse' | 'manque' | 'annule' | 'interrompu'
}
type CallQosSample = {
  via_relais_turn: boolean | null
  rtt_ms?: number
  gigue_ms?: number
  perte_paquets_pct?: number
  debit_kbps?: number
}
type Request = <T>(path: string, method?: string, data?: object, signal?: AbortSignal) => Promise<T>

export class ChatApiError extends Error {
  readonly status: number
  readonly code?: string

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function createChatApi(baseUrl: URL, getAccessToken: () => Promise<string>) {
  const base = baseUrl.href.replace(/\/$/, '')
  const request: Request = async (path, method = 'GET', data, signal) => {
    const token = await getAccessToken()
    const multipart = data instanceof FormData
    const response = await fetch(base + path, {
      method, signal, redirect: 'error', cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, ...(data && !multipart && { 'Content-Type': 'application/json' }) },
      body: multipart ? data : data ? JSON.stringify(data) : undefined,
    })
    if (!response.ok) {
      const error = await response.json().catch(() => null) as { message?: string; code?: string } | null
      throw new ChatApiError(response.status, error?.message ?? `Le serveur a répondu ${response.status}.`, error?.code)
    }
    const body = await response.text()
    return body ? JSON.parse(body) : undefined
  }

  const roomPath = (id: string) => `/conversations/${encodeURIComponent(id)}`
  const memberPath = (id: string, user: string) => `${roomPath(id)}/members/${encodeURIComponent(user)}`
  const filePath = (id: string) => `/files/${encodeURIComponent(id)}`

  async function collect<T>(path: string, signal?: AbortSignal): Promise<T[]> {
    const items: T[] = []
    let after: string | null = null
    const seen = new Set<string>()
    do {
      const page: Collection<T> = await request<Collection<T>>(
        `${path}?limit=100${after ? '&after=' + encodeURIComponent(after) : ''}`, 'GET', undefined, signal,
      )
      if (Array.isArray(page)) return [...items, ...page]
      items.push(...page.items)
      after = page.next_cursor ?? null
      if (after && seen.has(after)) throw new Error('Le serveur a renvoyé un curseur déjà utilisé.')
      if (after) seen.add(after)
    } while (after)
    return items
  }

  return {
    presenceConnection: { origin: baseUrl.origin, getAccessToken },
    currentUser: (signal?: AbortSignal) =>
      request<UserProfile & Pick<AdminAccount, 'role' | 'etat_compte'> & { supervision_enabled?: true }>('/me', 'GET', undefined, signal),
    updateProfile: (update: ProfileUpdate) => request<ProfileUpdate>('/me', 'PATCH', update),
    uploadAvatar: (file: File) => {
      const data = new FormData()
      data.set('usage', 'avatar')
      data.set('file', file)
      return request<FileMeta>('/files', 'POST', data)
    },
    adminAccounts: ({ q, after }: { q: string; after?: string }, signal: AbortSignal) => {
      const search = new URLSearchParams({ q, limit: '30' })
      if (after) search.set('after', after)
      return request<AccountPage>('/admin/users?' + search, 'GET', undefined, signal)
    },
    updateAccount: (id: string, update: AccountUpdate) =>
      request<AdminAccount>('/admin/users/' + encodeURIComponent(id), 'PATCH', update),
    openSupervision: () => request<{ url: string }>('/admin/supervision/session', 'POST'),
    closeSupervision: () => request<void>('/admin/supervision/session', 'DELETE', undefined, AbortSignal.timeout(3000)),
    contacts: (signal?: AbortSignal) => collect<UserProfile>('/users', signal),
    turnCredentials: (signal?: AbortSignal) => request<{ uris: string[]; username: string; credential: string }>(
      '/calls/turn-credentials', 'GET', undefined, signal,
    ),
    recentCalls: (id: string, signal: AbortSignal) =>
      request<{ items: RecentCall[] }>(roomPath(id) + '/calls', 'GET', undefined, signal),
    publishCallQos: (id: string, sample: CallQosSample, signal: AbortSignal) =>
      request<void>('/calls/' + encodeURIComponent(id) + '/qos', 'POST', sample, signal),
    conversations: (cursor?: string | null, signal?: AbortSignal) => request<ConversationPage>(
      '/conversations' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), 'GET', undefined, signal,
    ),
    messages: (id: string, options: { before?: string; after?: string } = {}, signal?: AbortSignal) => {
      const search = new URLSearchParams(options).toString()
      return request<MessagePage>(roomPath(id) + '/messages' + (search ? '?' + search : ''), 'GET', undefined, signal)
    },
    conversation: (id: string, signal?: AbortSignal) => request<Conversation>(roomPath(id), 'GET', undefined, signal),
    createConversation: (body: CreateConversation) => request<Conversation>('/conversations', 'POST', body),
    members: (id: string, signal?: AbortSignal) => collect<Membership>(roomPath(id) + '/members', signal),
    rename: (id: string, titre: string) => request<Conversation>(roomPath(id), 'PATCH', { titre }),
    addMembers: (id: string, user_ids: string[]) => request<void>(roomPath(id) + '/members', 'POST', { user_ids }),
    changeRole: (id: string, user: string, role: 'admin' | 'membre') => request<Membership>(memberPath(id, user), 'PATCH', { role }),
    removeMember: (id: string, user: string) => request<void>(memberPath(id, user), 'DELETE'),
    transfer: (id: string, new_owner_id: string) => request<void>(roomPath(id) + '/ownership', 'POST', { new_owner_id }),
    updateFollow: (id: string, update: { notifications_actives?: boolean; dernier_message_lu_id?: string }) =>
      request<Follow>(roomPath(id) + '/follow', 'PATCH', update),
    react: (id: string, emoji: string, add: boolean) => request<ReactionUpdate>(
      `/messages/${encodeURIComponent(id)}/reactions/${encodeURIComponent(emoji)}`, add ? 'PUT' : 'DELETE',
    ),
    uploadAttachment: (conversationId: string, file: File, signal: AbortSignal) => {
      const data = new FormData()
      data.set('usage', 'piece_jointe')
      data.set('conversation_id', conversationId)
      data.set('file', file)
      return request<FileMeta>('/files', 'POST', data, signal)
    },
    fileUrl: (id: string, signal?: AbortSignal) => request<{ url: string; expires_at: string }>(
      filePath(id) + '/download', 'GET', undefined, signal,
    ),
  }
}

export type ChatApi = ReturnType<typeof createChatApi>

export function isTransientError(error: unknown) {
  return error instanceof TypeError || (error instanceof ChatApiError &&
    (error.status === 408 || error.status === 429 || error.status >= 500))
}

export function describeError(error: unknown) {
  return error instanceof ChatApiError ? error.message : 'Le service de messagerie est indisponible. Réessaie dans un instant.'
}
