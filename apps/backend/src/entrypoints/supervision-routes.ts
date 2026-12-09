import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { isActiveAdministrator } from '../modules/identity/index.js';
import { getPool, type ConnectionSource } from '../shared/index.js';

const SESSION_PATH = '/api/v1/admin/supervision/session';
const GRAFANA_PATH = '/admin/supervision/';
const COOKIE_NAME = '__Host-senzio-supervision';
const SESSION_SECONDS = 60 * 60;
const FORBIDDEN = 'Cette action exige un compte administrateur actif.';

function sessionCookie(headers?: string): string {
  const prefix = COOKIE_NAME + '=';
  return headers?.split(';').map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(prefix))
    ?.slice(prefix.length) ?? '';
}

function setSessionCookie(value: string, lifetime: number): string {
  return `${COOKIE_NAME}=${value}; Path=/; Max-Age=${lifetime}; Secure; HttpOnly; SameSite=Strict`;
}

export async function supervisionRoutes(app: FastifyInstance, options: { db?: ConnectionSource }) {
  // Sessions opaques et temporaires. Un redémarrage du backend invalide les sessions en cours.
  const sessions = new Map<string, { userId: string; expiresAt: number }>();
  const db = () => options.db ?? getPool();

  app.addHook('onRequest', async (_request, reply) => { reply.header('Cache-Control', 'no-store'); });

  app.post(SESSION_PATH, async (request, reply) => {
    const user = request.auth.user;
    if (user.rolePlateforme !== 'administrateur' || user.etatCompte !== 'actif') {
      return reply.code(403).send({ statusCode: 403, error: 'Forbidden', code: 'admin_required', message: FORBIDDEN });
    }

    const now = Date.now();
    for (const [token, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(token);
    }
    sessions.delete(sessionCookie(request.headers.cookie));
    const token = randomBytes(32).toString('base64url');
    sessions.set(token, { userId: user.id, expiresAt: now + SESSION_SECONDS * 1000 });
    return reply.header('Set-Cookie', setSessionCookie(token, SESSION_SECONDS)).send({ url: GRAFANA_PATH });
  });

  app.delete(SESSION_PATH, async (request, reply) => {
    sessions.delete(sessionCookie(request.headers.cookie));
    return reply.header('Set-Cookie', setSessionCookie('', 0)).code(204).send();
  });

  // Traefik interroge cette route interne avant de transmettre une requête à Grafana.
  app.get('/internal/supervision/auth', { config: { supervisionCookieAuth: true } }, async (request, reply) => {
    const token = sessionCookie(request.headers.cookie);
    const session = sessions.get(token);
    if (!session || session.expiresAt <= Date.now()) {
      sessions.delete(token);
      return reply.code(401).type('text/plain').send(
        'Ouvre Grafana depuis Administration dans Senzio pour démarrer ou renouveler ta session.',
      );
    }
    if (!await isActiveAdministrator(db(), session.userId)) {
      sessions.delete(token);
      return reply.code(403).type('text/plain').send(FORBIDDEN);
    }
    if (!sessions.has(token) || session.expiresAt <= Date.now()) return reply.code(401).send();

    return reply.header('X-WEBAUTH-USER', `senzio-${session.userId}`).code(204).send();
  });
}
