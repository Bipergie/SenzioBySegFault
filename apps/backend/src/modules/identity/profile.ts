import { withTransaction, type ConnectionSource } from '../../shared/index.js';
import { AccountError } from './accounts.js';

export const presenceOptions = ['all', 'hidden'] as const;
export type PresenceVisibility = typeof presenceOptions[number];

export interface ProfileUpdate {
  presence_visibility?: PresenceVisibility;
  avatar_file_id?: string | null;
  nom_affiche?: string | null;
}

export function updateProfile(db: ConnectionSource, userId: string, update: ProfileUpdate) {
  return withTransaction(async (tx) => {
    if (update.avatar_file_id) {
      const file = await tx.query(
        `SELECT id FROM fichiers WHERE id = $1 AND televerse_par_id = $2
            AND usage = 'avatar' AND etat = 'valide' FOR UPDATE`,
        [update.avatar_file_id, userId],
      );
      if (!file.rowCount) throw new AccountError('account_not_found', 'Photo de profil introuvable.');
    }

    const { rows } = await tx.query<Required<ProfileUpdate> & { previous_visibility: PresenceVisibility }>(
      `WITH previous AS (
         SELECT presence_visibility FROM utilisateurs WHERE id = $1 AND etat_compte = 'actif' FOR UPDATE
       )
       UPDATE utilisateurs u SET
          presence_visibility = COALESCE($2::text, u.presence_visibility),
          avatar_fichier_id = CASE WHEN $3::boolean THEN $4::uuid ELSE u.avatar_fichier_id END,
          nom_affiche = CASE WHEN $5::boolean THEN $6::text ELSE u.nom_affiche END
        FROM previous WHERE u.id = $1
        RETURNING u.presence_visibility, u.avatar_fichier_id AS avatar_file_id, u.nom_affiche,
                  previous.presence_visibility AS previous_visibility`,
      [userId, update.presence_visibility ?? null, 'avatar_file_id' in update, update.avatar_file_id ?? null,
        'nom_affiche' in update, update.nom_affiche?.trim() ?? null],
    );
    if (!rows[0]) throw new AccountError('account_not_found', 'Utilisateur introuvable.');
    const { previous_visibility, ...profile } = rows[0];
    return { profile, previous_visibility };
  }, db);
}
