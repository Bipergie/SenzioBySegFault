// [CHAT-02] Envoi d'un message et destinataires de la diffusion temps réel.
// Appelé par les handlers Socket.IO (entrypoints/socket-handlers.ts).

import { randomUUID } from 'node:crypto';
import { attachMessageFiles } from '../files/index.js';
import { isUuid, withTransaction, type ConnectionSource, type Queryable } from '../../shared/index.js';
import { encryptMessageText } from '../../shared/message-encryption.js';
import { canPost, getConversationAccess, getVisibleMessage } from './access.js';
import { ConversationError, getMessageJson } from './conversations.js';

/** Longueur maximale d'un message, en caractères. */
export const MAX_MESSAGE_LENGTH = 4000;
export const MAX_MESSAGE_FILES = 10;

export interface SendMessageInput {
  conversation_id: string;
  /** Identifiant généré par le navigateur : un renvoi avec le même identifiant ne crée pas de doublon. */
  id_envoi_client: string;
  texte?: string;
  file_ids?: string[];
  repond_a_id?: string | null;
}

/**
 * Enregistre un message texte. `created` vaut false quand le même `id_envoi_client` a déjà été
 * enregistré (renvoi après une coupure) : le message existant est renvoyé.
 * `recipients` : utilisateurs qui peuvent voir ce message, à qui le diffuser.
 */
