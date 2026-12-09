import { useEffect, useState } from 'preact/hooks'
import { describeError } from './chat-api.ts'
import type { ChatApi } from './chat-api.ts'
import { displayName } from './local-chat.ts'
import type { AccountUpdate, AdminAccount } from './local-chat.ts'

type Page = Awaited<ReturnType<ChatApi['adminAccounts']>>

export function AccountSettings({ api, myId, supervisionEnabled }: { api: ChatApi; myId: string; supervisionEnabled?: boolean }) {
  const [query, setQuery] = useState('')
  const [filters, setFilters] = useState<{ q: string; after?: string }>({ q: '' })
  const [page, setPage] = useState<Page>()
  const [editing, setEditing] = useState<AdminAccount>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState('')
  const [openingSupervision, setOpeningSupervision] = useState(false)
  const [supervisionError, setSupervisionError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void api.adminAccounts(filters, signal).then((result) => {
      if (!signal.aborted) setPage(result)
    }).catch((failure: unknown) => {
      if (!signal.aborted) setError(describeError(failure))
    })
    return () => controller.abort()
  }, [api, filters])

  function navigate(next: typeof filters) {
    setPage(undefined)
    setEditing(undefined)
    setError('')
    setFeedback('')
    setFilters(next)
  }

  async function save(account: AdminAccount) {
    const original = page?.items.find((row) => row.id === account.id)
    if (!original) return
    const update: AccountUpdate = {}
    if (account.role !== original.role) update.role = account.role
    if (account.etat_compte !== original.etat_compte) update.etat_compte = account.etat_compte
    if (!Object.keys(update).length) {
      setEditing(undefined)
      return
    }
    setSaving(true)
    setError('')
    setFeedback('')
    try {
      const updated = await api.updateAccount(account.id, update)
      setPage((current) => current && { ...current, items: current.items.map((row) => row.id === updated.id ? updated : row) })
      setEditing(undefined)
      setFeedback('Compte mis à jour.')
    } catch (failure) {
      setError(describeError(failure))
    } finally {
      setSaving(false)
    }
  }

  async function openSupervision() {
    setOpeningSupervision(true)
    setSupervisionError('')
    try {
      const { url } = await api.openSupervision()
      window.location.assign(url)
    } catch (failure) {
      setSupervisionError(describeError(failure))
      setOpeningSupervision(false)
    }
  }

  return <div class="settings-section">
    {supervisionEnabled && <div class="settings-box">
      <h2>Supervision</h2>
      <button type="button" class="button" disabled={openingSupervision} onClick={() => { void openSupervision() }}>
        {openingSupervision ? 'Ouverture de Grafana…' : 'Ouvrir Grafana'}
      </button>
      {supervisionError && <p class="form-error" role="alert">{supervisionError}</p>}
    </div>}
    <h1>Administration des comptes</h1>
    <form class="settings-box" onSubmit={(event) => {
      event.preventDefault()
      navigate({ q: query.trim() })
    }}>
      <label class="field">Nom ou adresse e-mail
        <input type="search" value={query} maxLength={200} disabled={saving}
          onInput={(event) => setQuery(event.currentTarget.value)} />
      </label>
      <button type="submit" class="button" disabled={saving}>Rechercher</button>
    </form>
    {error && <p class="form-error" role="alert">{error}</p>}
    {feedback && <p class="settings-feedback" role="status">{feedback}</p>}
    {!page && !error && <p role="status">Chargement des comptes…</p>}
    {page?.items.length === 0 && <p>Aucun compte trouvé.</p>}
    {editing && <form class="settings-box" onSubmit={(event) => {
      event.preventDefault()
      void save(editing)
    }}>
      <h2>{displayName(editing)}</h2>
      <label class="field">Rôle
        <select value={editing.role} disabled={saving} onChange={(event) =>
          setEditing({ ...editing, role: event.currentTarget.value === 'administrateur' ? 'administrateur' : 'membre' })}>
          <option value="membre">Membre</option>
          <option value="administrateur">Administrateur</option>
        </select>
      </label>
      <label class="field">État du compte
        <select value={editing.etat_compte} disabled={saving} onChange={(event) =>
          setEditing({ ...editing, etat_compte: event.currentTarget.value === 'suspendu' ? 'suspendu' : 'actif' })}>
          <option value="actif">Actif</option>
          <option value="suspendu">Suspendu</option>
        </select>
      </label>
      <div class="button-row">
        <button type="submit" class="button button-primary" disabled={saving}>Enregistrer</button>
        <button type="button" class="button" disabled={saving} onClick={() => setEditing(undefined)}>Annuler</button>
      </div>
    </form>}
    {page?.items.map((account) => <div class="settings-box settings-row" key={account.id}>
      <div class="min-width">
        <strong>{displayName(account)}{account.id === myId && ' (toi)'}</strong>
        <small>{[account.email, account.role === 'administrateur' ? 'Administrateur' : 'Membre',
          account.etat_compte === 'suspendu' ? 'Suspendu' : 'Actif'].filter(Boolean).join(' · ')}</small>
      </div>
      {account.id !== myId && <button type="button" class="button" disabled={saving}
        aria-label={`Modifier le compte de ${displayName(account)}`}
        onClick={() => { setEditing(account); setError(''); setFeedback('') }}>Modifier</button>}
    </div>)}
    <div class="button-row">
      {filters.after && <button class="button" type="button" disabled={saving}
        onClick={() => navigate({ q: filters.q })}>Première page</button>}
      {page?.next_cursor && <button class="button" type="button" disabled={saving}
        onClick={() => navigate({ q: filters.q, after: page.next_cursor ?? undefined })}>Page suivante</button>}
    </div>
  </div>
}
