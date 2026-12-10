import 'dotenv/config';
import { buildApp } from './app.js';
import { createAuthenticate, createTokenVerifier } from './entrypoints/index.js';
import { closeInterruptedCalls, createTurnCredentialsIssuer } from './modules/calls/index.js';
import { createFileStorage } from './modules/files/index.js';
import { getPool } from './shared/index.js';
import { verifyMessageEncryptionKey } from './shared/message-encryption.js';
import { startTracing, traceDatabase } from './tracing.js';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Variable d'environnement manquante : ${name}`);
  return value;
}

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const tracing = startTracing();
const pool = getPool(); // Pool partagé, fermé par app.close().
const db = tracing ? traceDatabase(pool) : pool;
await verifyMessageEncryptionKey(db);

const authenticate = createAuthenticate({
  verifyToken: createTokenVerifier({
    tenantId: requireEnv('AZURE_TENANT_ID'),
    clientId: requireEnv('AZURE_API_CLIENT_ID'),
  }),
  db,
});

// Derrière Traefik / Nginx : TRUST_PROXY=true (ou liste d'adresses / CIDR des proxys de confiance),
// sinon la limite de débit s'appliquerait à l'IP du proxy et donc à tous les utilisateurs ensemble.
const trustProxy = process.env.TRUST_PROXY === 'true' ? true : process.env.TRUST_PROXY || false;

const metrics = process.env.METRICS_PORT ? {
  port: Number(process.env.METRICS_PORT),
  host: process.env.METRICS_HOST,
} : undefined;

const issueTurnCredentials = createTurnCredentialsIssuer(process.env.TURN_HMAC_SECRET, process.env.TURN_DOMAIN);
const fileStorage = createFileStorage(process.env);
const app = buildApp({
  authenticate, trustProxy, metrics, issueTurnCredentials, fileStorage, db, traceRequests: !!tracing,
  supervisionEnabled: process.env.GRAFANA_SUPERVISION_ENABLED === 'true',
});
app.addHook('onReady', () => closeInterruptedCalls(getPool()));
if (tracing) {
  app.addHook('onClose', async () => {
    await tracing.shutdown().catch(() => app.log.warn('Arrêt incomplet de l’export OTLP.'));
  });
}

app.listen({ port, host }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});

// Arrêt propre (Ctrl+C, `docker compose stop`) : app.close() termine les requêtes en cours
// et déclenche les hooks onClose, dont la fermeture du pool PostgreSQL.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    app.log.info(`${signal} reçu, arrêt du serveur`);
    app.close().then(
      () => process.exit(0),
      (err: unknown) => {
        app.log.error(err);
        process.exit(1);
      },
    );
  });
}