export async function sendMessage(
  pool: ConnectionSource,
  userId: string,
  input: SendMessageInput,
): Promise<{ created: boolean; message: Record<string, unknown>; recipients: string[] }> {
  const conversationId = input.conversation_id.toLowerCase();
  const sendId = input.id_envoi_client.toLowerCase();
  const replyTo = input.repond_a_id ? input.repond_a_id.toLowerCase() : null;

  const text = input.texte ?? '';
  const fileIds = input.file_ids ?? [];
  if (text.length > MAX_MESSAGE_LENGTH || (text.trim() === '' && fileIds.length === 0)) {
    throw new ConversationError(
      'invalid_message',
      `Le message doit contenir un texte (au plus ${MAX_MESSAGE_LENGTH} caractères) ou une pièce jointe.`,
    );
  }

  return withTransaction(async (tx) => {
    // Une adhésion ne peut pas changer entre l'autorisation et la diffusion calculée pour ce message.
    await tx.query("SELECT id FROM conversations WHERE id = $1 AND type = 'groupe' FOR SHARE", [conversationId]);
    const access = await getConversationAccess(tx, userId, conversationId);
    if (!access) throw new ConversationError('not_found', 'Conversation introuvable');
    if (!canPost(access)) {
      throw new ConversationError('conversation_archived', 'Conversation archivée : envoi impossible');
    }

    if (replyTo !== null) {
      // Même réponse si le message n'existe pas, est dans une autre conversation ou n'est pas visible.
      const original = await getVisibleMessage(tx, userId, replyTo);
      if (!original || original.conversationId !== conversationId) {
        throw new ConversationError('invalid_reply', 'Message de réponse invalide');
      }
    }

    // ON CONFLICT : renvoi du même message (même auteur, même id_envoi_client), y compris en parallèle.
    const newMessageId = randomUUID();
    const encryptedText = text.trim() === '' ? null : encryptMessageText(text, newMessageId);
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO messages (conversation_id, auteur_id, texte_chiffre, repond_a_id, id_envoi_client, envoye_le, id)
       VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, statement_timestamp(), $6::uuid)
       ON CONFLICT (auteur_id, id_envoi_client) DO NOTHING
       RETURNING id`,
      [conversationId, userId, encryptedText, replyTo, sendId, newMessageId],
    );

    let id = inserted.rows[0]?.id;
    const created = id !== undefined;
    if (!created) {
      const existing = await tx.query<{ id: string; conversation_id: string }>(
        `SELECT id, conversation_id FROM messages WHERE auteur_id = $1::uuid AND id_envoi_client = $2::uuid`,
        [userId, sendId],
      );
      const row = existing.rows[0];
      if (!row || row.conversation_id !== conversationId) {
        throw new ConversationError('send_id_conflict', 'Identifiant d’envoi déjà utilisé pour un autre message');
      }
      id = row.id;
    } else if (fileIds.length > 0 && !await attachMessageFiles(tx, userId, conversationId, id!, fileIds)) {
      throw new ConversationError('invalid_file', 'Une pièce jointe est indisponible pour ce message.');
    }

    // Message et destinataires lus avant le COMMIT : si une lecture échoue, rien n'est enregistré,
    // et après le COMMIT il ne reste qu'à diffuser (opération en mémoire, qui ne peut pas échouer).
    const message = await getMessageJson(tx, id!);
    if (!message) throw new Error(`Message ${id} introuvable juste après son enregistrement.`);
    const recipients = await getMessageRecipientIds(tx, id!);
    return { created, message, recipients };
  }, pool);
}

export async function setReaction(pool: ConnectionSource, userId: string, messageId: string, emoji: string, add: boolean) {
  if (!emoji.trim() || /[\x00-\x1f\x7f]/.test(emoji) || [...emoji].length > 32) {
    throw new ConversationError('invalid_reaction', 'Réaction invalide.');
  }

  return withTransaction(async (tx) => {
    await tx.query(
      `SELECT c.id FROM conversations c JOIN messages m ON m.conversation_id = c.id
        WHERE m.id = $1 FOR SHARE OF c`,
      [messageId],
    );
    // Les modifications concurrentes du même message publient des versions distinctes.
    await tx.query('SELECT id FROM messages WHERE id = $1 FOR UPDATE', [messageId]);
    const message = await getVisibleMessage(tx, userId, messageId);
    if (!message || message.retracted) throw new ConversationError('not_found', 'Message introuvable.');
    if (!canPost(await getConversationAccess(tx, userId, message.conversationId))) {
      throw new ConversationError('conversation_archived', 'Conversation archivée : réaction impossible.');
    }

    const change = await tx.query(add
      ? `INSERT INTO reactions (message_id, utilisateur_id, emoji) VALUES ($1, $2, $3)
         ON CONFLICT (message_id, utilisateur_id, emoji) DO NOTHING`
      : 'DELETE FROM reactions WHERE message_id = $1 AND utilisateur_id = $2 AND emoji = $3',
    [messageId, userId, emoji]);
    if (change.rowCount) {
      await tx.query('UPDATE messages SET reactions_version = reactions_version + 1 WHERE id = $1', [messageId]);
    }
    const snapshot = (await getMessageJson(tx, messageId))!;
    return {
      update: {
        id: messageId,
        conversation_id: message.conversationId,
        reactions_version: snapshot.reactions_version,
        reactions: snapshot.reactions,
      },
      recipients: change.rowCount ? await getMessageRecipientIds(tx, messageId) : [],
    };
  }, pool);
}

/**
 * Destinataires de la diffusion d'un message : les utilisateurs qui ont le droit de le lire.
 * Même règle que l'historique REST (`visibleMessageCondition`) : dans un groupe, seulement les
 * membres actifs entrés avant l'envoi du message. Sans ce filtre, la rediffusion d'un ancien
 * message (renvoi du même id_envoi_client) l'enverrait à un membre arrivé depuis.
 */
export async function getMessageRecipientIds(db: Queryable, messageId: string): Promise<string[]> {
  if (!isUuid(messageId)) return [];
  const { rows } = await db.query<{ id: string }>(
    `SELECT u.id
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       JOIN utilisateurs u
         ON u.etat_compte = 'actif'
        AND (
              (c.type = 'privee' AND u.id IN (c.participant_1_id, c.participant_2_id))
           OR (c.type = 'groupe' AND EXISTS (
                 SELECT 1 FROM adhesions a
                  WHERE a.conversation_id = c.id AND a.utilisateur_id = u.id AND a.sortie_le IS NULL
                    AND m.envoye_le >= a.entree_le))
            )
      WHERE m.id = $1::uuid`,
    [messageId],
  );
  return rows.map((row) => row.id);
}

/**
 * Utilisateurs actifs qui voient les nouveaux messages de la conversation : les deux participants
 * d'une conversation privée, ou les membres actifs d'un groupe.
 */
export async function getConversationMemberIds(db: Queryable, conversationId: string): Promise<string[]> {
  if (!isUuid(conversationId)) return [];
  const { rows } = await db.query<{ id: string }>(
    `SELECT u.id
       FROM conversations c
       JOIN utilisateurs u
         ON u.etat_compte = 'actif'
        AND (
              (c.type = 'privee' AND u.id IN (c.participant_1_id, c.participant_2_id))
           OR (c.type = 'groupe' AND EXISTS (
                 SELECT 1 FROM adhesions a
                  WHERE a.conversation_id = c.id AND a.utilisateur_id = u.id AND a.sortie_le IS NULL))
            )
      WHERE c.id = $1::uuid`,
    [conversationId],
  );
  return rows.map((row) => row.id);
}

/**
 * Contacts d'un utilisateur, pour la présence : les personnes avec qui il partage au moins une
 * conversation (paire privée, ou groupe où les deux sont membres actifs). Lui-même exclu.
 */
export async function getContactIds(db: Queryable, userId: string): Promise<string[]> {
  if (!isUuid(userId)) return [];
  const { rows } = await db.query<{ id: string }>(
    `SELECT u.id FROM utilisateurs u
      JOIN (
        SELECT CASE WHEN c.participant_1_id = $1::uuid THEN c.participant_2_id ELSE c.participant_1_id END AS id
          FROM conversations c
         WHERE c.type = 'privee' AND $1::uuid IN (c.participant_1_id, c.participant_2_id)
        UNION
        SELECT autre.utilisateur_id
          FROM adhesions moi
          JOIN adhesions autre
            ON autre.conversation_id = moi.conversation_id
           AND autre.sortie_le IS NULL
           AND autre.utilisateur_id <> $1::uuid
         WHERE moi.utilisateur_id = $1::uuid AND moi.sortie_le IS NULL
      ) contacts ON contacts.id = u.id
      WHERE u.etat_compte = 'actif'`,
    [userId],
  );
  return rows.map((row) => row.id);
}
