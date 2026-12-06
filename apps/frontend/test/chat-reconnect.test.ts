import assert from 'node:assert/strict'
import test from 'node:test'
import { ChatApiError, createChatApi, isTransientError } from '../src/chat/chat-api.ts'
import { recoverConversations, removeRoomCache } from '../src/chat/conversation-list.ts'
import { sendSocketMessage } from '../src/chat/chat-socket.ts'
import type { ChatSocket } from '../src/chat/chat-socket.ts'
import { withLiveMessages } from '../src/chat/live-messages.ts'
import { sortMessages, toMicrosecondTimestamp } from '../src/chat/local-chat.ts'
import type { Conversation, Message, PendingMessage } from '../src/chat/local-chat.ts'
import { mergeMessages, recoverHistory } from '../src/chat/message-history.ts'
import { getSendableMessages } from '../src/chat/use-outbox.ts'

function message(number: number, conversation_id = 'A'): Message {
  return {
    id: 'm' + number, conversation_id, auteur_id: 'auteur',
    envoye_le: toMicrosecondTimestamp(new Date(number * 1_000)),
  }
}

function pending(number: number, room: string): PendingMessage {
  const value = message(number, room)
  return { ...value, id_envoi_client: value.id, pending: true }
}

test('trie à la microseconde puis à l’identifiant, y compris les messages en attente', () => {
  const late = { ...message(1), envoye_le: '2026-12-03T10:00:00.123900Z' }
  const early = { ...message(9), envoye_le: '2026-12-03T10:00:00.123100Z' }
  const sameTime = { ...message(2), envoye_le: early.envoye_le }
  const queued = { ...pending(8, 'A'), envoye_le: toMicrosecondTimestamp(new Date('2026-12-03T10:00:00.123Z')) }
  assert.equal(queued.envoye_le, '2026-12-03T10:00:00.123000Z')
  assert.deepEqual(sortMessages([late, early, sameTime, queued]), [queued, sameTime, early, late])
})

test('envoie le repère de lecture avec le nom du champ du contrat REST', async (t) => {
  const calls: { url: string; method?: string; payload: unknown }[] = []
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    calls.push({ url: input, method: init?.method, payload: JSON.parse(String(init?.body)) })
    return new Response(null, { status: 204 })
  })
  const api = createChatApi(new URL('http://localhost/api/v1'), async () => 'jeton-test')
  await api.updateFollow('A', { dernier_message_lu_id: 'm2', notifications_actives: false })
  assert.deepEqual(calls, [
    { url: 'http://localhost/api/v1/conversations/A/follow', method: 'PATCH',
      payload: { dernier_message_lu_id: 'm2', notifications_actives: false } },
  ])
})

test('envoie par Socket.IO avec un délai de cinq secondes et garde le même UUID au renvoi', async () => {
  const outgoing = { ...pending(1, 'A'), id_envoi_client: crypto.randomUUID(), repond_a_id: 'm2', texte: 'Salut' }
  const confirmed = { ...message(3), texte: 'Salut' }
  const calls: unknown[] = []
  const socket = {
    timeout(ms: number) {
      return {
        async emitWithAck(event: string, value: unknown) {
          calls.push({ ms, event, value })
          if (calls.length === 1) throw new Error('Délai dépassé')
          return { ok: true, message: confirmed }
        },
      }
    },
  } as Pick<ChatSocket, 'timeout'>

  await assert.rejects(sendSocketMessage(socket, outgoing))
  assert.deepEqual(await sendSocketMessage(socket, outgoing), { message: confirmed })
  const call = { ms: 5000, event: 'send_message', value: {
    conversation_id: 'A', id_envoi_client: outgoing.id_envoi_client, texte: 'Salut', repond_a_id: 'm2',
  } }
  assert.deepEqual(calls, [call, call])
})

test('réserve la relance aux refus Socket.IO temporaires', async () => {
  for (const [code, transient] of [
    ['rate_limited', true], ['internal_error', true], ['invalid_message', false],
    ['conversation_archived', false], ['not_found', false],
  ] as const) {
    const socket = {
      timeout: () => ({ emitWithAck: async () => ({ ok: false, error: { code, message: 'Refus' } }) }),
    } as Pick<ChatSocket, 'timeout'>
    assert.deepEqual(await sendSocketMessage(socket, pending(1, 'A')), { error: { text: 'Refus', transient } })
  }
})

test('actualise un salon fermé en comptant chaque message reçu une fois et jamais ses propres envois', () => {
  const before = message(1)
  const room: Conversation = {
    id: 'A', type: 'groupe', creee_par_id: 'moi', creee_le: before.envoye_le,
    derniere_activite: before.envoye_le, dernier_message: before, non_lus: 2,
  }
  const incoming = message(2)
  const own = { ...message(3), auteur_id: 'moi' }
  const arrivals = new Map([incoming, own, incoming].map((item) => [item.id, item]))
  const updated = withLiveMessages(room, arrivals.values(), 'moi', undefined)
  assert.equal(updated.non_lus, 3)
  assert.equal(updated.dernier_message, own)
  assert.equal(updated.derniere_activite, own.envoye_le)
  const afterReload = withLiveMessages(updated, arrivals.values(), 'moi', undefined)
  assert.equal(afterReload.non_lus, 3)
  assert.equal(withLiveMessages(room, arrivals.values(), 'moi', incoming).non_lus, 0)
})

