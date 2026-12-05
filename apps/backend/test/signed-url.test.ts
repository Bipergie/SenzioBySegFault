import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { Storage } from '@google-cloud/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signDownloadUrl } from '../src/modules/files/index.js';

const signedAt = new Date('2026-12-01T10:00:00Z');
const expiresAt = new Date('2026-12-01T10:05:00Z');

function freezeClock() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T10:00:00.789Z'));
}

afterEach(() => vi.useRealTimers());

describe('adaptateur d’URL signée', () => {
  it('demande une signature V4 en lecture pour la clé fournie avec la même échéance que la réponse', async () => {
    freezeClock();
    const url = 'https://storage.example.invalid/fichier-signe';
    const getSignedUrl = vi.fn(async () => [url] as [string]);
    const file = vi.fn(() => ({ getSignedUrl }));

    await expect(signDownloadUrl({ file }, 'pieces/rapport été.pdf')).resolves.toEqual({
      url, expires_at: expiresAt.toISOString(),
    });
    expect(file).toHaveBeenCalledExactlyOnceWith('pieces/rapport été.pdf');
    expect(getSignedUrl).toHaveBeenCalledExactlyOnceWith({
      version: 'v4', action: 'read', accessibleAt: signedAt, expires: expiresAt,
    });
  });

  it('refuse une clé vide avant d’appeler le fournisseur', async () => {
    const file = vi.fn(() => ({ getSignedUrl: vi.fn<() => Promise<[string]>>() }));
    await expect(signDownloadUrl({ file }, '')).rejects.toThrow('Clé d’objet manquante');
    expect(file).not.toHaveBeenCalled();
  });

  it('propage une erreur de signature au lieu de renvoyer un lien inutilisable', async () => {
    const error = new Error('Signature indisponible');
    const file = () => ({ getSignedUrl: vi.fn<() => Promise<[string]>>().mockRejectedValue(error) });
    await expect(signDownloadUrl({ file }, 'pieces/rapport.pdf')).rejects.toBe(error);
  });
});

it('génère avec le SDK GCS une URL V4 dont la signature couvre la clé, la méthode et l’échéance', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const storage = new Storage({
    apiEndpoint: 'https://storage.googleapis.com',
    projectId: 'senzio-test',
    credentials: {
      client_email: 'senzio-test@senzio-test.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    },
  });
  freezeClock();
  const result = await signDownloadUrl(storage.bucket('senzio-fichiers-test'), 'pieces/rapport été.pdf');
  const signedUrl = new URL(result.url);
  const query = signedUrl.searchParams;

  expect(signedUrl.origin).toBe('https://storage.googleapis.com');
  expect(signedUrl.pathname).toBe('/senzio-fichiers-test/pieces/rapport%20%C3%A9t%C3%A9.pdf');
  expect(query.get('X-Goog-Algorithm')).toBe('GOOG4-RSA-SHA256');
  expect(query.get('X-Goog-Date')).toBe('20261201T100000Z');
  expect(query.get('X-Goog-Expires')).toBe('300');
  expect(query.get('X-Goog-SignedHeaders')).toBe('host');
  expect(result.expires_at).toBe(expiresAt.toISOString());

  // Vérification indépendante de la signature renvoyée par le SDK, avec la clé publique du test.
  const credentialScope = query.get('X-Goog-Credential')!.split('/').slice(1).join('/');
  const signature = Buffer.from(query.get('X-Goog-Signature')!, 'hex');
  const canonicalQuery = signedUrl.search.slice(1).split('&')
    .filter((parameter) => !parameter.startsWith('X-Goog-Signature=')).sort().join('&');
  function verifies(method: string, pathname: string, argumentsToSign = canonicalQuery) {
    const canonicalRequest = [method, pathname, argumentsToSign, `host:${signedUrl.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
    const digest = createHash('sha256').update(canonicalRequest).digest('hex');
    const signedText = ['GOOG4-RSA-SHA256', query.get('X-Goog-Date'), credentialScope, digest].join('\n');
    return verify('RSA-SHA256', Buffer.from(signedText), publicKey, signature);
  }
  expect(verifies('GET', signedUrl.pathname)).toBe(true);
  expect(verifies('PUT', signedUrl.pathname)).toBe(false);
  expect(verifies('GET', '/senzio-fichiers-test/pieces/autre.pdf')).toBe(false);
  expect(verifies('GET', signedUrl.pathname, canonicalQuery.replace('X-Goog-Expires=300', 'X-Goog-Expires=301'))).toBe(false);
});
