import type { Queryable } from '../../shared/index.js';
import type { FileStorage } from './storage.js';

const BATCH_SIZE = 200;

/** Retire les fichiers sans message ni profil depuis plus de 24 heures. */
export async function cleanupAbandonedFiles(db: Queryable, storage: FileStorage, logError: (error: unknown) => void) {
  const { rows } = await db.query<{ id: string; cle_objet: string }>(
    `WITH expires AS (
       SELECT f.id FROM fichiers f
        WHERE f.message_id IS NULL
          AND COALESCE(f.valide_le, f.cree_le) <= now() - interval '24 hours'
          AND NOT EXISTS (SELECT 1 FROM utilisateurs u WHERE u.avatar_fichier_id = f.id)
        ORDER BY COALESCE(f.valide_le, f.cree_le), f.id LIMIT $1 FOR UPDATE SKIP LOCKED
     )
     UPDATE fichiers f SET etat = 'retire'
       FROM expires WHERE f.id = expires.id
       RETURNING f.id, f.cle_objet`,
    [BATCH_SIZE],
  );

  // Le retrait empêche tout rattachement pendant la suppression. Une panne laisse la
  // ligne en état « retire », pour reprendre la suppression au prochain passage.
  for (const { id, cle_objet } of rows) {
    try {
      await storage.remove(cle_objet);
      await db.query("DELETE FROM fichiers WHERE id = $1 AND etat = 'retire' AND message_id IS NULL", [id]);
    } catch (error) {
      logError(error);
    }
  }
}
