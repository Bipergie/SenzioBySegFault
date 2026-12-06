import { withTransaction, type ConnectionSource, type Queryable } from '../../shared/index.js';
import { getConversationAccess, getVisibleMessage, visibleMessageCondition } from './access.js';
import { ConversationError } from './conversations.js';

interface Follow {
  dernier_message_lu_id: string | null;
  notifications_actives: boolean;
}

export type FollowUpdate = Partial<{ dernier_message_lu_id: string; notifications_actives: boolean }>;

export async function getFollow(db: Queryable, userId: string, conversationId: string): Promise<Follow> {
  if (!await getConversationAccess(db, userId, conversationId)) {
    throw new ConversationError('not_found', 'Conversation introuvable.');
  }
  const { rows } = await db.query<Follow>(
    `SELECT m.id AS dernier_message_lu_id, s.notifications_actives
       FROM suivis_conversation s
       LEFT JOIN messages m ON m.id = s.dernier_message_lu_id AND ${visibleMessageCondition('$1', 'm')}
      WHERE s.utilisateur_id = $1 AND s.conversation_id = $2`,
    [userId, conversationId],
  );
  return rows[0] ?? { dernier_message_lu_id: null, notifications_actives: true };
}

export function updateFollow(db: ConnectionSource, userId: string, conversationId: string, update: FollowUpdate) {
  return withTransaction(async (tx) => {
    await tx.query("SELECT id FROM conversations WHERE id = $1 AND type = 'groupe' FOR SHARE", [conversationId]);
    if (!await getConversationAccess(tx, userId, conversationId)) {
      throw new ConversationError('not_found', 'Conversation introuvable.');
    }

    if (update.dernier_message_lu_id) {
      const message = await getVisibleMessage(tx, userId, update.dernier_message_lu_id);
      if (message?.conversationId !== conversationId.toLowerCase()) {
        throw new ConversationError('invalid_read_marker', 'Le repère doit être un message visible de cette conversation.');
      }
    }

    await tx.query(
      `INSERT INTO suivis_conversation AS s (conversation_id, utilisateur_id, dernier_message_lu_id, notifications_actives)
       VALUES ($2, $1, $3, COALESCE($4::boolean, true))
       ON CONFLICT (conversation_id, utilisateur_id) DO UPDATE SET
         notifications_actives = COALESCE($4, s.notifications_actives),
         dernier_message_lu_id = CASE
           WHEN $3::uuid IS NOT NULL AND (
             s.dernier_message_lu_id IS NULL OR EXISTS (
               SELECT 1 FROM messages nouveau, messages precedent
                WHERE nouveau.id = $3 AND precedent.id = s.dernier_message_lu_id
                  AND (nouveau.envoye_le, nouveau.id) > (precedent.envoye_le, precedent.id)
             )
           ) THEN $3 ELSE s.dernier_message_lu_id END`,
      [userId, conversationId, update.dernier_message_lu_id ?? null, update.notifications_actives ?? null],
    );
    return getFollow(tx, userId, conversationId);
  }, db);
}
