import { useCallback, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { ChatApiError } from '../chat/chat-api.ts'
import type { ChatApi } from '../chat/chat-api.ts'
import { ACK_TIMEOUT } from '../chat/chat-socket.ts'
import type { Ack, SocketSession } from '../chat/chat-socket.ts'
import { collectCallNetworkStats } from './call-network-stats.ts'
import type {
  CallAction, CallAnswer, CallEnded, CallOutcome, CallSession, CallTracks, CallType, IceCandidate, IncomingOffer,
} from './call-session.ts'

type Target = { conversation_id: string; participantId: string; participantName?: string; type: CallType }
type Call = {
  id: string
  target: Target
  signaling: SocketSession
  abort: AbortController
  phase: 'preparation' | 'incoming' | 'outgoing' | 'connecting' | 'active'
  offer?: RTCSessionDescriptionInit
  sentOffer?: Promise<Ack>
  peer?: RTCPeerConnection
  remoteStream?: MediaStream
  localIce: RTCIceCandidateInit[]
  remoteIce: RTCIceCandidateInit[]
  sendIce: boolean
  receiveIce: boolean
  timer?: ReturnType<typeof setTimeout>
}

async function iceServers(api: ChatApi, signal: AbortSignal): Promise<RTCIceServer[]> {
  try {
    const { uris, username, credential } = await api.turnCredentials(signal)
    return uris.map((url) => url.startsWith('stun:') ? { urls: url } : { urls: url, username, credential })
  } catch (error) {
    // Le backend local peut fonctionner sans relais TURN.
    if (error instanceof ChatApiError && error.status === 503 && error.code === 'turn_unavailable') return []
    throw error
  }
}

function requireAck(response: Ack) {
  if (!response.ok) throw new ChatApiError(0, response.error.message, response.error.code)
}

export function useCallSignaling(api: ChatApi | undefined, signaling: SocketSession | undefined) {
  const active = useRef<Call | undefined>(undefined)
  const localTracks = useRef<CallTracks>({ audio: null, video: null })
  const [view, setView] = useState<{ id: string; target: Target; session: CallSession }>()

  function show(call: Call, session: CallSession) {
    setView({ id: call.id, target: call.target, session })
  }

  function open(socket: SocketSession, id: string, target: Target, offer?: RTCSessionDescriptionInit) {
    if (active.current) dispose(active.current)
    const phase = offer ? 'incoming' : 'preparation'
    const call: Call = {
      id, target, phase, offer, signaling: socket, abort: new AbortController(),
      localIce: [], remoteIce: [], sendIce: false, receiveIce: false,
    }
    active.current = call
    show(call, { phase })
  }

  function isCurrent(call: Call) {
    return active.current === call && !call.signaling.signal.aborted
  }

  function dispose(call: Call) {
    active.current = undefined
    clearTimeout(call.timer)
    call.abort.abort()
    call.peer?.close()
  }

  function end(call: Call, issue: CallOutcome, error?: string) {
    dispose(call)
    show(call, { phase: 'ended', issue, error })
  }

  function notifyEnd(call: Call, reason: 'hangup' | 'failed') {
    const { signal, socket } = call.signaling
    const send = () => {
      if (!signal.aborted && socket.connected) {
        void socket.timeout(ACK_TIMEOUT).emitWithAck('hangup', { call_id: call.id, reason }).catch(() => undefined)
      }
    }
    // Une annulation durant l'inscription SQL doit arriver après l'offre.
    if (call.sentOffer) void call.sentOffer.then((ack) => { if (ack.ok) send() }, send)
    else if (call.offer) send()
  }

  function fail(call: Call, error?: unknown) {
    if (!isCurrent(call)) return
    notifyEnd(call, 'failed')
    end(call, 'interrompu', error instanceof ChatApiError ? error.message : 'La connexion WebRTC a échoué.')
  }

  function updateTracks(call: Call) {
    for (const transceiver of call.peer?.getTransceivers() ?? []) {
      const kind = transceiver.receiver.track.kind
      if (kind !== 'audio' && kind !== 'video') continue
      const track = localTracks.current[kind]
      if (transceiver.sender.track !== track) {
        void transceiver.sender.replaceTrack(track).catch((error) => fail(call, error))
      }
    }
  }

  const setTracks = useCallback((tracks: CallTracks) => {
    localTracks.current = tracks
    if (active.current) updateTracks(active.current)
  }, [])

  function sendCandidate(call: Call, candidate: RTCIceCandidateInit) {
    void call.signaling.socket.timeout(ACK_TIMEOUT).emitWithAck('ice_candidate', { call_id: call.id, candidate })
      .then(requireAck).catch((error) => fail(call, error))
  }

  function updateConnection(call: Call) {
    const peer = call.peer
    if (!peer || !isCurrent(call)) return
    const state = peer.connectionState
    if (state === 'failed') fail(call)
    if (state === 'connected') {
      clearTimeout(call.timer)
      if (call.phase === 'connecting') {
        call.phase = 'active'
        show(call, { phase: 'active', debut_le: new Date().toISOString(), remoteStream: call.remoteStream })
        collectCallNetworkStats(peer, call.abort.signal, (networkStats) => {
          setView((current) => current?.id === call.id && current.session.phase === 'active'
            ? { ...current, session: { ...current.session, networkStats } }
            : current)
        })
      }
    }
    if (state === 'disconnected' && call.phase === 'active') {
      clearTimeout(call.timer)
      call.timer = setTimeout(() => fail(call), 10_000)
    }
  }

  async function createPeer(call: Call) {
    if (!api || typeof RTCPeerConnection !== 'function') {
      throw new ChatApiError(0, 'Ce navigateur ne permet pas de passer un appel WebRTC.')
    }
    const servers = await iceServers(api, call.abort.signal)
    if (!isCurrent(call)) return
    const peer = new RTCPeerConnection({ iceServers: servers })
    call.peer = peer
    call.remoteStream = new MediaStream()

    peer.ontrack = ({ track }) => {
      if (isCurrent(call)) call.remoteStream?.addTrack(track)
    }
    peer.onicecandidate = ({ candidate }) => {
      if (!isCurrent(call) || !candidate?.candidate) return
      if (call.sendIce) sendCandidate(call, candidate.toJSON())
      else call.localIce.push(candidate.toJSON())
    }
    peer.onconnectionstatechange = () => updateConnection(call)
    return peer
  }

  function connect(call: Call) {
    call.phase = 'connecting'
    show(call, { phase: 'connecting' })
    call.timer = setTimeout(() => fail(call), 25_000)
    updateConnection(call)
  }

  function allowLocalIce(call: Call) {
    call.sendIce = true
    for (const candidate of call.localIce.splice(0)) sendCandidate(call, candidate)
  }

  function addCandidate(call: Call, candidate: RTCIceCandidateInit) {
    void call.peer?.addIceCandidate(candidate).catch((error) => fail(call, error))
  }

  async function setRemote(call: Call, peer: RTCPeerConnection, description: RTCSessionDescriptionInit) {
    await peer.setRemoteDescription(description)
    if (!isCurrent(call)) return
    call.receiveIce = true
    for (const candidate of call.remoteIce.splice(0)) addCandidate(call, candidate)
  }

  async function dial(call: Call) {
    call.phase = 'outgoing'
    show(call, { phase: 'outgoing' })
    const peer = await createPeer(call)
    if (!peer || !isCurrent(call)) return
    peer.addTransceiver('audio')
    if (call.target.type === 'video') peer.addTransceiver('video')
    updateTracks(call)
    const description = await peer.createOffer()
    await peer.setLocalDescription(description)
    if (!isCurrent(call)) return
    const sentOffer = call.signaling.socket.timeout(ACK_TIMEOUT).emitWithAck('call_offer', {
      call_id: call.id, conversation_id: call.target.conversation_id, type: call.target.type, description,
    })
    call.sentOffer = sentOffer
    requireAck(await sentOffer)
    if (isCurrent(call)) allowLocalIce(call)
  }

  async function answer(call: Call, offer: RTCSessionDescriptionInit) {
    connect(call)
    const peer = await createPeer(call)
    if (!peer || !isCurrent(call)) return
    await setRemote(call, peer, offer)
    if (!isCurrent(call)) return
    // Les transceivers créés par l’offre distante sont en réception seule par défaut.
    for (const transceiver of peer.getTransceivers()) {
      if (transceiver.direction === 'recvonly') transceiver.direction = 'sendrecv'
    }
    updateTracks(call)
    const description = await peer.createAnswer()
    await peer.setLocalDescription(description)
    if (!isCurrent(call)) return
    requireAck(await call.signaling.socket.timeout(ACK_TIMEOUT).emitWithAck('call_answer', { call_id: call.id, description }))
    if (isCurrent(call)) allowLocalIce(call)
  }

  useLayoutEffect(() => {
    if (!signaling || signaling.signal.aborted) return
    const connection = signaling
    const { signal, socket } = connection

    function disconnect() {
      const call = active.current
      if (!call || call.signaling !== signaling) return
      if (call.phase === 'preparation') {
        dispose(call)
        setView(undefined)
      } else {
        end(call, 'interrompu')
      }
    }

    function onOffer(event: IncomingOffer) {
      open(connection, event.call_id, {
        conversation_id: event.conversation_id, participantId: event.user_id, participantName: event.user_name, type: event.type,
      }, event.description)
    }

    function onAnswer(event: CallAnswer) {
      const call = active.current
      if (!call?.peer || call.id !== event.call_id || call.phase !== 'outgoing') return
      connect(call)
      void setRemote(call, call.peer, event.description).catch((error) => fail(call, error))
    }

    function onCandidate(event: IceCandidate) {
      const call = active.current
      if (!call || call.id !== event.call_id) return
      if (call.receiveIce) addCandidate(call, event.candidate)
      else call.remoteIce.push(event.candidate)
    }

    function onHangup(event: CallEnded) {
      const call = active.current
      if (call?.id === event.call_id) end(call, event.issue)
    }

    function onPageHide() {
      const call = active.current
      if (!call) return
      notifyEnd(call, 'failed')
      disconnect()
    }

    socket.on('call_offer', onOffer).on('call_answer', onAnswer).on('ice_candidate', onCandidate).on('hangup', onHangup)
    signal.addEventListener('abort', disconnect)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      socket.off('call_offer', onOffer).off('call_answer', onAnswer).off('ice_candidate', onCandidate).off('hangup', onHangup)
      signal.removeEventListener('abort', disconnect)
      window.removeEventListener('pagehide', onPageHide)
      if (active.current?.signaling === signaling) dispose(active.current)
    }
  }, [signaling])

  function act(action: CallAction) {
    const call = active.current
    if (!call || action === 'close') {
      if (call) dispose(call)
      setView(undefined)
      return
    }
    if (action === 'start' && call.phase === 'preparation') {
      void dial(call).catch((error) => fail(call, error))
    } else if (action === 'accept' && call.phase === 'incoming' && call.offer) {
      void answer(call, call.offer).catch((error) => fail(call, error))
    } else if (action === 'decline' || action === 'cancel' || action === 'hangup') {
      const connecting = call.phase === 'connecting'
      notifyEnd(call, connecting ? 'failed' : 'hangup')
      end(call, connecting ? 'interrompu' : action === 'decline' ? 'refuse' : action === 'cancel' ? 'annule' : 'abouti')
    }
  }

  return {
    view, act, setTracks,
    prepare(target: Target) {
      if (!active.current && signaling?.socket.connected && !signaling.signal.aborted) {
        open(signaling, crypto.randomUUID(), target)
      }
    },
    leave() {
      const call = active.current
      if (call) {
        notifyEnd(call, 'failed')
        dispose(call)
      }
      setView(undefined)
    },
  }
}
