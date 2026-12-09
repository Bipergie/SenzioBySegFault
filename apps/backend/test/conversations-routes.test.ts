// Test d'intégration des routes REST de CHAT-01 : nécessite PostgreSQL, comme rooms-access.test.ts.
//   TEST_DATABASE_URL=postgres://senzio:senzio@localhost:5432/senzio npm test
// Le jeton de test est directement l'id de l'utilisateur (la vérification Entra est testée par AUTH-02).
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { AuthError, type Authenticate } from '../src/entrypoints/index.js';
import type { Utilisateur } from '../src/modules/identity/index.js';

const url = process.env.TEST_DATABASE_URL;

const authenticate: Authenticate = async (token) => {
  if (!token) throw new AuthError(401, 'invalid_token', 'Jeton absent.');
  return { user: { id: token } as Utilisateur };
};

describe.skipIf(!url)('routes /api/v1/conversations (CHAT-01)', () => {
  const pool = new pg.Pool({ connectionString: url });
  const crees: string[] = [];
  let app: FastifyInstance;

  beforeAll(async () => {
    const client = await pool.connect();
    try {
      await migrate(client);
    } finally {
      client.release();
    }
    app = buildApp({ db: pool, authenticate, rateLimit: { max: 10_000, timeWindow: '1 minute' } });
  });

  // Les routes valident leurs transactions : on supprime ce que le test a créé.
  afterAll(async () => {
    await app.close();
    const convs = `SELECT id FROM conversations WHERE creee_par_id = ANY($1::uuid[])`;
    await pool.query(`DELETE FROM fichiers WHERE televerse_par_id = ANY($1::uuid[])`, [crees]);
    await pool.query(`DELETE FROM suivis_conversation WHERE conversation_id IN (${convs})`, [crees]);
    await pool.query(`DELETE FROM messages WHERE conversation_id IN (${convs})`, [crees]);
    await pool.query(`DELETE FROM adhesions WHERE conversation_id IN (${convs})`, [crees]);
    await pool.query(`DELETE FROM conversations WHERE creee_par_id = ANY($1::uuid[])`, [crees]);
    await pool.query(`DELETE FROM utilisateurs WHERE id = ANY($1::uuid[])`, [crees]);
    await pool.end();
  });

  async function utilisateur(prenom: string, etat = 'actif'): Promise<string> {
    const { rows } = await pool.query(
      `INSERT INTO utilisateurs (entra_tenant_id, entra_object_id, prenom, nom, etat_compte)
       VALUES (gen_random_uuid(), gen_random_uuid(), $1, 'Test', $2) RETURNING id`,
      [prenom, etat],
    );
    crees.push(rows[0].id);
    return rows[0].id;
  }

  /** Message envoyé à un instant précis (ex. '2026-12-01 10:00:00.100001+00'). */
  async function message(conversationId: string, auteurId: string, instant: string): Promise<string> {
    const { rows } = await pool.query(
      `INSERT INTO messages (conversation_id, auteur_id, texte, id_envoi_client, envoye_le)
       VALUES ($1, $2, 'Salut', gen_random_uuid(), $3::timestamptz) RETURNING id`,
      [conversationId, auteurId, instant],
    );
    return rows[0].id;
  }

  function call(userId: string, method: 'GET' | 'POST', path: string, payload?: object) {
    return app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${userId}` }, payload });
  }

  const ids = (body: { items: Array<{ id: string }> }) => body.items.map((item) => item.id);

  it('exige un jeton', async () => {
    const reponse = await app.inject({ url: '/api/v1/conversations' });
    expect(reponse.statusCode).toBe(401);
  });

  describe('POST /conversations', () => {
    it('crée une conversation privée (201), puis renvoie la même pour la paire (200)', async () => {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');

      const cree = await call(alice, 'POST', '/conversations', { type: 'privee', participant_id: bob });
      expect(cree.statusCode).toBe(201);
      const conv = cree.json();
      expect(cree.headers.location).toBe(`/api/v1/conversations/${conv.id}`);
      expect(conv).toMatchObject({ type: 'privee', titre: null, creee_par_id: alice, non_lus: 0, dernier_message: null });
      expect([...conv.participant_ids].sort()).toEqual([alice, bob].sort());
      expect(conv.derniere_activite).toBe(conv.creee_le);

      const existante = await call(bob, 'POST', '/conversations', { type: 'privee', participant_id: alice });
      expect(existante.statusCode).toBe(200);
      expect(existante.json().id).toBe(conv.id);
    });

    it('deux créations simultanées de la même paire donnent une seule conversation (201 puis 200)', async () => {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');

      const reponses = await Promise.all([
        call(alice, 'POST', '/conversations', { type: 'privee', participant_id: bob }),
        call(bob, 'POST', '/conversations', { type: 'privee', participant_id: alice }),
      ]);
      expect(reponses.map((r) => r.statusCode).sort()).toEqual([200, 201]);
      expect(reponses[0]!.json().id).toBe(reponses[1]!.json().id);
    });

    it('refuse une conversation avec soi-même ou avec un compte inactif', async () => {
      const alice = await utilisateur('Alice');
      const suspendu = await utilisateur('Susp', 'suspendu');

      const soi = await call(alice, 'POST', '/conversations', { type: 'privee', participant_id: alice });
      expect(soi.statusCode).toBe(400);
      expect(soi.json().code).toBe('invalid_participant');

      const inactif = await call(alice, 'POST', '/conversations', { type: 'privee', participant_id: suspendu });
      expect(inactif.statusCode).toBe(404);
      expect(inactif.json().code).toBe('participant_not_found');
    });

    it('valide le corps selon le type', async () => {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');
      for (const corps of [
        { type: 'privee', participant_id: 'pas-un-uuid' },
        { type: 'privee', participant_id: bob, titre: 'Titre' },
        { type: 'groupe' },
        { type: 'groupe', titre: '   ' },
        { type: 'autre' },
        // Ni conversion de type ni suppression silencieuse des champs inconnus.
        { type: 'groupe', titre: 123 },
        { type: 'groupe', titre: 'Groupe', inconnu: true },
        { type: 'privee', participant_id: bob, member_ids: [] },
      ]) {
        const reponse = await call(alice, 'POST', '/conversations', corps);
        expect(reponse.statusCode, JSON.stringify(corps)).toBe(400);
        expect(reponse.json().code).toBe('FST_ERR_VALIDATION');
      }
    });

    it('crée un groupe : créateur propriétaire, membres sans doublon, entrée à la création', async () => {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');

      const reponse = await call(alice, 'POST', '/conversations', {
        type: 'groupe',
        titre: 'Projet CIR',
        member_ids: [bob, bob, alice],
      });
      expect(reponse.statusCode).toBe(201);
      const groupe = reponse.json();
      expect(groupe).toMatchObject({ type: 'groupe', titre: 'Projet CIR' });
      expect(groupe).not.toHaveProperty('participant_ids');

      const { rows } = await pool.query(
        `SELECT a.utilisateur_id, a.role, a.entree_le = c.creee_le AS a_la_creation
           FROM adhesions a JOIN conversations c ON c.id = a.conversation_id
          WHERE a.conversation_id = $1 ORDER BY a.role DESC`,
        [groupe.id],
      );
      expect(rows).toEqual([
        { utilisateur_id: alice, role: 'proprietaire', a_la_creation: true },
        { utilisateur_id: bob, role: 'membre', a_la_creation: true },
      ]);
    });

    it("ne crée rien si un membre n'est pas actif", async () => {
      const alice = await utilisateur('Alice');
      const suspendu = await utilisateur('Susp', 'suspendu');

      const reponse = await call(alice, 'POST', '/conversations', {
        type: 'groupe',
        titre: 'Groupe refusé',
        member_ids: [suspendu],
      });
      expect(reponse.statusCode).toBe(404);
      const { rows } = await pool.query(`SELECT 1 FROM conversations WHERE creee_par_id = $1`, [alice]);
      expect(rows).toHaveLength(0);
    });
  });

  describe('GET /conversations/{id}/messages', () => {
    async function conversationAvecMessages() {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');
      const conv = (await call(alice, 'POST', '/conversations', { type: 'privee', participant_id: bob })).json();
      const messages: string[] = [];
      for (let i = 1; i <= 5; i++) {
        messages.push(await message(conv.id, i % 2 ? alice : bob, `2026-12-01 10:00:00.10000${i}+00`));
      }
      // Deux messages à la même date : départagés par l'id.
      const memeDate = [
        await message(conv.id, alice, '2026-12-01 10:00:00.200000+00'),
        await message(conv.id, alice, '2026-12-01 10:00:00.200000+00'),
      ].sort();
      return { alice, bob, conv, messages: [...messages, ...memeDate] };
    }

    it('renvoie les derniers messages dans l’ordre croissant, puis remonte sans doublon ni trou', async () => {
      const { alice, conv, messages } = await conversationAvecMessages();

      let page = (await call(alice, 'GET', `/conversations/${conv.id}/messages?limit=3`)).json();
      expect(ids(page)).toEqual(messages.slice(-3));
      expect(page.has_more).toBe(true);
      expect(page.items[0].envoye_le).toBe('2026-12-01T10:00:00.100005Z');
      expect(page.items[0].id_envoi_client).toMatch(/^[0-9a-f-]{36}$/);

      const vus = ids(page);
      while (page.has_more) {
        page = (await call(alice, 'GET', `/conversations/${conv.id}/messages?limit=3&before=${vus[0]}`)).json();
        vus.unshift(...ids(page));
      }
      expect(vus).toEqual(messages);
    });

    it("accepte l'identifiant de conversation en majuscules avec un curseur", async () => {
      const { alice, conv, messages } = await conversationAvecMessages();

      const reponse = await call(
        alice,
        'GET',
        `/conversations/${conv.id.toUpperCase()}/messages?limit=2&before=${messages[3]!.toUpperCase()}`,
      );
      expect(reponse.statusCode).toBe(200);
      expect(ids(reponse.json())).toEqual(messages.slice(1, 3));
    });

    it('avance avec after et signale la fin', async () => {
      const { alice, conv, messages } = await conversationAvecMessages();

      const page = (await call(alice, 'GET', `/conversations/${conv.id}/messages?limit=3&after=${messages[1]}`)).json();
      expect(ids(page)).toEqual(messages.slice(2, 5));
      expect(page.has_more).toBe(true);

      const fin = (await call(alice, 'GET', `/conversations/${conv.id}/messages?after=${messages.at(-1)}`)).json();
      expect(fin).toEqual({ items: [], has_more: false });
    });

    it('refuse before et after ensemble, et un curseur inconnu ou étranger', async () => {
      const { alice, conv, messages } = await conversationAvecMessages();
      const autre = await conversationAvecMessages();

      const conflit = await call(alice, 'GET', `/conversations/${conv.id}/messages?before=${messages[1]}&after=${messages[0]}`);
      expect(conflit.statusCode).toBe(400);
      expect(conflit.json().code).toBe('cursor_conflict');

      for (const curseur of [autre.messages[0], '00000000-0000-4000-8000-000000000000']) {
        const reponse = await call(alice, 'GET', `/conversations/${conv.id}/messages?before=${curseur}`);
        expect(reponse.statusCode).toBe(400);
        expect(reponse.json().code).toBe('invalid_cursor');
      }
    });

    it("répond 404 à qui n'a pas accès à la conversation", async () => {
      const { conv } = await conversationAvecMessages();
      const carol = await utilisateur('Carol');

      const reponse = await call(carol, 'GET', `/conversations/${conv.id}/messages`);
      expect(reponse.statusCode).toBe(404);
    });

    it("dans un groupe, ne montre que les messages envoyés depuis l'entrée du membre (à la microseconde)", async () => {
      const alice = await utilisateur('Alice');
      const carol = await utilisateur('Carol');
      const groupe = (await call(alice, 'POST', '/conversations', { type: 'groupe', titre: 'Promo' })).json();
      await pool.query(
        `INSERT INTO adhesions (conversation_id, utilisateur_id, role, entree_le)
         VALUES ($1, $2, 'membre', '2026-12-01 10:00:00.300500+00')`,
        [groupe.id, carol],
      );
      const avant = await message(groupe.id, alice, '2026-12-01 10:00:00.300400+00');
      const apres = await message(groupe.id, alice, '2026-12-01 10:00:00.300600+00');

      const page = (await call(carol, 'GET', `/conversations/${groupe.id}/messages`)).json();
      expect(page).toMatchObject({ has_more: false });
      expect(ids(page)).toEqual([apres]);

      const curseurAvant = await call(carol, 'GET', `/conversations/${groupe.id}/messages?after=${avant}`);
      expect(curseurAvant.json().code).toBe('invalid_cursor');
    });
  });

  describe('GET /conversations', () => {
    it('trie par dernière activité, compte les non-lus et pagine avec un curseur', async () => {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');
      const privee = (await call(alice, 'POST', '/conversations', { type: 'privee', participant_id: bob })).json();
      const groupes: string[] = [];
      for (const titre of ['G1', 'G2', 'G3']) {
        groupes.push((await call(alice, 'POST', '/conversations', { type: 'groupe', titre })).json().id);
      }
      // La conversation privée a le message le plus récent : elle passe en tête.
      const lu = await message(privee.id, bob, '2999-01-01 10:00:00+00');
      await message(privee.id, bob, '2999-01-01 10:00:01+00'); // non lu
      await message(privee.id, alice, '2999-01-01 10:00:02+00'); // ses propres messages ne comptent pas
      await pool.query(
        `INSERT INTO suivis_conversation (conversation_id, utilisateur_id, dernier_message_lu_id) VALUES ($1, $2, $3)`,
        [privee.id, alice, lu],
      );

      const tous: Array<{ id: string; non_lus: number; dernier_message: { auteur_id: string } | null }> = [];
      let curseur: string | null = null;
      let pages = 0;
      do {
        const suite: string = curseur ? `&cursor=${encodeURIComponent(curseur)}` : '';
        const page = (await call(alice, 'GET', `/conversations?limit=2${suite}`)).json();
        tous.push(...page.items);
        curseur = page.next_cursor;
        pages++;
      } while (curseur && pages < 5);

      expect(pages).toBe(2);
      expect(tous.map((c) => c.id)).toEqual([privee.id, ...groupes.reverse()]);
      expect(tous[0]).toMatchObject({ non_lus: 1, dernier_message: { auteur_id: alice } });
    });

    it('filtre par type et exclut les anciennes archives de la liste des salons', async () => {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');
      const privee = (await call(alice, 'POST', '/conversations', { type: 'privee', participant_id: bob })).json();
      const groupe = (await call(alice, 'POST', '/conversations', { type: 'groupe', titre: 'G' })).json();
      await pool.query(`UPDATE conversations SET archivee_le = now() WHERE id = $1`, [privee.id]);

      for (const path of ['/conversations', '/conversations?archived=true']) {
        const response = await call(alice, 'GET', path);
        expect(response.statusCode).toBe(200);
        expect(ids(response.json())).toEqual([groupe.id]);
      }
      const historique = (await call(alice, 'GET', '/conversations/' + privee.id)).json();
      expect(historique.archivee_le).toEqual(expect.any(String));
      const groupes = (await call(alice, 'GET', '/conversations?type=groupe')).json();
      expect(groupes.items).toHaveLength(1);

      const premiere = (await call(alice, 'GET', '/conversations?limit=1&type=groupe')).json();
      expect(premiere.next_cursor).toBeNull();
      await call(alice, 'POST', '/conversations', { type: 'groupe', titre: 'G2' });
      const curseur = (await call(alice, 'GET', '/conversations?limit=1')).json().next_cursor;
      const contenu = JSON.parse(Buffer.from(curseur, 'base64url').toString('utf8'));
      expect(contenu.f).toBe('*:false');
      const archiveCursor = Buffer.from(JSON.stringify({ ...contenu, f: '*:true' })).toString('base64url');
      expect((await call(alice, 'GET', `/conversations?cursor=${archiveCursor}`)).json().code).toBe('invalid_cursor');
      const autreFiltre = await call(alice, 'GET', `/conversations?type=groupe&cursor=${encodeURIComponent(curseur)}`);
      expect(autreFiltre.statusCode).toBe(400);
      expect(autreFiltre.json().code).toBe('invalid_cursor');
    });
  });
});
