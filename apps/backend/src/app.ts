import rateLimit from '@fastify/rate-limit';
import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from 'fastify';
import { Server } from 'socket.io';
import {
  AuthError,
  callRoutes,
  conversationRoutes,
  fileRoutes,
  identityRoutes,
  registerRestAuth,
  registerSocketAuth,
  registerSocketHandlers,
  userRoom,
  type Authenticate,
} from './entrypoints/index.js';
import { supervisionRoutes } from './entrypoints/supervision-routes.js';
import { registerMetrics, type MetricsOptions } from './metrics.js';
import type { IssueTurnCredentials } from './modules/calls/index.js';
import { cleanupAbandonedFiles, type FileStorage } from './modules/files/index.js';
import { closePool, getPool, type ConnectionSource } from './shared/index.js';
import { registerHttpTracing } from './tracing.js';

export interface AppOptions {
  /** Vérifie le jeton et renvoie le contexte utilisateur. Par défaut : tout est refusé (401). */
  authenticate?: Authenticate;
  /** Limite de requêtes par IP et par fenêtre, appliquée avant la vérification du jeton. */
  rateLimit?: { max: number; timeWindow: string | number };
  /**
   * À activer derrière un reverse proxy (Traefik, Nginx) pour que la limite s'applique à l'IP du client
   * et non à celle du proxy. Valeur de l'option `trustProxy` de Fastify (true, ou adresses / CIDR des proxys).
   */
  trustProxy?: boolean | string;
  /** Pool PostgreSQL des routes métier. Par défaut le pool partagé (DATABASE_URL). */
  db?: ConnectionSource;
  /** Événements Socket.IO autorisés par connexion et par fenêtre de 10 secondes (défaut : 100). */
  socketMaxEventsPer10s?: number;
  /** Écoute HTTP séparée pour les métriques internes de Prometheus. */
  metrics?: MetricsOptions;
  /** Active les spans HTTP quand le SDK OpenTelemetry est configuré. */
  traceRequests?: boolean;
  /** Génère les identifiants TURN. Sans configuration, seule la route TURN renvoie 503. */
  issueTurnCredentials?: IssueTurnCredentials;
  /** Stockage privé des fichiers. Les routes Fichiers renvoient 503 si absent. */
  fileStorage?: FileStorage;
  /** Active les sessions pour Grafana derrière le proxy de supervision. */
  supervisionEnabled?: boolean;
}

declare module 'fastify' {
  interface FastifyInstance {
    io: Server;
  }
}

const FILE_CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_RATE_LIMIT = { max: 100, timeWindow: '1 minute' };

class SenzioLogController extends LogController {
  override routeNotFound(request: FastifyRequest): void {
    if (this.isLogDisabled(request)) return;
    request.log.info({ method: request.method }, 'Route not found');
  }
}

const refuseTout: Authenticate = async () => {
  throw new AuthError(401, 'invalid_token', 'Authentification non configurée.');
};

/**
 * Construit l'application Fastify (sans la démarrer) pour pouvoir la tester.
 * Les modules métier (src/modules/*) seront enregistrés ici au fil des tickets.
 * Les routes métier exigent un jeton Entra. Socket.IO partage le même serveur HTTP.
 */
export function buildApp(options: AppOptions = {}): FastifyInstance {
  const authenticate = options.authenticate ?? refuseTout;
  const app = Fastify({
    logController: new SenzioLogController(),
    logger: process.env.NODE_ENV === 'test' ? false : {
      serializers: {
        req(request) {
          return { method: request.method, route: request.routeOptions?.url };
        },
      },
    },
    trustProxy: options.trustProxy ?? false,
  });

  if (options.traceRequests) registerHttpTracing(app);
  app.get('/health', async () => ({ status: 'ok' }));

  // Limite les requêtes par IP (global: false : c'est notre hook d'auth qui l'appelle, voir rest-auth.ts).
  app.register(rateLimit, { ...(options.rateLimit ?? DEFAULT_RATE_LIMIT), global: false });

  // app.after() : on attend que le plugin soit chargé pour disposer de createRateLimit().
  app.after(() => registerRestAuth(app, authenticate, app.createRateLimit()));

  // Routes métier, enregistrées après le hook d'authentification : request.auth est toujours défini.
  app.get('/api/v1/me', async (request, reply) => {
    const { id, prenom, nom, email, rolePlateforme, etatCompte, avatarFileId, presenceVisibility, displayName } = request.auth.user;
    reply.header('Cache-Control', 'no-store');
    return {
      id, prenom, nom, email, role: rolePlateforme, etat_compte: etatCompte,
      avatar_file_id: avatarFileId, presence_visibility: presenceVisibility, nom_affiche: displayName ?? null,
      ...(options.supervisionEnabled && rolePlateforme === 'administrateur' && etatCompte === 'actif'
        ? { supervision_enabled: true } : {}),
    };
  });

  const io = new Server(app.server);
  registerSocketAuth(io, authenticate, app.log);
  const realtime = registerSocketHandlers(io, {
    db: options.db,
    maxEventsPer10s: options.socketMaxEventsPer10s,
    logError: (err) => app.log.error(err),
  });
  app.register(conversationRoutes, {
    prefix: '/api/v1',
    currentUserId: (request) => request.auth.user.id,
    db: options.db,
    notifyRelationshipsChanged: realtime.relationshipsChanged,
    notifyReactionChanged: (update, users) => {
      if (users.length) io.to(users.map(userRoom)).emit('reactions_changed', update);
    },
    notifyConversationChanged: (id, users) => {
      if (users.length) io.to(users.map((user) => userRoom(user.toLowerCase()))).emit('conversation_changed', { conversation_id: id });
    },
  });

  app.register(callRoutes, {
    prefix: '/api/v1',
    issueTurnCredentials: options.issueTurnCredentials,
    db: options.db,
  });

  app.register(fileRoutes, { prefix: '/api/v1', db: options.db, storage: options.fileStorage });

  app.register(identityRoutes, {
    prefix: '/api/v1',
    db: options.db,
    notifyProfileChanged: realtime.profileChanged,
    disconnectUser: (id) => io.in(userRoom(id)).disconnectSockets(true),
  });
  if (options.supervisionEnabled) app.register(supervisionRoutes, { db: options.db });
  app.decorate('io', io);
  if (options.metrics) registerMetrics(app, io, options.metrics, options.db);
  const { fileStorage } = options;
  let cleanupTimer: ReturnType<typeof setInterval> | undefined;
  let cleanup: Promise<void> | undefined;
  if (fileStorage) {
    const logCleanupError = () => app.log.error('Échec du nettoyage des fichiers abandonnés.');
    app.addHook('onReady', async () => {
      cleanupTimer = setInterval(() => {
        cleanup ??= cleanupAbandonedFiles(options.db ?? getPool(), fileStorage, logCleanupError)
          .catch(logCleanupError).finally(() => { cleanup = undefined; });
      }, FILE_CLEANUP_INTERVAL_MS).unref();
    });
  }
  app.addHook('preClose', async () => { io.disconnectSockets(); });
  app.addHook('onClose', async () => {
    clearInterval(cleanupTimer);
    await io.close();
    await realtime.close();
    await cleanup;
    // Ferme les connexions PostgreSQL (le pool n'est créé qu'au premier usage).
    await closePool();
  });

  return app;
}
