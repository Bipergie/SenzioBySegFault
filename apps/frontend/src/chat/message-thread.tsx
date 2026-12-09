import type { Ref } from 'preact'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { getCallParticipantId } from '../calls/call-session.ts'
import { EmojiPicker } from './emoji-picker.tsx'
import { compareMessages, MAX_MESSAGE_LENGTH, messageText } from './local-chat.ts'
import { describeError } from './chat-api.ts'
import type { ChatApi } from './chat-api.ts'
import type { SendError } from './chat-socket.ts'
import type { Conversation, FileMeta, Member, Message, ThreadMessage } from './local-chat.ts'
import { Avatar, Icon } from './visuals.tsx'

const ATTACHMENT_LIMIT = 10
const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
const HEART_REACTION = '❤️'

const clock = new Intl.DateTimeFormat('fr', { hour: '2-digit', minute: '2-digit' })
const calendar = new Intl.DateTimeFormat('fr', { dateStyle: 'long' })
export function presenceLabel(member: Member | undefined) {
  if (member?.online == null) return 'Statut indisponible'
  return member.online ? 'En ligne' : 'Hors ligne'
}

function dayLabel(time: string) {
  const date = new Date(time).toDateString()
  const today = new Date()
  if (date === today.toDateString()) return 'Aujourd’hui'
  today.setDate(today.getDate() - 1)
  return date === today.toDateString() ? 'Hier' : calendar.format(new Date(time))
}

export function ConversationAvatar({ conversation, people, myId }: { conversation: Conversation; people: Record<string, Member>; myId: string }) {
  const peer = people[conversation.participant_ids?.find((id) => id !== myId) ?? '']
  return conversation.type === 'privee' && peer
    ? <Avatar member={peer} presence />
    : <span class="avatar group-avatar" aria-hidden="true"><Icon name={conversation.type === 'groupe' ? 'hash' : 'user'} /></span>
}

