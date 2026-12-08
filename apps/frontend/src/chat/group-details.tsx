import { useEffect, useState } from 'preact/hooks'
import { describeError } from './chat-api.ts'
import type { SocketSession } from './chat-socket.ts'
import type { ChatApi } from './chat-api.ts'
import { Dialog } from './dialog.tsx'
import type { Conversation, GroupRole, Member, Membership } from './local-chat.ts'
import { presenceLabel } from './message-thread.tsx'
import { Avatar, Icon } from './visuals.tsx'

const roleLabels: Record<GroupRole, string> = { proprietaire: 'Propriétaire', admin: 'Admin', membre: 'Membre' }
type Action = 'rename' | 'invite' | 'manage' | 'transfer' | 'leave'
const titles: Record<Action, string> = {
  rename: 'Renommer le groupe',
  invite: 'Ajouter des membres',
  manage: 'Gérer les membres',
  transfer: 'Transférer la propriété',
  leave: 'Quitter le groupe',
}

export function GroupDetails({ room, myId, api, session, people, contacts, onUpdate, refreshContacts, onLeave }: {
  room: Conversation
  myId: string
  api?: ChatApi
  session?: SocketSession
  people: Record<string, Member>
  contacts: Member[]
  onUpdate: (room: Conversation) => void
  refreshContacts: () => void
  onLeave: () => void
}) {
  const [members, setMembers] = useState<Membership[]>([])
  const [membersRevision, setMembersRevision] = useState(0)
  const [notifications, setNotifications] = useState<boolean>()
  const [action, setAction] = useState<Action>()
  const [title, setTitle] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [targetId, setTargetId] = useState('')
  const [confirmRemoval, setConfirmRemoval] = useState(false)
  const [busy, setBusy] = useState(false)
  const [panelError, setPanelError] = useState('')
  const [actionError, setActionError] = useState('')
  const myRole = members.find((item) => item.user_id === myId)?.role
  const owner = myRole === 'proprietaire'
  const manager = owner || myRole === 'admin'
  const others = members.filter((item) => item.user_id !== myId)
  const removable = others.filter((item) => item.role !== 'proprietaire')
  const invitees = contacts.filter((contact) => contact.id !== myId && !members.some((item) => item.user_id === contact.id))
  const target = removable.find((item) => item.user_id === targetId)
  function label(item: Membership) {
    return people[item.user_id]?.name ?? ([item.prenom, item.nom].filter(Boolean).join(' ').trim() || 'Membre Senzio')
  }

  useEffect(() => {
    if (!api) return
    const controller = new AbortController()
    const { signal } = controller
    void api.members(room.id, signal).then((list) => {
      if (!signal.aborted) {
        setMembers(list.filter((item) => !item.sortie_le))
        setPanelError('')
      }
    }).catch((error: unknown) => {
      if (!signal.aborted) {
        setMembers([])
        setPanelError(describeError(error))
      }
    })
    return () => controller.abort()
  }, [api, room.id, session, membersRevision])

  useEffect(() => {
    if (!session) return
    function changed({ conversation_id }: { conversation_id: string }) {
      if (conversation_id === room.id) setMembersRevision((value) => value + 1)
    }
    session.socket.on('conversation_changed', changed)
    return () => { session.socket.off('conversation_changed', changed) }
  }, [room.id, session])

  useEffect(() => {
    if (!api) return
    const controller = new AbortController()
    const { signal } = controller
    void api.follow(room.id, signal).then((follow) => {
      if (!signal.aborted) setNotifications(follow.notifications_actives)
    }).catch(() => undefined)
    return () => controller.abort()
  }, [api, room.id])

  function open(next: Action) {
    setTitle(room.titre ?? '')
    setSelected([])
    setTargetId('')
    setConfirmRemoval(false)
    setActionError('')
    setAction(next)
  }

  async function run(operation: () => Promise<void>, refreshMembers = false) {
    if (busy) return
    setBusy(true)
    setPanelError('')
    setActionError('')
    try {
      await operation()
      setAction(undefined)
      if (refreshMembers) setMembersRevision((value) => value + 1)
    } catch (error) {
      if (action) setActionError(describeError(error))
      else setPanelError(describeError(error))
    } finally {
      setBusy(false)
    }
  }

  function submit() {
    if (!api || !action || !myRole || busy) return
    if (action === 'rename' && manager && title.trim()) {
      void run(async () => onUpdate(await api.rename(room.id, title.trim())))
    } else if (action === 'invite' && manager && selected.length) {
      void run(() => api.addMembers(room.id, selected), true)
    } else if (action === 'transfer' && owner && others.some((person) => person.user_id === targetId)) {
      void run(() => api.transfer(room.id, targetId), true)
    } else if (action === 'leave' && !owner) {
      void run(async () => { await api.removeMember(room.id, myId); onLeave() })
    }
  }

  return <div class="group-details-content">
    <section class="members">
      <h3>Membres <span>{members.length || ''}</span></h3>
      {members.length === 0 && <p class="muted">Liste des membres indisponible.</p>}
      <ul>{members.map((item) => {
        const person = people[item.user_id]
        return <li key={item.user_id}>
          {person && <Avatar member={person} presence />}
          <div class="min-width">
            <strong>{label(item)}{item.user_id === myId && ' (toi)'}</strong>
            <span>{roleLabels[item.role]}{person?.online != null && ` · ${presenceLabel(person)}`}</span>
          </div>
        </li>
      })}</ul>
    </section>
    {panelError && <p class="form-error group-feedback" role="alert">{panelError}</p>}
    {api && myRole && <div class="group-actions" aria-label="Actions du groupe">
      {manager && <>
        <button class="button" type="button" disabled={busy} onClick={() => open('rename')}>{titles.rename}</button>
        <button class="button" type="button" disabled={busy} onClick={() => { refreshContacts(); open('invite') }}>{titles.invite}</button>
        {removable.length > 0 && <button class="button" type="button" disabled={busy} onClick={() => open('manage')}>{titles.manage}</button>}
      </>}
      {notifications !== undefined && <button class="button" type="button" disabled={busy} onClick={() => {
        void run(async () => setNotifications((await api.updateFollow(room.id, { notifications_actives: !notifications })).notifications_actives))
      }}>{notifications ? 'Couper les notifications' : 'Réactiver les notifications'}</button>}
      {owner && others.length > 0 && <button class="button" type="button" disabled={busy}
        onClick={() => open('transfer')}>{titles.transfer}</button>}
      {owner && <p class="muted">{others.length ? 'Transfère d’abord la propriété avant de quitter.' : 'Ajoute un membre pour pouvoir lui transférer la propriété avant de partir.'}</p>}
      <button class="button button-danger" type="button" disabled={busy || owner} onClick={() => open('leave')}>
        <Icon name="logout" /> {titles.leave}
      </button>
    </div>}
    {action && <Dialog title={titles[action]} onClose={() => { if (!busy) setAction(undefined) }}>
      <form class="dialog-body" onSubmit={(event) => { event.preventDefault(); submit() }}>
        {action === 'rename' && <label class="field">Nom du groupe
          <input value={title} required onInput={(event) => setTitle(event.currentTarget.value)} />
        </label>}
        {action === 'invite' && <fieldset class="contact-picker"><legend>Contacts disponibles</legend>
          {invitees.length === 0 && <p class="muted">Aucun contact à ajouter.</p>}
          {invitees.map((item) => <label key={item.id}>
            <Avatar member={item} size="small" />{item.name}
            <input type="checkbox" checked={selected.includes(item.id)} onChange={(event) => {
              const checked = event.currentTarget.checked
              setSelected((value) => checked ? [...value, item.id] : value.filter((id) => id !== item.id))
            }} />
          </label>)}
        </fieldset>}
        {(action === 'transfer' || action === 'manage') && <label class="field">
          {action === 'transfer' ? 'Nouveau propriétaire' : 'Membre'}
          <select aria-label={action === 'transfer' ? 'Nouveau propriétaire' : 'Membre'}
            value={targetId} onChange={(event) => { setTargetId(event.currentTarget.value); setConfirmRemoval(false) }}>
            <option value="">Choisir un membre</option>
            {(action === 'transfer' ? others : removable).map((item) =>
              <option key={item.user_id} value={item.user_id}>{label(item)} · {roleLabels[item.role]}</option>)}
          </select>
        </label>}
        {action === 'transfer' && <p class="muted">Le membre choisi deviendra propriétaire. Tu resteras dans le groupe comme membre.</p>}
        {action === 'leave' && <p>Quitter « {room.titre} » ? Tu perdras l’accès au groupe et à son historique.</p>}
        {actionError && <p class="form-error" role="alert">{actionError}</p>}
        <div class="dialog-actions">
          <button type="button" class="button" disabled={busy} onClick={() => setAction(undefined)}>Annuler</button>
          {action === 'manage' ? <>
            {api && owner && target && !confirmRemoval && <button class="button" type="button" disabled={busy}
              onClick={() => { void run(async () => { await api.changeRole(room.id, target.user_id, target.role === 'admin' ? 'membre' : 'admin') }, true) }}>
              {target.role === 'admin' ? 'Retirer les droits admin' : 'Promouvoir admin'}
            </button>}
            {api && target && <button class="button button-danger" type="button" disabled={busy} onClick={() => {
              if (!confirmRemoval) { setConfirmRemoval(true); return }
              void run(() => api.removeMember(room.id, target.user_id), true)
            }}>{confirmRemoval ? 'Confirmer le retrait' : 'Retirer du groupe'}</button>}
          </> : <button type="submit" class={`button ${action === 'leave' ? 'button-danger' : 'button-primary'}`}
            disabled={busy || (action === 'rename' && !title.trim()) || (action === 'invite' && !selected.length) || (action === 'transfer' && !targetId)}>
            {action === 'leave' ? 'Quitter le groupe' : 'Confirmer'}
          </button>}
        </div>
      </form>
    </Dialog>}
  </div>
}
