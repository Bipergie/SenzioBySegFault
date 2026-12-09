import type { FastifyInstance } from 'fastify';
import { listRecentCalls, saveCallQos, type CallQosSample, type IssueTurnCredentials } from '../modules/calls/index.js';
import { getPool, type Queryable } from '../shared/index.js';
import { strictAjv } from './strict-validation.js';

const uuid = { type: 'string', format: 'uuid' };
const sampleValue = { type: 'number', minimum: 0, maximum: 2_147_483_647 };

export async function callRoutes(app: FastifyInstance, options: { issueTurnCredentials?: IssueTurnCredentials; db?: Queryable }) {
  const db = () => options.db ?? getPool();
  app.get('/calls/turn-credentials', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!options.issueTurnCredentials) {
      return reply.code(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        message: 'Le relais TURN est indisponible.',
        code: 'turn_unavailable',
      });
    }

    return options.issueTurnCredentials(request.auth.user.id);
  });

  app.get<{ Params: { id: string } }>('/conversations/:id/calls', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: uuid } } },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const items = await listRecentCalls(db(), request.auth.user.id, request.params.id);
    if (!items) return reply.code(404).send({
      statusCode: 404, error: 'Not Found', message: 'Conversation privée introuvable.',
    });
    return { items };
  });

  app.post<{ Params: { callId: string }; Body: CallQosSample }>('/calls/:callId/qos', {
    validatorCompiler: ({ schema }) => strictAjv.compile(schema),
    schema: {
      params: { type: 'object', required: ['callId'], properties: { callId: uuid } },
      body: {
        type: 'object', additionalProperties: false, required: ['via_relais_turn'],
        anyOf: ['rtt_ms', 'gigue_ms', 'perte_paquets_pct', 'debit_kbps'].map((key) => ({ required: [key] })),
        properties: {
          via_relais_turn: { type: ['boolean', 'null'] },
          rtt_ms: sampleValue,
          gigue_ms: sampleValue,
          perte_paquets_pct: { ...sampleValue, maximum: 100 },
          debit_kbps: { ...sampleValue, type: 'integer' },
        },
      },
    },
  }, async (request, reply) => {
    if (!await saveCallQos(db(), request.auth.user.id, request.params.callId, request.body)) {
      return reply.code(404).send({ statusCode: 404, error: 'Not Found', message: 'Appel actif introuvable.' });
    }
    return reply.code(204).send();
  });
}
