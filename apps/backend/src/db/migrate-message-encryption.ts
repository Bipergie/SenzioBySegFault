import type pg from 'pg';
import { encryptMessageText, messageKeyFingerprint } from '../shared/message-encryption.js';

const BATCH_SIZE = 500;
type LegacyMessage = { id: string; texte: string };

/** Chiffre l'historique sous le même verrou et dans la même transaction que le changement de schéma. */
export async function migrateMessageEncryption(client: pg.ClientBase, sql: string): Promise<void> {
  const fingerprint = messageKeyFingerprint();
  await client.query('LOCK TABLE messages IN ACCESS EXCLUSIVE MODE');
  await client.query('CREATE TEMP TABLE migration_textes_chiffres (id uuid PRIMARY KEY, texte bytea NOT NULL) ON COMMIT DROP');

  let after: string | null = null;
  for (;;) {
    const { rows }: pg.QueryResult<LegacyMessage> = await client.query<LegacyMessage>(
      `SELECT id, texte FROM messages
       WHERE ($1::uuid IS NULL OR id > $1) AND texte IS NOT NULL ORDER BY id LIMIT $2`,
      [after, BATCH_SIZE],
    );
    if (rows.length === 0) break;

    await client.query(
      'INSERT INTO pg_temp.migration_textes_chiffres (id, texte) SELECT * FROM unnest($1::uuid[], $2::bytea[])',
      [rows.map(({ id }) => id), rows.map(({ id, texte }) => encryptMessageText(texte, id))],
    );
    if (rows.length < BATCH_SIZE) break;
    after = rows[rows.length - 1].id;
  }

  await client.query(sql);
  await client.query('INSERT INTO chiffrement_messages (empreinte_cle) VALUES ($1)', [fingerprint]);
}
