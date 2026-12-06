import type { Socket } from 'socket.io-client'
import type { CallAnswer, CallCamera, CallEnded, CallHangup, CallOffer, CallResume, IceCandidate, IncomingOffer } from '../calls/call-session.ts'
import type { ReactionUpdate, Message, PendingMessage } from './local-chat.ts'

export const ACK_TIMEOUT = 5000

type RoomPayload = { conversation_id: string }
type TypingPayload = RoomPayload & { typing: boolean }
type SendPayload = RoomPayload & { id_envoi_client: string; texte: string; file_ids?: string[]; repond_a_id?: string | null }
export type Rejection = { ok: false; error: { code: string; message: string } }
export type Ack = { ok: true } | Rejection
export type TypingEvent = TypingPayload & { user_id: string }
export type SendError = { text: string; transient: boolean }

export type ChatSocket = Socket<{
  new_message: (message: Message) => void
  conversation_changed: (event: RoomPayload) => void
  typing: (event: TypingEvent) => void
  user_status: (event: unknown) => void
  presence_snapshot: (event: unknown) => void
  profile_changed: () => void
  own_profile_changed: () => void
  reactions_changed: (event: ReactionUpdate) => void
  call_offer: (event: IncomingOffer) => void
  call_answer: (event: CallAnswer) => void
  call_camera: (event: CallCamera) => void
  ice_candidate: (event: IceCandidate) => void
  hangup: (event: CallEnded) => void
}, {
  join_room: (payload: RoomPayload, ack: (response: Ack) => void) => void
  leave_room: (payload: RoomPayload, ack: (response: Ack) => void) => void
  typing: (payload: TypingPayload) => void
  send_message: (payload: SendPayload, ack: (response: ({ ok: true; message: Message } | Rejection)) => void) => void
  call_offer: (payload: CallOffer, ack: (response: Ack) => void) => void
  call_answer: (payload: CallAnswer, ack: (response: Ack) => void) => void
  call_camera: (payload: CallCamera, ack: (response: Ack) => void) => void
  call_resume: (payload: CallResume, ack: (response: ({ ok: true; camera_enabled?: boolean } | Rejection)) => void) => void
  ice_candidate: (payload: IceCandidate, ack: (response: Ack) => void) => void
  hangup: (payload: CallHangup, ack: (response: Ack) => void) => void
}>

export type SocketSession = { socket: ChatSocket; signal: AbortSignal }

export function isMessage(value: unknown): value is Message {
  return typeof value === 'object' && value !== null &&
    'id' in value && typeof value.id === 'string' &&
    'conversation_id' in value && typeof value.conversation_id === 'string' &&
    'auteur_id' in value && typeof value.auteur_id === 'string' &&
    'envoye_le' in value && typeof value.envoye_le === 'string'
}

export function isTransientSocketCode(code: string) {
  return code === 'rate_limited' || code === 'internal_error'
}

export async function sendSocketMessage(socket: Pick<ChatSocket, 'timeout'>, draft: PendingMessage) {
  const { conversation_id, id_envoi_client, texte, repond_a_id, pieces_jointes } = draft
  const fileIds = pieces_jointes?.map(({ id }) => id)
  const response = await socket.timeout(ACK_TIMEOUT).emitWithAck('send_message', {
    conversation_id, id_envoi_client, texte: texte ?? '',
    ...(fileIds?.length ? { file_ids: fileIds } : {}), ...(repond_a_id ? { repond_a_id } : {}),
  })
  if (response?.ok && isMessage(response.message) && response.message.conversation_id === conversation_id) {
    return { message: response.message }
  }
  if (response?.ok === false && typeof response.error?.message === 'string') {
    return { error: { text: response.error.message, transient: isTransientSocketCode(response.error.code) } }
  }
  return { error: { text: 'Réponse de la messagerie invalide. Réessaie.', transient: true } }
}
