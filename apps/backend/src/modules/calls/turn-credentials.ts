import { createHmac } from 'node:crypto';

const TURN_TTL_SECONDS = 3600;
const DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

export type IssueTurnCredentials = (userId: string) => {
  username: string;
  credential: string;
  ttl: number;
  uris: string[];
};

/** Configure la signature TURN REST avec le même secret que coturn. */
export function createTurnCredentialsIssuer(secret?: string, domain?: string): IssueTurnCredentials | undefined {
  if (!secret && !domain) return undefined;
  if (!secret || secret.length !== 64 || /[^a-f0-9]/i.test(secret)) {
    throw new Error('TURN_HMAC_SECRET doit contenir 64 caractères hexadécimaux.');
  }
  if (!domain || domain.trim() !== domain || !DOMAIN.test(domain)) {
    throw new Error('TURN_DOMAIN doit être un nom d’hôte sans protocole ni port.');
  }

  return (userId) => {
    const expiresAt = Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS;
    // Un pseudonyme stable permet à coturn d'appliquer le quota par utilisateur.
    const quotaAlias = createHmac('sha256', secret).update('senzio:turn:quota:').update(userId).digest('base64url');
    const turnLogin = `${expiresAt}:${quotaAlias}`;
    return {
      username: turnLogin,
      // Le mode use-auth-secret de coturn attend le HMAC-SHA1 du nom TURN public.
      credential: createHmac('sha1', secret).update(turnLogin).digest('base64'),
      ttl: TURN_TTL_SECONDS,
      uris: [
        `stun:${domain}:3478`,
        `turn:${domain}:3478?transport=udp`,
        `turn:${domain}:3478?transport=tcp`,
      ],
    };
  };
}
