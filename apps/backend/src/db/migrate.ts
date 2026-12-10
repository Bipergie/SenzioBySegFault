import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { verifyMessageEncryptionKey } from '../shared/message-encryption.js';
import { migrateMessageEncryption } from './migrate-message-encryption.js';

/** Dossier apps/backend/migrations, valable depuis src/ (tsx) comme depuis dist/ (build). */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

/** Verrou consultatif : empêche deux instances d'appliquer les migrations en même temps. */
const LOCK_ID = 7_301_001;

const MIGRATION_FILE = /^\d{4}_[a-z0-9_]+\.sql$/;
const MESSAGE_ENCRYPTION_MIGRATION = '0008_chiffrement_messages.sql';

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

interface Migration {
  name: string;
  sql: string;
  checksum: string;
}

async function loadMigrations(dir: string): Promise<Migration[]> {
  const names = (await readdir(dir)).filter((name) => MIGRATION_FILE.test(name)).sort();
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(join(dir, name), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
}

/**
 * Applique, dans l'ordre, les fichiers NNNN_nom.sql pas encore appliqués.
 * Chaque migration tourne dans sa propre transaction. Une migration déjà appliquée
 * ne doit plus être modifiée : on en ajoute une nouvelle.
 */
export async function migrate(client: pg.ClientBase, dir = MIGRATIONS_DIR): Promise<MigrationResult> {
  const migrations = await loadMigrations(dir);
  const result: MigrationResult = { applied: [], skipped: [] };

  await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS migrations_appliquees (
        nom          text        PRIMARY KEY,
        empreinte    text        NOT NULL,
        appliquee_le timestamptz NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query<{ nom: string; empreinte: string }>(
      'SELECT nom, empreinte FROM migrations_appliquees',
    );
    const done = new Map(rows.map((row) => [row.nom, row.empreinte]));

    for (const migration of migrations) {
      const checksum = done.get(migration.name);
      if (checksum !== undefined) {
        if (checksum !== migration.checksum) {
          throw new Error(
            `La migration ${migration.name} a été modifiée après avoir été appliquée. ` +
              'Ajoutez une nouvelle migration au lieu de modifier celle-ci.',
          );
        }
        if (migration.name === MESSAGE_ENCRYPTION_MIGRATION) await verifyMessageEncryptionKey(client);
        result.skipped.push(migration.name);
        continue;
      }

      await client.query('BEGIN');
      try {
        if (migration.name === MESSAGE_ENCRYPTION_MIGRATION) {
          await migrateMessageEncryption(client, migration.sql);
        } else {
          await client.query(migration.sql);
        }
        await client.query('INSERT INTO migrations_appliquees (nom, empreinte) VALUES ($1, $2)', [
          migration.name,
          migration.checksum,
        ]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Échec de la migration ${migration.name}`, { cause: err });
      }
      result.applied.push(migration.name);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
  }

  return result;
}
