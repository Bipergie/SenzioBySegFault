// Test d'intégration du schéma : nécessite une base PostgreSQL vide ou déjà migrée.
//   docker compose up -d postgres
//   TEST_DATABASE_URL=postgres://senzio:senzio@localhost:5432/senzio npm test
// Sans TEST_DATABASE_URL, la suite est ignorée.
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db/migrate.js';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('schéma PostgreSQL (DB-01)', () => {
  const client = new pg.Client({ connectionString: url });

  beforeAll(async () => {
    await client.connect();
    await migrate(client);
  });

  afterAll(async () => {
    await client.end();
  });

  // Chaque test tourne dans une transaction annulée : la base reste propre.
  beforeEach(async () => {
    await client.query('BEGIN');
  });
  afterEach(async () => {
    await client.query('ROLLBACK');
  });

  const ok = (sql: string, params: unknown[] = []) => client.query(sql, params);

  /** Vérifie qu'une requête est refusée par la contrainte attendue (sans casser la transaction). */
  async function refusee(contrainte: string, sql: string, params: unknown[] = []) {
    await client.query('SAVEPOINT tentative');
    await expect(client.query(sql, params)).rejects.toMatchObject({ constraint: contrainte });
    await client.query('ROLLBACK TO SAVEPOINT tentative');
  }

  async function utilisateur(prenom: string): Promise<string> {
    const { rows } = await ok(
      `INSERT INTO utilisateurs (entra_tenant_id, entra_object_id, prenom, nom)
       VALUES (gen_random_uuid(), gen_random_uuid(), $1, 'Test') RETURNING id`,
      [prenom],
    );
    return rows[0].id;
  }

  /** Conversation privée : la paire est ordonnée (participant_1_id < participant_2_id). */
  async function conversationPrivee(a: string, b: string): Promise<string> {
    const [p1, p2] = [a, b].sort();
    const { rows } = await ok(
      `INSERT INTO conversations (type, creee_par_id, participant_1_id, participant_2_id)
       VALUES ('privee', $1, $2, $3) RETURNING id`,
      [a, p1, p2],
    );
    return rows[0].id;
  }

  async function groupe(proprietaire: string): Promise<string> {
    const { rows } = await ok(
      `INSERT INTO conversations (type, titre, creee_par_id) VALUES ('groupe', 'Promo A3', $1) RETURNING id`,
      [proprietaire],
    );
    return rows[0].id;
  }

  async function message(conversationId: string, auteurId: string): Promise<string> {
    const { rows } = await ok(
      `INSERT INTO messages (conversation_id, auteur_id, texte, id_envoi_client)
       VALUES ($1, $2, 'Salut', gen_random_uuid()) RETURNING id`,
      [conversationId, auteurId],
    );
    return rows[0].id;
  }

  it('est idempotent : relancer la migration ne réapplique rien', async () => {
    const result = await migrate(client);
    expect(result.applied).toEqual([]);
    expect(result.skipped).toContain('0001_schema_initial.sql');
  });

  it('identifie un compte par le couple tenant + objet Entra', async () => {
    const tenant = '11111111-1111-1111-1111-111111111111';
    const oid = '22222222-2222-2222-2222-222222222222';
    const insert = `INSERT INTO utilisateurs (entra_tenant_id, entra_object_id, prenom, nom)
                    VALUES ($1, $2, 'Alice', 'Martin')`;
    await ok(insert, [tenant, oid]);
    await refusee('utilisateurs_identite_entra_unique', insert, [tenant, oid]);
  });

  it('impose une paire privée ordonnée, distincte et unique', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const [p1, p2] = [alice, bob].sort();
    await conversationPrivee(alice, bob);

    const insert = `INSERT INTO conversations (type, creee_par_id, participant_1_id, participant_2_id)
                    VALUES ('privee', $1, $2, $3)`;
    await refusee('conversations_paire_privee_unique', insert, [alice, p1, p2]);
    await refusee('conversations_forme_check', insert, [alice, p2, p1]); // ordre inversé
    await refusee('conversations_forme_check', insert, [alice, alice, alice]); // même personne
  });

  it('exige un titre pour un groupe', async () => {
    const alice = await utilisateur('Alice');
    await refusee(
      'conversations_forme_check',
      `INSERT INTO conversations (type, creee_par_id) VALUES ('groupe', $1)`,
      [alice],
    );
  });

  it('autorise une seule adhésion ouverte et un seul propriétaire actif par groupe', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const groupeId = await groupe(alice);
    const adherer = `INSERT INTO adhesions (conversation_id, utilisateur_id, role) VALUES ($1, $2, $3)`;

    await ok(adherer, [groupeId, alice, 'proprietaire']);
    await refusee('adhesions_proprietaire_unique', adherer, [groupeId, bob, 'proprietaire']);
    await ok(adherer, [groupeId, bob, 'membre']);
    await refusee('adhesions_ouverte_unique', adherer, [groupeId, bob, 'membre']);

    // Après un départ, Bob peut revenir : nouvelle période d'adhésion.
    await ok(`UPDATE adhesions SET sortie_le = now() WHERE conversation_id = $1 AND utilisateur_id = $2`, [
      groupeId,
      bob,
    ]);
    await ok(adherer, [groupeId, bob, 'membre']);
  });

  it('refuse une adhésion à une conversation privée et un appel dans un groupe', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const priveeId = await conversationPrivee(alice, bob);
    const groupeId = await groupe(alice);

    await refusee(
      'adhesions_conversation_fkey',
      `INSERT INTO adhesions (conversation_id, utilisateur_id) VALUES ($1, $2)`,
      [priveeId, bob],
    );
    await refusee(
      'appels_conversation_fkey',
      `INSERT INTO appels (conversation_id, initiateur_id, type_media) VALUES ($1, $2, 'audio')`,
      [groupeId, alice],
    );
  });

  it("rend l'envoi idempotent et garde les réponses dans la même conversation", async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const carol = await utilisateur('Carol');
    const conv1 = await conversationPrivee(alice, bob);
    const conv2 = await conversationPrivee(alice, carol);
    const idEnvoi = '33333333-3333-3333-3333-333333333333';
    const envoyer = `INSERT INTO messages (conversation_id, auteur_id, texte, id_envoi_client)
                     VALUES ($1, $2, 'Coucou', $3)`;

    await ok(envoyer, [conv1, alice, idEnvoi]);
    await refusee('messages_envoi_client_unique', envoyer, [conv1, alice, idEnvoi]);

    const original = await message(conv1, alice);
    await refusee(
      'messages_repond_a_fkey',
      `INSERT INTO messages (conversation_id, auteur_id, texte, id_envoi_client, repond_a_id)
       VALUES ($1, $2, 'Réponse', gen_random_uuid(), $3)`,
      [conv2, alice, original],
    );
  });

  it('garde le repère de lecture dans la même conversation', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const carol = await utilisateur('Carol');
    const conv1 = await conversationPrivee(alice, bob);
    const conv2 = await conversationPrivee(alice, carol);
    const msg = await message(conv1, alice);

    await refusee(
      'suivis_conversation_dernier_lu_fkey',
      `INSERT INTO suivis_conversation (conversation_id, utilisateur_id, dernier_message_lu_id) VALUES ($1, $2, $3)`,
      [conv2, alice, msg],
    );
  });

  it('accepte plusieurs emojis différents mais pas deux fois le même', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const msg = await message(await conversationPrivee(alice, bob), alice);
    const reagir = `INSERT INTO reactions (message_id, utilisateur_id, emoji) VALUES ($1, $2, $3)`;

    await ok(reagir, [msg, bob, '👍']);
    await ok(reagir, [msg, bob, '🎉']);
    await refusee('reactions_unique', reagir, [msg, bob, '👍']);
  });

  it('rattache une pièce jointe validée à un message de son téléverseur uniquement', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const msg = await message(await conversationPrivee(alice, bob), alice);
    const joindre = `INSERT INTO fichiers (televerse_par_id, message_id, usage, etat, valide_le, cle_objet, nom_original)
                     VALUES ($1, $2, 'piece_jointe', $3, $4, gen_random_uuid()::text, 'cours.pdf')`;

    await ok(joindre, [alice, msg, 'valide', new Date()]);
    await refusee('fichiers_message_fkey', joindre, [bob, msg, 'valide', new Date()]);
    await refusee('fichiers_piece_jointe_check', joindre, [alice, msg, 'en_attente', null]);
    // Retirée : acceptée seulement si elle avait été validée avant.
    await ok(joindre, [alice, msg, 'retire', new Date()]);
    await refusee('fichiers_piece_jointe_check', joindre, [alice, msg, 'retire', null]);
  });

  it("n'accepte comme avatar qu'un fichier téléversé par le propriétaire du profil", async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const { rows } = await ok(
      `INSERT INTO fichiers (televerse_par_id, usage, etat, valide_le, cle_objet, nom_original)
       VALUES ($1, 'avatar', 'valide', now(), gen_random_uuid()::text, 'photo.png') RETURNING id`,
      [alice],
    );
    const fichierId = rows[0].id;
    const choisir = `UPDATE utilisateurs SET avatar_fichier_id = $1 WHERE id = $2`;

    await ok(choisir, [fichierId, alice]);
    await refusee('utilisateurs_avatar_fichier_fkey', choisir, [fichierId, bob]);
  });

  it('enregistre un appel manqué sans heure de décroché', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const conv = await conversationPrivee(alice, bob);
    const appel = `INSERT INTO appels (conversation_id, initiateur_id, type_media, demarre_le, termine_le, issue)
                   VALUES ($1, $2, 'video', now() + $3::interval, now() + interval '30 seconds', $4)`;

    await ok(appel, [conv, alice, null, 'manque']);
    await refusee('appels_issue_demarrage_check', appel, [conv, alice, '1 second', 'manque']);
    await refusee('appels_issue_demarrage_check', appel, [conv, alice, null, 'abouti']);
  });

  it('refuse un appel terminé avant d’avoir été décroché', async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const conv = await conversationPrivee(alice, bob);
    const appel = `INSERT INTO appels (conversation_id, initiateur_id, type_media, demarre_le, termine_le, issue)
                   VALUES ($1, $2, 'audio', now() + $3::interval, now() + $4::interval, 'abouti')`;

    await ok(appel, [conv, alice, '5 seconds', '60 seconds']);
    await refusee('appels_fin_apres_demarrage_check', appel, [conv, alice, '60 seconds', '5 seconds']);
  });

  it("stocke les métriques QoS d'un appel", async () => {
    const alice = await utilisateur('Alice');
    const bob = await utilisateur('Bob');
    const conv = await conversationPrivee(alice, bob);
    const { rows } = await ok(
      `INSERT INTO appels (conversation_id, initiateur_id, type_media) VALUES ($1, $2, 'audio') RETURNING id`,
      [conv, alice],
    );
    const mesure = `INSERT INTO metriques_qos_appel (appel_id, utilisateur_id, via_relais_turn, rtt_ms, perte_paquets_pct)
                    VALUES ($1, $2, true, 42.5, $3)`;

    await ok(mesure, [rows[0].id, bob, 1.2]);
    await refusee('metriques_qos_appel_perte_check', mesure, [rows[0].id, bob, 140]);
  });
});
