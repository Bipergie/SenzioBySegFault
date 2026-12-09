import { h, render } from 'preact'
import { useCallSignaling } from '../../src/calls/use-call-signaling.ts'
import type { ChatApi } from '../../src/chat/chat-api.ts'
import type { ChatSocket, SocketSession } from '../../src/chat/chat-socket.ts'

const peers: RTCPeerConnection[] = []
const BrowserPeer = window.RTCPeerConnection
window.RTCPeerConnection = class extends BrowserPeer {
  constructor(config: RTCConfiguration) {
    super(config)
    peers.push(this)
  }
}

function socket() {
  const handlers = new Map<string, (payload: object) => void>()
  return {
    handlers,
    connected: true,
    on(event: string, handler: (payload: object) => void) {
      handlers.set(event, handler)
      return this
    },
    off(event: string) {
      handlers.delete(event)
      return this
    },
    timeout() { return this },
    async emitWithAck(_event: string, _payload: object) { return { ok: true } },
  }
}

const caller = socket()
const callee = socket()
for (const [from, to] of [[caller, callee], [callee, caller]]) {
  from.emitWithAck = async (event, payload) => {
    to.handlers.get(event)?.({ ...payload, user_id: 'pair', user_name: 'Interlocuteur' })
    return { ok: true }
  }
}

const signaling = [caller, callee].map((socket) => ({
  socket: socket as unknown as ChatSocket,
  signal: new AbortController().signal,
}))
const api = {
  turnCredentials: async () => ({ uris: [], credential: '', username: '' }),
  publishCallQos: async () => undefined,
} as ChatApi

function Participant({ link, starts }: { link: SocketSession; starts: boolean }) {
  const call = useCallSignaling(api, link)
  const target = { conversation_id: 'salon', participantId: 'pair', type: 'video' as const }
  return h('section', null,
    h('p', null, call.view?.session.phase),
    h('button', { async onClick() {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
      call.setTracks({ audio: media.getAudioTracks()[0], video: media.getVideoTracks()[0] })
      if (starts) call.prepare(target)
      call.act(starts ? 'start' : 'accept')
    } }, starts ? 'Appeler' : 'Accepter'),
  )
}

render(h('main', null, h(Participant, { link: signaling[0], starts: true }),
  h(Participant, { link: signaling[1], starts: false })), document.getElementById('app')!)

export async function receivedTracks() {
  return Promise.all(peers.map(async (peer) => {
    const received = new Set<string>()
    const stats = await peer.getStats()
    stats.forEach((value) => {
      if (value.type === 'inbound-rtp' && value.packetsReceived > 0) received.add(value.kind)
    })
    return [...received].sort()
  }))
}

Object.assign(window, { receivedTracks })
