// Module Identité et accès — profils et rôles
// Interface publique du module : seul fichier importable par les autres modules.
import type { Db } from '../../shared/index.js';
import { upsertFromEntra, type EntraIdentity, type Utilisateur } from './repository.js';

export type { EntraIdentity, Utilisateur } from './repository.js';

export class AccountSuspendedError extends Error {
  constructor() {
    super('Ce compte est suspendu.');
    this.name = 'AccountSuspendedError';
  }
}

/**
 * À appeler à chaque connexion (requête REST ou handshake Socket.IO) :
 * crée ou met à jour la ligne `utilisateurs`, puis refuse les comptes suspendus.
 */
export async function syncUserFromEntra(db: Db, identity: EntraIdentity): Promise<Utilisateur> {
  const user = await upsertFromEntra(db, identity);
  if (user.etatCompte === 'suspendu') throw new AccountSuspendedError();
  return user;
}

export { AccountError, isActiveAdministrator, listAccounts, requireAdministrator, updateAccount, type AccountUpdate } from './accounts.js';

export { presenceOptions, updateProfile, type PresenceVisibility, type ProfileUpdate } from './profile.js';
