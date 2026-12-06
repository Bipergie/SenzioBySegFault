import type { Conversation, Member } from '../chat/local-chat.ts'
import type { CallNetworkStats } from './call-network-stats.ts'

export type CallType = 'audio' | 'video'
export type CallOutcome = 'abouti' | 'refuse' | 'manque' | 'annule' | 'interrompu'

export type CallTarget = {
  conversation_id: string
  type: CallType
  participant: Member
}

export type CallSession =
  | { phase: 'preparation' | 'incoming' | 'outgoing' | 'connecting' }
  | { phase: 'active'; debut_le: string; remoteStream?: MediaStream; remoteCamera?: boolean; networkStats?: CallNetworkStats }
  | { phase: 'ended'; issue: CallOutcome; error?: string }

export type CallAction = 'start' | 'accept' | 'decline' | 'cancel' | 'hangup' | 'close'
export type CallTracks = Record<CallType, MediaStreamTrack | null>

type CallId = { call_id: string }
type CallReference = CallId & { conversation_id: string }
type MediaState = { camera_enabled?: boolean; resume_token?: string }
export type CallOffer = CallReference & MediaState & { type: CallType; description: RTCSessionDescriptionInit }
export type IncomingOffer = CallOffer & { user_id: string; user_name: string }
export type CallAnswer = CallId & MediaState & { description: RTCSessionDescriptionInit }
export type CallCamera = CallId & { camera_enabled: boolean }
export type CallResume = CallCamera & { resume_token: string }
export type IceCandidate = CallId & { candidate: RTCIceCandidateInit }
export type CallHangup = CallId & { reason: 'hangup' | 'failed' }
export type CallEnded = CallReference & { issue: CallOutcome }

export function getCallParticipantId(conversation: Conversation, myId: string): string | undefined {
  const pair = conversation.participant_ids
  if (conversation.type !== 'privee' || conversation.archivee_le || !myId || pair?.length !== 2 || !pair.includes(myId)) return
  return pair.find((id) => id !== myId)
}
