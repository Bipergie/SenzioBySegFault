import type { FastifyInstance } from 'fastify';
import type { IssueTurnCredentials } from '../modules/calls/index.js';

export async function callRoutes(app: FastifyInstance, options: { issueTurnCredentials?: IssueTurnCredentials }) {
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
}
