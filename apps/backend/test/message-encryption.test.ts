import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { MIGRATIONS_DIR, migrate } from '../src/db/migrate.js';
import { getMessageJson } from '../src/modules/rooms/conversations.js';
import { decryptMessageText, verifyMessageEncryptionKey } from '../src/shared/message-encryption.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const migration = '0008_chiffrement_messages.sql';

describe.skipIf(!databaseUrl)('chiffrement des messages existants', () => {
  it('migre par lots, conserve les contenus et refuse une autre clé', async () => {
    const schema = 'test_chiffrement_' + randomUUID().replaceAll('-', '');
    const legacy = await mkdtemp(join(tmpdir(), 'senzio-migrations-'));
    const client = new pg.Client({ connectionString: databaseUrl });
    const text = 'Échange déjà enregistré 🔒\navec un saut de ligne.';
    try {
      await client.connect();
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET search_path TO ${schema}`);
      const files = (await readdir(MIGRATIONS_DIR)).filter((file) => file.endsWith('.sql') && file < migration);
      await Promise.all(files.map((file) => copyFile(join(MIGRATIONS_DIR, file), join(legacy, file))));
      await migrate(client, legacy);

      const { rows: [user] } = await client.query(`
        INSERT INTO utilisateurs (entra_tenant_id, entra_object_id, prenom, nom)
        VALUES (gen_random_uuid(), gen_random_uuid(), 'Ada', 'Test') RETURNING id`);
      const { rows: [conversation] } = await client.query(`
        INSERT INTO conversations (type, titre, creee_par_id) VALUES ('groupe', 'Test', $1) RETURNING id`,
      [user.id]);
      await client.query(`
        INSERT INTO messages (conversation_id, auteur_id, texte, id_envoi_client)
        SELECT $1::uuid, $2::uuid, $3::text, gen_random_uuid() FROM generate_series(1, 501)
        UNION ALL SELECT $1::uuid, $2::uuid, NULL, gen_random_uuid()`, [conversation.id, user.id, text]);

      vi.stubEnv('MESSAGE_ENCRYPTION_KEY', '');
      try {
        await expect(migrate(client)).rejects.toThrow(`Échec de la migration ${migration}`);
        await expect(client.query('SELECT count(texte)::int AS count FROM messages'))
          .resolves.toMatchObject({ rows: [{ count: 501 }] });
      } finally {
        vi.unstubAllEnvs();
      }

      expect((await migrate(client)).applied).toEqual([migration]);
      expect((await migrate(client)).skipped).toContain(migration);
      const { rows } = await client.query<{ id: string; texte_chiffre: Buffer | null }>(
        'SELECT id, texte_chiffre FROM messages ORDER BY texte_chiffre NULLS LAST',
      );
      const encrypted = rows.slice(0, -1);
      expect(encrypted).toHaveLength(501);
      expect(rows.at(-1)?.texte_chiffre).toBeNull();
      expect(new Set(encrypted.map((row) => row.texte_chiffre!.toString('hex'))).size).toBe(501);
      expect(encrypted.map((row) => decryptMessageText(row.texte_chiffre!, row.id)))
        .toEqual(Array(501).fill(text));
      expect(encrypted[0].texte_chiffre!.includes(Buffer.from(text))).toBe(false);
      await expect(client.query('SELECT texte FROM messages')).rejects.toMatchObject({ code: '42703' });
      await expect(getMessageJson(client, encrypted[0].id)).resolves.toMatchObject({ texte: text });
      expect(() => decryptMessageText(encrypted[0].texte_chiffre!, encrypted[1].id)).toThrow();

      vi.stubEnv('MESSAGE_ENCRYPTION_KEY', '2'.repeat(64));
      try {
        await expect(verifyMessageEncryptionKey(client)).rejects.toThrow('ne correspond pas');
      } finally {
        vi.unstubAllEnvs();
      }
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      await client.end();
      await rm(legacy, { recursive: true, force: true });
    }
  });
});
