import type { FastifyInstance, FastifyRequest } from 'fastify';
import { bearerToken, type Authenticate, type UserContext } from './authenticate.js';
import { AuthError } from './token-verifier.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Cette route vérifie elle-même son cookie de session, sans jeton Entra. */
    supervisionCookieAuth?: true;
  }

  interface FastifyRequest {
    /** Défini sur toute route protégée, une fois le jeton validé. */
    auth: UserContext;
  }
}

/** Routes accessibles sans jeton. Tout le reste est protégé par défaut. */
const PUBLIC_PATHS = new Set(['/health']);

/** Résultat de `fastify.createRateLimit()` (@fastify/rate-limit), limité à ce dont on a besoin. */
export type CheckRateLimit = (request: FastifyRequest) => Promise<{
  isAllowed: boolean;
  isExceeded?: boolean;
  ttlInSeconds?: number;
}>;

/**
 * Hook REST : hors sondes et routes de supervision authentifiées par cookie, limite le débit
 * par IP, exige un jeton Entra valide et expose le contexte utilisateur dans `request.auth`.
 *
 * La limite est appliquée ICI, avant la vérification du jeton (JWKS + base de données), sur toutes les
 * requêtes, URL inconnues comprises. Le plugin @fastify/rate-limit en mode global ne conviendrait pas :
 * il s'accroche route par route, donc après ce hook, et ne couvre pas les 404.
 */
export function registerRestAuth(
  app: FastifyInstance,
  authenticate: Authenticate,
  checkRateLimit?: CheckRateLimit,
): void {
  app.decorateRequest('auth');

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0] ?? '';
    if (PUBLIC_PATHS.has(path) || request.routeOptions.config.supervisionCookieAuth) return;

    if (checkRateLimit) {
      const limit = await checkRateLimit(request);
      if (!limit.isAllowed && limit.isExceeded) {
        request.log.warn({
          event: 'security.rate_limited', transport: 'http', statusCode: 429, route: request.routeOptions.url,
        }, 'Limite de requêtes dépassée.');
        if (limit.ttlInSeconds !== undefined) reply.header('Retry-After', String(limit.ttlInSeconds));
        return reply.code(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          message: 'Trop de requêtes, réessayez plus tard.',
          code: 'rate_limited',
        });
      }
    }

    try {
      request.auth = await authenticate(bearerToken(request.headers.authorization));
    } catch (err) {
      if (!(err instanceof AuthError)) throw err;
      request.log.warn({
        event: 'security.auth_denied', transport: 'http', statusCode: err.statusCode,
        code: err.code, route: request.routeOptions.url,
      }, 'Authentification REST refusée.');
      if (err.statusCode === 401) reply.header('WWW-Authenticate', 'Bearer');
      return reply.code(err.statusCode).send({
        statusCode: err.statusCode,
        error: err.statusCode === 401 ? 'Unauthorized' : 'Forbidden',
        message: err.message,
        code: err.code,
      });
    }
  });
}
