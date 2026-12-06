import { getPrivateCallPeer } from '../rooms/index.js';
import type { Queryable } from '../../shared/index.js';

export type CallMedia = 'audio' | 'video';
type CallOutcome = 'abouti' | 'refuse' | 'manque' | 'annule' | 'interrompu';
type CallEndReason = 'hangup' | 'failed';
type Description<T extends 'offer' | 'answer'> = { type: T; sdp: string };
export type Candidate = {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
  usernameFragment: string | null;
};

type Participant = { userId: string; socketId: string };
export type CallMediaState = { resume_token?: string; camera_enabled?: boolean };
type CallParticipant = Participant & CallMediaState & { reconnectTimer?: ReturnType<typeof setTimeout> };
const RECONNECT_GRACE = 15_000;
type CallReference = { call_id: string; conversation_id: string };
type Signals = {
  call_offer: CallReference & { user_id: string; user_name: string; type: CallMedia; description: Description<'offer'>; camera_enabled?: boolean };
  call_answer: CallReference & { description: Description<'answer'>; camera_enabled?: boolean };
  call_camera: CallReference & { camera_enabled: boolean };
  ice_candidate: CallReference & { candidate: Candidate };
  hangup: CallReference & { issue: CallOutcome };
};
type Transport = {
  find: (userId: string) => string | undefined;
  connected: (socketId: string) => boolean;
  send: <E extends keyof Signals>(socketId: string, event: E, signal: Signals[E]) => void;
};

type Call = {
  reference: CallReference;
  caller: CallParticipant;
  callee: CallParticipant;
  type: CallMedia;
  answered: boolean;
  pending: Promise<unknown>;
  ringing?: ReturnType<typeof setTimeout>;
};

export class CallSignalingError extends Error {
  code: 'not_found' | 'call_busy' | 'call_unavailable' | 'invalid_call_state';

