import { createServer } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { Counter, Gauge, Histogram, Registry } from '@prometheus-io/client';
import type { Server as SocketServer } from 'socket.io';
import { registerQosMetrics } from './qos-metrics.js';
import type { ConnectionSource } from './shared/index.js';

export interface MetricsOptions {
  port: number;
  host?: string;
}

export function registerMetrics(
  app: FastifyInstance,
  io: SocketServer,
  { port, host = '127.0.0.1' }: MetricsOptions,
  db?: ConnectionSource,
) {
  const registry = new Registry();
  const refreshQos = db && registerQosMetrics(registry, db, () => {
    app.log.warn('Collecte des mesures de qualité des appels indisponible.');
  });
  const duration = new Histogram({
    name: 'senzio_http_request_duration_seconds',
    help: 'Temps de traitement des requêtes HTTP en secondes.',
    labelNames: ['method', 'route', 'status_code'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  });
  const errors = new Counter({
    name: 'senzio_http_errors_total',
    help: 'Nombre de réponses HTTP 4xx et 5xx.',
    labelNames: ['method', 'route', 'status_code'] as const,
    registers: [registry],
  });
  new Gauge({
    name: 'senzio_websocket_connections_active',
    help: 'Connexions Socket.IO authentifiées utilisant WebSocket.',
    registers: [registry],
    collect() {
      let active = 0;
      for (const socket of io.sockets.sockets.values()) {
        if (socket.conn.transport.name === 'websocket') active++;
      }
      this.set(active);
    },
  });

  app.addHook('onResponse', (request, reply, done) => {
    // Utiliser le patron de la route pour éviter les identifiants et une série par URL.
    const labels = {
      method: request.method,
      route: request.routeOptions.url ?? 'unmatched',
      status_code: reply.statusCode,
    };
    duration.observe(labels, reply.elapsedTime / 1000);
    if (reply.statusCode >= 400 && reply.statusCode < 600) errors.inc(labels);
    done();
  });

  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/metrics') {
      response.writeHead(404).end();
      return;
    }

    refreshQos?.();
    void registry.metrics().then((metrics) => {
      response.writeHead(200, { 'Content-Type': registry.contentType }).end(metrics);
    }, (error: unknown) => {
      app.log.error({ err: error }, 'Collecte des métriques impossible');
      response.writeHead(500).end();
    });
  });

  app.addHook('onReady', (done) => {
    server.once('error', done);
    server.listen(port, host, () => {
      server.off('error', done);
      done();
    });
  });
  app.addHook('onClose', (_app, done) => {
    if (server.listening) server.close(done);
    else done();
  });
  return server;
}
