// [CHAT-01] Routes REST des conversations, conformes à apps/backend/openapi/openapi.yaml.
// Enregistrées sous le préfixe /api/v1 par buildApp().

import { Ajv } from 'ajv';
import ajvFormats from 'ajv-formats';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  addGroupMembers,
  changeGroupRole,
  ConversationError,
  createConversation,
  getConversation,
  getPrivateCallPeer,
  getFollow,
  listGroupMembers,
  listConversations,
  listMessages,
  removeGroupMember,
  renameGroup,
  setReaction,
  transferGroup,
  updateFollow,
  type FollowUpdate,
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
  notifyRelationshipsChanged?: (userIds: string[]) => void;
  notifyReactionChanged?: (update: Awaited<ReturnType<typeof setReaction>>['update'], userIds: string[]) => void;
  notifyConversationChanged?: (conversationId: string, userIds: string[]) => void;
}

const uuid = { type: 'string', format: 'uuid' } as const;
const conversationParams = { type: 'object', required: ['id'], properties: { id: uuid } } as const;
const memberParams = { type: 'object', required: ['id', 'userId'], properties: { id: uuid, userId: uuid } } as const;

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
  group_forbidden: { statusCode: 403, error: 'Forbidden' },
  membership_conflict: { statusCode: 409, error: 'Conflict' },
  invalid_read_marker: { statusCode: 400, error: 'Bad Request' },
  invalid_reaction: { statusCode: 400, error: 'Bad Request' },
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
      const recipients = request.body.type === 'groupe' ? request.body.member_ids ?? [] : [request.body.participant_id];
      options.notifyConversationChanged?.(String(conversation.id), recipients);
      options.notifyRelationshipsChanged?.([options.currentUserId(request), ...recipients]);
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

  app.get<{ Params: { id: string } }>('/conversations/:id', {
    schema: { params: conversationParams },
  }, async (request) => {
    const conversation = await getConversation(db(), options.currentUserId(request), request.params.id);
    if (!conversation) throw new ConversationError('not_found', 'Conversation introuvable.');
    return conversation;
  });

  app.patch<{ Params: { id: string }; Body: { titre: string } }>('/conversations/:id', {
    validatorCompiler: ({ schema }) => strictAjv.compile(schema),
    schema: {
      params: conversationParams,
      body: {
        type: 'object', required: ['titre'], additionalProperties: false,
        properties: { titre: { type: 'string', minLength: 1, pattern: '\\S' } },
      },
    },
  }, async (request) => {
    const id = request.params.id.toLowerCase();
    const { conversation, members } = await renameGroup(db(), options.currentUserId(request), id, request.body.titre.trim());
    options.notifyConversationChanged?.(id, members);
    return conversation;
  });

  app.get<{ Params: { id: string }; Querystring: { include_former: boolean; limit: number; after?: string } }>(
    '/conversations/:id/members',
    {
      schema: {
        params: conversationParams,
        querystring: {
          type: 'object',
          properties: { include_former: { type: 'boolean', default: false }, limit, after: uuid },
        },
      },
    },
    async (request) => listGroupMembers(db(), options.currentUserId(request), request.params.id, request.query),
  );

  app.post<{ Params: { id: string }; Body: { user_ids: string[] } }>('/conversations/:id/members', {
    validatorCompiler: ({ schema }) => strictAjv.compile(schema),
    schema: {
      params: conversationParams,
      body: {
        type: 'object', required: ['user_ids'], additionalProperties: false,
        properties: { user_ids: { type: 'array', minItems: 1, items: uuid } },
      },
    },
  }, async (request, reply) => {
    const { added, members } = await addGroupMembers(db(), options.currentUserId(request), request.params.id, request.body.user_ids);
    options.notifyConversationChanged?.(request.params.id.toLowerCase(), added.map((member) => member.user_id));
    options.notifyRelationshipsChanged?.(members);
    return reply.code(201).send(added);
  });

  app.patch<{ Params: { id: string; userId: string }; Body: { role: 'admin' | 'membre' } }>(
    '/conversations/:id/members/:userId',
    {
      validatorCompiler: ({ schema }) => strictAjv.compile(schema),
      schema: {
        params: memberParams,
        body: { type: 'object', required: ['role'], additionalProperties: false,
          properties: { role: { type: 'string', enum: ['admin', 'membre'] } } },
      },
    },
    async (request) => {
      const { id, userId } = request.params;
      const { membership, members } = await changeGroupRole(db(), options.currentUserId(request), id, userId, request.body.role);
      options.notifyConversationChanged?.(id.toLowerCase(), members);
      return membership;
    },
  );

  app.delete<{ Params: { id: string; userId: string } }>('/conversations/:id/members/:userId', {
    schema: { params: memberParams },
  }, async (request, reply) => {
    const affected = await removeGroupMember(db(), options.currentUserId(request), request.params.id, request.params.userId);
    options.notifyConversationChanged?.(request.params.id.toLowerCase(), [request.params.userId]);
    options.notifyRelationshipsChanged?.(affected);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string }; Body: { new_owner_id: string } }>('/conversations/:id/ownership', {
    validatorCompiler: ({ schema }) => strictAjv.compile(schema),
    schema: {
      params: conversationParams,
      body: {
        type: 'object', required: ['new_owner_id'], additionalProperties: false,
        properties: { new_owner_id: uuid },
      },
    },
  }, async (request) => {
    const id = request.params.id.toLowerCase();
    const { user_id, members } = await transferGroup(db(), options.currentUserId(request), id, request.body.new_owner_id);
    options.notifyConversationChanged?.(id, members);
    return { user_id };
  });

  app.get<{ Params: { id: string } }>('/conversations/:id/follow', {
    schema: { params: conversationParams },
  }, async (request) => getFollow(db(), options.currentUserId(request), request.params.id));

  app.patch<{ Params: { id: string }; Body: FollowUpdate }>('/conversations/:id/follow', {
    validatorCompiler: ({ schema }) => strictAjv.compile(schema),
    schema: {
      params: conversationParams,
      body: {
        type: 'object', minProperties: 1, additionalProperties: false,
        properties: { dernier_message_lu_id: uuid, notifications_actives: { type: 'boolean' } },
      },
    },
  }, async (request) => {
    const id = request.params.id.toLowerCase();
    const userId = options.currentUserId(request);
    const follow = await updateFollow(db(), userId, id, request.body);
    if (request.body.dernier_message_lu_id?.toLowerCase() === follow.dernier_message_lu_id && options.notifyConversationChanged) {
      const peer = await getPrivateCallPeer(db(), userId, id, true);
      if (peer) options.notifyConversationChanged(id, [peer]);
    }
    return follow;
  });

  app.route<{ Params: { id: string; emoji: string } }>({
    method: ['PUT', 'DELETE'],
    url: '/messages/:id/reactions/:emoji',
    schema: { params: {
      type: 'object', required: ['id', 'emoji'],
      properties: { id: uuid, emoji: { type: 'string', minLength: 1, maxLength: 32 } },
    } },
    async handler(request) {
      // Fastify décode déjà les paramètres du chemin, y compris le sélecteur de variante de ❤️.
      const { id, emoji } = request.params;
      const { update, recipients } = await setReaction(db(), options.currentUserId(request), id.toLowerCase(), emoji,
        request.method === 'PUT');
      options.notifyReactionChanged?.(update, recipients);
      return update;
    },
  });
}
