// [CHAT-01] Conversations et historique des messages : la logique derrière les routes REST
// GET /conversations, POST /conversations et GET /conversations/{id}/messages
// (contrat : apps/backend/openapi/openapi.yaml).
//
// Les droits viennent d'AUTH-03 (access.ts) : on ne renvoie que ce que l'utilisateur peut voir,
// et la fenêtre de visibilité d'un groupe est filtrée en SQL par visibleMessageCondition().
// Les réponses JSON sont construites par PostgreSQL : les dates gardent leurs microsecondes,
// ce qui garde l'ordre (envoye_le, id) exact côté client.

import { isUuid, withTransaction, type ConnectionSource, type Queryable } from '../../shared/index.js';
import { getConversationAccess, getVisibleMessage, visibleMessageCondition, type ConversationType } from './access.js';

/** Erreur métier, traduite en réponse HTTP par la route (voir entrypoints/conversations-routes.ts). */
export class ConversationError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'invalid_cursor'
      | 'cursor_conflict'
      | 'invalid_participant'
      | 'participant_not_found'
      | 'conversation_archived'
      | 'invalid_file'
      | 'invalid_message'
      | 'invalid_reply'
      | 'send_id_conflict'
      | 'group_forbidden'
      | 'membership_conflict'
      | 'invalid_read_marker'
      | 'invalid_reaction',
    message: string,
  ) {
    super(message);
    this.name = 'ConversationError';
  }
}

