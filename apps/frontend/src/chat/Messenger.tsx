import { useEffect, useState } from 'preact/hooks'
import { CallDialog } from '../calls/CallDialog.tsx'
import { CallHistory } from '../calls/CallHistory.tsx'
import { useCallSignaling } from '../calls/use-call-signaling.ts'
import { ChatApiError } from './chat-api.ts'
import type { ChatApi, CreateConversation } from './chat-api.ts'
import { NewConversation, SearchDialog, UnreadDialog, searchKey } from './chat-dialogs.tsx'
import { GroupDetails } from './group-details.tsx'
import { conversationTitle, displayName, messageText, sortMessages } from './local-chat.ts'
import type { Conversation, FileMeta, Identity, Member, Message } from './local-chat.ts'
import { ConversationAvatar, MessageThread, presenceLabel } from './message-thread.tsx'
import { Settings } from './settings.tsx'
import { useAvatars } from './use-avatars.ts'
import { useMessenger } from './use-messenger.ts'
import { Ambience, Avatar, Icon, Logo } from './visuals.tsx'

const shortTime = new Intl.DateTimeFormat('fr', { hour: '2-digit', minute: '2-digit' })
const shortDate = new Intl.DateTimeFormat('fr', { day: 'numeric', month: 'short' })

export function Messenger({ identity, api, error, logout }: {
  identity: Identity
  api?: ChatApi
  error: string | null
  logout: () => Promise<void>
}) {
  const [current, setCurrent] = useState<string>()
  const [view, setView] = useState<'chat' | 'settings'>('chat')
  const [mobileView, setMobileView] = useState<'list' | 'thread'>('list')
  const [wideThread, setWideThread] = useState(() => matchMedia('(min-width: 761px)').matches)
  const [tabVisible, setTabVisible] = useState(() => document.visibilityState === 'visible')
  const openConversation = view === 'chat' && (wideThread || mobileView === 'thread') ? current : undefined
  const chat = useMessenger(identity, api, openConversation)
  const calls = useCallSignaling(api, chat.socketSession)
  const { preferences, contacts, conversations, user } = chat
  const [details, setDetails] = useState(() => matchMedia('(min-width: 1151px)').matches)
  const [compactCallId, setCompactCallId] = useState<string>()
  const [compactCallControls, setCompactCallControls] = useState<HTMLDivElement | null>(null)
  const [dialog, setDialog] = useState<'new' | 'search' | 'unread' | 'call-history' | null>(null)
  const [filter, setFilter] = useState('')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [attachmentDrafts, setAttachmentDrafts] = useState<Record<string, FileMeta[]>>({})
  const [replies, setReplies] = useState<Record<string, Message | undefined>>({})
  const [jump, setJump] = useState<{ id: string } | null>(null)
  const room = conversations.find((item) => item.id === current)
  const notifications = conversations.filter((item) => item.notifications_actives !== false && item.non_lus > 0)
  const unread = notifications.reduce((total, item) => total + item.non_lus, 0)
  const avatarUrl = useAvatars(api, [user?.avatar_file_id, ...contacts.map((contact) => contact.avatar_file_id)])
  const visibility = user?.presence_visibility
  const me: Member = {
    id: user?.id ?? '', name: user ? displayName(user) : identity.name,
    avatar: avatarUrl(user?.avatar_file_id), color: 'var(--accent-deep)',
    online: user && visibility !== 'hidden' ? chat.realtimeConnected : null,
  }
  const directory: Member[] = contacts.filter((contact) => contact.id !== me.id).map((contact) => ({
    id: contact.id, name: displayName(contact), avatar: avatarUrl(contact.avatar_file_id), color: 'var(--accent-deep)', online: chat.presence?.get(contact.id) ?? null,
  }))
  const people = Object.fromEntries([...directory, me].map((person) => [person.id, person]))
  for (const conversation of conversations) {
    for (const id of conversation.participant_ids ?? []) {
      if (!people[id] && id !== me.id) {
        people[id] = { id, name: 'Interlocuteur', color: 'var(--accent-deep)', online: chat.presence?.get(id) ?? null }
      }
    }
  }
  const titleFor = (conversation: Conversation) => conversationTitle(conversation, me.id, people)
  const recent = [...conversations].sort((a, b) =>
    b.derniere_activite.localeCompare(a.derniere_activite) || b.id.localeCompare(a.id),
  )
  const rooms = recent.filter((item) => searchKey(titleFor(item)).includes(searchKey(filter.trim())))
  const today = new Date().toDateString()
  const history = room ? chat.history?.messages ?? [] : []
  const latest = history.at(-1)
  const pending = chat.outbox.entries.filter(({ message }) => message.conversation_id === current)
  const sendErrors = new Map(pending.map(({ message, error }) => [message.id, error]))
  const messages = sortMessages([...history, ...pending.map(({ message }) => message)])
  const typists = chat.typingUsers.filter((id) => id !== me.id).map((id) => people[id]?.name ?? 'Quelqu’un')
  const notice = error ?? chat.serviceError ?? (!chat.stored ? 'Tes préférences ne peuvent pas être conservées sur ce navigateur.' : null)

  const compact = !!calls.view && calls.view.session.phase === 'active' && compactCallId === calls.view.id
  const showCompactControls = compact && !!room && openConversation === calls.view?.target.conversation_id
  const showCallShortcut = compact && !showCompactControls
  const visibleThread = !!openConversation && tabVisible && (!calls.view || compact) && !dialog && (wideThread || !details)
  const participantId = calls.view?.target.participantId
  const participant = participantId && {
    ...(people[participantId] ?? { id: participantId, color: 'var(--accent-deep)', online: null }),
    name: calls.view?.target.participantName || people[participantId]?.name || 'Interlocuteur',
  }

  function resizeCall() {
    if (!calls.view) return
    setCompactCallId(compact ? undefined : calls.view.id)
    if (!compact) {
      setDetails(false)
      openRoom(calls.view.target.conversation_id)
    }
  }

  useEffect(() => {
    function searchShortcut(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !document.querySelector('dialog[open]')) {
        event.preventDefault()
        setDialog('search')
      }
    }

    window.addEventListener('keydown', searchShortcut)
    return () => window.removeEventListener('keydown', searchShortcut)
  }, [])

  useEffect(() => {
    function onWidthChange(event: MediaQueryListEvent) { setDetails(event.matches) }
    function onThreadWidthChange(event: MediaQueryListEvent) { setWideThread(event.matches) }
    function onVisibilityChange() { setTabVisible(document.visibilityState === 'visible') }
    const wide = matchMedia('(min-width: 1151px)')
    const thread = matchMedia('(min-width: 761px)')
    wide.addEventListener('change', onWidthChange)
    thread.addEventListener('change', onThreadWidthChange)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      wide.removeEventListener('change', onWidthChange)
      thread.removeEventListener('change', onThreadWidthChange)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  useEffect(() => {
    if (visibleThread && document.visibilityState === 'visible' && room?.non_lus && latest) {
      void chat.markRead(room.id, latest)
    }
  }, [visibleThread, openConversation, room?.non_lus, latest?.id, chat.networkAvailable, chat.realtimeConnected])

  function openRoom(id: string, messageId?: string) {
    setCurrent(id)
    setJump(messageId ? { id: messageId } : null)
    setView('chat')
    setMobileView('thread')
    setDialog(null)
  }

  async function createConversation(body: CreateConversation) {
    const created = await chat.createConversation(body)
    if (created.archivee_le) throw new ChatApiError(409, 'Cette conversation est archivée.')
    setFilter('')
    openRoom(created.id)
  }

  function send() {
    if (!room) return
    const text = drafts[room.id]?.trim() ?? ''
    if (!chat.sendMessage(room.id, text, replies[room.id]?.id, attachmentDrafts[room.id] ?? [])) return
    chat.setTyping(false)
    setDrafts((value) => ({ ...value, [room.id]: '' }))
    setAttachmentDrafts(({ [room.id]: _files, ...rest }) => rest)
    setReplies((value) => ({ ...value, [room.id]: undefined }))
    setJump(null)
  }

  function leave(id: string) {
    chat.forgetGroup(id)
    setDrafts(({ [id]: _draft, ...rest }) => rest)
    setAttachmentDrafts(({ [id]: _files, ...rest }) => rest)
    setReplies(({ [id]: _reply, ...rest }) => rest)
    setCurrent(undefined)
    setJump(null)
    setMobileView('list')
  }

  async function signOut() {
    calls.leave()
    chat.clearSession()
    setDrafts({})
    setAttachmentDrafts({})
    setReplies({})
    setCurrent(undefined)
    setJump(null)
    setDialog(null)
    setMobileView('list')
    if (user?.supervision_enabled) await api?.closeSupervision().catch(() => undefined)
    await logout()
  }

  const nextTheme = preferences.theme === 'dark' ? 'light' : 'dark'
  const themeLabel = nextTheme === 'light' ? 'Activer le mode clair' : 'Activer le mode sombre'

  return <div class="senzio-shell" data-accent={preferences.accent} data-text-size={preferences.textSize} data-theme={preferences.theme}>
    <Ambience />
    <header class="panel topbar" data-call-shortcut={showCallShortcut ? '' : undefined}>
      <div class="topbar-status" role="status">
        <span class={`status-dot ${chat.realtimeConnected || (!api && chat.networkAvailable) ? 'is-online' : ''}`} />
        <span>{!chat.networkAvailable ? 'Réseau indisponible' :
          api && !chat.realtimeConnected ? 'Connexion à la messagerie…' : 'Réseau disponible'}</span>
      </div>
      <a class="brand" href="#messagerie" aria-label="Senzio" onClick={(event) => { event.preventDefault(); setView('chat'); setMobileView('list') }}><Logo /><span>Senzio</span></a>
      <div class="topbar-actions">
        {showCallShortcut && <button class="icon-button thread-call-button" type="button" aria-label="Agrandir l’appel"
          title="Agrandir l’appel" onClick={resizeCall}><Icon name="maximize" /></button>}
        <button class="icon-button" type="button" aria-label="Rechercher" title="Rechercher (Ctrl/⌘ K)" onClick={() => setDialog('search')}><Icon name="search" /></button>
        <button class="icon-button notification-button" type="button" aria-label={unread ? `Notifications, ${unread} non lues` : 'Notifications'}
          title="Notifications" onClick={() => setDialog('unread')}><Icon name="bell" />{unread > 0 && <span class="notification-dot" />}</button>
        <button class="icon-button theme-toggle" type="button" aria-label={themeLabel} title={themeLabel}
          onClick={() => chat.setPreferences({ ...preferences, theme: nextTheme })}><Icon name={nextTheme === 'light' ? 'sun' : 'moon'} /></button>
        <button class="icon-button profile-button" type="button" aria-label="Mon profil" title="Mon profil" onClick={() => setView('settings')}>
          <Avatar member={me} size="small" presence={visibility !== 'hidden'} />
        </button>
      </div>
    </header>
    {notice && <p class="app-notice" role="alert">{notice}</p>}
    {view === 'settings' ? <Settings identity={identity} preferences={preferences} me={me}
      avatarId={user?.avatar_file_id} presenceVisibility={visibility} displayName={user?.nom_affiche} enabled={!!api && !!user && chat.networkAvailable}
      updateAvatar={chat.changeAvatar} updateDisplayName={(name) => chat.updateProfile({ nom_affiche: name })} updatePresence={(presence_visibility) => chat.updateProfile({ presence_visibility })} adminApi={user?.role === 'administrateur' ? api : undefined}
      supervisionEnabled={user?.supervision_enabled}
      onChange={(changes) => chat.setPreferences((value) => ({ ...value, ...changes }))}
      onBack={() => setView('chat')} onLogout={() => { void signOut() }} /> :
      <main class="workspace" id="messagerie" data-mobile-view={room ? mobileView : 'list'} data-details={details && !!room}>
        <aside class="panel sidebar" aria-label="Liste des salons">
          <header class="sidebar-head">
            <div><h2>Messages</h2><p>Tes conversations</p></div>
            <button type="button" class="icon-button add-room" aria-label="Nouvelle conversation" title="Nouvelle conversation"
              onClick={() => { chat.refreshContacts(); setDialog('new') }}><Icon name="plus" /></button>
          </header>
          <label class="search-field sidebar-search"><Icon name="search" />
            <input type="search" aria-label="Filtrer les salons" placeholder="Rechercher un salon…" value={filter}
              onInput={(event) => setFilter(event.currentTarget.value)} />
          </label>
          <nav class="room-list" aria-label="Conversations">
            {chat.directoryError && <div class="room-retry">
              <p class="form-error" role="alert">{chat.directoryError}</p>
              <button type="button" class="button" disabled={!chat.networkAvailable} onClick={chat.retryConversations}>Réessayer</button>
            </div>}
            {!chat.directoryError && rooms.length === 0 && <p class="muted room-empty">{filter.trim() ? 'Aucun salon trouvé.' : 'Aucune conversation.'}</p>}
            {rooms.map((item) => {
              const last = item.dernier_message
              const date = last && new Date(last.envoye_le)
              const time = date && (date.toDateString() === today ? shortTime : shortDate).format(date)
              return <button type="button" class="room" key={item.id} aria-current={item.id === current ? 'true' : undefined}
                onClick={() => openRoom(item.id)}>
                <ConversationAvatar conversation={item} people={people} myId={me.id} />
                <span class="room-text"><strong>{titleFor(item)}</strong><span>{last ? messageText(last) : 'Aucun message'}</span></span>
                <span class="room-meta">{last && <time dateTime={last.envoye_le}>{time}</time>}
                  {item.non_lus > 0 && <span class="unread-count" aria-label={item.non_lus + ' non lus'}>{item.non_lus}</span>}
                </span>
              </button>
            })}
            {chat.cursor && <button class="button" type="button" onClick={() => { void chat.loadMoreConversations() }}>Plus de conversations</button>}
          </nav>
        </aside>
        {room ? <MessageThread key={room.id} conversation={room} title={titleFor(room)} people={people} myId={me.id}
          api={api} attachments={attachmentDrafts[room.id] ?? []}
          onAttachmentsChange={(update) => setAttachmentDrafts((all) => ({ ...all, [room.id]: update(all[room.id] ?? []) }))}
          networkAvailable={chat.networkAvailable} showDetails={details} canSend={!!api && !!user && !!chat.history && !room.archivee_le}
          messages={messages} loading={chat.loadingHistory} hasOlder={chat.history?.hasMore ?? false} typists={typists}
          realtimeConnected={chat.realtimeConnected}
          onHistory={api && room.type === 'privee' ? () => setDialog('call-history') : undefined}
          onCall={(participantId) => calls.prepare({ type: 'video', participantId, conversation_id: room.id })}
          compactCallControls={showCompactControls ? setCompactCallControls : undefined}
          sendErrors={sendErrors} onLoadOlder={() => { void chat.loadOlder() }} onRetry={chat.outbox.retry} onDiscard={chat.outbox.discard}
          draft={drafts[room.id] ?? ''} reply={replies[room.id]} jump={jump} mobileView={mobileView}
          onDraft={(value) => {
            setDrafts((all) => ({ ...all, [room.id]: value }))
            chat.setTyping(!!value.trim())
          }}
          onReply={(message) => setReplies((all) => ({ ...all, [room.id]: message }))}
          onSend={send} onReact={(id, emoji) => { void chat.react(id, emoji) }} onJump={(id) => setJump({ id })}
          onBack={() => { setDetails(false); setMobileView('list') }} onToggleDetails={() => setDetails(!details)} />
          : <section class="panel thread inbox-empty" aria-label="Messagerie">
            <span class="inbox-empty-icon"><Icon name="chat" /></span>
            <h1>{conversations.length > 0 ? 'Choisis une conversation' : 'Aucune conversation'}</h1>
            {!api && <p>Les conversations apparaîtront ici une fois le service de messagerie connecté.</p>}
          </section>}
        {room && details && <aside class="panel details" id="conversation-details" aria-label="Détails de la conversation">
          <header class="details-head"><h2>Détails</h2><button class="icon-button" type="button" aria-label="Fermer les détails"
            onClick={() => setDetails(false)}><Icon name="x" /></button></header>
          <div class="details-room">
            <ConversationAvatar conversation={room} people={people} myId={me.id} /><strong>{titleFor(room)}</strong>
            <span><Icon name={room.type === 'groupe' ? 'users' : 'lock'} /> {room.type === 'groupe' ? 'Salon de groupe' : 'Discussion privée'}</span>
          </div>
          {room.type === 'groupe' ? <GroupDetails key={room.id} room={room} people={people} contacts={directory} myId={me.id} api={api}
            session={chat.socketSession} onUpdate={chat.updateConversation} updateNotifications={chat.updateNotifications} refreshContacts={chat.refreshContacts} onLeave={() => leave(room.id)} /> :
            <section class="members"><h3>Participants</h3>
              <ul>{room.participant_ids?.map((id) => {
                const person = people[id]
                return <li key={id}>{person && <Avatar member={person} presence />}
                  <div class="min-width"><strong>{person?.name ?? 'Membre Senzio'}{id === me.id && ' (toi)'}</strong>
                    <span>{id === me.id && visibility === 'hidden' ? 'Statut masqué' : presenceLabel(person)}</span></div>
                </li>
              })}</ul>
            </section>}
        </aside>}
      </main>}
    <nav class="panel dock" aria-label="Navigation principale">
      <button class="dock-button" type="button" aria-current={view === 'chat' ? 'page' : undefined}
        onClick={() => { setView('chat'); setMobileView('list') }}><Icon name="chat" /><span>Messages</span></button>
      <button class="dock-button" type="button" aria-current={view === 'settings' ? 'page' : undefined}
        onClick={() => setView('settings')}><Icon name="settings" /><span>Paramètres</span></button>
      <button class="dock-button" type="button" onClick={signOut}><Icon name="logout" /><span>Déconnexion</span></button>
    </nav>
    {dialog === 'new' && <NewConversation contacts={directory} contactsError={chat.contactsError} onRetry={chat.refreshContacts} onClose={() => setDialog(null)}
      onCreate={api && chat.networkAvailable ? createConversation : undefined} />}
    {dialog === 'search' && <SearchDialog conversations={conversations} messages={history}
      people={people} titleFor={titleFor} onClose={() => setDialog(null)} onSelect={openRoom} />}
    {dialog === 'unread' && <UnreadDialog conversations={notifications} titleFor={titleFor}
      onClose={() => setDialog(null)} onSelect={openRoom} />}
    {dialog === 'call-history' && room?.type === 'privee' && api && <CallHistory key={room.id}
      api={api} conversationId={room.id} myId={me.id} onClose={() => setDialog(null)} />}
    {calls.view && participant && <CallDialog key={calls.view.id} target={{ ...calls.view.target, participant }}
      me={me} session={calls.view.session} onAction={calls.act} onTracks={calls.setTracks} compact={compact}
      compactControls={showCompactControls ? compactCallControls : null} onResize={resizeCall} />}
  </div>
}
