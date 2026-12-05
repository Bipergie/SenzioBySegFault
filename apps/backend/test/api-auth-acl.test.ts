import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { createAuthenticate, createTokenVerifier } from '../src/entrypoints/index.js';
import { CLIENT_ID, createEntraFixture, TENANT_ID } from './helpers/entra.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('authentification et ACL des conversations via l’API REST', () => {
  const db = new pg.Pool({ connectionString: databaseUrl });
  const actorOids: string[] = [];
  const conversationIds: string[] = [];
  let app: FastifyInstance;
  let entra: Awaited<ReturnType<typeof createEntraFixture>>;

  beforeAll(async () => {
    const client = await db.connect();
    try {
      await migrate(client);
    } finally {
      client.release();
    }

    entra = await createEntraFixture();
    const verifyToken = createTokenVerifier({ tenantId: TENANT_ID, clientId: CLIENT_ID, jwks: entra.jwks });
    app = buildApp({ db, authenticate: createAuthenticate({ db, verifyToken }) });
  });

  afterAll(async () => {
    try {
      await app?.close();
      await db.query('DELETE FROM messages WHERE conversation_id = ANY($1::uuid[])', [conversationIds]);
      await db.query('DELETE FROM adhesions WHERE conversation_id = ANY($1::uuid[])', [conversationIds]);
      await db.query('DELETE FROM conversations WHERE id = ANY($1::uuid[])', [conversationIds]);
      await db.query('DELETE FROM utilisateurs WHERE entra_tenant_id = $1 AND entra_object_id = ANY($2::uuid[])', [
        TENANT_ID, actorOids,
      ]);
    } finally {
      await db.end();
    }
  });

  function get(path: string, token?: string) {
    return app.inject({ url: '/api/v1' + path, headers: token ? { authorization: `Bearer ${token}` } : {} });
  }

  async function actor(prenom: string) {
    const oid = randomUUID();
    actorOids.push(oid);
    const token = await entra.sign({ oid, given_name: prenom });
    const connection = await get('/conversations', token);
    expect(connection.statusCode).toBe(200);
    const { rows } = await db.query('SELECT id FROM utilisateurs WHERE entra_tenant_id = $1 AND entra_object_id = $2', [
      TENANT_ID, oid,
    ]);
    expect(rows).toHaveLength(1);
    return { id: rows[0].id as string, token };
  }

  async function conversation(token: string, payload: object) {
    const result = await app.inject({
      method: 'POST', url: '/api/v1/conversations', headers: { authorization: `Bearer ${token}` }, payload,
    });
    expect(result.statusCode).toBe(201);
    const { id } = result.json<{ id: string }>();
    conversationIds.push(id);
    return id;
  }

  async function addMessage(conversationId: string, authorId: string, sentAt: string) {
    const { rows } = await db.query(
      `INSERT INTO messages (conversation_id, auteur_id, texte, id_envoi_client, envoye_le)
       VALUES ($1, $2, 'Message de test', gen_random_uuid(), $3::timestamptz) RETURNING id`,
      [conversationId, authorId, sentAt],
    );
    return rows[0].id as string;
  }

  it('refuse les jetons absents, expirés ou sans le bon scope avant de créer un compte', async () => {
    const expiredOid = randomUUID();
    const wrongScopeOid = randomUUID();
    actorOids.push(expiredOid, wrongScopeOid);

    const unauthenticated = await get('/conversations');
    expect(unauthenticated.statusCode).toBe(401);
    expect(unauthenticated.headers['www-authenticate']).toBe('Bearer');

    const expired = await get('/conversations', await entra.sign({ oid: expiredOid }, { expiresIn: '-1h' }));
    expect(expired.statusCode).toBe(401);
    expect(expired.json()).toMatchObject({ code: 'invalid_token' });

    const wrongScope = await get('/conversations', await entra.sign({ oid: wrongScopeOid, scp: 'User.Read' }));
    expect(wrongScope.statusCode).toBe(403);
    expect(wrongScope.json()).toMatchObject({ code: 'insufficient_scope' });
    const { rows } = await db.query('SELECT id FROM utilisateurs WHERE entra_object_id = ANY($1::uuid[])', [
      [expiredOid, wrongScopeOid],
    ]);
    expect(rows).toHaveLength(0);
  });

  it('réévalue l’état du compte à chaque appel, même avec un jeton encore valide', async () => {
    const alice = await actor('Alice');
    await db.query("UPDATE utilisateurs SET etat_compte = 'suspendu' WHERE id = $1", [alice.id]);

    const result = await get('/conversations', alice.token);
    expect(result.statusCode).toBe(403);
    expect(result.json()).toMatchObject({ code: 'account_suspended' });
  });

  it('réserve une conversation privée à ses participants, même face à un administrateur de plateforme', async () => {
    const alice = await actor('Alice');
    const bob = await actor('Bob');
    const admin = await actor('Admin');
    await db.query("UPDATE utilisateurs SET role_plateforme = 'administrateur' WHERE id = $1", [admin.id]);
    const id = await conversation(alice.token, { type: 'privee', participant_id: bob.id });
    const path = `/conversations/${id}/messages`;
    const participant = await get(path, bob.token);
    expect(participant.statusCode).toBe(200);
    expect(participant.json()).toEqual({ items: [], has_more: false });

    const denied = await get(path, admin.token);
    const absent = await get(`/conversations/${randomUUID()}/messages`, admin.token);
    expect(denied.statusCode).toBe(404);
    expect(absent.statusCode).toBe(404);
    expect(denied.json()).toEqual(absent.json());

    const listing = await get('/conversations', admin.token);
    expect(listing.statusCode).toBe(200);
    expect(listing.json()).toEqual({ items: [], next_cursor: null });
  });

  it('retire l’accès à la sortie du groupe et borne l’historique à la nouvelle adhésion', async () => {
    const alice = await actor('Alice');
    const bob = await actor('Bob');
    const id = await conversation(alice.token, { type: 'groupe', titre: 'Parcours ACL', member_ids: [bob.id] });
    const path = `/conversations/${id}/messages`;
    const atJoin = '2026-01-05T10:00:00.123900Z';
    const rejoin = '2026-01-05T10:00:00.124000Z';

    await db.query('UPDATE adhesions SET entree_le = $3 WHERE conversation_id = $1 AND utilisateur_id = $2',
      [id, bob.id, atJoin]);
    await addMessage(id, alice.id, '2026-01-05T10:00:00.123899Z');
    const during = await addMessage(id, alice.id, atJoin);

    const initial = await get(path, bob.token);
    expect(initial.statusCode).toBe(200);
    expect(initial.json().items.map((item: { id: string }) => item.id)).toEqual([during]);

    await db.query(`UPDATE adhesions SET sortie_le = '2026-01-05T10:00:00.123950Z'
      WHERE conversation_id = $1 AND utilisateur_id = $2 AND sortie_le IS NULL`, [id, bob.id]);
    expect((await get(path, bob.token)).statusCode).toBe(404);
    expect((await get('/conversations', bob.token)).json()).toEqual({ items: [], next_cursor: null });

    await db.query(`INSERT INTO adhesions (conversation_id, utilisateur_id, role, entree_le)
      VALUES ($1, $2, 'membre', $3)`, [id, bob.id, rejoin]);
    const after = await addMessage(id, alice.id, rejoin);

    const current = await get(path, bob.token);
    expect(current.statusCode).toBe(200);
    expect(current.json().items.map((item: { id: string }) => item.id)).toEqual([after]);
    const oldCursor = await get(`${path}?after=${during}`, bob.token);
    expect(oldCursor.statusCode).toBe(400);
    expect(oldCursor.json()).toMatchObject({ code: 'invalid_cursor' });
  });
});
