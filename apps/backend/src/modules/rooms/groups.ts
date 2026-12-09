import { withTransaction, type ConnectionSource, type Queryable } from '../../shared/index.js';
import { canManageGroup, getConversationAccess, isGroupOwner, type ConversationAccess, type GroupRole } from './access.js';
import { assertActiveUsers, ConversationError, getConversation } from './conversations.js';
import { getConversationMemberIds } from './messages.js';

interface Membership {
  id: string;
  user_id: string;
  role: GroupRole;
  entree_le: Date;
  sortie_le: Date | null;
}

type MemberRole = Exclude<GroupRole, 'proprietaire'>;
const membership = 'id, utilisateur_id AS user_id, role, entree_le, sortie_le';

function groupNotFound(): never {
  throw new ConversationError('not_found', 'Groupe introuvable.');
}

/** Toutes les mutations d'un groupe partagent le même verrou. Les droits sont lus ensuite. */
function modifyGroup<T>(
  db: ConnectionSource, userId: string, groupId: string,
  work: (tx: Queryable, access: ConversationAccess) => Promise<T>,
): Promise<T> {
  return withTransaction(async (tx) => {
    await tx.query("SELECT id FROM conversations WHERE id = $1 AND type = 'groupe' FOR UPDATE", [groupId]);
    const access = await getConversationAccess(tx, userId, groupId);
    if (!access?.role) groupNotFound();
    if (access.archived) throw new ConversationError('conversation_archived', 'Ce groupe est archivé.');
    return work(tx, access);
  }, db);
}

function requireManager(access: ConversationAccess) {
  if (!canManageGroup(access)) throw new ConversationError('group_forbidden', 'Cette action exige de gérer le groupe.');
}

function requireOwner(access: ConversationAccess) {
  if (!isGroupOwner(access)) throw new ConversationError('group_forbidden', 'Cette action est réservée au propriétaire.');
}

export async function listGroupMembers(
  db: ConnectionSource, userId: string, groupId: string,
  query: { include_former: boolean; limit: number; after?: string },
) {
  return withTransaction(async (tx) => {
    await tx.query("SELECT id FROM conversations WHERE id = $1 AND type = 'groupe' FOR SHARE", [groupId]);
    const access = await getConversationAccess(tx, userId, groupId);
    if (!access?.role) groupNotFound();

    const { rows } = await tx.query<Membership & { prenom: string; nom: string; nom_affiche: string | null }>(
      `SELECT a.id, a.utilisateur_id AS user_id, a.role, a.entree_le, a.sortie_le, u.prenom, u.nom, u.nom_affiche
         FROM adhesions a JOIN utilisateurs u ON u.id = a.utilisateur_id
        WHERE a.conversation_id = $1 AND ($2 OR a.sortie_le IS NULL)
          AND ($3::uuid IS NULL OR a.id > $3)
        ORDER BY a.id
        LIMIT $4`,
      [groupId, query.include_former, query.after ?? null, query.limit + 1],
    );
    const page = rows.slice(0, query.limit);
    return {
      items: page.map(({ id: _id, ...item }) => item),
      next_cursor: rows.length > query.limit ? page.at(-1)!.id : null,
    };
  }, db);
}

export function renameGroup(db: ConnectionSource, userId: string, groupId: string, title: string) {
  return modifyGroup(db, userId, groupId, async (tx, access) => {
    requireManager(access);
    await tx.query('UPDATE conversations SET titre = $2 WHERE id = $1', [groupId, title]);
    const conversation = (await getConversation(tx, userId, groupId)) ?? groupNotFound();
    return { conversation, members: await getConversationMemberIds(tx, groupId) };
  });
}

export function addGroupMembers(db: ConnectionSource, userId: string, groupId: string, ids: string[]) {
  return modifyGroup(db, userId, groupId, async (tx, access) => {
    requireManager(access);
    const members = [...new Set(ids.map((id) => id.toLowerCase()))];
    await assertActiveUsers(tx, members);
    const { rows } = await tx.query<Membership>(
      `INSERT INTO adhesions (conversation_id, utilisateur_id, entree_le)
       SELECT $1, id, statement_timestamp() FROM unnest($2::uuid[]) AS u(id)
       ON CONFLICT (conversation_id, utilisateur_id) WHERE sortie_le IS NULL DO NOTHING
       RETURNING ${membership}`,
      [groupId, members],
    );
    if (rows.length !== members.length) {
      throw new ConversationError('membership_conflict', 'Au moins un utilisateur est déjà membre du groupe.');
    }
    return {
      added: rows.map(({ id: _id, ...item }) => item),
      members: await getConversationMemberIds(tx, groupId),
    };
  });
}

async function currentMembership(db: Queryable, groupId: string, targetId: string): Promise<Membership> {
  const { rows } = await db.query<Membership>(
    `SELECT ${membership} FROM adhesions WHERE conversation_id = $1 AND utilisateur_id = $2 AND sortie_le IS NULL`,
    [groupId, targetId],
  );
  if (!rows[0]) throw new ConversationError('not_found', 'Membre introuvable.');
  return rows[0];
}

export function changeGroupRole(db: ConnectionSource, userId: string, groupId: string, targetId: string, role: MemberRole) {
  return modifyGroup(db, userId, groupId, async (tx, access) => {
    requireOwner(access);
    const member = await currentMembership(tx, groupId, targetId);
    if (member.role === 'proprietaire') {
      throw new ConversationError('membership_conflict', 'Utilisez le transfert de propriété pour changer ce rôle.');
    }
    await tx.query('UPDATE adhesions SET role = $2 WHERE id = $1', [member.id, role]);
    const { id: _id, ...updated } = member;
    return { membership: { ...updated, role }, members: await getConversationMemberIds(tx, groupId) };
  });
}

export function removeGroupMember(db: ConnectionSource, userId: string, groupId: string, targetId: string) {
  return modifyGroup(db, userId, groupId, async (tx, access) => {
    if (userId.toLowerCase() !== targetId.toLowerCase()) requireManager(access);
    const member = await currentMembership(tx, groupId, targetId);
    if (member.role === 'proprietaire') {
      throw new ConversationError('membership_conflict', 'Le propriétaire doit transférer le groupe avant de partir.');
    }
    await tx.query('UPDATE adhesions SET sortie_le = statement_timestamp() WHERE id = $1', [member.id]);
    return [member.user_id, ...await getConversationMemberIds(tx, groupId)];
  });
}

export function transferGroup(db: ConnectionSource, userId: string, groupId: string, targetId: string) {
  return modifyGroup(db, userId, groupId, async (tx, access) => {
    requireOwner(access);
    const member = await currentMembership(tx, groupId, targetId);
    if (member.role === 'proprietaire') {
      throw new ConversationError('membership_conflict', 'Choisissez un autre membre pour le transfert.');
    }
    await assertActiveUsers(tx, [targetId]);
    // L'index unique partiel impose de libérer l'ancien rôle avant de poser le nouveau.
    await tx.query("UPDATE adhesions SET role = 'membre' WHERE conversation_id = $1 AND utilisateur_id = $2 AND sortie_le IS NULL",
      [groupId, userId]);
    await tx.query("UPDATE adhesions SET role = 'proprietaire' WHERE id = $1", [member.id]);
    return { user_id: member.user_id, members: await getConversationMemberIds(tx, groupId) };
  });
}
