import { randomUUID } from 'node:crypto';
import type { FastifyInstance, HTTPMethods } from 'fastify';
import pg from 'pg';
import { io as connectSocket, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { createAuthenticate, createTokenVerifier } from '../src/entrypoints/index.js';
import { sendMessage } from '../src/modules/rooms/index.js';
import { CLIENT_ID, createEntraFixture, TENANT_ID } from './helpers/entra.js';

const url = process.env.TEST_DATABASE_URL;
type Actor = { id: string; token: string };

describe.skipIf(!url)('annuaire, gestion des comptes et des conversations', () => {
  const db = new pg.Pool({ connectionString: url });
  const actorOids: string[] = [];
  const rooms: string[] = [];
  let app: FastifyInstance;
  let baseUrl: string;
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
    app = buildApp({ db, authenticate: createAuthenticate({ db, verifyToken }), rateLimit: { max: 10_000, timeWindow: '1 minute' } });
    baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    try {
      await app?.close();
      await db.query('DELETE FROM suivis_conversation WHERE conversation_id = ANY($1::uuid[])', [rooms]);
      await db.query('DELETE FROM messages WHERE conversation_id = ANY($1::uuid[])', [rooms]);
      await db.query('DELETE FROM conversations WHERE id = ANY($1::uuid[])', [rooms]);
      await db.query('DELETE FROM utilisateurs WHERE entra_tenant_id = $1 AND entra_object_id = ANY($2::uuid[])',
        [TENANT_ID, actorOids]);
    } finally {
      await db.end();
    }
  });

  function call(actor: Actor | null, method: HTTPMethods, path: string, payload?: object) {
    return app.inject({ method, url: '/api/v1' + path, headers: actor ? { authorization: `Bearer ${actor.token}` } : {}, payload });
  }

  async function actor(prenom: string, role = 'membre', etat = 'actif', nom = 'Core'): Promise<Actor> {
    const oid = randomUUID();
    actorOids.push(oid);
    const token = await entra.sign({ oid, given_name: prenom, family_name: nom, email: `${oid}@example.test` });
    const result = await call({ id: '', token }, 'GET', '/me');
    expect(result.statusCode).toBe(200);
    const { id } = result.json<{ id: string }>();
    await db.query('UPDATE utilisateurs SET role_plateforme = $2, etat_compte = $3 WHERE id = $1', [id, role, etat]);
    return { id, token };
  }

  async function room(creator: Actor, input: object) {
    const result = await call(creator, 'POST', '/conversations', input);
    expect(result.statusCode).toBe(201);
    const { id } = result.json<{ id: string }>();
    rooms.push(id);
    return '/conversations/' + id;
  }

  async function message(conversation: string, author: Actor, text: string) {
    return (await sendMessage(db, author.id, {
      conversation_id: conversation.split('/').at(-1)!, id_envoi_client: randomUUID(), texte: text,
    })).message.id as string;
  }

  function socket(actor: Actor) {
    return connectSocket(baseUrl, { autoConnect: false, auth: { token: actor.token }, transports: ['websocket'], reconnection: false });
  }

  function event(client: Socket, type: string) {
    return new Promise<unknown>((resolve) => client.once(type, resolve));
  }

  it('pagine l’annuaire authentifié, exclut les suspendus et permet de créer une conversation privée', async () => {
    const admin = await actor('Annuaire Admin', 'administrateur');
    const peer = await actor('Annuaire Participant');
    await actor('Annuaire Masqué', 'membre', 'suspendu');
    expect((await call(null, 'GET', '/users')).statusCode).toBe(401);
    const first = (await call(peer, 'GET', '/users?q=annuaire&limit=1')).json();
    expect(first.items).toHaveLength(1);
    expect(first.next_cursor).toBeTruthy();
    const second = (await call(peer, 'GET', `/users?q=Annuaire&limit=1&after=${first.next_cursor}`)).json();
    expect(second.next_cursor).toBeNull();
    const results = [...first.items, ...second.items];
    expect(results.map((item) => item.id).sort()).toEqual([admin.id, peer.id].sort());
    expect(Object.keys(results[0]).sort()).toEqual(['email', 'id', 'nom', 'prenom']);

    const privateRoom = await room(admin, { type: 'privee', participant_id: peer.id });
    expect((await call(peer, 'GET', privateRoom)).json().participant_ids).toContain(peer.id);
    expect((await call(admin, 'GET', privateRoom + '/members')).statusCode).toBe(404);
  });

  it('restreint l’administration, déconnecte un compte suspendu puis permet sa réactivation', async () => {
    const admin = await actor('Personnel Admin', 'administrateur');
    const peer = await actor('Personnel Membre');
    expect((await call(peer, 'GET', '/admin/users')).statusCode).toBe(403);
    expect((await call(peer, 'PATCH', '/admin/users/' + admin.id, { role: 'membre' })).statusCode).toBe(403);
    expect((await call(admin, 'PATCH', '/admin/users/' + admin.id, { role: 'membre' })).statusCode).toBe(409);

    const client = socket(peer);
    try {
      const connected = event(client, 'connect');
      client.connect();
      await connected;
      const disconnected = event(client, 'disconnect');
      const suspended = await call(admin, 'PATCH', '/admin/users/' + peer.id, { etat_compte: 'suspendu' });
      expect(suspended.statusCode).toBe(200);
      expect(await disconnected).toBe('io server disconnect');
      expect((await call(peer, 'GET', '/me')).json()).toMatchObject({ code: 'account_suspended' });

      const restricted = (await call(admin, 'GET', '/admin/users?q=Personnel&etat_compte=suspendu')).json();
      expect(restricted.items).toMatchObject([{ id: peer.id, etat_compte: 'suspendu', role: 'membre' }]);
      const updated = await call(admin, 'PATCH', '/admin/users/' + peer.id, { etat_compte: 'actif', role: 'administrateur' });
      expect(updated.statusCode).toBe(200);
      expect((await call(peer, 'GET', '/admin/users')).statusCode).toBe(200);

      const races = await Promise.all([
        call(admin, 'PATCH', '/admin/users/' + peer.id, { role: 'membre' }),
        call(peer, 'PATCH', '/admin/users/' + admin.id, { role: 'membre' }),
      ]);
      expect(races.map((response) => response.statusCode).sort()).toEqual([200, 403]);
    } finally {
      client.disconnect();
    }
  });

  it('termine l’invitation du destinataire lorsque le compte de l’appelant est suspendu', async () => {
    const admin = await actor('Administration', 'administrateur');
    const caller = await actor('Appelant');
    const recipient = await actor('Destinataire');
    const path = await room(caller, { type: 'privee', participant_id: recipient.id });
    const conversationId = path.split('/').at(-1);
    const callId = randomUUID();
    const [from, to] = [socket(caller), socket(recipient)];
    try {
      const connected = [event(from, 'connect'), event(to, 'connect')];
      from.connect();
      to.connect();
      await Promise.all(connected);
      const incoming = event(to, 'call_offer');
      expect(await from.timeout(2000).emitWithAck('call_offer', {
        call_id: callId, conversation_id: conversationId, type: 'audio',
        description: { type: 'offer', sdp: 'v=0' },
      })).toEqual({ ok: true });
      expect(await incoming).toMatchObject({ call_id: callId });
      const ended = event(to, 'hangup');
      expect((await call(admin, 'PATCH', '/admin/users/' + caller.id, { etat_compte: 'suspendu' })).statusCode).toBe(200);
      expect(await ended).toMatchObject({ call_id: callId, issue: 'interrompu' });
    } finally {
      from.disconnect();
      to.disconnect();
    }
  });

  it('applique les permissions de groupe et la réadhésion en préservant la fenêtre de lecture', async () => {
    const owner = await actor('Propriétaire');
    const peer = await actor('Membre');
    const outsider = await actor('Administrateur hors groupe', 'administrateur');
    const group = await room(owner, { type: 'groupe', titre: 'Groupe', member_ids: [peer.id] });
    const peerRoute = group + '/members/' + peer.id;
    expect((await call(outsider, 'GET', group + '/members')).statusCode).toBe(404);
    expect((await call(peer, 'PATCH', group, { titre: 'Interdit' })).statusCode).toBe(403);
    expect((await call(owner, 'PATCH', group, { titre: ' Nouveau nom ' })).json().titre).toBe('Nouveau nom');
    expect((await call(owner, 'PATCH', group, { titre: 123 })).statusCode).toBe(400);
    expect((await call(owner, 'PATCH', peerRoute, { role: 'admin' })).json().role).toBe('admin');
    expect((await call(peer, 'PATCH', group, { titre: 'Par un admin' })).statusCode).toBe(200);
    expect((await call(peer, 'POST', group + '/ownership', { new_owner_id: peer.id })).statusCode).toBe(403);
    expect((await call(owner, 'DELETE', group + '/members/' + owner.id)).statusCode).toBe(409);

    const before = await message(group, owner, 'Avant le départ');
    expect((await call(peer, 'PATCH', group + '/follow', { dernier_message_lu_id: before })).statusCode).toBe(200);
    expect((await call(peer, 'DELETE', peerRoute)).statusCode).toBe(204);
    const during = await message(group, owner, 'Pendant le départ');
    expect((await call(peer, 'GET', group + '/messages')).statusCode).toBe(404);
    expect((await call(peer, 'GET', group + '/follow')).statusCode).toBe(404);

    const client = socket(peer);
    try {
      const connected = event(client, 'connect');
      client.connect();
      await connected;
      const invitation = event(client, 'conversation_changed');
      // Un ajout en conflit est atomique : l’administrateur extérieur reste en dehors.
      expect((await call(owner, 'POST', group + '/members', { user_ids: [outsider.id, owner.id] })).statusCode).toBe(409);
      expect((await call(outsider, 'GET', group)).statusCode).toBe(404);
      const invites = await Promise.all([
        call(owner, 'POST', group + '/members', { user_ids: [peer.id] }),
        call(owner, 'POST', group + '/members', { user_ids: [peer.id] }),
      ]);
      expect(invites.map((response) => response.statusCode).sort()).toEqual([201, 409]);
      expect(await invitation).toEqual({ conversation_id: group.split('/').at(-1) });
      const after = await message(group, owner, 'Après la réadhésion');
      expect((await call(peer, 'GET', group + '/messages')).json().items.map((item: { id: string }) => item.id)).toEqual([after]);
      expect((await call(peer, 'GET', group + '/follow')).json().dernier_message_lu_id).toBeNull();
      expect((await call(peer, 'PATCH', group + '/follow', { dernier_message_lu_id: during })).statusCode).toBe(400);
      expect((await call(peer, 'PATCH', group + '/follow', { dernier_message_lu_id: after })).json().dernier_message_lu_id).toBe(after);

      const transferred = event(client, 'conversation_changed');
      const transfer = await call(owner, 'POST', group + '/ownership', { new_owner_id: peer.id });
      expect(transfer.statusCode).toBe(200);
      expect(await transferred).toEqual({ conversation_id: group.split('/').at(-1) });
      const members = (await call(peer, 'GET', group + '/members')).json().items;
      expect(members).toEqual(expect.arrayContaining([
        expect.objectContaining({ user_id: peer.id, role: 'proprietaire' }),
        expect.objectContaining({ user_id: owner.id, role: 'membre' }),
      ]));
      expect((await call(owner, 'PATCH', group, { titre: 'Interdit après transfert' })).statusCode).toBe(403);
      expect((await call(owner, 'POST', group + '/members', { user_ids: [outsider.id] })).statusCode).toBe(403);
      expect((await call(peer, 'DELETE', group + '/members/' + owner.id)).statusCode).toBe(204);
      expect((await call(owner, 'GET', group)).statusCode).toBe(404);
      expect((await call(peer, 'DELETE', peerRoute)).statusCode).toBe(409);
      // Vérifie l'événement de départ sur le compte concerné après un nouveau transfert.
      expect((await call(peer, 'POST', group + '/members', { user_ids: [outsider.id] })).statusCode).toBe(201);
      const secondTransfer = event(client, 'conversation_changed');
      expect((await call(peer, 'POST', group + '/ownership', { new_owner_id: outsider.id })).statusCode).toBe(200);
      await secondTransfer;
      const removal = event(client, 'conversation_changed');
      expect((await call(outsider, 'DELETE', peerRoute)).statusCode).toBe(204);
      expect(await removal).toEqual({ conversation_id: group.split('/').at(-1) });
    } finally {
      client.disconnect();
    }
  });

  it('décode et conserve la réaction cœur, avec idempotence et contrôle d’accès', async () => {
    const owner = await actor('Auteur du message');
    const peer = await actor('Membre initial');
    const newcomer = await actor('Nouveau membre');
    const conversation = await room(owner, { type: 'groupe', titre: 'Réactions', member_ids: [peer.id] });
    const id = await message(conversation, owner, 'Avant l’arrivée');
    const reaction = `/messages/${id}/reactions/%E2%9D%A4%EF%B8%8F`;
    expect((await call(null, 'PUT', reaction)).statusCode).toBe(401);
    expect((await call(newcomer, 'PUT', reaction)).statusCode).toBe(404);

    const [addition, duplicate] = await Promise.all([call(peer, 'PUT', reaction), call(peer, 'PUT', reaction)]);
    const expected = { reactions_version: 1, reactions: [{ emoji: '❤️', count: 1, user_ids: [peer.id] }] };
    for (const response of [addition, duplicate]) {
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject(expected);
    }
    expect((await call(owner, 'GET', conversation + '/messages')).json().items[0]).toMatchObject(expected);

    expect((await call(owner, 'POST', conversation + '/members', { user_ids: [newcomer.id] })).statusCode).toBe(201);
    expect((await call(newcomer, 'PUT', reaction)).statusCode).toBe(404);
    expect((await call(peer, 'DELETE', reaction)).json()).toMatchObject({ reactions_version: 2, reactions: [] });
    expect((await call(peer, 'DELETE', reaction)).json()).toMatchObject({ reactions_version: 2, reactions: [] });
  });

  it('persiste le repère de lecture sans retour en arrière, même lors de mises à jour concurrentes', async () => {
    const reader = await actor('Lecteur');
    const peer = await actor('Correspondant');
    const conversation = await room(reader, { type: 'privee', participant_id: peer.id });
    const oldest = await message(conversation, peer, 'Premier');
    const newest = await message(conversation, peer, 'Dernier');

    const responses = await Promise.all([
      call(reader, 'PATCH', conversation + '/follow', { dernier_message_lu_id: newest }),
      call(reader, 'PATCH', conversation + '/follow', { dernier_message_lu_id: oldest, notifications_actives: false }),
    ]);
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
    expect((await call(reader, 'GET', conversation + '/follow')).json())
      .toEqual({ dernier_message_lu_id: newest, notifications_actives: false });
    expect((await call(reader, 'GET', conversation)).json().non_lus).toBe(0);
    expect((await call(peer, 'GET', conversation + '/follow')).json())
      .toEqual({ dernier_message_lu_id: null, notifications_actives: true });
  });
  it('restaure le nom Entra après la suppression du nom affiché', async () => {
    const user = await actor('Profil Entra');
    const observer = await actor('Observateur');
    const invalid = await call(user, 'PATCH', '/me', { nom_affiche: '   ' });
    expect(invalid.statusCode).toBe(400);
    expect((await call(user, 'PATCH', '/me', { nom_affiche: 42 })).statusCode).toBe(400);
    const changed = await call(user, 'PATCH', '/me', { nom_affiche: '  Surnom Senzio  ' });
    expect(changed.json().nom_affiche).toBe('Surnom Senzio');
    expect((await call(user, 'GET', '/me')).json()).toMatchObject({
      nom_affiche: 'Surnom Senzio', prenom: 'Profil Entra',
    });
    const directory = await call(observer, 'GET', '/users?q=Surnom%20Senzio');
    expect(directory.json().items).toEqual([expect.objectContaining({ id: user.id, nom_affiche: 'Surnom Senzio' })]);
    expect((await call(user, 'PATCH', '/me', { nom_affiche: null })).json().nom_affiche).toBeNull();
    expect((await call(user, 'GET', '/me')).json().nom_affiche).toBeNull();
  });

  it('isole la mise en sourdine par compte et conserve le nombre de non-lus', async () => {
    const reader = await actor('Lecteur Muet');
    const peer = await actor('Correspondant Muet');
    const conversation = await room(reader, { type: 'groupe', titre: 'Silence', member_ids: [peer.id] });
    await message(conversation, peer, 'Message silencieux');
    const client = socket(reader);
    try {
      const connected = event(client, 'connect');
      client.connect();
      await connected;
      const updated = event(client, 'conversation_changed');
      expect((await call(reader, 'PATCH', conversation + '/follow', { notifications_actives: false })).statusCode).toBe(200);
      expect(await updated).toEqual({ conversation_id: conversation.split('/').at(-1) });
      const response = await call(reader, 'GET', '/conversations');
      expect(response.json().items).toEqual([expect.objectContaining({ notifications_actives: false, non_lus: 1 })]);
      expect((await call(peer, 'GET', conversation)).json().notifications_actives).toBe(true);
    } finally {
      client.close();
    }
  });

  it('enregistre les mesures des participants pendant l’appel et expose son historique après clôture', async () => {
    const caller = await actor('Appelant');
    const peer = await actor('Appelé');
    const outsider = await actor('Tiers');
    const conversation = await room(caller, { type: 'privee', participant_id: peer.id });
    const conversationId = conversation.split('/').at(-1);
    const callId = randomUUID();
    await db.query(
      "INSERT INTO appels (id, conversation_id, initiateur_id, type_media, demarre_le) VALUES ($1, $2, $3, 'video', now())",
      [callId, conversationId, caller.id],
    );
    const qos = '/calls/' + callId + '/qos';
    const sample = { via_relais_turn: null, rtt_ms: 123.5, gigue_ms: 6, perte_paquets_pct: 0, debit_kbps: 48 };
    expect((await call(null, 'POST', qos, sample)).statusCode).toBe(401);
    expect((await call(outsider, 'POST', qos, sample)).statusCode).toBe(404);
    expect((await call(peer, 'POST', qos, { ...sample, perte_paquets_pct: 101 })).statusCode).toBe(400);
    expect((await call(peer, 'POST', qos, { via_relais_turn: true })).statusCode).toBe(400);
    expect((await call(peer, 'POST', qos, { via_relais_turn: false, rtt_ms: null })).statusCode).toBe(400);
    expect((await call(peer, 'POST', qos, sample)).statusCode).toBe(204);
    const stored = await db.query('SELECT utilisateur_id, via_relais_turn, rtt_ms, gigue_ms, perte_paquets_pct, debit_kbps FROM metriques_qos_appel WHERE appel_id = $1', [callId]);
    expect(stored.rows).toEqual([{ utilisateur_id: peer.id, ...sample }]);
    expect((await call(peer, 'GET', conversation + '/calls')).json().items).toEqual([]);

    await db.query("UPDATE appels SET termine_le = now(), issue = 'abouti' WHERE id = $1", [callId]);
    expect((await call(peer, 'POST', qos, sample)).statusCode).toBe(404);
    expect((await call(outsider, 'GET', conversation + '/calls')).statusCode).toBe(404);
    expect((await call(peer, 'GET', conversation + '/calls')).json().items).toEqual([
      expect.objectContaining({ id: callId, initiateur_id: caller.id, type_media: 'video', issue: 'abouti' }),
    ]);
  });

});
