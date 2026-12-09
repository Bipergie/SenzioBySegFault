import { fileURLToPath } from 'node:url';
import SwaggerParser from '@apidevtools/swagger-parser';
import { describe, expect, it } from 'vitest';

const OPENAPI_PATH = fileURLToPath(new URL('../openapi/openapi.yaml', import.meta.url));
const METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const;
const SCOPE = 'api://SENZIO_API_CLIENT_ID/access_as_user';

type Parameter = { name: string; in: string; required?: boolean; schema?: Record<string, unknown> };
type Operation = {
  operationId?: string;
  parameters?: Parameter[];
  responses?: Record<string, { content?: Record<string, { examples?: Record<string, unknown> }> }>;
  security?: Array<Record<string, string[]>>;
};
type Spec = {
  openapi: string;
  security?: Array<Record<string, string[]>>;
  paths: Record<string, Record<string, Operation>>;
  components: {
    securitySchemes: Record<string, { flows?: { authorizationCode?: { scopes: Record<string, string> } } }>;
    schemas: Record<string, { required?: string[]; properties?: Record<string, unknown> }>;
  };
};

async function loadSpec(): Promise<Spec> {
  return (await SwaggerParser.dereference(OPENAPI_PATH)) as unknown as Spec;
}

function operations(spec: Spec): Array<{ key: string; op: Operation }> {
  const found: Array<{ key: string; op: Operation }> = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of METHODS) {
      const op = item[method];
      if (op) found.push({ key: `${method.toUpperCase()} ${path}`, op });
    }
  }
  return found;
}

describe('contrat OpenAPI', () => {
  it('est une spécification OpenAPI 3.1 valide, références résolues', async () => {
    await expect(SwaggerParser.validate(OPENAPI_PATH)).resolves.toBeDefined();
    expect((await loadSpec()).openapi).toBe('3.1.0');
  });

  it('décrit les routes REST mises en service', async () => {
    const keys = operations(await loadSpec())
      .map((o) => o.key)
      .sort();

    expect(keys).toEqual([
      'DELETE /admin/supervision/session',
      'DELETE /conversations/{id}/members/{userId}',
      'DELETE /messages/{id}/reactions/{emoji}',
      'GET /admin/users',
      'GET /calls/turn-credentials',
      'GET /conversations',
      'GET /conversations/{id}',
      'GET /conversations/{id}/calls',
      'GET /conversations/{id}/follow',
      'GET /conversations/{id}/members',
      'GET /conversations/{id}/messages',
      'GET /files/{fileId}/download',
      'GET /me',
      'GET /users',
      'PATCH /admin/users/{userId}',
      'PATCH /conversations/{id}',
      'PATCH /conversations/{id}/follow',
      'PATCH /conversations/{id}/members/{userId}',
      'PATCH /me',
      'POST /admin/supervision/session',
      'POST /calls/{callId}/qos',
      'POST /conversations',
      'POST /conversations/{id}/members',
      'POST /conversations/{id}/ownership',
      'POST /files',
      'PUT /messages/{id}/reactions/{emoji}',
    ]);
  });

  it('déclare des operationId uniques et des réponses 401 et 403 sur chaque opération', async () => {
    const ops = operations(await loadSpec());
    const ids = ops.map(({ op }) => op.operationId);

    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);

    for (const { key, op } of ops) {
      expect(Object.keys(op.responses ?? {}), key).toEqual(expect.arrayContaining(['401', '403']));
    }
  });

  it("indique le scope Entra de l'API Senzio, pas User.Read", async () => {
    const spec = await loadSpec();
    const scopes = spec.components.securitySchemes.entraId?.flows?.authorizationCode?.scopes ?? {};

    expect(Object.keys(scopes)).toEqual([SCOPE]);
    expect(spec.security).toEqual([{ entraId: [SCOPE] }]);
    expect(JSON.stringify(spec.components.securitySchemes)).not.toContain('User.Read');
  });

  describe('GET /conversations/{id}/messages', () => {
    it('expose before, after (facultatifs) et limit bornée', async () => {
      const op = (await loadSpec()).paths['/conversations/{id}/messages']?.get as Operation;
      const byName = Object.fromEntries((op.parameters ?? []).map((p) => [p.name, p]));

      expect(byName.id).toMatchObject({ in: 'path', required: true });
      expect(byName.before).toMatchObject({ in: 'query' });
      expect(byName.after).toMatchObject({ in: 'query' });
      expect(byName.before?.required).toBeFalsy();
      expect(byName.after?.required).toBeFalsy();
      expect(byName.limit?.schema).toMatchObject({ minimum: 1, maximum: 100, default: 50 });
    });

    it('documente le 400 pour cursor_conflict et invalid_cursor', async () => {
      const op = (await loadSpec()).paths['/conversations/{id}/messages']?.get as Operation;
      const examples = op.responses?.['400']?.content?.['application/json']?.examples ?? {};

      expect(JSON.stringify(examples)).toContain('cursor_conflict');
      expect(JSON.stringify(examples)).toContain('invalid_cursor');
    });

    it("précise l'ordre (envoye_le, id), l'exclusivité et la fenêtre de visibilité", async () => {
      const op = (await loadSpec()).paths['/conversations/{id}/messages']?.get as Operation & {
        description?: string;
      };
      const description = op.description ?? '';

      expect(description).toContain('(envoye_le, id)');
      expect(description).toContain('mutuellement exclusifs');
      expect(description).toContain('dernière adhésion');
      expect(description).toContain('visible');
    });

    it("renvoie has_more et non un curseur opaque, ordre croissant garanti par l'API", async () => {
      const { schemas } = (await loadSpec()).components;

      expect(schemas.MessagePage?.required).toEqual(['items', 'has_more']);
      expect(schemas.MessagePage?.properties).not.toHaveProperty('next_cursor');
    });
  });

  describe('GET /conversations', () => {
    it('pagine par curseur opaque avec next_cursor', async () => {
      const spec = await loadSpec();
      const op = spec.paths['/conversations']?.get as Operation;
      const names = (op.parameters ?? []).map((p) => p.name);

      expect(names).toEqual(expect.arrayContaining(['type', 'limit', 'cursor']));
      expect(names).not.toContain('archived');
      expect(spec.components.schemas.ConversationPage?.required).toContain('next_cursor');
    });
  });

  describe('POST /conversations', () => {
    it('documente 200 (paire existante), 201, 400 et 404', async () => {
      const op = (await loadSpec()).paths['/conversations']?.post as Operation;

      expect(Object.keys(op.responses ?? {})).toEqual(expect.arrayContaining(['200', '201', '400', '404']));
    });
  });
});
