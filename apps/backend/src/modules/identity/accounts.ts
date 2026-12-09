import { withTransaction, type ConnectionSource, type Queryable } from '../../shared/index.js';
import { getContactIds } from '../rooms/index.js';
import type { Utilisateur } from './repository.js';

export interface AccountUpdate {
  role?: Utilisateur['rolePlateforme'];
  etat_compte?: Utilisateur['etatCompte'];
}

interface AccountFilters extends AccountUpdate {
  q?: string;
  after?: string;
  limit: number;
}

interface DirectoryProfile {
  id: string;
  prenom: string;
  nom: string;
  email: string | null;
  avatar_file_id?: string | null;
  nom_affiche?: string | null;
}

interface Account extends DirectoryProfile, Required<AccountUpdate> {}

export class AccountError extends Error {
  constructor(readonly code: 'admin_required' | 'account_not_found' | 'own_account', message: string) {
    super(message);
  }
}

export function requireAdministrator(user: Utilisateur) {
  if (user.rolePlateforme !== 'administrateur' || user.etatCompte !== 'actif') {
    throw new AccountError('admin_required', 'Cette action exige un compte administrateur actif.');
  }
}

export async function isActiveAdministrator(db: Queryable, userId: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM utilisateurs WHERE id = $1 AND role_plateforme = 'administrateur' AND etat_compte = 'actif'`,
    [userId],
  );
  return rows.length > 0;
}

export async function listAccounts(db: Queryable, filters: AccountFilters, administrator: boolean, viewerId?: string) {
  const contacts = viewerId ? [viewerId, ...await getContactIds(db, viewerId)] : [];
  const { rows } = await db.query<Account>(
    `SELECT id, prenom, nom, email, role_plateforme AS role, etat_compte, nom_affiche,
            CASE WHEN id = ANY($6::uuid[]) THEN avatar_fichier_id END AS avatar_file_id
       FROM utilisateurs
      WHERE ($1::uuid IS NULL OR id > $1)
        AND ($2::text IS NULL OR strpos(lower(concat_ws(' ', prenom, nom, email, nom_affiche)), lower($2)) > 0)
        AND ($3::text IS NULL OR role_plateforme = $3)
        AND ($4::text IS NULL OR etat_compte = $4)
      ORDER BY id
      LIMIT $5`,
    [filters.after ?? null, filters.q?.trim() || null, administrator ? filters.role ?? null : null,
      administrator ? filters.etat_compte ?? null : 'actif', filters.limit + 1, contacts],
  );
  const page = rows.slice(0, filters.limit);
  return {
    items: administrator ? page.map(({ avatar_file_id: _avatar, nom_affiche: _displayName, ...item }) => item)
      : page.map(({ id, prenom, nom, email, nom_affiche, avatar_file_id }) =>
        ({ id, prenom, nom, email, ...(nom_affiche && { nom_affiche }), ...(avatar_file_id && { avatar_file_id }) })),
    next_cursor: rows.length > filters.limit ? page.at(-1)!.id : null,
  };
}

export async function updateAccount(db: ConnectionSource, actorId: string, userId: string, update: AccountUpdate) {
  return withTransaction(async (tx) => {
    // Relit le rôle sous verrou. Deux administrateurs qui se rétrogradent en même temps
    // ne peuvent pas tous les deux agir avec le rôle lu avant la première modification.
    await tx.query('SELECT pg_advisory_xact_lock($1)', [7_301_002]);
    if (!await isActiveAdministrator(tx, actorId)) {
      throw new AccountError('admin_required', 'Cette action exige un compte administrateur actif.');
    }
    if (actorId.toLowerCase() === userId.toLowerCase() &&
        (update.role === 'membre' || update.etat_compte === 'suspendu')) {
      throw new AccountError('own_account', 'Un administrateur ne peut pas retirer ses propres droits ou se suspendre.');
    }

    const { rows } = await tx.query<Account>(
      `UPDATE utilisateurs
          SET role_plateforme = COALESCE($2::text, role_plateforme),
              etat_compte = COALESCE($3::text, etat_compte)
        WHERE id = $1
        RETURNING id, prenom, nom, email, role_plateforme AS role, etat_compte`,
      [userId, update.role ?? null, update.etat_compte ?? null],
    );
    if (!rows[0]) throw new AccountError('account_not_found', 'Utilisateur introuvable.');
    return rows[0];
  }, db);
}
