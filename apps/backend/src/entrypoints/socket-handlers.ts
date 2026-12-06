// [CHAT-02] Événements Socket.IO temps réel. Contrat : docs/API/senzio-socketio.md.
//
// Client → serveur (dernier argument : callback d'accusé de réception, facultatif)
//   join_room    { conversation_id }                                     → { ok: true }
//   leave_room   { conversation_id }                                     → { ok: true }
//   send_message { conversation_id, id_envoi_client, texte?, file_ids?, repond_a_id? } → { ok: true, message }
//   typing       { conversation_id, typing }                             → { ok: true }
//   En cas d'erreur : { ok: false, error: { code, message } }.
//
// Serveur → client
//   new_message  Message (même format que l'API REST), à tous les membres connectés de la conversation
//   typing       { conversation_id, user_id, typing }, aux autres sockets du salon
//   user_status  { user_id, online }, aux contacts (personnes qui partagent une conversation)
//
// Le socket est déjà authentifié (socket-auth.ts) : socket.data.auth.user.id est l'utilisateur.

import type { Server, Socket } from 'socket.io';
import { CallSignalingError, createCallSignaling, type Candidate } from '../modules/calls/index.js';
import { PresenceTracker } from '../modules/realtime/index.js';
import {
  ConversationError,
  getContactIds,
  getConversationAccess,
  getConversationMemberIds,
  MAX_MESSAGE_FILES,
  sendMessage,
} from '../modules/rooms/index.js';
import { getPool, isUuid, type ConnectionSource } from '../shared/index.js';

export interface SocketHandlersOptions {
  /** Pool PostgreSQL. Par défaut le pool partagé (DATABASE_URL). */
  db?: ConnectionSource;
  /** Événements autorisés par socket et par fenêtre de 10 secondes (défaut : 100). */
  maxEventsPer10s?: number;
  /** Journal des erreurs inattendues (par défaut console.error). */
  logError?: (err: unknown) => void;
}

type Ack = (response: { ok: true; [key: string]: unknown } | { ok: false; error: { code: string; message: string } }) => void;

/** Salon personnel d'un utilisateur : toutes ses connexions (onglets, appareils). */
export const userRoom = (userId: string) => `user:${userId}`;
/** Salon d'une conversation ouverte à l'écran (indicateur « en train d'écrire »). */
export const conversationRoom = (conversationId: string) => `conversation:${conversationId}`;

/** Données d'entrée invalides : refusées avec le code `invalid_payload`. */
class PayloadError extends Error {}

function payloadObject(payload: unknown): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new PayloadError('Données attendues : un objet JSON.');
  }
  return payload as Record<string, unknown>;
}

function uuidField(payload: Record<string, unknown>, name: string): string {
  const value = payload[name];
  if (!isUuid(value)) throw new PayloadError(`${name} doit être un UUID.`);
  return value.toLowerCase();
}

function descriptionField<T extends 'offer' | 'answer'>(value: unknown, type: T) {
  const description = payloadObject(value);
  if (description.type !== type || typeof description.sdp !== 'string' ||
      description.sdp.length > 65_536 || !description.sdp.startsWith('v=0')) {
    throw new PayloadError('Description SDP invalide.');
  }
  return { type, sdp: description.sdp };
}

function candidateField(value: unknown): Candidate {
  const { candidate, sdpMid = null, sdpMLineIndex = null, usernameFragment = null } = payloadObject(value);
  if (typeof candidate !== 'string' || !candidate.startsWith('candidate:') || candidate.length > 2048 ||
      (sdpMid !== null && (typeof sdpMid !== 'string' || sdpMid.length > 256)) ||
      (sdpMLineIndex !== null && (typeof sdpMLineIndex !== 'number' || !Number.isInteger(sdpMLineIndex) ||
        sdpMLineIndex < 0 || sdpMLineIndex > 65535)) ||
      (usernameFragment !== null && (typeof usernameFragment !== 'string' || usernameFragment.length > 256)) ||
      (sdpMid === null && sdpMLineIndex === null)) {
    throw new PayloadError('Candidat ICE invalide.');
  }
  return { candidate, sdpMid, sdpMLineIndex, usernameFragment };
}

