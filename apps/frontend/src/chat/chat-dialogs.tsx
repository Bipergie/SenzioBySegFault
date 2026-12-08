import { useState } from 'preact/hooks'
import { describeError } from './chat-api.ts'
import type { CreateConversation } from './chat-api.ts'
import { Dialog } from './dialog.tsx'
import { messageText, sortMessages } from './local-chat.ts'
import type { Conversation, Member, Message } from './local-chat.ts'
import { Avatar, Icon } from './visuals.tsx'

export function searchKey(value: string) {
  return value.toLocaleLowerCase('fr').normalize('NFD').replace(/\p{Diacritic}/gu, '')
}

export function NewConversation({ contacts, contactsError, onRetry, onClose, onCreate }: {
  contacts: Member[]
  contactsError?: string
  onRetry: () => void
  onClose: () => void
  onCreate?: (body: CreateConversation) => Promise<void>
}) {
  const [kind, setKind] = useState<Conversation['type']>('privee')
  const [title, setTitle] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const valid = kind === 'privee' ? selected.length === 1 : title.trim().length > 0

  if (!onCreate) return <Dialog title="Nouvelle conversation" onClose={onClose}>
    <div class="dialog-body">
      <p class="muted">L’annuaire et la création de conversations seront disponibles une fois le service de messagerie connecté.</p>
    </div>
  </Dialog>

  return <Dialog title="Nouvelle conversation" onClose={() => { if (!busy) onClose() }}>
    <form class="dialog-body" onSubmit={(event) => {
      event.preventDefault()
      if (!valid || busy) return
      const body: CreateConversation = kind === 'privee'
        ? { type: kind, participant_id: selected[0]! }
        : { type: kind, titre: title.trim(), member_ids: selected }
      setBusy(true)
      setError('')
      void onCreate(body).catch((failure: unknown) => setError(describeError(failure))).finally(() => setBusy(false))
    }}>
      <label class="field">Type de conversation
        <select value={kind} onChange={(event) => {
          setKind(event.currentTarget.value === 'privee' ? 'privee' : 'groupe')
          setSelected([])
        }}>
          <option value="privee">Discussion privée</option>
          <option value="groupe">Salon de groupe</option>
        </select>
      </label>
      {kind === 'groupe' && <label class="field">Nom du salon
        <input value={title} onInput={(event) => setTitle(event.currentTarget.value)} required />
      </label>}
      <fieldset class="contact-picker">
        <legend>{kind === 'privee' ? 'Choisis un contact' : 'Ajoute des membres'}</legend>
        {contactsError && <div>
          <p class="form-error" role="alert">{contactsError}</p>
          <button type="button" class="button" onClick={onRetry}>Recharger l’annuaire</button>
        </div>}
        {!contactsError && contacts.length === 0 && <p class="muted">Aucun contact disponible.</p>}
        {contacts.map((member) => <div class="contact-choice" key={member.id}>
          <label>
            <Avatar member={member} size="small" presence />
            <span>{member.name}</span>
            <input type="checkbox" name="contacts" disabled={busy}
              checked={selected.includes(member.id)}
              onChange={(event) => {
                const checked = event.currentTarget.checked
                setSelected((previous) => {
                  if (!checked) return previous.filter((id) => id !== member.id)
                  return kind === 'privee' ? [member.id] : [...previous, member.id]
                })
              }} />
          </label>
          {kind === 'groupe' && selected.includes(member.id) && <button class="button" type="button" aria-label={'Retirer ' + member.name} disabled={busy}
            onClick={(event) => {
              event.currentTarget.parentElement?.querySelector('input')?.focus()
              setSelected((previous) => previous.filter((id) => id !== member.id))
            }}>Retirer</button>}
        </div>)}
      </fieldset>
      {error && <p class="form-error" role="alert">{error}</p>}
      <div class="dialog-actions">
        <button type="button" class="button" disabled={busy} onClick={onClose}>Annuler</button>
        <button type="submit" class="button button-primary" disabled={!valid || busy}>{kind === 'privee' ? 'Ouvrir la discussion' : 'Créer le salon'}</button>
      </div>
    </form>
  </Dialog>
}

export function SearchDialog({ conversations, messages, people, titleFor, onClose, onSelect }: {
  conversations: Conversation[]
  messages: Message[]
  people: Record<string, Member>
  titleFor: (conversation: Conversation) => string
  onClose: () => void
  onSelect: (id: string, messageId?: string) => void
}) {
  const [query, setQuery] = useState('')
  const key = searchKey(query.trim())
  const titles = new Map(conversations.map((room) => [room.id, titleFor(room)]))
  const matchingRooms = key ? conversations.filter((item) => searchKey(titleFor(item)).includes(key)) : []
  const matchingMessages = key ? sortMessages(messages.filter((item) =>
    !item.retire_le && searchKey(messageText(item)).includes(key),
  )).reverse().slice(0, 30) : []

  return <Dialog title="Rechercher" onClose={onClose}>
    <div class="dialog-body">
      <label class="search-field"><Icon name="search" />
        <input type="search" aria-label="Rechercher dans les salons et messages" autoFocus value={query}
          placeholder="Chercher un salon ou un message…" onInput={(event) => setQuery(event.currentTarget.value)} />
      </label>
      {key && matchingRooms.length + matchingMessages.length === 0 && <p class="muted" role="status">Aucun résultat.</p>}
      {matchingRooms.length > 0 && <section class="search-results">
        <h3>Salons</h3>
        {matchingRooms.map((item) => <button class="result" type="button" key={item.id} onClick={() => onSelect(item.id)}>
          <Icon name={item.type === 'groupe' ? 'hash' : 'user'} /><strong>{titleFor(item)}</strong>
        </button>)}
      </section>}
      {matchingMessages.length > 0 && <section class="search-results">
        <h3>Messages</h3>
        {matchingMessages.map((message) => <button class="result" type="button" key={message.id}
          onClick={() => onSelect(message.conversation_id, message.id)}>
          <Icon name="chat" /><span class="min-width">
            <strong>{titles.get(message.conversation_id) ?? 'Conversation'} · {people[message.auteur_id]?.name ?? 'Membre Senzio'}</strong>
            <span>{messageText(message)}</span>
          </span>
        </button>)}
      </section>}
    </div>
  </Dialog>
}

export function UnreadDialog({ conversations, titleFor, onClose, onSelect }: {
  conversations: Conversation[]
  titleFor: (conversation: Conversation) => string
  onClose: () => void
  onSelect: (id: string) => void
}) {
  const unread = conversations.filter((item) => item.non_lus > 0)
  return <Dialog title="Notifications" onClose={onClose}>
    <div class="dialog-body">
      {unread.length === 0
        ? <p class="muted">Aucune notification.</p>
        : <div class="search-results">
          {unread.map((item) => <button type="button" class="result" key={item.id} onClick={() => onSelect(item.id)}>
            <Icon name="chat" /><strong>{titleFor(item)}</strong><span class="unread-count">{item.non_lus}</span>
          </button>)}
        </div>}
    </div>
  </Dialog>
}