  constructor(code: CallSignalingError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

function notFound() {
  return new CallSignalingError('not_found', 'Appel ou conversation introuvable.');
}

/** Clôture les tentatives laissées ouvertes par l'arrêt du processus précédent. */
export async function closeInterruptedCalls(db: Queryable): Promise<void> {
  await db.query(
    "UPDATE appels SET termine_le = GREATEST(now(), lance_le, demarre_le), issue = 'interrompu' WHERE termine_le IS NULL",
  );
}

/** Une seule négociation à la fois par utilisateur sur le backend Senzio. */
export function createCallSignaling(db: () => Queryable, transport: Transport, logError: (error: unknown) => void) {
  const calls = new Map<string, Call>();

  function inOrder<T>(call: Call, operation: () => Promise<T>): Promise<T> {
    const next = call.pending.then(operation);
    call.pending = next.catch(() => undefined);
    return next;
  }

  function release(call: Call) {
    clearTimeout(call.ringing);
    clearTimeout(call.caller.reconnectTimer);
    clearTimeout(call.callee.reconnectTimer);
    calls.delete(call.caller.userId);
    calls.delete(call.callee.userId);
  }

  async function allowed(call: Call) {
    return await getPrivateCallPeer(db(), call.caller.userId, call.reference.conversation_id) === call.callee.userId;
  }

  async function finish(call: Call, issue: CallOutcome, notify: boolean) {
    if (calls.get(call.caller.userId) !== call) return;
    try {
      await db().query(
        'UPDATE appels SET termine_le = GREATEST(now(), lance_le, demarre_le), issue = $2 WHERE id = $1 AND termine_le IS NULL',
        [call.reference.call_id, issue],
      );
    } finally {
      release(call);
      if (notify) {
        const signal = { ...call.reference, issue };
        for (const { socketId } of [call.caller, call.callee]) {
          if (transport.connected(socketId)) transport.send(socketId, 'hangup', signal);
        }
      }
    }
  }

  function interrupt(call: Call, issue: 'interrompu' | 'manque') {
    return inOrder(call, async () => {
      if (calls.get(call.caller.userId) !== call || (issue === 'manque' && call.answered)) return;
      // La clôture appartient à une négociation déjà connue des participants.
      await finish(call, issue, true);
    });
  }

  function withCall<T>(participant: Participant, callId: string, operation: (call: Call, peer: CallParticipant, origin: CallParticipant) => Promise<T>, requirePeer = true) {
    const call = calls.get(participant.userId);
    const origin = call?.caller.userId === participant.userId ? call.caller : call?.callee;
    if (!call || call.reference.call_id !== callId || origin?.socketId !== participant.socketId) throw notFound();

    return inOrder(call, async () => {
      if (calls.get(participant.userId) !== call || !transport.connected(participant.socketId)) throw notFound();
      if (!await allowed(call)) {
        await finish(call, 'interrompu', true);
        throw notFound();
      }
      const peer = origin === call.caller ? call.callee : call.caller;
      if (requirePeer && !transport.connected(peer.socketId)) {
        await finish(call, 'interrompu', true);
        throw notFound();
      }
      if (origin.socketId !== participant.socketId || !transport.connected(participant.socketId)) throw notFound();
      return operation(call, peer, origin);
    });
  }

  return {
    async offer(caller: Participant & { name: string }, reference: CallReference, type: CallMedia, description: Description<'offer'>, media: CallMediaState) {
      const peerId = await getPrivateCallPeer(db(), caller.userId, reference.conversation_id);
      if (!peerId || !transport.connected(caller.socketId)) throw notFound();
      if (calls.has(caller.userId) || calls.has(peerId)) {
        throw new CallSignalingError('call_busy', 'Un des participants est déjà en appel.');
      }
      const socketId = transport.find(peerId);
      if (!socketId) throw new CallSignalingError('call_unavailable', 'Ton interlocuteur est hors ligne.');

      const call: Call = {
        caller: { ...caller, ...media }, reference, callee: { userId: peerId, socketId }, type,
        answered: false, pending: Promise.resolve(),
      };
      calls.set(caller.userId, call);
      calls.set(peerId, call);

      await inOrder(call, async () => {
        try {
          const result = await db().query(
            'INSERT INTO appels (id, conversation_id, initiateur_id, type_media) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
            [reference.call_id, reference.conversation_id, caller.userId, type],
          );
          if (result.rowCount !== 1) throw notFound();
        } catch (error) {
          release(call);
          throw error;
        }
        if (!transport.connected(caller.socketId) || !transport.connected(socketId)) {
          await finish(call, 'interrompu', false);
          throw new CallSignalingError('call_unavailable', 'La connexion à l’appel a été interrompue.');
        }
        call.ringing = setTimeout(() => { void interrupt(call, 'manque').catch(logError); }, 45_000);
        transport.send(socketId, 'call_offer', {
          ...reference, user_id: caller.userId, user_name: caller.name, type, description, camera_enabled: media.camera_enabled,
        });
      });
    },

    answer(participant: Participant, callId: string, description: Description<'answer'>, media: CallMediaState) {
      return withCall(participant, callId, async (call, peer, origin) => {
        if (peer !== call.caller || call.answered) {
          throw new CallSignalingError('invalid_call_state', 'Cette réponse ne correspond pas à un appel entrant.');
        }
        await db().query('UPDATE appels SET demarre_le = GREATEST(now(), lance_le) WHERE id = $1', [callId]);
        call.answered = true;
        Object.assign(origin, media);
        clearTimeout(call.ringing);
        if (!transport.connected(peer.socketId) || !transport.connected(participant.socketId)) {
          await finish(call, 'interrompu', true);
          throw notFound();
        }
        transport.send(peer.socketId, 'call_answer', { ...call.reference, description, camera_enabled: media.camera_enabled });
      });
    },

    camera(participant: Participant, callId: string, enabled: boolean) {
      return withCall(participant, callId, async (call, peer, origin) => {
        if (call.type !== 'video') throw new CallSignalingError('invalid_call_state', 'Cet appel ne comporte pas de vidéo.');
        origin.camera_enabled = enabled;
        if (transport.connected(peer.socketId)) {
          transport.send(peer.socketId, 'call_camera', { ...call.reference, camera_enabled: enabled });
        }
      }, false);
    },

    resume(participant: Participant, callId: string, token: string, enabled: boolean) {
      const call = calls.get(participant.userId);
      const origin = call?.caller.userId === participant.userId ? call.caller : call?.callee;
      if (!call || call.reference.call_id !== callId || origin?.resume_token !== token) throw notFound();
      return inOrder(call, async () => {
        if (!call.answered || calls.get(participant.userId) !== call || !transport.connected(participant.socketId) ||
            (origin.socketId !== participant.socketId && transport.connected(origin.socketId)) || !await allowed(call)) {
          throw notFound();
        }
        if (!transport.connected(participant.socketId)) throw notFound();
        clearTimeout(origin.reconnectTimer);
        origin.socketId = participant.socketId;
        if (call.type === 'video') {
          const peer = origin === call.caller ? call.callee : call.caller;
          origin.camera_enabled = enabled;
          if (transport.connected(peer.socketId)) {
            transport.send(peer.socketId, 'call_camera', { ...call.reference, camera_enabled: enabled });
          }
          return { camera_enabled: peer.camera_enabled };
        }
        return {};
      });
    },

    candidate(participant: Participant, callId: string, candidate: Candidate) {
      return withCall(participant, callId, async (call, peer) => {
        if (peer === call.caller && !call.answered) {
          throw new CallSignalingError('invalid_call_state', 'Réponds à l’appel avant d’envoyer des candidats ICE.');
        }
        if (transport.connected(peer.socketId)) transport.send(peer.socketId, 'ice_candidate', { ...call.reference, candidate });
      }, false);
    },

    hangup(participant: Participant, callId: string, reason: CallEndReason) {
      return withCall(participant, callId, (call, peer) => finish(call,
        reason === 'failed' ? 'interrompu' : call.answered ? 'abouti' : peer === call.callee ? 'annule' : 'refuse',
        true), false);
    },

    disconnect(participant: Participant, recoverable: boolean) {
      const call = calls.get(participant.userId);
      const origin = call?.caller.userId === participant.userId ? call.caller : call?.callee;
      if (!call || origin?.socketId !== participant.socketId) return;
      if (recoverable && call.answered && origin.resume_token) {
        origin.reconnectTimer = setTimeout(() => { void interrupt(call, 'interrompu').catch(logError); }, RECONNECT_GRACE);
      } else {
        void interrupt(call, 'interrompu').catch(logError);
      }
    },

    async close() {
      const active = new Set(calls.values());
      await Promise.all([...active].map((call) => interrupt(call, 'interrompu').catch(logError)));
    },
  };
}