export function registerSocketHandlers(io: Server, options: SocketHandlersOptions = {}) {
  const db = () => options.db ?? getPool();
  const maxEvents = options.maxEventsPer10s ?? 100;
  const logError = options.logError ?? ((err: unknown) => console.error(err));
  const presence = new PresenceTracker();
  const calls = createCallSignaling(db, {
    find(userId) {
      return [...(io.sockets.adapter.rooms.get(userRoom(userId)) ?? [])]
        .findLast((socketId) => io.sockets.sockets.get(socketId)?.connected);
    },
    connected: (socketId) => io.sockets.sockets.get(socketId)?.connected === true,
    send: (socketId, event, signal) => io.sockets.sockets.get(socketId)?.emit(event, signal),
  }, logError);

  /** Prévient les contacts de `userId` qu'il passe en ligne ou hors ligne. */
  async function announce(userId: string, online: boolean): Promise<void> {
    const contacts = await getContactIds(db(), userId);
    // L'état a pu changer pendant la requête (reconnexion juste après une déconnexion) :
    // on n'annonce que l'état actuel, sinon un « hors ligne » périmé suivrait le « en ligne ».
    if (presence.isOnline(userId) !== online) return;
    if (contacts.length > 0) {
      io.to(contacts.map(userRoom)).emit('user_status', { user_id: userId, online });
    }
  }

  /**
   * Relaie un indicateur de saisie aux autres connexions du salon, en relisant les droits :
   * les connexions d'un utilisateur qui n'est plus membre quittent le salon et ne reçoivent rien.
   * Renvoie false si l'émetteur lui-même n'est plus membre (rien n'est alors relayé).
   */
  async function relayTyping(conversationId: string, userId: string, fromSocketId: string, typing: boolean) {
    const room = conversationRoom(conversationId);
    const members = new Set(await getConversationMemberIds(db(), conversationId));
    const sockets = await io.in(room).fetchSockets();
    for (const other of sockets) {
      if (!members.has(other.data.auth.user.id.toLowerCase())) other.leave(room);
    }
    if (!members.has(userId)) return false;

    const event = { conversation_id: conversationId, user_id: userId, typing };
    for (const other of sockets) {
      if (other.id !== fromSocketId && members.has(other.data.auth.user.id.toLowerCase())) {
        other.emit('typing', event);
      }
    }
    return true;
  }

  io.on('connection', (socket: Socket) => {
    const { id, prenom, nom } = socket.data.auth.user;
    const userId = id.toLowerCase();
    const participant = { userId, socketId: socket.id, name: [prenom, nom].filter(Boolean).join(' ') };

    // Limite de débit par connexion : fenêtre fixe de 10 secondes.
    let windowStart = Date.now();
    let eventsInWindow = 0;
    function allowEvent(): boolean {
      const now = Date.now();
      if (now - windowStart >= 10_000) {
        windowStart = now;
        eventsInWindow = 0;
      }
      eventsInWindow += 1;
      return eventsInWindow <= maxEvents;
    }

    /**
     * Enregistre un événement client : limite de débit, validation, puis accusé de réception
     * `{ ok: true, ... }` ou `{ ok: false, error }`. Les erreurs internes ne sont pas détaillées.
     */
    function on(event: string, handle: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>) {
      socket.on(event, async (payload: unknown, ack?: unknown) => {
        const reply: Ack = typeof ack === 'function' ? (ack as Ack) : () => {};
        if (!allowEvent()) {
          reply({ ok: false, error: { code: 'rate_limited', message: 'Trop de requêtes, réessayez plus tard.' } });
          return;
        }
        try {
          reply({ ok: true, ...(await handle(payloadObject(payload))) });
        } catch (err) {
          if (err instanceof PayloadError) {
            reply({ ok: false, error: { code: 'invalid_payload', message: err.message } });
          } else if (err instanceof ConversationError || err instanceof CallSignalingError) {
            reply({ ok: false, error: { code: err.code, message: err.message } });
          } else {
            logError(err);
            reply({ ok: false, error: { code: 'internal_error', message: 'Erreur interne.' } });
          }
        }
      });
    }

    // join_room, leave_room et typing sont traités dans l'ordre d'arrivée pour chaque connexion,
    // car ils attendent PostgreSQL : sinon un leave_room pourrait passer avant le join_room envoyé
    // juste avant (socket laissé dans le salon quitté), ou un typing:false avant le true qui le
    // précède (indicateur qui réapparaît après la fin de la saisie).
    let roomOperations: Promise<unknown> = Promise.resolve();
    function inOrder<T>(operation: () => Promise<T>): Promise<T> {
      const run = roomOperations.then(operation, operation);
      roomOperations = run.catch(() => undefined);
      return run;
    }

    // Les handlers sont enregistrés tout de suite : un événement envoyé juste après la connexion
    // n'est pas perdu pendant le calcul de la présence.
    on('join_room', async (payload) => {
      const conversationId = uuidField(payload, 'conversation_id');
      return inOrder(async () => {
        if (!(await getConversationAccess(db(), userId, conversationId))) {
          throw new ConversationError('not_found', 'Conversation introuvable');
        }
        await socket.join(conversationRoom(conversationId));
        return {};
      });
    });

    on('leave_room', async (payload) => {
      const conversationId = uuidField(payload, 'conversation_id');
      return inOrder(async () => {
        await socket.leave(conversationRoom(conversationId));
        return {};
      });
    });

    on('send_message', async (payload) => {
      const conversationId = uuidField(payload, 'conversation_id');
      const sendId = uuidField(payload, 'id_envoi_client');
      const { texte, file_ids: fileIds = [] } = payload;
      if ((texte !== undefined && typeof texte !== 'string') || (texte === undefined && !('file_ids' in payload))) {
        throw new PayloadError('texte doit être une chaîne.');
      }
      if (!Array.isArray(fileIds) || fileIds.length > MAX_MESSAGE_FILES || !fileIds.every(isUuid)) {
        throw new PayloadError(`file_ids doit contenir au plus ${MAX_MESSAGE_FILES} UUID.`);
      }
      const normalizedFileIds = fileIds.map((id) => id.toLowerCase());
      if (new Set(normalizedFileIds).size !== normalizedFileIds.length) {
        throw new PayloadError('file_ids contient un doublon.');
      }
      const reply = payload.repond_a_id;
      if (reply !== undefined && reply !== null && !isUuid(reply)) {
        throw new PayloadError('repond_a_id doit être un UUID ou null.');
      }

      const { message, recipients } = await sendMessage(db(), userId, {
        conversation_id: conversationId,
        id_envoi_client: sendId,
        texte,
        file_ids: normalizedFileIds,
        repond_a_id: reply ?? null,
      });

      // Chaque membre le reçoit sur toutes ses connexions, même sans avoir ouvert la conversation
      // (liste des conversations, non-lus). L'expéditeur aussi : le client dédoublonne par id.
      // Un renvoi (même id_envoi_client) rediffuse le message : si la première diffusion n'a pas eu
      // lieu (serveur arrêté juste après l'enregistrement), le renvoi la rattrape.
      if (recipients.length > 0) io.to(recipients.map(userRoom)).emit('new_message', message);
      return { message };
    });

    on('typing', async (payload) => {
      const conversationId = uuidField(payload, 'conversation_id');
      if (typeof payload.typing !== 'boolean') throw new PayloadError('typing doit être un booléen.');
      const typing = payload.typing;
      return inOrder(async () => {
        // Seulement dans un salon rejoint avec join_room.
        if (!socket.rooms.has(conversationRoom(conversationId))) {
          throw new ConversationError('not_found', 'Conversation non rejointe');
        }
        // Droits relus à chaque fois : un membre retiré du groupe depuis son join_room n'émet plus.
        if (!(await relayTyping(conversationId, userId, socket.id, typing))) {
          throw new ConversationError('not_found', 'Conversation introuvable');
        }
        return {};
      });
    });

    on('call_offer', async (payload) => {
      const callId = uuidField(payload, 'call_id');
      const conversationId = uuidField(payload, 'conversation_id');
      const { type } = payload;
      if (type !== 'audio' && type !== 'video') throw new PayloadError('type doit valoir audio ou video.');
      await calls.offer(participant, { call_id: callId, conversation_id: conversationId },
        type, descriptionField(payload.description, 'offer'));
      return {};
    });

    on('call_answer', async (payload) => {
      await calls.answer(participant, uuidField(payload, 'call_id'), descriptionField(payload.description, 'answer'));
      return {};
    });

    on('ice_candidate', async (payload) => {
      await calls.candidate(participant, uuidField(payload, 'call_id'), candidateField(payload.candidate));
      return {};
    });

    on('hangup', async (payload) => {
      const { reason = 'hangup' } = payload;
      if (reason !== 'hangup' && reason !== 'failed') throw new PayloadError('Motif de fin invalide.');
      await calls.hangup(participant, uuidField(payload, 'call_id'), reason);
      return {};
    });

    // Fermeture d'un onglet en pleine saisie : les autres ne restent pas sur « en train d'écrire ».
    // Mêmes contrôles que typing, et après les typing encore en attente de cette connexion.
    socket.on('disconnecting', () => {
      const conversations = [...socket.rooms]
        .filter((room) => room.startsWith('conversation:'))
        .map((room) => room.slice('conversation:'.length));
      for (const conversationId of conversations) {
        inOrder(() => relayTyping(conversationId, userId, socket.id, false)).catch(logError);
      }
    });

    socket.on('disconnect', () => {
      calls.disconnect(participant);
      if (presence.disconnect(userId)) announce(userId, false).catch(logError);
    });

    // Présence : salon personnel, annonce aux contacts si c'est la première connexion,
    // puis état actuel des contacts déjà en ligne pour ce nouveau socket.
    void socket.join(userRoom(userId));
    const firstConnection = presence.connect(userId);
    getContactIds(db(), userId)
      .then((contacts) => {
        // L'annonce dépend de l'état de l'utilisateur, pas de cet onglet : s'il a été fermé pendant
        // la requête mais qu'un autre reste ouvert, l'utilisateur est toujours en ligne.
        if (firstConnection && presence.isOnline(userId) && contacts.length > 0) {
          io.to(contacts.map(userRoom)).emit('user_status', { user_id: userId, online: true });
        }
        // L'état des contacts, lui, ne concerne que ce socket.
        if (!socket.connected) return;
        for (const contact of contacts) {
          if (presence.isOnline(contact)) socket.emit('user_status', { user_id: contact, online: true });
        }
      })
      .catch(logError);
  });

  return calls.close;
}
