// [CHAT-01] Routes REST des conversations, conformes à apps/backend/openapi/openapi.yaml.
// Enregistrées sous le préfixe /api/v1 par buildApp().

import { Ajv } from 'ajv';
import ajvFormats from 'ajv-formats';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ConversationError,
  createConversation,
  listConversations,
  listMessages,
  type CreateConversationInput,
} from '../modules/rooms/index.js';
import { getPool, type ConnectionSource } from '../shared/index.js';

export interface ConversationRoutesOptions {
  /**
   * Identifiant (utilisateurs.id) de l'utilisateur authentifié qui fait la requête.
   * Fourni par l'authentification (AUTH-02) : les routes ne sont jamais exposées sans elle.
   */
  currentUserId: (request: FastifyRequest) => string;
  /** Pool PostgreSQL. Par défaut le pool partagé (DATABASE_URL). */
  db?: ConnectionSource;
}

const uuid = { type: 'string', format: 'uuid' } as const;

// Validateur strict pour les corps JSON. Celui de Fastify convertit les types (titre: 123 devient "123")
// et supprime les champs inconnus au lieu de les refuser : le contrat OpenAPI, lui, les rejette.
// Les query strings gardent le validateur de Fastify, qui doit convertir "50" en nombre.
// (ajv-formats est un module CommonJS : sa fonction est l'export par défaut à l'exécution.)
const addFormats = ajvFormats as unknown as typeof ajvFormats.default;
const strictAjv = new Ajv({ coerceTypes: false, removeAdditional: false, useDefaults: false, allErrors: false });
addFormats(strictAjv);
const limit = { type: 'integer', minimum: 1, maximum: 100, default: 50 } as const;

const STATUS: Record<ConversationError['code'], { statusCode: number; error: string }> = {
  not_found: { statusCode: 404, error: 'Not Found' },
  participant_not_found: { statusCode: 404, error: 'Not Found' },
  invalid_cursor: { statusCode: 400, error: 'Bad Request' },
  cursor_conflict: { statusCode: 400, error: 'Bad Request' },
  invalid_participant: { statusCode: 400, error: 'Bad Request' },
  invalid_file: { statusCode: 400, error: 'Bad Request' },
  invalid_message: { statusCode: 400, error: 'Bad Request' },
  invalid_reply: { statusCode: 400, error: 'Bad Request' },
  conversation_archived: { statusCode: 403, error: 'Forbidden' },
  send_id_conflict: { statusCode: 409, error: 'Conflict' },
};

/** Réponse au format `Error` du contrat : { statusCode, error, message, code }. */
function sendError(reply: FastifyReply, err: ConversationError) {
  const { statusCode, error } = STATUS[err.code];
  return reply.code(statusCode).send({ statusCode, error, message: err.message, code: err.code });
}

export async function conversationRoutes(app: FastifyInstance, options: ConversationRoutesOptions) {
  const db = () => options.db ?? getPool();

  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof ConversationError) return sendError(reply, err);
    return reply.send(err);
  });

  app.get<{
    Querystring: { type?: 'privee' | 'groupe'; archived: boolean; limit: number; cursor?: string };
  }>(
    '/conversations',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['privee', 'groupe'] },
            archived: { type: 'boolean', default: false },
            limit,
            cursor: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (request) => listConversations(db(), options.currentUserId(request), request.query),
  );

  app.post<{ Body: CreateConversationInput }>(
    '/conversations',
    {
      validatorCompiler: ({ schema }) => strictAjv.compile(schema),
      schema: {
        // Un seul schéma (if/then/else) équivalent au oneOf du contrat, avec des messages d'erreur plus clairs
        // (« body must have required property 'titre' »).
        body: {
          type: 'object',
          required: ['type'],
          additionalProperties: false,
          properties: {
            type: { type: 'string', enum: ['privee', 'groupe'] },
            participant_id: uuid,
            titre: { type: 'string', minLength: 1, pattern: '\\S' },
            member_ids: { type: 'array', items: uuid },
          },
          if: { properties: { type: { const: 'privee' } } },
          then: {
            required: ['participant_id'],
            not: { anyOf: [{ required: ['titre'] }, { required: ['member_ids'] }] },
          },
          else: { required: ['titre'], not: { required: ['participant_id'] } },
        },
      },
    },
    async (request, reply) => {
      const { created, conversation } = await createConversation(
        db(),
        options.currentUserId(request),
        request.body,
      );
      if (!created) return reply.code(200).send(conversation);
      return reply
        .code(201)
        .header('Location', `/api/v1/conversations/${String(conversation.id)}`)
        .send(conversation);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { limit: number; before?: string; after?: string } }>(
    '/conversations/:id/messages',
    {
      schema: {
        params: { type: 'object', required: ['id'], properties: { id: uuid } },
        querystring: {
          type: 'object',
          properties: { limit, before: uuid, after: uuid },
        },
      },
    },
    async (request) =>
      listMessages(db(), options.currentUserId(request), request.params.id, request.query),
  );
}