test('un échec bloque uniquement la file du salon concerné', () => {
  const rejected = { message: pending(1, 'A'), error: { text: 'Rejet définitif', transient: false } }
  const next = { message: pending(2, 'A') }
  const other = { message: pending(3, 'B') }
  const entries = [rejected, next, other]
  assert.deepEqual(getSendableMessages(entries, new Map()), [other.message])
  assert.deepEqual(getSendableMessages(entries.slice(1), new Map([['B', true]])), [next.message])
})

test('rattrape les 60 messages en plusieurs pages et conserve l’historique chargé', async () => {
  const initial = Array.from({ length: 10 }, (_, index) => message(index + 1))
  const arrivals = Array.from({ length: 60 }, (_, index) => message(index + 11))
  const cursors: (string | undefined)[] = []
  const api = {
    async messages(_id: string, query: { after?: string } = {}) {
      cursors.push(query.after)
      return query.after === 'm10'
        ? { items: arrivals.slice(0, 50), has_more: true }
        : { items: arrivals.slice(50), has_more: false }
    },
  }
  const { history, replace } = await recoverHistory(api, 'A', {
    messages: initial, hasMore: true, after: 'm10',
  }, new AbortController().signal)
  assert.deepEqual(cursors, ['m10', 'm60'])
  assert.equal(replace, false)
  assert.equal(history.hasMore, true)
  assert.equal(history.after, 'm70')
  // Un message peut déjà figurer dans le fil à la suite d’un accusé d’envoi.
  assert.deepEqual(mergeMessages([...initial, arrivals[0]!], history.messages), [...initial, ...arrivals])
})

test('un curseur devenu invisible recharge uniquement la nouvelle fenêtre autorisée', async () => {
  const api = {
    async messages(_id: string, query: { after?: string } = {}) {
      if (query.after) throw new ChatApiError(400, 'Curseur invalide', 'invalid_cursor')
      return { items: [message(20)], has_more: false }
    },
  }
  const update = await recoverHistory(api, 'A', {
    messages: [message(10)], hasMore: true, after: 'm10',
  }, new AbortController().signal)
  assert.deepEqual(update, { history: { messages: [message(20)], hasMore: false, after: 'm20' }, replace: true })
})

test('rattrape les premières pages d’un salon qui était vide avant la coupure', async () => {
  const first = message(1)
  const second = message(2)
  const api = {
    async messages(_id: string, query: { before?: string } = {}) {
      if (query.before === second.id) return { items: [first], has_more: false }
      return { items: [second], has_more: true }
    },
  }
  const { history } = await recoverHistory(api, 'A', { messages: [], hasMore: false }, new AbortController().signal)
  assert.deepEqual(history, { messages: [first, second], hasMore: false, after: second.id })
})

test('les erreurs réseau et 503 sont transitoires, un rejet 400 ne repart pas automatiquement', () => {
  assert.equal(isTransientError(new TypeError('Réseau inaccessible')), true)
  assert.equal(isTransientError(new ChatApiError(503, 'Indisponible')), true)
  assert.equal(isTransientError(new ChatApiError(400, 'Rejeté')), false)
})

test('relit les pages chargées après une reconnexion sans conserver un salon retiré', async () => {
  const old = 'retiré'
  const first = { id: 'récent' } as Conversation
  const older = { id: 'encore membre' } as Conversation
  const cursors: (string | null | undefined)[] = []
  const page = await recoverConversations({
    async conversations(cursor) {
      cursors.push(cursor)
      return cursor ? { items: [older], next_cursor: null } : { items: [first], next_cursor: 'suivant' }
    },
  }, 3, new AbortController().signal)
  assert.deepEqual(cursors, [null, 'suivant'])
  assert.deepEqual(page.items.map(({ id }) => id), [first.id, older.id])
  const previous = new Map([[old, [message(1, old)]], [older.id, [message(2, older.id)]]])
  const visible = new Set(page.items.map(({ id }) => id))
  const missing = new Set([...previous.keys()].filter((id) => !visible.has(id)))
  assert.deepEqual([...removeRoomCache(previous, missing).keys()], [older.id])
})

test('téléverse en multipart et envoie un message avec un fichier seul', async (t) => {
  const file = new File(['contenu'], 'rapport.pdf', { type: 'application/pdf' })
  const attached = {
    id: 'file-1', usage: 'piece_jointe' as const, etat: 'valide' as const,
    nom_original: file.name, type_mime: file.type, taille_octets: file.size,
  }
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.equal(url, 'http://localhost/api/v1/files')
    assert.deepEqual(init?.headers, { Authorization: 'Bearer jeton-test' })
    assert(init?.body instanceof FormData)
    assert.equal(init.body.get('usage'), 'piece_jointe')
    assert.equal(init.body.get('conversation_id'), 'salon')
    assert.equal(await (init.body.get('file') as File).text(), 'contenu')
    return Response.json(attached, { status: 201 })
  })
  const api = createChatApi(new URL('http://localhost/api/v1'), async () => 'jeton-test')
  const uploaded = await api.uploadAttachment('salon', file, new AbortController().signal)
  const draft = { ...pending(1, 'salon'), texte: '', pieces_jointes: [uploaded] }
  const socket = {
    timeout() {
      return { async emitWithAck(name: string, payload: object) {
        assert.equal(name, 'send_message')
        assert.deepEqual(payload, { conversation_id: 'salon', id_envoi_client: draft.id, texte: '', file_ids: [attached.id] })
        return { ok: true, message: draft }
      } }
    },
  }
  assert.deepEqual(await sendSocketMessage(socket as unknown as ChatSocket, draft), { message: draft })
})
