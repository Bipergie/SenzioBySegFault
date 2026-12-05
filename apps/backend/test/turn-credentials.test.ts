import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { AuthError, type Authenticate } from '../src/entrypoints/index.js';
import { createTurnCredentialsIssuer } from '../src/modules/calls/index.js';
import type { Utilisateur } from '../src/modules/identity/index.js';

const SECRET = 'a'.repeat(64);
const DOMAIN = 'turn.example.com';
const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const URL = '/api/v1/calls/turn-credentials';
const HEADERS = { authorization: 'Bearer active' };

const authenticate: Authenticate = async (token) => {
  if (!token) throw new AuthError(401, 'invalid_token', 'Jeton absent.');
  if (token === 'suspended') throw new AuthError(403, 'account_suspended', 'Compte suspendu.');
  return { user: { id: USER_ID } as Utilisateur };
};

describe('GET /api/v1/calls/turn-credentials', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  it('signe une expiration en secondes et retourne les URI sans mise en cache', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2025-01-01T00:00:00.900Z'));
    app = buildApp({ authenticate, issueTurnCredentials: createTurnCredentialsIssuer(SECRET, DOMAIN) });

    const response = await app.inject({ url: URL, headers: HEADERS });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      username: `1735693200:${USER_ID}`,
      // Vecteur obtenu avec openssl dgst -sha1 -hmac puis openssl base64.
      credential: 'Jz6dnE9Ql8wJ7zSKPTIzboUOlGc=',
      ttl: 3600,
      uris: ['stun:turn.example.com:3478', 'turn:turn.example.com:3478?transport=udp', 'turn:turn.example.com:3478?transport=tcp'],
    });
  });

  it('refuse les requêtes sans jeton et les comptes suspendus avant de générer un identifiant', async () => {
    const issueTurnCredentials = vi.fn();
    app = buildApp({ authenticate, issueTurnCredentials });

    expect((await app.inject({ url: URL })).statusCode).toBe(401);
    expect((await app.inject({ url: URL, headers: { authorization: 'Bearer suspended' } })).statusCode).toBe(403);
    expect(issueTurnCredentials).not.toHaveBeenCalled();
  });

  it('renvoie 503 lorsque TURN est désactivé', async () => {
    app = buildApp({ authenticate, issueTurnCredentials: createTurnCredentialsIssuer('', '') });

    const response = await app.inject({ url: URL, headers: HEADERS });

    expect(response.statusCode).toBe(503);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({ code: 'turn_unavailable' });
  });
});

describe('configuration du générateur TURN', () => {
  it.each([
    ['', DOMAIN, 'TURN_HMAC_SECRET'],
    ['secret trop court', DOMAIN, 'TURN_HMAC_SECRET'],
    [`${SECRET}\n`, DOMAIN, 'TURN_HMAC_SECRET'],
    [SECRET, '', 'TURN_DOMAIN'],
    [SECRET, 'https://turn.example.com:3478', 'TURN_DOMAIN'],
    [SECRET, 'turn..example.com', 'TURN_DOMAIN'],
  ])('refuse une configuration TURN partielle ou invalide (%#)', (secret, domain, variable) => {
    expect(() => createTurnCredentialsIssuer(secret, domain)).toThrow(variable);
  });
});
