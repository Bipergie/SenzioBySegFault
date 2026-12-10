import { randomUUID } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../../src/app.js';
import { migrate } from '../../src/db/migrate.js';
import { createAuthenticate, createTokenVerifier } from '../../src/entrypoints/index.js';
import type { FileStorage } from '../../src/modules/files/index.js';
import { CLIENT_ID, createEntraFixture, TENANT_ID } from './entra.js';

const schema = 'messenger_' + randomUUID().replaceAll('-', '');
const connectionString = process.env.TEST_DATABASE_URL;
process.env.MESSAGE_ENCRYPTION_KEY = randomBytes(32).toString('hex');
const admin = new pg.Client({ connectionString });
const db = new pg.Pool({ connectionString, options: '-c search_path=' + schema });
const files = new Map<string, { bytes: Buffer; contentType: string }>();
const fileStorage: FileStorage = {
  async put(key, object) { files.set(key, object); },
  async remove(key) { files.delete(key); },
  async sign(key) {
    const file = files.get(key);
    if (!file) throw new Error('Objet introuvable.');
    return {
      url: `data:${file.contentType};base64,${file.bytes.toString('base64')}`,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    };
  },
};

await admin.connect();
await admin.query('CREATE SCHEMA ' + schema);
const client = await db.connect();
try { await migrate(client); } finally { client.release(); }

const entra = await createEntraFixture();
const verifyToken = createTokenVerifier({ tenantId: TENANT_ID, clientId: CLIENT_ID, jwks: entra.jwks });
const authenticate = createAuthenticate({ db, verifyToken });
const app = buildApp({ db, authenticate, fileStorage, rateLimit: { max: 1_000, timeWindow: '1 minute' } });
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
const accounts = await Promise.all(['Alice', 'Bob', 'Charlie'].map(async (name) => {
  const objectId = randomUUID();
  const email = name + '@example.test';
  const token = await entra.sign({ oid: objectId, given_name: name, family_name: 'Senzio', email });
  return { token, name, email, objectId, id: (await authenticate(token)).user.id };
}));

let stopping = false;
async function close() {
  if (stopping) return;
  stopping = true;
  try {
    await app.close();
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  } finally {
    await admin.end();
    if (process.connected) process.disconnect();
  }
}

process.on('message', (message: { drop?: string; stop?: boolean }) => {
  if (message.stop) void close();
  if (message.drop) {
    for (const socket of app.io.sockets.sockets.values()) {
      // Une coupure ne laisse pas le transport attendre l'envoi des paquets en attente.
      if (socket.data.auth.user.id === message.drop) socket.conn.close(true);
    }
  }
});
process.on('disconnect', () => { void close(); });
process.send?.({ origin, accounts, tenantId: TENANT_ID, clientId: CLIENT_ID });
