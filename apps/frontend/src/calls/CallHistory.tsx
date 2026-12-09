import { useEffect, useState } from 'preact/hooks'
import { describeError } from '../chat/chat-api.ts'
import type { ChatApi, RecentCall } from '../chat/chat-api.ts'
import { Dialog } from '../chat/dialog.tsx'

const outcome: Record<RecentCall['issue'], string> = {
  abouti: 'Abouti', refuse: 'Refusé', manque: 'Manqué', annule: 'Annulé', interrompu: 'Interrompu',
}
const date = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium', timeStyle: 'short' })

export function CallHistory({ api, conversationId, myId, onClose }: {
  api: ChatApi
  conversationId: string
  myId: string
  onClose: () => void
}) {
  const [calls, setCalls] = useState<RecentCall[]>()
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void api.recentCalls(conversationId, signal).then(({ items }) => {
      if (!signal.aborted) setCalls(items)
    }).catch((failure: unknown) => {
      if (!signal.aborted) setError(describeError(failure))
    })
    return () => controller.abort()
  }, [api, conversationId])

  return <Dialog title="Historique des appels" onClose={onClose}>
    <div class="dialog-body">
      {error ? <p class="form-error" role="alert">{error}</p> :
        !calls ? <p role="status">Chargement de l’historique…</p> :
        calls.length === 0 ? <p role="status">Aucun appel enregistré.</p> :
        <ul class="call-history-list">
          {calls.map((call) => <li key={call.id}>
            <strong>{call.initiateur_id === myId ? 'Appel sortant' : 'Appel entrant'} · {outcome[call.issue]}</strong>
            <time dateTime={call.lance_le}>{date.format(new Date(call.lance_le))}</time>
          </li>)}
        </ul>}
    </div>
  </Dialog>
}
