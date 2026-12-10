// Test d'intégration du contrôle d'accès (AUTH-03) : nécessite PostgreSQL, comme db-schema.test.ts.
//   TEST_DATABASE_URL=postgres://senzio:senzio@localhost:5432/senzio npm test
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';
import {
  canManageGroup,
  canPost,
  canRead,
  getConversationAccess,
  getVisibleMessage,
  isGroupOwner,
  visibleMessageCondition,
} from '../src/modules/rooms/index.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("contrôle d'accès aux conversations (AUTH-03)", () => {
  const db = new pg.Client({ connectionString: url });

  beforeAll(async () => {
    await db.connect();
    await migrate(db);
  });
  afterAll(async () => {
    await db.end();
  });
  // Chaque test tourne dans une transaction annulée : la base reste propre.
  beforeEach(async () => {
    await db.query('BEGIN');
  });
  afterEach(async () => {
    await db.query('ROLLBACK');
  });

  async function one(sql: string, params: unknown[] = []) {
    const { rows } = await db.query(sql, params);
    return rows[0];
  }

  async function utilisateur(prenom: string, etat = 'actif'): Promise<string> {
    return (
      await one(
        `INSERT INTO utilisateurs (entra_tenant_id, entra_object_id, prenom, nom, etat_compte)
         VALUES (gen_random_uuid(), gen_random_uuid(), $1, 'Test', $2) RETURNING id`,
        [prenom, etat],
      )
    ).id;
  }

  async function conversationPrivee(a: string, b: string): Promise<string> {
    const [p1, p2] = [a, b].sort();
    return (
      await one(
        `INSERT INTO conversations (type, creee_par_id, participant_1_id, participant_2_id)
         VALUES ('privee', $1, $2, $3) RETURNING id`,
        [a, p1, p2],
      )
    ).id;
  }

  async function groupe(proprietaire: string): Promise<string> {
    const id = (
      await one(
        `INSERT INTO conversations (type, titre, creee_par_id, creee_le)
         VALUES ('groupe', 'Promo A3', $1, now() - interval '10 days') RETURNING id`,
        [proprietaire],
      )
    ).id;
    await adherer(id, proprietaire, 'proprietaire', '10 days');
    return id;
  }

  /** Adhésion ouverte depuis `ilYa` (ex. '5 days'). */
  async function adherer(groupeId: string, userId: string, role = 'membre', ilYa = '10 days') {
    await db.query(
      `INSERT INTO adhesions (conversation_id, utilisateur_id, role, entree_le)
       VALUES ($1, $2, $3, now() - $4::interval)`,
      [groupeId, userId, role, ilYa],
    );
  }

  async function quitter(groupeId: string, userId: string, ilYa: string) {
    await db.query(
      `UPDATE adhesions SET sortie_le = now() - $3::interval
        WHERE conversation_id = $1 AND utilisateur_id = $2 AND sortie_le IS NULL`,
      [groupeId, userId, ilYa],
    );
  }

  /** Message envoyé il y a `ilYa`. */
  async function message(conversationId: string, auteurId: string, ilYa = '1 hour'): Promise<string> {
    return (
      await one(
        `INSERT INTO messages (conversation_id, auteur_id, id_envoi_client, envoye_le)
         VALUES ($1, $2, gen_random_uuid(), now() - $3::interval) RETURNING id`,
        [conversationId, auteurId, ilYa],
      )
    ).id;
  }

  describe('conversation privée', () => {
    it('est accessible aux deux participants, avec tout l’historique', async () => {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');
      const conv = await conversationPrivee(alice, bob);

      for (const user of [alice, bob]) {
        const access = await getConversationAccess(db, user, conv);
        expect(access).toMatchObject({ type: 'privee', role: null, archived: false });
        expect(canRead(access)).toBe(true);
        expect(canPost(access)).toBe(true);
        expect(canManageGroup(access)).toBe(false);
      }
    });

    it('est refusée à une personne hors de la paire', async () => {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');
      const carol = await utilisateur('Carol');
      const conv = await conversationPrivee(alice, bob);
      const msg = await message(conv, alice);

      expect(await getConversationAccess(db, carol, conv)).toBeNull();
      expect(await getVisibleMessage(db, carol, msg)).toBeNull();
    });

    it("ne donne aucun droit particulier à un administrateur de la plateforme", async () => {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');
      const admin = await utilisateur('Admin');
      await db.query(`UPDATE utilisateurs SET role_plateforme = 'administrateur' WHERE id = $1`, [admin]);
      const conv = await conversationPrivee(alice, bob);

      expect(await getConversationAccess(db, admin, conv)).toBeNull();
    });
  });

  describe('groupe', () => {
    it('donne leur rôle aux membres actifs', async () => {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');
      const grp = await groupe(alice);
      await adherer(grp, bob, 'admin', '3 days');

      const pourAlice = await getConversationAccess(db, alice, grp);
      expect(pourAlice).toMatchObject({ type: 'groupe', role: 'proprietaire' });
      expect(isGroupOwner(pourAlice)).toBe(true);

      const pourBob = await getConversationAccess(db, bob, grp);
      expect(pourBob).toMatchObject({ type: 'groupe', role: 'admin' });
      expect(canManageGroup(pourBob)).toBe(true);
      expect(isGroupOwner(pourBob)).toBe(false);
    });

    it('est refusé à un non-membre et à un ancien membre', async () => {
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');
      const carol = await utilisateur('Carol');
      const grp = await groupe(alice);
      await adherer(grp, bob, 'membre', '5 days');
      await quitter(grp, bob, '2 days');

      expect(await getConversationAccess(db, bob, grp)).toBeNull();
      expect(await getConversationAccess(db, carol, grp)).toBeNull();
    });

    it("après un retour, l'historique ne commence qu'à la dernière entrée", async () => {
      // Bob entre il y a 7 jours, quitte il y a 5 jours, revient il y a 3 jours.
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');
      const grp = await groupe(alice);
      await adherer(grp, bob, 'membre', '7 days');
      const pendantPremierePeriode = await message(grp, alice, '6 days');
      await quitter(grp, bob, '5 days');
      const pendantAbsence = await message(grp, alice, '4 days');
      await adherer(grp, bob, 'membre', '3 days');
      const apresRetour = await message(grp, alice, '1 day');

      expect(await getVisibleMessage(db, bob, pendantPremierePeriode)).toBeNull();
      expect(await getVisibleMessage(db, bob, pendantAbsence)).toBeNull();
      expect(await getVisibleMessage(db, bob, apresRetour)).toMatchObject({
        conversationId: grp,
        retracted: false,
      });
      // Alice, membre depuis le début, voit tout.
      expect(await getVisibleMessage(db, alice, pendantAbsence)).not.toBeNull();
    });

    it("compare l'entrée et l'envoi à la microseconde, même dans la même milliseconde", async () => {
      // Bob entre à 10:00:00.123900. Une Date JavaScript arrondirait à 10:00:00.123
      // et laisserait passer le message de 10:00:00.123100, envoyé avant son entrée.
      const alice = await utilisateur('Alice');
      const bob = await utilisateur('Bob');
      const grp = await groupe(alice);
      await db.query(
        `INSERT INTO adhesions (conversation_id, utilisateur_id, role, entree_le)
         VALUES ($1, $2, 'membre', '2026-01-05 10:00:00.123900+00')`,
        [grp, bob],
      );
      const envoi = async (instant: string) =>
        (
          await one(
            `INSERT INTO messages (conversation_id, auteur_id, id_envoi_client, envoye_le)
             VALUES ($1, $2, gen_random_uuid(), $3::timestamptz) RETURNING id`,
            [grp, alice, instant],
          )
        ).id;
      const avant = await envoi('2026-01-05 10:00:00.123100+00');
      const pile = await envoi('2026-01-05 10:00:00.123900+00');
      const apres = await envoi('2026-01-05 10:00:00.124000+00');

      // Message par message…
      expect(await getVisibleMessage(db, bob, avant)).toBeNull();
      expect(await getVisibleMessage(db, bob, pile)).not.toBeNull();
      expect(await getVisibleMessage(db, bob, apres)).not.toBeNull();

      // …et dans une requête d'historique qui utilise la même condition.
      const { rows } = await db.query(
        `SELECT m.id FROM messages m
          WHERE m.conversation_id = $2::uuid AND ${visibleMessageCondition('$1', 'm')}
          ORDER BY m.envoye_le, m.id`,
        [bob, grp],
      );
      expect(rows.map((r) => r.id)).toEqual([pile, apres]);
    });

    it('refuse un paramètre ou un alias SQL invalide', () => {
      expect(() => visibleMessageCondition('1; DROP TABLE messages')).toThrow();
      expect(() => visibleMessageCondition('$1', 'm; --')).toThrow();
    });

    it('un message retiré reste visible (il garde sa position)', async () => {
      const alice = await utilisateur('Alice');
      const grp = await groupe(alice);
      const msg = await message(grp, alice);
      await db.query(`UPDATE messages SET retire_le = now() WHERE id = $1`, [msg]);

      expect(await getVisibleMessage(db, alice, msg)).toMatchObject({ retracted: true });
    });
  });

  it("une conversation archivée reste lisible mais on ne peut plus y publier", async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const conv = await conversationPrivee(alice, bob);
    await db.query(`UPDATE conversations SET archivee_le = now() WHERE id = $1`, [conv]);

    const access = await getConversationAccess(db, alice, conv);
    expect(canRead(access)).toBe(true);
    expect(canPost(access)).toBe(false);
  });

  it("un compte suspendu n'a accès à rien", async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob', 'suspendu');
    const conv = await conversationPrivee(alice, bob);
    const msg = await message(conv, alice);

    expect(await getConversationAccess(db, bob, conv)).toBeNull();
    expect(await getVisibleMessage(db, bob, msg)).toBeNull();
  });

  it('refuse sans erreur un identifiant qui n’est pas un UUID', async () => {
    const alice = await utilisateur('Alice');

    expect(await getConversationAccess(db, alice, 'pas-un-uuid')).toBeNull();
    expect(await getConversationAccess(db, "' OR 1=1 --", alice)).toBeNull();
    expect(await getVisibleMessage(db, alice, '42')).toBeNull();
  });
});