export function MessageThread({ conversation, people, title, myId, messages, draft, reply, jump, networkAvailable, showDetails,
  loading, hasOlder, sendErrors, canSend, onLoadOlder, onRetry, onDiscard, onDraft, onReply, onSend, onReact, onJump, onBack,
  onToggleDetails, mobileView, typists, realtimeConnected, onCall, onHistory, compactCallControls, api, attachments, onAttachmentsChange }: {
  conversation: Conversation
  api?: ChatApi
  attachments: FileMeta[]
  onAttachmentsChange: (update: (previous: FileMeta[]) => FileMeta[]) => void
  people: Record<string, Member>
  title: string
  myId: string
  messages: ThreadMessage[]
  draft: string
  reply?: Message
  jump: { id: string } | null
  networkAvailable: boolean
  showDetails: boolean
  loading: boolean
  hasOlder: boolean
  sendErrors: ReadonlyMap<string, SendError | undefined>
  typists: readonly string[]
  realtimeConnected: boolean
  canSend: boolean
  onLoadOlder: () => void
  onRetry: (id: string) => void
  onDiscard: (id: string) => void
  mobileView: 'list' | 'thread'
  onDraft: (value: string) => void
  onReply: (message?: Message) => void
  onSend: () => void
  onReact: (id: string, emoji: string) => void
  onJump: (id: string) => void
  onBack: () => void
  onToggleDetails: () => void
  onCall: (participantId: string) => void
  onHistory?: () => void
  compactCallControls?: Ref<HTMLDivElement>
}) {
  const feed = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const upload = useRef<AbortController | null>(null)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState('')
  const [emojiOpen, setEmojiOpen] = useState(false)
  const pickerId = useId()
  const emojiToggle = useRef<HTMLButtonElement>(null)
  const cursorAfterEmoji = useRef<number | undefined>(undefined)
  const canSubmit = canSend && !uploading && (!!draft.trim() || attachments.length > 0)
  const callParticipantId = getCallParticipantId(conversation, myId)
  const peer = people[conversation.participant_ids?.find((id) => id !== myId) ?? '']
  const byId = new Map(messages.map((message) => [message.id, message]))
  const latestId = messages.at(-1)?.id

  useLayoutEffect(() => {
    const history = feed.current
    if (!history) return
    if (jump) {
      const target = document.getElementById('message-' + jump.id)
      if (!target) return
      const offset = target.getBoundingClientRect().top - history.getBoundingClientRect().top
      history.scrollTop += offset - (history.clientHeight - target.offsetHeight) / 2
    } else {
      history.scrollTop = history.scrollHeight
    }
  }, [conversation.id, latestId, jump, mobileView])

  useEffect(() => () => upload.current?.abort(), [])
  useEffect(() => { setEmojiOpen(false) }, [conversation.id, mobileView, canSend])
  useLayoutEffect(() => {
    if (!emojiOpen) return
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !emojiToggle.current?.contains(event.target) &&
        !document.getElementById(pickerId)?.contains(event.target)) setEmojiOpen(false)
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setEmojiOpen(false)
      emojiToggle.current?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', dismissOutside, true)
    document.addEventListener('keydown', dismissOnEscape, true)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true)
      document.removeEventListener('keydown', dismissOnEscape, true)
    }
  }, [emojiOpen, pickerId])

  useLayoutEffect(() => {
    const cursor = cursorAfterEmoji.current
    if (cursor === undefined) return
    cursorAfterEmoji.current = undefined
    input.current?.focus({ preventScroll: true })
    input.current?.setSelectionRange(cursor, cursor)
  }, [draft, emojiOpen])

  function insertEmoji(emoji: string) {
    const field = input.current
    if (!field) return
    const start = field.selectionStart
    const next = draft.slice(0, start) + emoji + draft.slice(start)
    if (next.length <= MAX_MESSAGE_LENGTH) {
      cursorAfterEmoji.current = start + emoji.length
      onDraft(next)
    } else {
      cursorAfterEmoji.current = start
    }
    setEmojiOpen(false)
  }

  async function addAttachments(files: File[]) {
    if (!api || !files.length || upload.current) return
    if (files.length + attachments.length > ATTACHMENT_LIMIT) {
      setUploadError('Tu peux joindre au maximum 10 fichiers par message.')
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    upload.current = controller
    setUploading(true)
    setUploadError('')
    const failures: string[] = []
    try {
      for (const file of files) {
        if (signal.aborted) return
        if (file.size > ATTACHMENT_MAX_BYTES) {
          failures.push(file.name + ' dépasse 10 Mio.')
          continue
        }
        try {
          const attached = await api.uploadAttachment(conversation.id, file, signal)
          if (!signal.aborted) onAttachmentsChange((previous) => [...previous, attached])
        } catch (error) {
          if (!signal.aborted) failures.push(file.name + ' · ' + describeError(error))
        }
      }
      if (!signal.aborted) setUploadError(failures.join(' '))
    } finally {
      upload.current = null
      if (!signal.aborted) setUploading(false)
    }
  }

  return <section class="panel thread" aria-label="Fil de discussion">
    <header class="thread-head" data-call-compact={compactCallControls ? '' : undefined}>
      <button class="icon-button mobile-back" type="button" aria-label="Retour aux salons" onClick={onBack}><Icon name="arrowLeft" /></button>
      <ConversationAvatar conversation={conversation} people={people} myId={myId} />
      <div class="min-width thread-identity">
        <h1>{title}</h1>
        {compactCallControls ? <p class="thread-call-status" role="status">Appel en cours</p>
          : <p>{conversation.type === 'privee' ? presenceLabel(peer) : 'Salon de groupe'}</p>}
      </div>
      {compactCallControls ? <div ref={compactCallControls} class="thread-call-actions" role="group" aria-label="Contrôles de l’appel réduit" />
        : callParticipantId && <button class="icon-button thread-call-button" type="button" aria-label="Préparer un appel" title="Préparer un appel"
          disabled={!realtimeConnected} onClick={() => onCall(callParticipantId)}><Icon name="phone" /></button>}
      {onHistory && <button type="button" class="icon-button thread-call-button" aria-label="Historique des appels"
      title="Historique des appels" onClick={onHistory}><Icon name="clock" /></button>}
    <button class="icon-button details-toggle" type="button" aria-label={showDetails ? 'Masquer les détails' : 'Afficher les détails'}
        aria-expanded={showDetails} aria-controls={showDetails ? 'conversation-details' : undefined}
        onClick={onToggleDetails}><Icon name="sidebar" /></button>
    </header>
    {!networkAvailable && <p class="network-banner" role="status">
      <Icon name="offline" /> Réseau indisponible
    </p>}
    <div class="message-feed" ref={feed} role="log" aria-label="Messages">
      {hasOlder && <button class="button older-messages" type="button" disabled={loading} onClick={onLoadOlder}>
        {loading ? 'Chargement…' : 'Charger les messages précédents'}
      </button>}
      {messages.length === 0 && <div class="thread-empty"><Icon name="chat" /><p>{loading ? 'Chargement…' : 'Aucun message.'}</p></div>}
      {messages.map((message, index) => {
        const author = people[message.auteur_id]
        const previous = messages[index - 1]
        const day = dayLabel(message.envoye_le)
        const own = message.auteur_id === myId
        const quoted = message.repond_a_id ? byId.get(message.repond_a_id) : undefined
        const pending = 'pending' in message
        const sendError = sendErrors.get(message.id)
        const heart = message.reactions?.find(({ emoji }) => emoji === HEART_REACTION)
        const heartCount = heart?.count ?? 0
        const read = !pending && conversation.type === 'privee' && conversation.peer_read &&
          compareMessages(message, conversation.peer_read) <= 0
        const delivery = sendError ? 'Échec de l’envoi' : pending ? 'En attente' : read ? 'Lu' : 'Envoyé'
        return <div key={message.id}>
          {(!previous || dayLabel(previous.envoye_le) !== day) && <div class="day-divider"><span>{day}</span></div>}
          <article id={'message-' + message.id} class={`message ${own ? 'outgoing' : 'incoming'} ${jump?.id === message.id ? 'highlighted' : ''}`}>
            {!own && author && <Avatar member={author} size="small" />}
            <div class="message-content">
              <div class="message-meta">
                {!own && <strong>{author?.name ?? 'Membre Senzio'}</strong>}
                <time dateTime={message.envoye_le}>{clock.format(new Date(message.envoye_le))}</time>
                {own && <span class="delivery" role="img" aria-label={delivery}
                  title={delivery}><Icon name={sendError ? 'x' : pending ? 'clock' : read ? 'checks' : 'check'} /></span>}
              </div>
              <div class="bubble">
                {quoted && !message.retire_le && <button class="quoted-message" type="button" onClick={() => onJump(quoted.id)}>
                  <strong>{people[quoted.auteur_id]?.name ?? 'Membre Senzio'}</strong><span>{messageText(quoted)}</span>
                </button>}
                {(message.retire_le || message.texte || !message.pieces_jointes?.length) && <p>{messageText(message)}</p>}
                {!message.retire_le && !!message.pieces_jointes?.length && <ul class="attachment-list">
                  {message.pieces_jointes.map((file) => <li key={file.id}>
                    <MessageAttachment file={file} api={pending || !networkAvailable ? undefined : api} />
                  </li>)}
                </ul>}
              </div>
              {sendError && <div class="message-actions">
                <span class="form-error" role="alert">{sendError.text}</span>
                {sendError.transient && <button class="button" type="button" disabled={!realtimeConnected}
                  onClick={() => onRetry(message.id)}>Réessayer l’envoi</button>}
                <button class="button button-danger" type="button" onClick={() => onDiscard(message.id)}>Annuler l’envoi</button>
              </div>}
              {!pending && !message.retire_le && <div class="message-actions">
                {(message.reactions ?? []).filter(({ emoji }) => emoji !== HEART_REACTION).map(({ emoji, count, user_ids }) =>
                  <button class="reaction" type="button" key={emoji} aria-pressed={user_ids.includes(myId)}
                    disabled={!canSend || !networkAvailable} aria-label={`Réaction ${emoji}, ${count}`}
                    onClick={() => onReact(message.id, emoji)}>{emoji} {count}</button>)}
                <button class="icon-button mini" type="button" aria-label="Répondre au message" title="Répondre"
                  disabled={!canSend}
                  onClick={() => { onReply(message); input.current?.focus({ preventScroll: true }) }}><Icon name="reply" /></button>
                <button class="icon-button mini heart-reaction" type="button" aria-label="Réagir avec un cœur" title="Réagir avec un cœur"
                  disabled={!canSend || !networkAvailable}
                  aria-pressed={heart?.user_ids.includes(myId) ?? false}
                  aria-description={heartCount > 0 ? `${heartCount} ${heartCount === 1 ? 'réaction' : 'réactions'}` : undefined}
                  onClick={() => onReact(message.id, HEART_REACTION)}>
                  <Icon name="heart" />{heartCount > 0 && <span aria-hidden="true">{heartCount}</span>}
                </button>
              </div>}
            </div>
          </article>
        </div>
      })}
    </div>
    <form class="composer" onSubmit={(event) => {
      event.preventDefault()
      if (canSubmit && !upload.current) {
        setEmojiOpen(false)
        setUploadError('')
        onSend()
      }
    }}>
      <div class="composer-context">
        {typists.length > 0 && <p class="typing-status muted" role="status">{typists.length === 1
          ? `${typists[0]} écrit…`
          : typists.length === 2 ? `${typists.join(' et ')} écrivent…` : 'Plusieurs personnes écrivent…'}</p>}
        {reply && <div class="composer-reply">
          <Icon name="reply" />
          <div class="min-width"><strong>Réponse à {people[reply.auteur_id]?.name ?? 'un message'}</strong><span>{messageText(reply)}</span></div>
          <button class="icon-button mini" type="button" aria-label="Annuler la réponse" onClick={() => onReply()}><Icon name="x" /></button>
        </div>}
        {!!attachments.length && <ul class="attachment-list composer-attachments" aria-label="Fichiers à envoyer">
          {attachments.map(({ id, nom_original }) => <li class="attachment-draft" key={id}>
            <span>{nom_original}</span>
            <button type="button" class="icon-button mini" aria-label={'Retirer ' + nom_original}
              onClick={() => onAttachmentsChange((previous) => previous.filter((file) => file.id !== id))}><Icon name="x" /></button>
          </li>)}
        </ul>}
        {uploading && <p class="muted" role="status">Téléversement des fichiers…</p>}
        {uploadError && <p class="form-error" role="alert">{uploadError}</p>}
      </div>
      <div class="composer-controls">
        <input hidden ref={fileInput} type="file" multiple accept=".jpg,.jpeg,.png,.gif,.webp,.pdf"
          onChange={(event) => {
            const field = event.currentTarget
            const files = Array.from(field.files ?? [])
            field.value = ''
            void addAttachments(files)
          }} />
        <button class="icon-button" type="button" aria-label="Joindre des fichiers" title="Joindre des fichiers"
          disabled={!canSend || !networkAvailable || uploading || attachments.length >= ATTACHMENT_LIMIT}
          onClick={() => fileInput.current?.click()}><Icon name="file" /></button>
        <button ref={emojiToggle} class="icon-button" type="button" title="Émojis" aria-label="Émojis"
          aria-expanded={emojiOpen} aria-controls={emojiOpen ? pickerId : undefined} disabled={!canSend}
          onClick={() => setEmojiOpen(!emojiOpen)}><Icon name="smile" /></button>
        <textarea ref={input} value={draft} aria-label="Écrire un message" placeholder={canSend ? 'Écris ton message…' : 'Envoi indisponible'} rows={1}
          disabled={!canSend}
          maxLength={MAX_MESSAGE_LENGTH} onInput={(event) => onDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
          }} />
        <button class="button button-primary send-button" type="submit" title="Envoyer" aria-label="Envoyer" disabled={!canSubmit}>
          <Icon name="send" /><span>Envoyer</span>
        </button>
      </div>
    </form>
    {emojiOpen && <EmojiPicker id={pickerId} onPick={insertEmoji} />}
  </section>
}

function MessageAttachment({ file, api }: { file: FileMeta; api?: ChatApi }) {
  const request = useRef<AbortController | null>(null)
  const [downloading, setDownloading] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => () => request.current?.abort(), [])

  async function download() {
    if (!api || request.current) return
    const controller = new AbortController()
    request.current = controller
    setDownloading(true)
    setError('')
    try {
      const { url } = await api.fileUrl(file.id, controller.signal)
      if (!controller.signal.aborted) window.location.assign(url)
    } catch (failure) {
      if (!controller.signal.aborted) setError(describeError(failure))
    } finally {
      request.current = null
      if (!controller.signal.aborted) setDownloading(false)
    }
  }

  return <>
    <button class="button attachment-download" type="button" disabled={!api || downloading}
      aria-label={'Télécharger ' + file.nom_original} onClick={() => { void download() }}>
      <Icon name="file" /> {file.nom_original}
    </button>
    {error && <p class="form-error" role="alert">{error}</p>}
  </>
}
