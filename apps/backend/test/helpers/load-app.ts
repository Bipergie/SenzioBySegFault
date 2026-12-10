import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../../src/app.js';
import { migrate } from '../../src/db/migrate.js';
import { createAuthenticate, createTokenVerifier } from '../../src/entrypoints/index.js';
import { createTurnCredentialsIssuer } from '../../src/modules/calls/index.js';
import { createConversation, sendMessage } from '../../src/modules/rooms/index.js';
import { CLIENT_ID, createEntraFixture, TENANT_ID } from './entra.js';

const { TEST_DATABASE_URL, FIXTURES_FILE, TURN_HMAC_SECRET, TURN_DOMAIN, LOCAL_REST_MAX } = process.env;
process.env.MESSAGE_ENCRYPTION_KEY = randomBytes(32).toString('hex');
if (!TEST_DATABASE_URL || !FIXTURES_FILE || new URL(TEST_DATABASE_URL).hostname !== '127.0.0.1') {
  throw new Error('Renseigner TEST_DATABASE_URL (PostgreSQL local sur 127.0.0.1) et FIXTURES_FILE.');
}
const max = LOCAL_REST_MAX === undefined ? undefined : Number(LOCAL_REST_MAX);
if (max !== undefined && (!Number.isSafeInteger(max) || max < 1)) {
  throw new Error('LOCAL_REST_MAX doit être un entier positif.');
}
const schema = 'load_' + randomUUID().replaceAll('-', '');
const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
const db = new pg.Pool({ connectionString: TEST_DATABASE_URL, options: '-c search_path=' + schema });
const entra = await createEntraFixture();
const verifyToken = createTokenVerifier({ tenantId: TENANT_ID, clientId: CLIENT_ID, jwks: entra.jwks });
const authenticate = createAuthenticate({ db, verifyToken });
const app = buildApp({
  db,
  authenticate,
  rateLimit: max === undefined ? undefined : { max, timeWindow: '1 minute' },
  issueTurnCredentials: createTurnCredentialsIssuer(TURN_HMAC_SECRET, TURN_DOMAIN),
  metrics: { host: '127.0.0.1', port: Number(process.env.LOCAL_METRICS_PORT ?? 39464) },
});

await admin.connect();
try {
  await admin.query('CREATE SCHEMA ' + schema);
  const client = await db.connect();
  try { await migrate(client); } finally { client.release(); }

  const accounts = [];
  for (let index = 1; index <= 16; index++) {
    const token = await entra.sign({
      oid: randomUUID(),
      given_name: 'TEST-03',
      family_name: String(index),
      email: 'load-' + index + '@example.test',
    });
    accounts.push({ token, id: (await authenticate(token)).user.id });
  }
  const [owner, ...members] = accounts;
  const { conversation } = await createConversation(db, owner.id, {
    type: 'groupe',
    titre: 'TEST-03',
    member_ids: members.map(({ id }) => id),
  });
  for (let index = 1; index <= 100; index++) {
    await sendMessage(db, owner.id, {
      conversation_id: conversation.id,
      id_envoi_client: randomUUID(),
      texte: 'Message de test ' + index,
    });
  }
  const origin = await app.listen({ host: '127.0.0.1', port: Number(process.env.LOCAL_APP_PORT ?? 33034) });
  await writeFile(FIXTURES_FILE, JSON.stringify(accounts.map(({ token }) => ({
    token, conversationId: conversation.id,
  }))), { flag: 'wx', mode: 0o600 });
  console.log('Banc TEST-03 disponible sur ' + origin);
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
} finally {
  try {
    await app.close();
  } finally {
    try {
      await db.end();
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await admin.end();
    }
  }
}
