import type { PresenceVisibility } from './profile.js';
import type { Db } from '../../shared/index.js';

export interface Utilisateur {
  id: string;
  entraTenantId: string;
  entraObjectId: string;
  prenom: string;
  nom: string;
  email: string | null;
  rolePlateforme: 'membre' | 'administrateur';
  etatCompte: 'actif' | 'suspendu';
  avatarFileId?: string | null;
  presenceVisibility?: PresenceVisibility;
  displayName?: string | null;
}

/** Identité telle que lue dans le jeton Entra ID (claims tid, oid, given_name, family_name, email). */
export interface EntraIdentity {
  tenantId: string;
  objectId: string;
  givenName?: string;
  familyName?: string;
  /** Claim « name » : sert uniquement de valeur de repli à la création si given_name est absent. */
  displayName?: string;
  email?: string;
}

interface Row {
  id: string;
  entra_tenant_id: string;
  entra_object_id: string;
  prenom: string;
  nom: string;
  email: string | null;
  role_plateforme: Utilisateur['rolePlateforme'];
  etat_compte: Utilisateur['etatCompte'];
  avatar_fichier_id?: string | null;
  presence_visibility?: PresenceVisibility;
  nom_affiche?: string | null;
}

/**
 * Crée l'utilisateur à la première connexion, sinon met à jour son profil (une seule requête).
 * Clé unique : (entra_tenant_id, entra_object_id). Un claim absent du jeton n'écrase jamais
 * une valeur déjà enregistrée ; il ne sert à remplir prenom / nom (NOT NULL) qu'à la création.
 */
export async function upsertFromEntra(db: Db, identity: EntraIdentity): Promise<Utilisateur> {
  const { rows } = await db.query<Row>(
    `INSERT INTO utilisateurs (entra_tenant_id, entra_object_id, prenom, nom, email)
     VALUES ($1, $2, COALESCE($3::text, $6::text), COALESCE($4::text, ''), $5::text)
     ON CONFLICT (entra_tenant_id, entra_object_id) DO UPDATE SET
       prenom = COALESCE($3::text, utilisateurs.prenom),
       nom    = COALESCE($4::text, utilisateurs.nom),
       email  = COALESCE($5::text, utilisateurs.email)
     RETURNING id, entra_tenant_id, entra_object_id, prenom, nom, email, role_plateforme, etat_compte, avatar_fichier_id, presence_visibility, nom_affiche`,
    [
      identity.tenantId,
      identity.objectId,
      identity.givenName ?? null,
      identity.familyName ?? null,
      identity.email ?? null,
      identity.displayName ?? 'Utilisateur',
    ],
  );
  const row = rows[0]!;
  return {
    id: row.id,
    entraTenantId: row.entra_tenant_id,
    entraObjectId: row.entra_object_id,
    prenom: row.prenom,
    nom: row.nom,
    email: row.email,
    rolePlateforme: row.role_plateforme,
    etatCompte: row.etat_compte,
    ...(row.avatar_fichier_id !== undefined && { avatarFileId: row.avatar_fichier_id }),
    ...(row.presence_visibility !== undefined && { presenceVisibility: row.presence_visibility }),
    ...(row.nom_affiche !== undefined && { displayName: row.nom_affiche }),
  };
}
