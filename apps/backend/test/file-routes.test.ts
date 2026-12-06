import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/db/migrate.js';
import { AuthError, type Authenticate } from '../src/entrypoints/index.js';
import { cleanupAbandonedFiles, createFileStorage, MAX_FILE_BYTES, type FileStorage } from '../src/modules/files/index.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const minioEndpoint = process.env.TEST_MINIO_ENDPOINT;
const pdf = Buffer.from('%PDF-1.5\n1 0 obj <</Type /Catalog>> endobj\n%%EOF\n');
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

describe.skipIf(!databaseUrl)('téléversement et téléchargement', () => {
  const db = new pg.Pool({ connectionString: databaseUrl });
  const actorIds: string[] = [];
  const tokens = new Set<string>();
  const bucket = `senzio-ext01-${randomUUID()}`;
  const authorize: Authenticate = async (token) => {
    if (!token || !tokens.has(token)) throw new AuthError(401, 'invalid_token', 'Jeton inconnu.');
    return { user: { id: token, prenom: 'Test', nom: 'Fichiers', email: null, rolePlateforme: 'membre', etatCompte: 'actif' } };
  };
  const objects = new Map<string, Buffer>();
  const provider: FileStorage = createFileStorage({
    MINIO_FILES_ENDPOINT: minioEndpoint,
    MINIO_FILES_BUCKET: bucket,
    MINIO_ROOT_USER: process.env.TEST_MINIO_ACCESS_KEY,
    MINIO_ROOT_PASSWORD: process.env.TEST_MINIO_SECRET_KEY,
  }) ?? {
    async put(key, { bytes }) { objects.set(key, bytes); },
    async remove(key) { objects.delete(key); },
    async sign(key) { return { url: `https://files.example.test/${key}`, expires_at: new Date().toISOString() }; },
  };
  const storage = {
    put: vi.fn(provider.put),
    remove: vi.fn(provider.remove),
    sign: vi.fn(provider.sign),
  };
  let app: FastifyInstance;
  let author: string;
  let member: string;
  let outsider: string;
  let room: string;
  let socket: Socket;

  async function actor() {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO utilisateurs (entra_tenant_id, entra_object_id, prenom, nom)
       VALUES (gen_random_uuid(), gen_random_uuid(), 'Test', 'Fichiers') RETURNING id`,
    );
    const id = rows[0].id;
    actorIds.push(id);
    tokens.add(id);
    return id;
  }

  async function group() {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/conversations',
      headers: { authorization: `Bearer ${author}` },
      payload: { type: 'groupe', titre: 'Dossier', member_ids: [member] },
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ id: string }>().id;
  }

  beforeAll(async () => {
    const client = await db.connect();
    try {
      await migrate(client);
    } finally {
      client.release();
    }
    app = buildApp({ db, authenticate: authorize, fileStorage: storage });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    [author, member, outsider] = await Promise.all([actor(), actor(), actor()]);
    room = await group();
    socket = io(address, { auth: { token: author }, transports: ['websocket'], reconnection: false });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
  });

  afterAll(async () => {
    socket?.disconnect();
    await app?.close();
    try {
      const { rows } = await db.query<{ cle_objet: string }>(
        'SELECT cle_objet FROM fichiers WHERE televerse_par_id = ANY($1::uuid[])', [actorIds],
      );
      for (const { cle_objet } of rows) await provider.remove(cle_objet);
      await db.query('UPDATE utilisateurs SET avatar_fichier_id = NULL WHERE id = ANY($1::uuid[])', [actorIds]);
      await db.query('DELETE FROM fichiers WHERE televerse_par_id = ANY($1::uuid[])', [actorIds]);
      await db.query('DELETE FROM conversations WHERE creee_par_id = ANY($1::uuid[])', [actorIds]);
      await db.query('DELETE FROM utilisateurs WHERE id = ANY($1::uuid[])', [actorIds]);
    } finally {
      await db.end();
    }
  });

  function upload(token: string | null, options: {
    bytes?: Buffer; type?: string; usage?: string; conversation?: string | null; name?: string;
  } = {}) {
    const { bytes = pdf, type = 'application/pdf', usage = 'piece_jointe', conversation = room,
      name = 'rapport été.pdf' } = options;
    const boundary = `senzio-${randomUUID()}`;
    const form = (field: string, value: string) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${field}"\r\n\r\n${value}\r\n`;
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
      bytes,
      Buffer.from('\r\n' + form('usage', usage) + (conversation ? form('conversation_id', conversation) : '') +
        `--${boundary}--\r\n`),
    ]);
    return app.inject({
      method: 'POST', url: '/api/v1/files', payload,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
  }

  function download(token: string, fileId: string) {
    return app.inject({ url: `/api/v1/files/${fileId}/download`, headers: { authorization: `Bearer ${token}` } });
  }

  function send(fileIds: string[], conversation = room, clientId = randomUUID()) {
    return socket.timeout(3000).emitWithAck('send_message', {
      conversation_id: conversation, id_envoi_client: clientId, file_ids: fileIds,
    });
  }

  it('retire les pièces jointes abandonnées et peut reprendre une suppression en échec', async () => {
    const attached = (await upload(author)).json<{ id: string }>();
    const abandoned = (await upload(author)).json<{ id: string }>();
    const recent = (await upload(author)).json<{ id: string }>();
    const avatar = (await upload(member, { bytes: gif, type: 'image/gif', usage: 'avatar', conversation: null })).json<{ id: string }>();
    await db.query('UPDATE utilisateurs SET avatar_fichier_id = $1 WHERE id = $2', [avatar.id, member]);
    expect(await send([attached.id])).toMatchObject({ ok: true });
    const { rows } = await db.query<{ cle_objet: string }>(
      "UPDATE fichiers SET valide_le = now() - interval '25 hours' WHERE id = $1 RETURNING cle_objet", [abandoned.id],
    );
    await db.query("UPDATE fichiers SET valide_le = now() - interval '25 hours' WHERE id IN ($1, $2)", [attached.id, avatar.id]);
    storage.remove.mockRejectedValueOnce(new Error('Stockage temporairement indisponible.'));
    const failure = vi.fn();
    await cleanupAbandonedFiles(db, storage, failure);
    expect(failure).toHaveBeenCalledOnce();
    expect((await db.query('SELECT etat FROM fichiers WHERE id = $1', [abandoned.id])).rows).toEqual([{ etat: 'retire' }]);
    expect(await send([abandoned.id])).toMatchObject({ ok: false, error: { code: 'invalid_file' } });

    await cleanupAbandonedFiles(db, storage, failure);
    expect(storage.remove).toHaveBeenCalledWith(rows[0].cle_objet);
    expect((await db.query('SELECT id FROM fichiers WHERE id = $1', [abandoned.id])).rows).toEqual([]);
    expect((await download(member, attached.id)).statusCode).toBe(200);
    expect(await send([recent.id])).toMatchObject({ ok: true });
    expect((await download(author, avatar.id)).statusCode).toBe(200);
  });

  it('retrouve les octets et les métadonnées après rattachement au message', async () => {
    const response = await upload(author);
    expect(response.statusCode).toBe(201);
    const file = response.json<{ id: string }>();
    expect(file).toEqual({
      id: expect.any(String), usage: 'piece_jointe', etat: 'valide', nom_original: 'rapport été.pdf',
      type_mime: 'application/pdf', taille_octets: pdf.length,
    });

    expect((await download(author, file.id)).statusCode).toBe(404);
    const clientId = randomUUID();
    const ack = await send([file.id], room, clientId);
    expect(ack).toMatchObject({ ok: true, message: { texte: null, pieces_jointes: [file] } });
    expect(await send([file.id], room, clientId)).toEqual(ack);

    const result = await download(member, file.id);
    expect(result.statusCode).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    const body = result.json<{ url: string; expires_at: string }>();
    const row = (await db.query('SELECT * FROM fichiers WHERE id = $1', [file.id])).rows[0];
    expect(row).toMatchObject({ message_id: ack.message.id, conversation_id: room, valide_le: expect.any(Date) });
    expect(storage.sign).toHaveBeenLastCalledWith(row.cle_objet);

    if (minioEndpoint) {
      const url = new URL(body.url);
      expect(url.origin).toBe(minioEndpoint);
      expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
      const signedDownload = await fetch(url);
      expect(signedDownload.status).toBe(200);
      expect(signedDownload.headers.get('content-disposition')).toContain("attachment; filename*=UTF-8''rapport%20%C3%A9t%C3%A9.pdf");
      expect(Buffer.from(await signedDownload.arrayBuffer())).toEqual(pdf);
      url.search = '';
      expect((await fetch(url)).status).toBe(403);
    } else {
      expect(objects.get(row.cle_objet)).toEqual(pdf);
    }

    storage.sign.mockClear();
    expect((await download(outsider, file.id)).statusCode).toBe(404);
    await db.query('UPDATE messages SET retire_le = now() WHERE id = $1', [ack.message.id]);
    expect((await download(member, file.id)).statusCode).toBe(404);
    expect(storage.sign).not.toHaveBeenCalled();
  });

  it('vérifie l’état, l’avatar courant et la fenêtre de visibilité des groupes', async () => {
    const file = (await upload(author)).json<{ id: string }>();
    const ack = await send([file.id]);
    expect(ack.ok).toBe(true);
    await db.query(
      'UPDATE adhesions SET sortie_le = now() WHERE conversation_id = $1 AND utilisateur_id = $2', [room, member],
    );
    await db.query(
      "INSERT INTO adhesions (conversation_id, utilisateur_id, role, entree_le) VALUES ($1, $2, 'membre', now())",
      [room, member],
    );
    expect((await download(member, file.id)).statusCode).toBe(404);

    const avatar = await upload(author, { usage: 'avatar', conversation: null, type: 'image/gif', bytes: gif, name: 'avatar.gif' });
    expect(avatar.statusCode).toBe(201);
    const { id } = avatar.json<{ id: string }>();
    expect((await download(author, id)).statusCode).toBe(404);
    await db.query('UPDATE utilisateurs SET avatar_fichier_id = $1 WHERE id = $2', [id, author]);
    expect((await download(author, id)).statusCode).toBe(200);
    expect((await download(member, id)).statusCode).toBe(200);
    expect((await download(outsider, id)).statusCode).toBe(404);
    await db.query("UPDATE fichiers SET etat = 'retire' WHERE id = $1", [id]);
    expect((await download(member, id)).statusCode).toBe(404);
  });

  it('refuse la publication sans droit ou dans un autre salon', async () => {
    const archived = await group();
    await db.query('UPDATE conversations SET archivee_le = now() WHERE id = $1', [archived]);
    storage.put.mockClear();
    expect((await upload(null)).statusCode).toBe(401);
    expect((await upload(outsider)).statusCode).toBe(404);
    expect((await upload(author, { conversation: archived })).statusCode).toBe(403);
    expect(storage.put).not.toHaveBeenCalled();

    const { id } = (await upload(author)).json<{ id: string }>();
    const otherRoom = await group();
    const clientId = randomUUID();
    expect(await send([id], otherRoom, clientId)).toMatchObject({ ok: false, error: { code: 'invalid_file' } });
    const { rows } = await db.query('SELECT id FROM messages WHERE id_envoi_client = $1', [clientId]);
    expect(rows).toHaveLength(0);

    const concurrentSends = await Promise.all([send([id]), send([id])]);
    expect(concurrentSends.filter(({ ok }) => ok)).toHaveLength(1);
    expect(concurrentSends.filter(({ ok }) => !ok)).toMatchObject([{ error: { code: 'invalid_file' } }]);
  });

  it('rejette les fichiers trop gros et détermine le type à partir des octets', async () => {
    storage.put.mockClear();
    const overLimit = Buffer.concat([pdf, Buffer.alloc(MAX_FILE_BYTES + 1 - pdf.length)]);
    expect((await upload(author, { bytes: overLimit })).statusCode).toBe(413);
    expect((await upload(author, {
      bytes: Buffer.concat([gif, Buffer.alloc(5 * 1024 * 1024 + 1 - gif.length)]),
      type: 'image/gif', usage: 'avatar', conversation: null,
    })).statusCode).toBe(413);
    expect((await upload(author, { bytes: Buffer.from('<svg></svg>'), type: 'image/png' })).statusCode).toBe(415);
    expect((await upload(author, { bytes: gif })).statusCode).toBe(415);
    expect((await upload(author, { usage: 'piece_jointe', conversation: null })).statusCode).toBe(400);
    expect(storage.put).not.toHaveBeenCalled();

    const atLimit = overLimit.subarray(0, MAX_FILE_BYTES);
    const response = await upload(author, { bytes: atLimit });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ taille_octets: MAX_FILE_BYTES });
  });

  it('refuse et compense une écriture dont le stockage ne confirme pas le succès', async () => {
    storage.put.mockImplementationOnce(async (key, upload) => {
      await provider.put(key, upload);
      throw new Error('Réponse de stockage perdue après écriture.');
    });
    const response = await upload(author, { name: 'panne.pdf' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'storage_unavailable' });
    const { rows } = await db.query(
      'SELECT id, etat, cle_objet, televerse_le, valide_le FROM fichiers WHERE televerse_par_id = $1 AND nom_original = $2',
      [author, 'panne.pdf'],
    );
    expect(rows).toMatchObject([{ etat: 'refuse', televerse_le: null, valide_le: null }]);
    expect(storage.remove).toHaveBeenLastCalledWith(rows[0].cle_objet);
    expect((await download(author, rows[0].id)).statusCode).toBe(404);
    if (minioEndpoint) {
      const signed = await provider.sign(rows[0].cle_objet);
      expect((await fetch(signed.url)).status).toBe(404);
    } else {
      expect(objects.has(rows[0].cle_objet)).toBe(false);
    }
  });
});