/** Date au format ISO 8601 en UTC, à la microseconde (ex. 2026-12-03T10:15:00.123456Z). */
function iso(expr: string): string {
  return `to_char((${expr}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/** Objet JSON `Message` du contrat, pour la ligne `alias` de la table messages. */
function messageJson(alias: string): string {
  const m = alias;
  return `json_build_object(
    'id', ${m}.id,
    'conversation_id', ${m}.conversation_id,
    'auteur_id', ${m}.auteur_id,
    'id_envoi_client', ${m}.id_envoi_client,
    'texte', CASE WHEN ${m}.retire_le IS NULL THEN ${m}.texte END,
    'repond_a_id', ${m}.repond_a_id,
    'mentions', CASE WHEN ${m}.retire_le IS NULL THEN COALESCE(
        (SELECT json_agg(mn.utilisateur_id ORDER BY mn.utilisateur_id)
           FROM mentions mn WHERE mn.message_id = ${m}.id), '[]'::json) ELSE '[]'::json END,
    'reactions_version', ${m}.reactions_version,
    'reactions', COALESCE(
        (SELECT json_agg(json_build_object('emoji', r.emoji, 'count', r.nb, 'user_ids', r.user_ids)
                         ORDER BY r.premiere, r.emoji)
           FROM (SELECT emoji, count(*)::int AS nb, min(ajoutee_le) AS premiere,
                        json_agg(utilisateur_id ORDER BY ajoutee_le, utilisateur_id) AS user_ids
                   FROM reactions WHERE message_id = ${m}.id GROUP BY emoji) r), '[]'::json),
    'pieces_jointes', CASE WHEN ${m}.retire_le IS NULL THEN COALESCE(
        (SELECT json_agg(json_build_object(
                  'id', f.id, 'usage', f.usage, 'etat', f.etat, 'nom_original', f.nom_original,
                  'type_mime', f.type_mime, 'taille_octets', f.taille_octets) ORDER BY f.cree_le, f.id)
           FROM fichiers f WHERE f.message_id = ${m}.id AND f.etat = 'valide'), '[]'::json) ELSE '[]'::json END,
    'envoye_le', ${iso(`${m}.envoye_le`)},
    'modifie_le', ${iso(`${m}.modifie_le`)},
    'retire_le', ${iso(`${m}.retire_le`)}
  )`;
}

/**
 * Conversations accessibles à l'utilisateur `$1` qui respectent `filter`, avec leur dernière activité
 * visible, sous forme d'objets JSON `Conversation`. `tail` termine la requête (curseur, ordre, limite).
 */
function conversationsQuery(filter: string, tail: string): string {
  return `
    WITH mes_conversations AS (
      SELECT c.*
        FROM conversations c
        JOIN utilisateurs u ON u.id = $1::uuid AND u.etat_compte = 'actif'
       WHERE (
               (c.type = 'privee' AND $1::uuid IN (c.participant_1_id, c.participant_2_id))
            OR (c.type = 'groupe' AND EXISTS (
                  SELECT 1 FROM adhesions a
                   WHERE a.conversation_id = c.id AND a.utilisateur_id = $1::uuid AND a.sortie_le IS NULL))
             )
         AND ${filter}
    ), avec_activite AS (
      SELECT mc.*, dm.id AS dernier_message_id, COALESCE(dm.envoye_le, mc.creee_le) AS derniere_activite
        FROM mes_conversations mc
        LEFT JOIN LATERAL (
          SELECT m.id, m.envoye_le
            FROM messages m
           WHERE m.conversation_id = mc.id AND ${visibleMessageCondition('$1', 'm')}
           ORDER BY m.envoye_le DESC, m.id DESC
           LIMIT 1
        ) dm ON true
    )
    SELECT ca.id,
           ${iso('ca.derniere_activite')} AS cle_activite,
           json_build_object(
             'id', ca.id,
             'type', ca.type,
             'titre', ca.titre,
             'creee_par_id', ca.creee_par_id,
             'participant_ids', CASE WHEN ca.type = 'privee'
                                     THEN json_build_array(ca.participant_1_id, ca.participant_2_id) END,
             'creee_le', ${iso('ca.creee_le')},
             'archivee_le', ${iso('ca.archivee_le')},
             'derniere_activite', ${iso('ca.derniere_activite')},
             'dernier_message', (SELECT ${messageJson('dm')} FROM messages dm WHERE dm.id = ca.dernier_message_id),
             'peer_read', CASE WHEN ca.type = 'privee' THEN (
               SELECT json_build_object('id', lu.id, 'envoye_le', ${iso('lu.envoye_le')})
                 FROM suivis_conversation s
                 JOIN messages lu ON lu.id = s.dernier_message_lu_id AND lu.conversation_id = ca.id
                WHERE s.conversation_id = ca.id AND s.utilisateur_id =
                  CASE WHEN ca.participant_1_id = $1::uuid THEN ca.participant_2_id ELSE ca.participant_1_id END
             ) END,
             'non_lus', (
               SELECT count(*)::int
                 FROM messages m
                 LEFT JOIN suivis_conversation s ON s.conversation_id = ca.id AND s.utilisateur_id = $1::uuid
                 LEFT JOIN messages lu ON lu.id = s.dernier_message_lu_id
                WHERE m.conversation_id = ca.id
                  AND m.auteur_id <> $1::uuid
                  AND ${visibleMessageCondition('$1', 'm')}
                  AND (lu.id IS NULL OR (m.envoye_le, m.id) > (lu.envoye_le, lu.id)))
           ) AS conversation
      FROM avec_activite ca
    ${tail}`;
}

/** Objet `Conversation` du contrat (participant_ids n'existe que pour une conversation privée). */
export type ConversationJson = Record<string, unknown>;

function cleanConversation(json: ConversationJson): ConversationJson {
  if (json.participant_ids === null) {
    delete json.participant_ids;
    delete json.peer_read;
  }
  return json;
}

// ---------------------------------------------------------------------------------------------
// GET /conversations
// ---------------------------------------------------------------------------------------------

export interface ListConversationsParams {
  type?: ConversationType;
  archived: boolean;
  limit: number;
  cursor?: string;
}

interface CursorContent {
  /** derniere_activite de la dernière conversation de la page, à la microseconde. */
  a: string;
  /** id de cette conversation. */
  i: string;
  /** Filtres de la requête qui a produit le curseur. */
  f: string;
}

const CURSOR_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function filtersKey(params: ListConversationsParams): string {
  return `${params.type ?? '*'}:${params.archived}`;
}

function encodeCursor(content: CursorContent): string {
  return Buffer.from(JSON.stringify(content)).toString('base64url');
}

/** Curseur lu, ou erreur `invalid_cursor` s'il est illisible ou émis pour d'autres filtres. */
function decodeCursor(cursor: string, params: ListConversationsParams): CursorContent {
  const invalid = new ConversationError('invalid_cursor', 'Curseur invalide');
  let content: Partial<CursorContent>;
  try {
    content = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalid;
  }
  const { a, i, f } = content ?? {};
  if (
    typeof a !== 'string' ||
    !CURSOR_DATE.test(a) ||
    // Rejette une date impossible (mois 13, 30 février…) avant de l'envoyer à PostgreSQL.
    Number.isNaN(Date.parse(a)) ||
    new Date(a).toISOString().slice(0, 23) !== a.slice(0, 23) ||
    !isUuid(i) ||
    f !== filtersKey(params)
  ) {
    throw invalid;
  }
  return { a, i, f };
}

/** Une page de conversations, de la plus récemment active à la moins récente. */
export async function listConversations(
  db: Queryable,
  userId: string,
  params: ListConversationsParams,
): Promise<{ items: ConversationJson[]; next_cursor: string | null }> {
  const cursor = params.cursor === undefined ? undefined : decodeCursor(params.cursor, params);
  if (!isUuid(userId)) return { items: [], next_cursor: null };

  const { rows } = await db.query<{ id: string; cle_activite: string; conversation: ConversationJson }>(
    conversationsQuery(
      `($2::text IS NULL OR c.type = $2::text) AND ((c.archivee_le IS NOT NULL) = $3::boolean)`,
      `WHERE $4::timestamptz IS NULL OR (ca.derniere_activite, ca.id) < ($4::timestamptz, $5::uuid)
       ORDER BY ca.derniere_activite DESC, ca.id DESC
       LIMIT $6`,
    ),
    [userId, params.type ?? null, params.archived, cursor?.a ?? null, cursor?.i ?? null, params.limit + 1],
  );

  const page = rows.slice(0, params.limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => cleanConversation(row.conversation)),
    next_cursor:
      rows.length > params.limit && last
        ? encodeCursor({ a: last.cle_activite, i: last.id, f: filtersKey(params) })
        : null,
  };
}

/** Une conversation vue par `userId`, ou `null` s'il n'y a pas accès. */
export async function getConversation(
  db: Queryable,
  userId: string,
  conversationId: string,
): Promise<ConversationJson | null> {
  if (!isUuid(userId) || !isUuid(conversationId)) return null;
  const { rows } = await db.query<{ conversation: ConversationJson }>(
    conversationsQuery('c.id = $2::uuid', ''),
    [userId, conversationId],
  );
  return rows[0] ? cleanConversation(rows[0].conversation) : null;
}

// ---------------------------------------------------------------------------------------------
// POST /conversations
// ---------------------------------------------------------------------------------------------

export type CreateConversationInput =
  | { type: 'privee'; participant_id: string }
  | { type: 'groupe'; titre: string; member_ids?: string[] };

/**
 * Crée une conversation privée (ou renvoie celle qui existe déjà pour la paire) ou un groupe.
 * `created` vaut false quand la paire privée existait déjà (réponse 200 au lieu de 201).
 */
export async function createConversation(
  pool: ConnectionSource,
  userId: string,
  input: CreateConversationInput,
): Promise<{ created: boolean; conversation: ConversationJson }> {
  const me = userId.toLowerCase();

  return withTransaction(async (tx) => {
    const result =
      input.type === 'privee'
        ? await createPrivate(tx, me, input.participant_id.toLowerCase())
        : await createGroup(tx, me, input.titre.trim(), input.member_ids ?? []);

    // La réponse est construite AVANT le COMMIT, avec les mêmes règles que GET /conversations :
    // si cette lecture échoue, la transaction est annulée et rien n'est créé (pas de 500 après coup
    // suivi d'un second groupe quand le client réessaie).
    const conversation = await getConversation(tx, me, result.id);
    if (!conversation) throw new Error(`Conversation ${result.id} introuvable juste après sa création.`);
    return { created: result.created, conversation };
  }, pool);
}

export async function assertActiveUsers(tx: Queryable, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const { rows } = await tx.query<{ nb: number }>(
    `SELECT count(*)::int AS nb FROM utilisateurs WHERE id = ANY($1::uuid[]) AND etat_compte = 'actif'`,
    [ids],
  );
  if (rows[0]?.nb !== ids.length) {
    throw new ConversationError('participant_not_found', 'Utilisateur introuvable');
  }
}

async function createPrivate(
  tx: Queryable,
  me: string,
  participantId: string,
): Promise<{ id: string; created: boolean }> {
  if (participantId === me) {
    throw new ConversationError('invalid_participant', 'Le participant doit être un autre utilisateur');
  }
  await assertActiveUsers(tx, [participantId]);

  // La paire est rangée par PostgreSQL (LEAST / GREATEST) : même ordre que la contrainte de la table.
  // ON CONFLICT : si une autre requête crée la même paire en même temps, celle-ci attend sa fin,
  // n'insère rien, puis relit la ligne créée par l'autre (201 pour l'une, 200 pour l'autre).
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO conversations (type, creee_par_id, participant_1_id, participant_2_id)
     VALUES ('privee', $1::uuid, LEAST($1::uuid, $2::uuid), GREATEST($1::uuid, $2::uuid))
     ON CONFLICT (participant_1_id, participant_2_id) DO NOTHING
     RETURNING id`,
    [me, participantId],
  );
  if (inserted.rows[0]) return { id: inserted.rows[0].id, created: true };

  const existing = await tx.query<{ id: string }>(
    `SELECT id FROM conversations
      WHERE participant_1_id = LEAST($1::uuid, $2::uuid) AND participant_2_id = GREATEST($1::uuid, $2::uuid)`,
    [me, participantId],
  );
  const row = existing.rows[0];
  if (!row) throw new Error('Conversation privée introuvable après un conflit d’insertion.');
  return { id: row.id, created: false };
}

