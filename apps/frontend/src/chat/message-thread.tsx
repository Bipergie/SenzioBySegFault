import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { CallPreview } from '../calls/CallDialog.tsx'
import { getCallParticipantId } from '../calls/call-session.ts'
import type { CallType } from '../calls/call-session.ts'
import { emojis, MAX_MESSAGE_LENGTH, messageText } from './local-chat.ts'
import type { SendError } from './chat-socket.ts'
import type { Conversation, Member, Message, ThreadMessage } from './local-chat.ts'
import { Avatar, Icon } from './visuals.tsx'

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
  onToggleDetails, mobileView, typists, realtimeConnected }: {
  conversation: Conversation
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
}) {
  const feed = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const [emojiOpen, setEmojiOpen] = useState(false)
  const [callType, setCallType] = useState<CallType | null>(null)
  const callParticipantId = getCallParticipantId(conversation, myId)
  const me = people[myId]
  const peer = people[conversation.participant_ids?.find((id) => id !== myId) ?? '']
  const byId = new Map(messages.map((message) => [message.id, message]))
  const latestId = messages.at(-1)?.id

  useLayoutEffect(() => {
    if (jump) document.getElementById('message-' + jump.id)?.scrollIntoView({ block: 'center' })
    else if (feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [conversation.id, latestId, jump, mobileView])

  return <section class="panel thread" aria-label="Fil de discussion">
    <header class="thread-head">
      <button class="icon-button mobile-back" type="button" aria-label="Retour aux salons" onClick={onBack}><Icon name="arrowLeft" /></button>
      <ConversationAvatar conversation={conversation} people={people} myId={myId} />
      <div class="min-width thread-identity">
        <h1>{title}</h1>
        <p>{conversation.type === 'privee' ? presenceLabel(peer) : 'Salon de groupe'}</p>
      </div>
      {callParticipantId && me && <div class="thread-call-actions" role="group" aria-label="Appels">
        <button class="icon-button" type="button" aria-label="Préparer un appel audio" title="Préparer un appel audio"
          onClick={() => setCallType('audio')}><Icon name="phone" /></button>
        <button class="icon-button" type="button" aria-label="Préparer un appel vidéo" title="Préparer un appel vidéo"
          onClick={() => setCallType('video')}><Icon name="camera" /></button>
      </div>}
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
        const delivery = sendError ? 'Échec de l’envoi' : pending ? 'En attente' : 'Envoyé'
        return <div key={message.id}>
          {(!previous || dayLabel(previous.envoye_le) !== day) && <div class="day-divider"><span>{day}</span></div>}
          <article id={'message-' + message.id} class={`message ${own ? 'outgoing' : 'incoming'} ${jump?.id === message.id ? 'highlighted' : ''}`}>
            {!own && author && <Avatar member={author} size="small" />}
            <div class="message-content">
              <div class="message-meta">
                {!own && <strong>{author?.name ?? 'Membre Senzio'}</strong>}
                <time dateTime={message.envoye_le}>{clock.format(new Date(message.envoye_le))}</time>
                {own && <span class="delivery" aria-label={delivery}
                  title={delivery}><Icon name={sendError ? 'x' : pending ? 'clock' : 'check'} /></span>}
              </div>
              <div class="bubble">
                {quoted && !message.retire_le && <button class="quoted-message" type="button" onClick={() => onJump(quoted.id)}>
                  <strong>{people[quoted.auteur_id]?.name ?? 'Membre Senzio'}</strong><span>{messageText(quoted)}</span>
                </button>}
                <p>{messageText(message)}</p>
              </div>
              {sendError && <div class="message-actions">
                <span class="form-error" role="alert">{sendError.text}</span>
                {sendError.transient && <button class="button" type="button" disabled={!realtimeConnected}
                  onClick={() => onRetry(message.id)}>Réessayer l’envoi</button>}
                <button class="button button-danger" type="button" onClick={() => onDiscard(message.id)}>Annuler l’envoi</button>
              </div>}
              {!pending && !message.retire_le && <div class="message-actions">
                {(message.reactions ?? []).map(({ emoji, count, user_ids }) =>
                  <button class="reaction" type="button" key={emoji} aria-pressed={user_ids.includes(myId)}
                    disabled={!canSend || !networkAvailable} aria-label={`Réaction ${emoji}, ${count}`}
                    onClick={() => onReact(message.id, emoji)}>{emoji} {count}</button>)}
                <button class="icon-button mini" type="button" aria-label="Répondre au message" title="Répondre"
                  disabled={!canSend}
                  onClick={() => { onReply(message); input.current?.focus() }}><Icon name="reply" /></button>
                <button class="icon-button mini" type="button" aria-label="Réagir avec un cœur" title="Réagir"
                  disabled={!canSend || !networkAvailable}
                  aria-pressed={message.reactions?.find((item) => item.emoji === '❤️')?.user_ids.includes(myId) ?? false}
                  onClick={() => onReact(message.id, '❤️')}><Icon name="heart" /></button>
              </div>}
            </div>
          </article>
        </div>
      })}
    </div>
    <form class="composer" onSubmit={(event) => {
      event.preventDefault()
      if (canSend && draft.trim()) {
        setEmojiOpen(false)
        onSend()
      }
    }}>
      {typists.length > 0 && <p class="typing-status muted" role="status">{typists.length === 1
        ? `${typists[0]} écrit…`
        : typists.length === 2 ? `${typists.join(' et ')} écrivent…` : 'Plusieurs personnes écrivent…'}</p>}
      {reply && <div class="composer-reply">
        <Icon name="reply" />
        <div class="min-width"><strong>Réponse à {people[reply.auteur_id]?.name ?? 'un message'}</strong><span>{messageText(reply)}</span></div>
        <button class="icon-button mini" type="button" aria-label="Annuler la réponse" onClick={() => onReply()}><Icon name="x" /></button>
      </div>}
      {emojiOpen && <div class="emoji-picker" role="group" aria-label="Ajouter un emoji">
        {emojis.map((emoji) => <button class="icon-button" key={emoji} type="button" onClick={() => {
          onDraft((draft + emoji).slice(0, MAX_MESSAGE_LENGTH))
          setEmojiOpen(false)
          input.current?.focus()
        }}>{emoji}</button>)}
      </div>}
      <div class="composer-controls">
        <button class="icon-button" type="button" title="Émojis" aria-label="Émojis" aria-expanded={emojiOpen} disabled={!canSend}
          onClick={() => setEmojiOpen(!emojiOpen)}><Icon name="smile" /></button>
        <textarea ref={input} value={draft} aria-label="Écrire un message" placeholder={canSend ? 'Écris ton message…' : 'Envoi indisponible'} rows={1}
          disabled={!canSend}
          maxLength={MAX_MESSAGE_LENGTH} onInput={(event) => onDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
            if (event.key === 'Escape') setEmojiOpen(false)
          }} />
        <button class="button button-primary send-button" type="submit" title="Envoyer" aria-label="Envoyer" disabled={!canSend || !draft.trim()}>
          <Icon name="send" /><span>Envoyer</span>
        </button>
      </div>
    </form>
    {callType && callParticipantId && me && <CallPreview target={{
      type: callType, conversation_id: conversation.id,
      participant: people[callParticipantId] ?? { id: callParticipantId, name: 'Interlocuteur', color: 'var(--accent-deep)', online: null },
    }} me={me} onClose={() => setCallType(null)} />}
  </section>
}
