import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { Server } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import { expect, it } from 'vitest';
import { registerMetrics } from '../src/metrics.js';

it('expose les métriques HTTP et WebSocket sur une écoute séparée', async () => {
  const app = Fastify();
  const io = new Server(app.server);
  const monitoring = registerMetrics(app, io, { port: 0 });
  const sockets: Socket[] = [];
  app.get('/items/:id', async (_request, reply) => reply.code(403).send());
  app.addHook('onClose', async () => { await io.close(); });

  try {
    const api = await app.listen({ port: 0, host: '127.0.0.1' });
    const metricsBase = `http://127.0.0.1:${(monitoring.address() as AddressInfo).port}`;
    const fetchMetrics = async () => {
      const response = await fetch(metricsBase + '/metrics');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/plain');
      return response.text();
    };

    expect(await fetchMetrics()).toContain('senzio_websocket_connections_active 0');
    expect((await app.inject('/metrics')).statusCode).toBe(404);
    expect((await fetch(metricsBase + '/health')).status).toBe(404);
    expect((await app.inject('/items/id-de-test')).statusCode).toBe(403);

    for (const transport of ['websocket', 'polling']) {
      const client = connect(api, { transports: [transport], reconnection: false });
      sockets.push(client);
      await new Promise<void>((resolve, reject) => {
        client.once('connect', resolve);
        client.once('connect_error', reject);
      });
    }

    const collected = await fetchMetrics();
    const labels = '{method="GET",route="/items/:id",status_code="403"}';
    expect(collected).toContain(`senzio_http_request_duration_seconds_count${labels} 1`);
    expect(collected).toContain(`senzio_http_errors_total${labels} 1`);
    expect(collected).toContain('senzio_websocket_connections_active 1');
    expect(collected).not.toContain('id-de-test');

    const [active] = [...io.sockets.sockets.values()].filter((socket) => socket.conn.transport.name === 'websocket');
    const disconnected = once(active!, 'disconnect');
    sockets[0]!.disconnect();
    await disconnected;
    expect(await fetchMetrics()).toContain('senzio_websocket_connections_active 0');
  } finally {
    io.disconnectSockets(true);
    for (const client of sockets) client.disconnect();
    await app.close();
  }

  expect(monitoring.listening).toBe(false);
});