async function createGroup(
  tx: Queryable,
  me: string,
  titre: string,
  memberIds: string[],
): Promise<{ id: string; created: boolean }> {
  // Doublons et créateur ignorés.
  const members = [...new Set(memberIds.map((id) => id.toLowerCase()))].filter((id) => id !== me);
  await assertActiveUsers(tx, members);

  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO conversations (type, titre, creee_par_id) VALUES ('groupe', $1, $2::uuid) RETURNING id`,
    [titre, me],
  );
  const id = rows[0]!.id;

  // Le créateur devient propriétaire, les autres membres ; tous entrent à la date de création.
  await tx.query(
    `INSERT INTO adhesions (conversation_id, utilisateur_id, role, entree_le)
     SELECT c.id, u.id, CASE WHEN u.id = $2::uuid THEN 'proprietaire' ELSE 'membre' END, c.creee_le
       FROM conversations c, unnest($3::uuid[]) AS u(id)
      WHERE c.id = $1::uuid`,
    [id, me, [me, ...members]],
  );
  return { id, created: true };
}

// ---------------------------------------------------------------------------------------------
// GET /conversations/{id}/messages
// ---------------------------------------------------------------------------------------------

export interface ListMessagesParams {
  limit: number;
  before?: string;
  after?: string;
}

/**
 * Une page d'historique, toujours dans l'ordre (envoye_le, id) croissant.
 * Sans curseur : les `limit` derniers messages visibles ; `before` / `after` : les voisins du curseur.
 */
export async function listMessages(
  db: Queryable,
  userId: string,
  conversationId: string,
  params: ListMessagesParams,
): Promise<{ items: unknown[]; has_more: boolean }> {
  // PostgreSQL renvoie les UUID en minuscules : on normalise pour comparer avec le curseur.
  conversationId = conversationId.toLowerCase();
  if (params.before !== undefined && params.after !== undefined) {
    throw new ConversationError('cursor_conflict', 'before et after sont mutuellement exclusifs');
  }
  if (!(await getConversationAccess(db, userId, conversationId))) {
    throw new ConversationError('not_found', 'Conversation introuvable');
  }

  const cursorId = params.before ?? params.after;
  if (cursorId !== undefined) {
    // Même réponse si le message n'existe pas, est dans une autre conversation ou n'est pas visible.
    const cursor = await getVisibleMessage(db, userId, cursorId);
    if (!cursor || cursor.conversationId !== conversationId) {
      throw new ConversationError('invalid_cursor', 'Curseur invalide');
    }
  }

  const forward = params.after !== undefined;
  const position =
    cursorId === undefined
      ? ''
      : `AND (m.envoye_le, m.id) ${forward ? '>' : '<'}
             (SELECT cur.envoye_le, cur.id FROM messages cur WHERE cur.id = $4::uuid)`;
  const direction = forward ? 'ASC' : 'DESC';

  const values: unknown[] = [userId, conversationId, params.limit + 1];
  if (cursorId !== undefined) values.push(cursorId);

  const { rows } = await db.query<{ message: unknown }>(
    `SELECT ${messageJson('m')} AS message
       FROM messages m
      WHERE m.conversation_id = $2::uuid
        AND ${visibleMessageCondition('$1', 'm')}
        ${position}
      ORDER BY m.envoye_le ${direction}, m.id ${direction}
      LIMIT $3`,
    values,
  );

  const page = rows.slice(0, params.limit).map((row) => row.message);
  if (!forward) page.reverse();
  return { items: page, has_more: rows.length > params.limit };
}

/** Un message au format `Message` du contrat (sans contrôle d'accès : à l'appelant de le vérifier). */
export async function getMessageJson(db: Queryable, messageId: string): Promise<Record<string, unknown> | null> {
  if (!isUuid(messageId)) return null;
  const { rows } = await db.query<{ message: Record<string, unknown> }>(
    `SELECT ${messageJson('m')} AS message FROM messages m WHERE m.id = $1::uuid`,
    [messageId],
  );
  return rows[0]?.message ?? null;
}
