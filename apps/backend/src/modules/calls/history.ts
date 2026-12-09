import { getConversationAccess } from '../rooms/index.js';
import type { Queryable } from '../../shared/index.js';

export async function listRecentCalls(db: Queryable, userId: string, conversationId: string) {
  const access = await getConversationAccess(db, userId, conversationId);
  if (access?.type !== 'privee') return undefined;

  const { rows } = await db.query(
    `SELECT id, initiateur_id, type_media, lance_le, demarre_le, termine_le, issue
       FROM appels
      WHERE conversation_id = $1 AND termine_le IS NOT NULL
      ORDER BY lance_le DESC, id DESC
      LIMIT 20`,
    [conversationId],
  );
  return rows;
}
