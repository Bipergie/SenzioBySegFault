import { PassThrough } from 'node:stream';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { createAuthenticate, createTokenVerifier, registerRestAuth, socketAuth } from '../src/entrypoints/index.js';
import type { Db } from '../src/shared/index.js';
import { CLIENT_ID, OID, TENANT_ID, createEntraFixture } from './helpers/entra.js';

type Etat = 'actif' | 'suspendu';

/** Faux accès base : simule l'UPSERT et renvoie l'état de compte demandé. */
function fakeDb(etat: Etat = 'actif') {
  const query = vi.fn(async () => ({
    rows: [
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        entra_tenant_id: TENANT_ID,
        entra_object_id: OID,
        prenom: 'Ada',
        nom: 'Lovelace',
        email: 'ada@isen.fr',
        role_plateforme: 'membre',
        etat_compte: etat,
      },
    ],
  }));
  return { db: { query } as unknown as Db, query };
}

async function setup(etat: Etat = 'actif') {
  const fx = await createEntraFixture();
  const { db, query } = fakeDb(etat);
  const authenticate = createAuthenticate({
    verifyToken: createTokenVerifier({ tenantId: TENANT_ID, clientId: CLIENT_ID, jwks: fx.jwks }),
    db,
  });
  return { fx, query, authenticate };
}

describe('middleware REST (AUTH-02)', () => {
  it('journalise les refus avec leur identifiant de requête sans enregistrer le jeton', async () => {
    const stream = new PassThrough();
    const chunks: string[] = [];
    stream.setEncoding('utf8').on('data', (chunk: string) => chunks.push(chunk));
    const app = Fastify({ logger: { stream } });
    const { authenticate } = await setup();
    const check = vi.fn()
      .mockResolvedValueOnce({ isAllowed: true })
      .mockResolvedValueOnce({ isAllowed: false, isExceeded: true });
    registerRestAuth(app, authenticate, check);
    app.get('/profile', async () => ({}));

    try {
      const headers = { authorization: 'Bearer test-token-ne-pas-journaliser' };
      expect((await app.inject({ url: '/profile', headers })).statusCode).toBe(401);
      expect((await app.inject({ url: '/profile', headers })).statusCode).toBe(429);
      const output = chunks.join('');
      const events = output.trim().split('\n').map((line) => JSON.parse(line))
        .filter((entry) => entry.event);
      expect(events).toMatchObject([
        { event: 'security.auth_denied', reqId: 'req-1', level: 40, statusCode: 401, code: 'invalid_token' },
        { event: 'security.rate_limited', reqId: 'req-2', level: 40, statusCode: 429 },
      ]);
      expect(output).not.toContain('test-token-ne-pas-journaliser');
    } finally {
      await app.close();
    }
  });

  it('laisse /health public', async () => {
    const { authenticate } = await setup();
    const app = buildApp({ authenticate });
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
    await app.close();
  });

  it('refuse sans jeton (401) et ne touche pas à la base', async () => {
    const { authenticate, query } = await setup();
    const app = buildApp({ authenticate });
    const res = await app.inject({ url: '/conversations' });

    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(res.json()).toMatchObject({ statusCode: 401, code: 'invalid_token' });
    expect(query).not.toHaveBeenCalled();
    await app.close();
  });

  it('refuse par défaut quand aucune authentification n’est configurée', async () => {
    const app = buildApp();
    expect((await app.inject({ url: '/conversations' })).statusCode).toBe(401);
    await app.close();
  });

  it('renvoie le profil authentifié et son identifiant PostgreSQL à la messagerie', async () => {
    const { fx, authenticate, query } = await setup();
    const app = buildApp({ authenticate });
    expect((await app.inject({ url: '/api/v1/me' })).statusCode).toBe(401);
    const result = await app.inject({
      url: '/api/v1/me',
      headers: { authorization: `Bearer ${await fx.sign()}` },
    });
    expect(result.statusCode).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.json()).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      prenom: 'Ada', nom: 'Lovelace', email: 'ada@isen.fr', role: 'membre', etat_compte: 'actif',
      nom_affiche: null,
    });
    expect(query).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("refuse un jeton au mauvais scope (403 insufficient_scope), sans créer d'utilisateur", async () => {
    const { fx, authenticate, query } = await setup();
    const app = buildApp({ authenticate });
    const res = await app.inject({
      url: '/conversations',
      headers: { authorization: `Bearer ${await fx.sign({ scp: 'User.Read' })}` },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'insufficient_scope' });
    expect(query).not.toHaveBeenCalled();
    await app.close();
  });

  it('accepte un jeton valide, fait un UPSERT sur (tid, oid) et expose le contexte', async () => {
    const { fx, authenticate, query } = await setup();
    const app = buildApp({ authenticate });
    app.get('/whoami', async (request) => ({ id: request.auth.user.id }));

    const res = await app.inject({
      url: '/whoami',
      headers: { authorization: `Bearer ${await fx.sign()}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('ON CONFLICT (entra_tenant_id, entra_object_id) DO UPDATE');
    expect(params.slice(0, 5)).toEqual([TENANT_ID, OID, 'Ada', 'Lovelace', 'ada@isen.fr']);
    await app.close();
  });

  it('refuse un compte suspendu (403 account_suspended)', async () => {
    const { fx, authenticate } = await setup('suspendu');
    const app = buildApp({ authenticate });
    const res = await app.inject({
      url: '/conversations',
      headers: { authorization: `Bearer ${await fx.sign()}` },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'account_suspended' });
    await app.close();
  });
});

describe('handshake Socket.IO (AUTH-02)', () => {
  const fakeSocket = (handshake: Record<string, unknown>) =>
    ({ handshake: { headers: {}, auth: {}, ...handshake }, data: {} }) as never;


  it("authentifie via handshake.auth.token et renseigne socket.data.auth", async () => {
    const { fx, authenticate } = await setup();
    const socket = fakeSocket({ auth: { token: await fx.sign() } });
    const next = vi.fn();

    await socketAuth(authenticate)(socket, next);

    expect(next).toHaveBeenCalledWith();
    expect((socket as { data: { auth: { user: { prenom: string } } } }).data.auth.user.prenom).toBe('Ada');
  });

  it("accepte aussi l'en-tête Authorization", async () => {
    const { fx, authenticate } = await setup();
    const socket = fakeSocket({ headers: { authorization: `Bearer ${await fx.sign()}` } });
    const next = vi.fn();

    await socketAuth(authenticate)(socket, next);
    expect(next).toHaveBeenCalledWith();
  });

  it.each([
    ['sans jeton', async () => ({}), 'actif', 401, 'invalid_token'],
    ['jeton invalide', async () => ({ auth: { token: 'abc' } }), 'actif', 401, 'invalid_token'],
    ['compte suspendu', async (fx: Awaited<ReturnType<typeof createEntraFixture>>) => ({ auth: { token: await fx.sign() } }), 'suspendu', 403, 'account_suspended'],
  ] as const)('refuse la connexion : %s', async (_nom, makeHandshake, etat, statusCode, code) => {
    const { fx, authenticate } = await setup(etat);
    const socket = fakeSocket(await makeHandshake(fx));
    const next = vi.fn();

    const warn = vi.fn();
    await socketAuth(authenticate, { warn })(socket, next);

    const err = next.mock.calls[0]?.[0] as Error & { data: unknown };
    expect(err).toBeInstanceOf(Error);
    expect(err.data).toEqual({ statusCode, code });
    expect(warn).toHaveBeenCalledWith(
      { event: 'security.auth_denied', transport: 'socket.io', statusCode, code },
      'Connexion Socket.IO refusée.',
    );
  });
});
