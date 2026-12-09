import type { FastifyInstance } from 'fastify';
import { AccountError, listAccounts, presenceOptions, requireAdministrator, updateAccount, updateProfile, type AccountUpdate, type PresenceVisibility, type ProfileUpdate } from '../modules/identity/index.js';
import { getPool, type ConnectionSource } from '../shared/index.js';
import { strictAjv } from './strict-validation.js';

interface IdentityRoutesOptions {
  db?: ConnectionSource;
  notifyProfileChanged: (id: string, avatarChanged: boolean, previousVisibility?: PresenceVisibility, displayName?: string | null) => void;
  disconnectUser: (id: string) => void;
}

type DirectoryQuery = { limit: number; after?: string; q?: string };

const uuid = { type: 'string', format: 'uuid' } as const;
const directoryProperties = {
  limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
  after: uuid,
  q: { type: 'string', maxLength: 200 },
} as const;
const accountProperties = {
  role: { type: 'string', enum: ['membre', 'administrateur'] },
  etat_compte: { type: 'string', enum: ['actif', 'suspendu'] },
} as const;

const accountErrors = {
  admin_required: { statusCode: 403, error: 'Forbidden' },
  account_not_found: { statusCode: 404, error: 'Not Found' },
  own_account: { statusCode: 409, error: 'Conflict' },
};

export async function identityRoutes(app: FastifyInstance, options: IdentityRoutesOptions) {
  const db = () => options.db ?? getPool();

  app.addHook('onRequest', async (_request, reply) => { reply.header('Cache-Control', 'no-store'); });
  app.setErrorHandler((err, _request, reply) => {
    if (!(err instanceof AccountError)) return reply.send(err);
    const status = accountErrors[err.code];
    return reply.code(status.statusCode).send({ ...status, code: err.code, message: err.message });
  });

  app.get<{ Querystring: DirectoryQuery }>('/users', {
    schema: { querystring: { type: 'object', properties: directoryProperties } },
  }, async (request) => listAccounts(db(), request.query, false, request.auth.user.id));

  app.patch<{ Body: ProfileUpdate }>('/me', {
    validatorCompiler: ({ schema }) => strictAjv.compile(schema),
    schema: { body: {
      type: 'object', minProperties: 1, additionalProperties: false,
      properties: {
        presence_visibility: { type: 'string', enum: presenceOptions },
        avatar_file_id: { anyOf: [uuid, { type: 'null' }] },
        nom_affiche: { type: ['string', 'null'], maxLength: 80, pattern: '^(?!.*[\\x00-\\x1F\\x7F])(?=.*\\S).+$' },
      },
    } },
  }, async (request) => {
    const id = request.auth.user.id;
    const { profile, previous_visibility } = await updateProfile(db(), id, request.body);
    options.notifyProfileChanged(id, 'avatar_file_id' in request.body,
      previous_visibility === profile.presence_visibility ? undefined : previous_visibility,
      'nom_affiche' in request.body ? profile.nom_affiche : undefined);
    return profile;
  });

  app.get<{ Querystring: DirectoryQuery & AccountUpdate }>('/admin/users', {
    schema: { querystring: { type: 'object', properties: { ...directoryProperties, ...accountProperties } } },
  }, async (request) => {
    requireAdministrator(request.auth.user);
    return listAccounts(db(), request.query, true);
  });

  app.patch<{ Params: { userId: string }; Body: AccountUpdate }>('/admin/users/:userId', {
    schema: {
      params: { type: 'object', required: ['userId'], properties: { userId: uuid } },
      body: { type: 'object', minProperties: 1, additionalProperties: false, properties: accountProperties },
    },
  }, async (request) => {
    requireAdministrator(request.auth.user);
    const account = await updateAccount(db(), request.auth.user.id, request.params.userId, request.body);
    if (account.etat_compte === 'suspendu') options.disconnectUser(account.id);
    return account;
  });
}
