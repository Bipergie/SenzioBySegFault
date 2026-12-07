import { ROOT_CONTEXT, SpanKind, SpanStatusCode, context, trace, type Span } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, TraceIdRatioBasedSampler, TracerProvider } from '@opentelemetry/sdk-trace';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { QueryResultRow } from 'pg';
import type { ConnectionSource, Queryable } from './shared/index.js';

const tracer = trace.getTracer('@senzio/backend');
const SQL_OPERATION = /^\s*(SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK|WITH)\b/i;

export function startTracing(env = process.env) {
  const url = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  if (!url) return;

  const ratio = Number(env.OTEL_TRACES_SAMPLER_ARG?.trim() || '1');
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    throw new Error('OTEL_TRACES_SAMPLER_ARG doit être compris entre 0 et 1.');
  }
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': env.OTEL_SERVICE_NAME?.trim() || 'senzio-backend' }),
    sampler: new TraceIdRatioBasedSampler(ratio),
    spanProcessors: [new BatchSpanProcessor({
      exporter: new OTLPTraceExporter({ url, timeoutMillis: 3_000 }),
      scheduledDelayMillis: 1_000,
      exportTimeoutMillis: 3_000,
      maxQueueSize: 512,
      maxExportBatchSize: 128,
    })],
  });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
  return provider;
}

export function registerHttpTracing(app: FastifyInstance) {
  const requests = new WeakMap<FastifyRequest, Span>();

  function finish(request: FastifyRequest, statusCode?: number) {
    const span = requests.get(request);
    if (!span) return;
    requests.delete(request);
    if (statusCode !== undefined) span.setAttribute('http.response.status_code', statusCode);
    if (statusCode === undefined || statusCode >= 500) {
      span.setAttribute('error.type', statusCode === undefined ? 'request_aborted' : String(statusCode));
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    span.end();
  }

  app.addHook('onRequest', (request, reply, done) => {
    const route = request.routeOptions.url;
    if (route === '/health') return done();

    // Le patron Fastify est contrôlé par l'application. L'URL brute et ses paramètres restent hors des traces.
    const span = tracer.startSpan(route ? `${request.method} ${route}` : request.method, {
      kind: SpanKind.SERVER,
      attributes: { 'http.request.method': request.method, 'http.route': route },
    }, ROOT_CONTEXT);
    if (!span.isRecording()) return done();

    requests.set(request, span);
    reply.raw.once('close', () => {
      if (!reply.raw.writableFinished) finish(request);
    });
    context.with(trace.setSpan(ROOT_CONTEXT, span), done);
  });

  app.addHook('preValidation', (request, _reply, done) => {
    // Le parseur de corps peut reprendre sur un événement du flux HTTP, hors du contexte du hook onRequest.
    const span = requests.get(request);
    if (!span) return done();
    context.with(trace.setSpan(ROOT_CONTEXT, span), done);
  });

  app.addHook('onResponse', (request, reply, done) => {
    finish(request, reply.statusCode);
    done();
  });
}

function traceQueries(db: Queryable): Queryable {
  return {
    query<R extends QueryResultRow>(text: string, values?: unknown[]) {
      if (!trace.getActiveSpan()?.isRecording()) return db.query<R>(text, values);

      const operation = SQL_OPERATION.exec(text)?.[1].toUpperCase() ?? 'QUERY';
      return tracer.startActiveSpan(`postgresql ${operation}`, {
        kind: SpanKind.CLIENT,
        attributes: { 'db.system.name': 'postgresql', 'db.operation.name': operation },
      }, async (span) => {
        try {
          return await db.query<R>(text, values);
        } catch (error) {
          span.setAttribute('error.type', 'postgresql_query_failed');
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw error;
        } finally {
          span.end();
        }
      });
    },
  };
}

export function traceDatabase(db: ConnectionSource): ConnectionSource {
  return {
    ...traceQueries(db),
    async connect() {
      const client = await db.connect();
      return { ...traceQueries(client), release: () => client.release() };
    },
  };
}
