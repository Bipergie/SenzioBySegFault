// Test d'intégration des événements Socket.IO (CHAT-02) : nécessite PostgreSQL.
//   TEST_DATABASE_URL=postgres://senzio:senzio@localhost:5432/senzio npm test
// Vrai serveur sur un port libre, vrais clients socket.io-client. Le jeton de test est l'id utilisateur.
import { once } from 'node:events';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { AuthError, type Authenticate } from '../src/entrypoints/index.js';
import type { Utilisateur } from '../src/modules/identity/index.js';

const url = process.env.TEST_DATABASE_URL;

const authenticate: Authenticate = async (token) => {
  if (!token) throw new AuthError(401, 'invalid_token', 'Jeton absent.');
  return { user: { id: token, prenom: 'Compte', nom: 'Socket' } as Utilisateur };
};

type Received = Array<[string, any]>;
type TestSocket = Socket & { received: Received };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!url)('événements Socket.IO (CHAT-02)', () => {
  const pool = new pg.Pool({ connectionString: url });
  const crees: string[] = [];
  const sockets: TestSocket[] = [];
  let app: FastifyInstance;
  let baseUrl: string;
  let visibilityLookupPause: {
    userId: string;
    onStart: () => void;
    resume: () => void;
    resumed: Promise<void>;
  } | undefined;
  let membersDelayOnce = 0;

  beforeAll(async () => {
    const client = await pool.connect();
    try {
      await migrate(client);
    } finally {
      client.release();
    }
    // Le test peut retenir une lecture de la visibilité pour imposer l'ordre des événements de présence.
    const db = {
      query: async (text: string, values?: unknown[]) => {
        const pause = visibilityLookupPause;
        if (pause && values?.[0] === pause.userId && text.startsWith('SELECT presence_visibility FROM utilisateurs')) {
          pause.onStart();
          await pause.resumed;
        }
        // Ralentit une seule fois la prochaine lecture des membres (premier typing d'une série).
        if (membersDelayOnce > 0 && text.includes('JOIN utilisateurs u') && !text.includes('FROM messages m')) {
          const ms = membersDelayOnce;
          membersDelayOnce = 0;
          await sleep(ms);
        }
        return pool.query(text, values);
      },
      connect: () => pool.connect(),
    } as unknown as pg.Pool;
    app = buildApp({ db, authenticate, rateLimit: { max: 10_000, timeWindow: '1 minute' } });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterEach(() => {
    visibilityLookupPause?.resume();
    membersDelayOnce = 0;
    for (const socket of sockets.splice(0)) socket.disconnect();
  });

  afterAll(async () => {
    await app.close();
    const convs = `SELECT id FROM conversations WHERE creee_par_id = ANY($1::uuid[])`;
    await pool.query(`DELETE FROM messages WHERE conversation_id IN (${convs})`, [crees]);
    await pool.query(`DELETE FROM adhesions WHERE conversation_id IN (${convs})`, [crees]);
    await pool.query(`DELETE FROM conversations WHERE creee_par_id = ANY($1::uuid[])`, [crees]);
    await pool.query(`DELETE FROM utilisateurs WHERE id = ANY($1::uuid[])`, [crees]);
    await pool.end();
  });

  async function utilisateur(prenom: string, visibility: 'all' | 'hidden' = 'hidden'): Promise<string> {
    const { rows } = await pool.query(
      `INSERT INTO utilisateurs (entra_tenant_id, entra_object_id, prenom, nom, presence_visibility)
       VALUES (gen_random_uuid(), gen_random_uuid(), $1, 'Test', $2) RETURNING id`,
      [prenom, visibility],
    );
    crees.push(rows[0].id);
    return rows[0].id;
  }

  async function creer(userId: string, corps: object): Promise<{ id: string }> {
    const reponse = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { authorization: `Bearer ${userId}` },
      payload: corps,
    });
    return reponse.json();
  }

  function connecter(token?: string): Promise<TestSocket> {
    const socket = ioClient(baseUrl, {
      auth: token ? { token } : {},
      transports: ['websocket'],
      reconnection: false,
    }) as TestSocket;
    socket.received = [];
    socket.onAny((event: string, data: unknown) => socket.received.push([event, data]));
    sockets.push(socket);
    return new Promise((resolve, reject) => {
      socket.on('connect', () => resolve(socket));
      socket.on('connect_error', reject);
    });
  }

  const emettre = (socket: TestSocket, event: string, data: unknown) =>
    socket.timeout(3000).emitWithAck(event, data);

  const recu = (socket: TestSocket, event: string, predicat: (data: any) => boolean = () => true, depuis = 0) =>
    socket.received.slice(depuis).some(([e, d]) => e === event && predicat(d));

  async function attendre(socket: TestSocket, event: string, predicat: (data: any) => boolean = () => true, depuis = 0) {
    for (let i = 0; i < 100 && !recu(socket, event, predicat, depuis); i++) await sleep(20);
    return recu(socket, event, predicat, depuis);
  }

  function suspendreLectureVisibilite(userId: string) {
    const started = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    function resume() {
      if (visibilityLookupPause?.resume === resume) visibilityLookupPause = undefined;
      resumed.resolve();
    }
    visibilityLookupPause = { userId, onStart: started.resolve, resumed: resumed.promise, resume };
    return { started: started.promise, resume };
  }

  async function deconnecter(socket: TestSocket) {
    const serverSocket = app.io.sockets.sockets.get(socket.id!)!;
    const disconnect = once(serverSocket, 'disconnect');
    socket.disconnect();
    await disconnect;
  }

  const statutDe = (utilisateur: string, enLigne: boolean) => (d: { user_id: string; online: boolean | null }) =>
    d.user_id === utilisateur && d.online === enLigne;

  const offre = (conversation_id: string) => ({
    call_id: crypto.randomUUID(), conversation_id, type: 'video',
    description: { type: 'offer', sdp: 'v=0\r\n' },
  });
  const reponseAppel = { type: 'answer', sdp: 'v=0\r\n' };
  const candidat = { candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host', sdpMid: '0' };

  it('négocie un appel privé entre deux sockets et clôture le raccrochage', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const dave = await utilisateur('Dave');
    const conv = await creer(alice, { type: 'privee', participant_id: bob });
    const [sa, ancienOngletBob, sb, sd] = [await connecter(alice), await connecter(bob), await connecter(bob), await connecter(dave)];
    const invitation = offre(conv.id);
    const { call_id } = invitation;
    const notFound = { ok: false, error: expect.objectContaining({ code: 'not_found' }) };

    expect(await emettre(sd, 'call_offer', invitation)).toEqual(notFound);
    expect(await emettre(sa, 'call_offer', { ...invitation, user_id: dave, user_name: 'Tiers' })).toEqual({ ok: true });
    expect(await attendre(sb, 'call_offer', (data) =>
      data.call_id === call_id && data.user_id === alice && data.user_name === 'Compte Socket')).toBe(true);
    expect(await emettre(sa, 'call_offer', offre(conv.id))).toMatchObject({ error: { code: 'call_busy' } });

    const answer = { call_id, description: reponseAppel };
    for (const socket of [sd, ancienOngletBob]) {
      expect(await emettre(socket, 'call_answer', answer)).toEqual(notFound);
      expect(await emettre(socket, 'ice_candidate', { call_id, candidate: candidat })).toEqual(notFound);
      expect(await emettre(socket, 'hangup', { call_id })).toEqual(notFound);
    }
    expect(await emettre(sa, 'call_answer', answer)).toMatchObject({ error: { code: 'invalid_call_state' } });
    expect(await emettre(sa, 'ice_candidate', { call_id, candidate: candidat })).toEqual({ ok: true });
    expect(await attendre(sb, 'ice_candidate', (data) => data.call_id === call_id && data.candidate.sdpMid === '0')).toBe(true);

    const [accepte, glace] = await Promise.all([
      emettre(sb, 'call_answer', answer),
      emettre(sb, 'ice_candidate', { call_id, candidate: candidat }),
    ]);
    expect([accepte, glace]).toEqual([{ ok: true }, { ok: true }]);
    expect(await attendre(sa, 'ice_candidate', (data) => data.call_id === call_id)).toBe(true);
    expect(sa.received.filter(([, data]) => data.call_id === call_id).map(([event]) => event))
      .toEqual(['call_answer', 'ice_candidate']);

    expect(await emettre(sb, 'hangup', { call_id })).toEqual({ ok: true });
    expect(await attendre(sa, 'hangup', (data) => data.call_id === call_id && data.issue === 'abouti')).toBe(true);
    expect(await emettre(sa, 'ice_candidate', { call_id, candidate: candidat })).toEqual(notFound);
    expect(await emettre(sa, 'call_offer', invitation)).toEqual(notFound);
    expect(await emettre(sa, 'call_offer', offre(conv.id))).toEqual({ ok: true });
    expect(sd.received.some(([, data]) => data.call_id === call_id)).toBe(false);
    expect(ancienOngletBob.received.some(([, data]) => data.call_id === call_id)).toBe(false);
    const { rows } = await pool.query('SELECT demarre_le, termine_le, issue FROM appels WHERE id = $1', [call_id]);
    expect(rows[0]).toMatchObject({ demarre_le: expect.any(Date), termine_le: expect.any(Date), issue: 'abouti' });
  });

  it('libère les deux participants après une déconnexion et ignore les événements tardifs', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const conv = await creer(alice, { type: 'privee', participant_id: bob });
    const [sa, sb] = [await connecter(alice), await connecter(bob)];
    const invitation = offre(conv.id);
    const { call_id } = invitation;
    expect(await emettre(sa, 'call_offer', invitation)).toEqual({ ok: true });
    expect(await emettre(sb, 'call_answer', { call_id, description: reponseAppel })).toEqual({ ok: true });
    sb.disconnect();
    expect(await attendre(sa, 'hangup', (data) => data.call_id === call_id && data.issue === 'interrompu')).toBe(true);
    const nouveauBob = await connecter(bob);
    expect(await emettre(nouveauBob, 'hangup', { call_id })).toMatchObject({ error: { code: 'not_found' } });
    expect(await emettre(nouveauBob, 'call_offer', offre(conv.id))).toEqual({ ok: true });
    const { rows } = await pool.query('SELECT termine_le, issue FROM appels WHERE id = $1', [call_id]);
    expect(rows[0]).toMatchObject({ termine_le: expect.any(Date), issue: 'interrompu' });
  });

  it('refuse les groupes, les conversations archivées et les participants suspendus', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const groupe = await creer(alice, { type: 'groupe', titre: 'G', member_ids: [bob] });
    const conv = await creer(alice, { type: 'privee', participant_id: bob });
    const [sa, sb] = [await connecter(alice), await connecter(bob)];
    expect(await emettre(sa, 'call_offer', offre(groupe.id))).toMatchObject({ error: { code: 'not_found' } });
    await pool.query('UPDATE conversations SET archivee_le = now() WHERE id = $1', [conv.id]);
    expect(await emettre(sa, 'call_offer', offre(conv.id))).toMatchObject({ error: { code: 'not_found' } });
    await pool.query('UPDATE conversations SET archivee_le = NULL WHERE id = $1', [conv.id]);
    const invitation = offre(conv.id);
    expect(await emettre(sa, 'call_offer', invitation)).toEqual({ ok: true });
    expect(await attendre(sb, 'call_offer', (data) => data.call_id === invitation.call_id)).toBe(true);
    await pool.query("UPDATE utilisateurs SET etat_compte = 'suspendu' WHERE id = $1", [bob]);
    expect(await emettre(sb, 'call_answer', { call_id: invitation.call_id, description: reponseAppel }))
      .toMatchObject({ error: { code: 'not_found' } });
    expect(await emettre(sa, 'call_offer', offre(conv.id))).toMatchObject({ error: { code: 'not_found' } });
    expect(recu(sa, 'call_answer')).toBe(false);
  });

  it('refuse une connexion sans jeton', async () => {
    await expect(connecter()).rejects.toMatchObject({ data: { statusCode: 401 } });
  });

  it('envoie un message, le diffuse aux membres et pas aux autres, sans doublon, et rediffuse au renvoi', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const dave = await utilisateur('Dave');
    const conv = await creer(alice, { type: 'privee', participant_id: bob });
    const [sa, sb, sd] = [await connecter(alice), await connecter(bob), await connecter(dave)];

    const idEnvoi = crypto.randomUUID();
    const ack = await emettre(sa, 'send_message', { conversation_id: conv.id, id_envoi_client: idEnvoi, texte: 'Salut' });
    expect(ack).toMatchObject({
      ok: true,
      message: { conversation_id: conv.id, auteur_id: alice, id_envoi_client: idEnvoi, texte: 'Salut' },
    });
    // id_envoi_client est diffusé : l'expéditeur retrouve sa copie en attente même sans accusé.
    expect(await attendre(sb, 'new_message', (m) => m.id === ack.message.id && m.id_envoi_client === idEnvoi)).toBe(true);

    const renvoi = await emettre(sa, 'send_message', { conversation_id: conv.id, id_envoi_client: idEnvoi, texte: 'Salut' });
    expect(renvoi.message.id).toBe(ack.message.id);
    // Rediffusé (rattrape une diffusion perdue), mais toujours le même message : le client dédoublonne par id.
    await sleep(200);
    const recus = sb.received.filter(([e]) => e === 'new_message').map(([, m]) => m.id);
    expect(recus).toEqual([ack.message.id, ack.message.id]);
    expect(recu(sd, 'new_message')).toBe(false);
    const { rows } = await pool.query('SELECT texte_chiffre FROM messages WHERE id_envoi_client = $1', [idEnvoi]);
    expect(rows).toHaveLength(1);
    expect(rows[0].texte_chiffre).toBeInstanceOf(Buffer);
    expect(rows[0].texte_chiffre.includes(Buffer.from('Salut'))).toBe(false);
    const headers = { authorization: `Bearer ${bob}` };
    const history = await app.inject({ url: `/api/v1/conversations/${conv.id}/messages`, headers });
    expect(history.json()).toMatchObject({ items: [{ id: ack.message.id, texte: 'Salut' }] });
    const conversations = await app.inject({ url: '/api/v1/conversations', headers });
    expect(conversations.json()).toMatchObject({ items: [{ dernier_message: { id: ack.message.id, texte: 'Salut' } }] });

    const intrus = await emettre(sd, 'send_message', { conversation_id: conv.id, id_envoi_client: crypto.randomUUID(), texte: 'x' });
    expect(intrus).toEqual({ ok: false, error: expect.objectContaining({ code: 'not_found' }) });
  });

  it('valide le contenu, la réponse et refuse une conversation archivée', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const conv = await creer(alice, { type: 'privee', participant_id: bob });
    const groupe = await creer(alice, { type: 'groupe', titre: 'G' });
    const sa = await connecter(alice);
    const envoyer = (corps: object) =>
      emettre(sa, 'send_message', { conversation_id: conv.id, id_envoi_client: crypto.randomUUID(), ...corps });

    expect((await envoyer({ texte: '   ' })).error.code).toBe('invalid_message');
    expect((await envoyer({ texte: 42 })).error.code).toBe('invalid_payload');
    const autre = await emettre(sa, 'send_message', { conversation_id: groupe.id, id_envoi_client: crypto.randomUUID(), texte: 'G' });
    expect((await envoyer({ texte: 'x', repond_a_id: autre.message.id })).error.code).toBe('invalid_reply');

    await pool.query(`UPDATE conversations SET archivee_le = now() WHERE id = $1`, [conv.id]);
    expect((await envoyer({ texte: 'x' })).error.code).toBe('conversation_archived');
  });

  it('relaie typing aux autres sockets du salon rejoint, et seulement après join_room', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const dave = await utilisateur('Dave');
    const conv = await creer(alice, { type: 'privee', participant_id: bob });
    const [sa, sb, sd] = [await connecter(alice), await connecter(bob), await connecter(dave)];

    expect((await emettre(sd, 'join_room', { conversation_id: conv.id })).error.code).toBe('not_found');
    expect((await emettre(sb, 'typing', { conversation_id: conv.id, typing: true })).error.code).toBe('not_found');

    expect(await emettre(sa, 'join_room', { conversation_id: conv.id })).toEqual({ ok: true });
    expect(await emettre(sb, 'join_room', { conversation_id: conv.id })).toEqual({ ok: true });
    expect(await emettre(sb, 'typing', { conversation_id: conv.id, typing: true })).toEqual({ ok: true });
    expect(await attendre(sa, 'typing', (d) => d.user_id === bob && d.typing === true)).toBe(true);
    expect(recu(sb, 'typing')).toBe(false);

    sb.disconnect();
    expect(await attendre(sa, 'typing', (d) => d.user_id === bob && d.typing === false)).toBe(true);
  });

  it('ne relaie plus typing à un membre retiré du groupe depuis son join_room', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const groupe = await creer(alice, { type: 'groupe', titre: 'G', member_ids: [bob] });
    const [sa, sb] = [await connecter(alice), await connecter(bob)];
    expect(await emettre(sa, 'join_room', { conversation_id: groupe.id })).toEqual({ ok: true });
    expect(await emettre(sb, 'join_room', { conversation_id: groupe.id })).toEqual({ ok: true });

    await pool.query(`UPDATE adhesions SET sortie_le = now() WHERE conversation_id = $1 AND utilisateur_id = $2`, [
      groupe.id,
      bob,
    ]);
    expect(await emettre(sa, 'typing', { conversation_id: groupe.id, typing: true })).toEqual({ ok: true });
    await sleep(200);
    expect(recu(sb, 'typing')).toBe(false);
    expect((await emettre(sb, 'typing', { conversation_id: groupe.id, typing: true })).error.code).toBe('not_found');
    expect(recu(sa, 'typing')).toBe(false);
  });

  it("ne rediffuse pas un ancien message à un membre entré dans le groupe après son envoi", async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const carol = await utilisateur('Carol');
    const groupe = await creer(alice, { type: 'groupe', titre: 'G', member_ids: [bob, carol] });
    const [sa, sb, sc] = [await connecter(alice), await connecter(bob), await connecter(carol)];
    const idEnvoi = crypto.randomUUID();
    const envoyer = () => emettre(sa, 'send_message', { conversation_id: groupe.id, id_envoi_client: idEnvoi, texte: 'Avant' });

    // Carol quitte le groupe, le message est envoyé, puis elle revient : il ne lui est pas visible.
    await pool.query(`UPDATE adhesions SET sortie_le = now() WHERE conversation_id = $1 AND utilisateur_id = $2`, [groupe.id, carol]);
    const ack = await envoyer();
    await pool.query(
      `UPDATE adhesions SET sortie_le = NULL, entree_le = clock_timestamp() WHERE conversation_id = $1 AND utilisateur_id = $2`,
      [groupe.id, carol],
    );
    const sb0 = sb.received.length;
    expect((await envoyer()).message.id).toBe(ack.message.id);
    expect(await attendre(sb, 'new_message', (m) => m.id === ack.message.id && sb.received.length > sb0)).toBe(true);
    await sleep(200);
    expect(recu(sc, 'new_message')).toBe(false);
  });

  it("n'envoie pas le typing:false de déconnexion à un membre retiré", async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const carol = await utilisateur('Carol');
    const groupe = await creer(alice, { type: 'groupe', titre: 'G', member_ids: [bob, carol] });
    const [sa, sb, sc] = [await connecter(alice), await connecter(bob), await connecter(carol)];
    for (const s of [sa, sb, sc]) expect(await emettre(s, 'join_room', { conversation_id: groupe.id })).toEqual({ ok: true });

    await pool.query(`UPDATE adhesions SET sortie_le = now() WHERE conversation_id = $1 AND utilisateur_id = $2`, [groupe.id, bob]);
    sa.disconnect();
    expect(await attendre(sc, 'typing', (d) => d.user_id === alice && d.typing === false)).toBe(true);
    expect(recu(sb, 'typing')).toBe(false);
  });

  it('relaie les typing d’une connexion dans leur ordre d’envoi', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const conv = await creer(alice, { type: 'privee', participant_id: bob });
    const [sa, sb] = [await connecter(alice), await connecter(bob)];
    for (const s of [sa, sb]) await emettre(s, 'join_room', { conversation_id: conv.id });

    // Le contrôle du true est ralenti : sans file d'attente, le false passerait avant lui.
    membersDelayOnce = 300;
    await Promise.all([
      emettre(sb, 'typing', { conversation_id: conv.id, typing: true }),
      emettre(sb, 'typing', { conversation_id: conv.id, typing: false }),
    ]);
    await sleep(100);
    expect(sa.received.filter(([e]) => e === 'typing').map(([, d]) => d.typing)).toEqual([true, false]);
  });

  it("traite join_room puis leave_room dans l'ordre d'envoi", async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const conv = await creer(alice, { type: 'privee', participant_id: bob });
    const sa = await connecter(alice);

    // Envoyés sans attendre : le leave_room ne doit pas passer avant le join_room (qui interroge la base).
    const [join, leave] = await Promise.all([
      emettre(sa, 'join_room', { conversation_id: conv.id }),
      emettre(sa, 'leave_room', { conversation_id: conv.id }),
    ]);
    expect([join, leave]).toEqual([{ ok: true }, { ok: true }]);
    expect((await emettre(sa, 'typing', { conversation_id: conv.id, typing: true })).error.code).toBe('not_found');
  });

  it("n'annonce pas hors ligne un utilisateur reconnecté pendant la lecture de sa visibilité", async () => {
    const alice = await utilisateur('Alice', 'all');
    const bob = await utilisateur('Bob', 'all');
    const sa = await connecter(alice);
    const bobHorsLigne = statutDe(bob, false);
    const bobEnLigne = statutDe(bob, true);
    expect(await attendre(sa, 'user_status', bobHorsLigne)).toBe(true);
    const sb = await connecter(bob);
    expect(await attendre(sa, 'user_status', bobEnLigne)).toBe(true);
    // Le statut reçu par Bob garantit que son propre chargement initial est terminé.
    expect(await attendre(sb, 'user_status', statutDe(alice, true))).toBe(true);
    const debutReconnexion = sa.received.length;

    const recherche = suspendreLectureVisibilite(bob);
    try {
      await deconnecter(sb);
      await recherche.started;
      await connecter(bob);
    } finally {
      recherche.resume();
    }

    expect(await attendre(sa, 'user_status', bobEnLigne, debutReconnexion)).toBe(true);
    expect(recu(sa, 'user_status', bobHorsLigne, debutReconnexion)).toBe(false);
  });

  it('annonce en ligne même si le premier onglet se ferme pendant la lecture de la visibilité', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob', 'all');
    const sa = await connecter(alice);
    const bobHorsLigne = statutDe(bob, false);
    expect(await attendre(sa, 'user_status', bobHorsLigne)).toBe(true);
    const debutConnexion = sa.received.length;

    const recherche = suspendreLectureVisibilite(bob);
    try {
      const sb1 = await connecter(bob);
      await recherche.started;
      await connecter(bob);
      await deconnecter(sb1);
    } finally {
      recherche.resume();
    }

    expect(await attendre(sa, 'user_status', statutDe(bob, true), debutConnexion)).toBe(true);
    expect(recu(sa, 'user_status', bobHorsLigne, debutConnexion)).toBe(false);
  });

  it('reprend la session active avec son jeton et synchronise la caméra distante', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const other = await utilisateur('Autre');
    const conv = await creer(alice, { type: 'privee', participant_id: bob });
    const sa = await connecter(alice);
    const sb = await connecter(bob);
    const outsider = await connecter(other);
    const invitation = offre(conv.id);
    const call_id = invitation.call_id;
    const token = crypto.randomUUID();
    expect(await emettre(sa, 'call_offer', { ...invitation, resume_token: token, camera_enabled: true })).toEqual({ ok: true });
    expect(await attendre(sb, 'call_offer', (data) => data.camera_enabled === true)).toBe(true);
    expect(sb.received.find(([event]) => event === 'call_offer')?.[1]).not.toHaveProperty('resume_token');
    expect(await emettre(sb, 'call_answer', {
      call_id, description: reponseAppel, camera_enabled: true, resume_token: crypto.randomUUID(),
    })).toEqual({ ok: true });

    const sameAccountOtherTab = await connecter(alice);
    const resume = { call_id, resume_token: token, camera_enabled: true };
    expect(await emettre(sameAccountOtherTab, 'call_resume', resume)).toMatchObject({ error: { code: 'not_found' } });
    expect(await emettre(outsider, 'call_resume', resume)).toMatchObject({ error: { code: 'not_found' } });
    const lost = new Promise((resolve) => sa.once('disconnect', resolve));
    sa.io.engine.close();
    await lost;
    expect(await emettre(sb, 'call_camera', { call_id, camera_enabled: false })).toEqual({ ok: true });
    expect(await emettre(sameAccountOtherTab, 'call_resume', { ...resume, resume_token: crypto.randomUUID() }))
      .toMatchObject({ error: { code: 'not_found' } });
    expect(await emettre(sameAccountOtherTab, 'call_resume', resume)).toEqual({ ok: true, camera_enabled: false });
    expect(await emettre(sb, 'call_camera', { call_id, camera_enabled: true })).toEqual({ ok: true });
    expect(await attendre(sameAccountOtherTab, 'call_camera', ({ camera_enabled }) => camera_enabled)).toBe(true);
    expect(recu(outsider, 'call_camera')).toBe(false);
    expect(await emettre(sb, 'hangup', { call_id })).toEqual({ ok: true });
  });

  it('annonce la présence publique à tous les comptes, en tenant compte de plusieurs onglets', async () => {
    const alice = await utilisateur('Alice', 'all');
    const bob = await utilisateur('Bob', 'all');
    const dave = await utilisateur('Dave');
    await creer(alice, { type: 'groupe', titre: 'Promo', member_ids: [bob] });

    const sa = await connecter(alice);
    const sd = await connecter(dave);
    const sb = await connecter(bob);
    expect(await attendre(sa, 'user_status', (d) => d.user_id === bob && d.online)).toBe(true);
    expect(await attendre(sb, 'user_status', (d) => d.user_id === alice && d.online)).toBe(true);
    expect(await attendre(sd, 'user_status', statutDe(bob, true))).toBe(true);

    const debutDeconnexion = sa.received.length;
    const sb2 = await connecter(bob);
    await deconnecter(sb2);
    await sleep(200);
    const bobHorsLigne = statutDe(bob, false);
    expect(recu(sa, 'user_status', bobHorsLigne, debutDeconnexion)).toBe(false);

    await deconnecter(sb);
    expect(await attendre(sa, 'user_status', bobHorsLigne, debutDeconnexion)).toBe(true);
    expect(await attendre(sd, 'user_status', bobHorsLigne)).toBe(true);
    expect(recu(sa, 'user_status', (d) => d.user_id === dave)).toBe(false);
  });
});
