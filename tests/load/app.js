import { sleep } from 'k6';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import http from 'k6/http';
import { Counter, Rate, Trend } from 'k6/metrics';
import ws from 'k6/ws';

const { APP_BASE_URL, FIXTURES_FILE, SUMMARY_FILE } = __ENV;
const publicProbe = __ENV.APP_PUBLIC === '1';
const origin = APP_BASE_URL?.replace(/\/$/, '');
if (!/^https?:\/\/[^/?#@\s]+$/.test(origin ?? '') || (!publicProbe && !FIXTURES_FILE)) {
  throw new Error('Renseigner APP_BASE_URL (origine HTTP(S)) et FIXTURES_FILE, ou APP_PUBLIC=1.');
}

const fixtures = publicProbe ? [] : new SharedArray('comptes de test', () => {
  const values = JSON.parse(open(FIXTURES_FILE));
  if (!Array.isArray(values) || !values.length || values.some((entry) =>
    !entry || typeof entry.token !== 'string' || !entry.token.trim() ||
    !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(entry.conversationId))) {
    throw new Error('Le fichier doit contenir un tableau de comptes avec token et conversationId.');
  }
  return values;
});

function integer(value, name, min, max) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < min || number > max) {
    throw new Error(name + ' doit être un entier entre ' + min + ' et ' + max + '.');
  }
  return number;
}

const restRates = (__ENV.REST_RPS ?? '1,5,10,20').split(',').map((value) => integer(value, 'REST_RPS', 0, 100));
const socketVus = (__ENV.WS_VUS ?? '10,25,50,100').split(',').map((value) => integer(value, 'WS_VUS', 0, 200));
if (restRates.length !== socketVus.length || restRates.length > 6) {
  throw new Error('REST_RPS et WS_VUS doivent définir le même nombre de paliers (6 maximum).');
}

const useRest = restRates.some(Boolean);
const useSockets = socketVus.some(Boolean);
if (!useRest && !useSockets) throw new Error('Activer au moins un trafic.');
const ramp = integer(__ENV.RAMP_SECONDS ?? '10', 'RAMP_SECONDS', 1, 120);
const hold = integer(__ENV.HOLD_SECONDS ?? '45', 'HOLD_SECONDS', 5, 600);
const session = integer(__ENV.WS_SESSION_SECONDS ?? '35', 'WS_SESSION_SECONDS', 5, 120);
const eventInterval = integer(__ENV.WS_EVENT_INTERVAL_MS ?? '5000', 'WS_EVENT_INTERVAL_MS', 1000, 30000);
const ackTimeout = 3000;

const restDuration = new Trend('app_rest_ms', true);
const restError = new Rate('app_rest_error');
const restStatus = new Counter('app_rest_status');
const upgradeDuration = new Trend('app_ws_upgrade_ms', true);
const connectDuration = new Trend('app_ws_auth_ms', true);
const engineDuration = new Trend('app_ws_engine_ms', true);
const ackDuration = new Trend('app_ws_ack_ms', true);
const connectError = new Rate('app_ws_connect_error');
const ackError = new Rate('app_ws_ack_error');
const samples = new Counter('app_samples');

const thresholds = {};
const scenarios = {};
const stage = (target) => [
  { duration: ramp + 's', target },
  { duration: hold + 's', target },
];

if (useRest) {
  scenarios.rest = {
    executor: 'ramping-arrival-rate', exec: 'rest', startRate: 0, timeUnit: '1s',
    preAllocatedVUs: Math.max(5, Math.max(...restRates)),
    stages: restRates.flatMap(stage),
  };
  thresholds.dropped_iterations = ['count==0'];
  thresholds['app_rest_status{status_class:5xx}'] = [{
    threshold: 'count<5', abortOnFail: true, delayAbortEval: '5s',
  }];
}
if (useSockets) {
  scenarios.socketio = {
    executor: 'ramping-vus', exec: 'socketio', startVUs: 0,
    stages: [...socketVus.flatMap(stage), { duration: ramp + 's', target: 0 }],
    gracefulRampDown: (session + 2 * ackTimeout / 1000) + 's',
  };
}

function requireSample(operation, phase) {
  const phaseTag = phase ? ',phase:' + phase : '';
  thresholds['app_samples{operation:' + operation + phaseTag + '}'] = ['count>0'];
}

function sample(metric, value, tags, operation) {
  metric.add(value, tags);
  samples.add(1, { ...tags, operation });
}

function addThresholds(phase, restEnabled, socketsEnabled) {
  const suffix = phase ? '{phase:' + phase + '}' : '';
  if (restEnabled) {
    thresholds['app_rest_error' + suffix] = ['rate<0.01'];
    for (const route of publicProbe ? ['health'] : ['conversations', 'historique']) {
      const tags = phase ? '{route:' + route + ',phase:' + phase + '}' : '{route:' + route + '}';
      thresholds['app_rest_ms' + tags] = ['p(95)<300', 'p(99)<800'];
      requireSample(route, phase);
    }
    for (const status of ['200', '401', '403', '404', '429', '5xx', 'other']) {
      const tags = phase ? '{status_class:' + status + ',phase:' + phase + '}' : '{status_class:' + status + '}';
      thresholds['app_rest_status' + tags] ??= ['count>=0'];
    }
  }
  if (socketsEnabled) {
    thresholds['app_ws_engine_ms' + suffix] = ['p(95)<500', 'p(99)<1000'];
    requireSample('socket_upgrade', phase);
    requireSample('engine_open', phase);
    thresholds['app_ws_connect_error' + suffix] = ['rate<0.01'];
    if (publicProbe) return;
    thresholds['app_ws_auth_ms' + suffix] = ['p(95)<500', 'p(99)<1000'];
    requireSample('socket_auth', phase);
    thresholds['app_ws_ack_error' + suffix] = ['rate<0.01'];
    for (const event of ['join_room', 'typing']) {
      const tags = phase ? '{event:' + event + ',phase:' + phase + '}' : '{event:' + event + '}';
      thresholds['app_ws_ack_ms' + tags] = ['p(95)<300', 'p(99)<800'];
      requireSample(event, phase);
    }
  }
}
addThresholds('', useRest, useSockets);
restRates.forEach((rate, index) => addThresholds('palier-' + (index + 1), rate > 0, socketVus[index] > 0));

export const options = {
  scenarios,
  thresholds,
  discardResponseBodies: true,
  summaryTrendStats: ['count', 'avg', 'min', 'med', 'p(95)', 'p(99)', 'max'],
};

function phase() {
  const elapsed = exec.instance.currentTestRunDuration / 1000;
  const index = Math.floor(elapsed / (ramp + hold));
  if (index >= restRates.length) return 'fin';
  return (elapsed % (ramp + hold) < ramp ? 'rampe-' : 'palier-') + (index + 1);
}

function fixture() {
  return fixtures[(exec.vu.idInTest - 1) % fixtures.length];
}

export function rest() {
  const { token, conversationId } = publicProbe ? {} : fixture();
  const isList = exec.scenario.iterationInTest % 2 === 0;
  const route = publicProbe ? 'health' : isList ? 'conversations' : 'historique';
  const path = publicProbe ? '/health' : isList ? '/api/v1/conversations?limit=30'
    : '/api/v1/conversations/' + conversationId + '/messages?limit=30';
  const tags = { route, phase: phase() };
  const response = http.get(origin + path, {
    headers: token ? { Authorization: 'Bearer ' + token } : {},
    tags: { ...tags, name: route },
    responseType: 'text',
    redirects: 0,
    timeout: '5s',
  });
  const status = response.status;
  let ok = false;
  if (status === 200) {
    try { ok = publicProbe ? response.json('status') === 'ok' : Array.isArray(response.json('items')); } catch { /* réponse inattendue */ }
  }
  const statusClass = [200, 401, 403, 404, 429].includes(status) ? String(status)
    : status >= 500 ? '5xx' : 'other';
  restStatus.add(1, { ...tags, status_class: statusClass });
  restError.add(!ok, tags);
  if (ok) sample(restDuration, response.timings.duration, tags, route);
}

export function socketio() {
  const { token, conversationId } = publicProbe ? {} : fixture();
  const startedAt = Date.now();
  const startTags = { phase: phase() };
  const url = origin.replace(/^http/, 'ws') + '/socket.io/?EIO=4&transport=websocket';
  let authenticatedAt;
  let engineReady = false;
  let joined = false;
  let plannedClose = false;
  let nextId = 0;
  let pending;
  let typing = false;

  try {
    ws.connect(url, { tags: { name: 'Socket.IO', ...startTags } }, (socket) => {
      function finishAck(ok) {
        const { event, sentAt, tags } = pending;
        pending = undefined;
        ackError.add(!ok, tags);
        if (ok) sample(ackDuration, Date.now() - sentAt, { ...tags, event }, event);
      }

      function send(event, payload) {
        if (pending) return;
        const id = nextId++;
        pending = { id, event, sentAt: Date.now(), tags: { phase: phase() } };
        socket.send('42' + id + JSON.stringify([event, { conversation_id: conversationId, ...payload }]));
        socket.setTimeout(() => {
          if (pending?.id === id) {
            finishAck(false);
            socket.close();
          }
        }, ackTimeout);
      }

      socket.on('open', () => {
        sample(upgradeDuration, Date.now() - startedAt, startTags, 'socket_upgrade');
      });
      function planClose() {
        socket.setTimeout(() => {
          plannedClose = true;
          socket.close();
        }, session * 1000);
      }

      socket.on('message', (packet) => {
        if (packet.startsWith('0{')) {
          engineReady = true;
          sample(engineDuration, Date.now() - startedAt, startTags, 'engine_open');
          if (publicProbe) planClose();
          else socket.send('40' + JSON.stringify({ token }));
        } else if (packet === '2') {
          socket.send('3');
        } else if (packet.startsWith('40{')) {
          authenticatedAt = Date.now();
          sample(connectDuration, authenticatedAt - startedAt, startTags, 'socket_auth');
          send('join_room', {});
          planClose();
        } else if (packet.startsWith('44')) {
          socket.close();
        } else if (packet.startsWith('43')) {
          const match = /^43(\d+)(\[.*\])$/.exec(packet);
          if (!match || !pending || Number(match[1]) !== pending.id) return;
          const { event } = pending;
          const ok = JSON.parse(match[2])?.[0]?.ok === true;
          finishAck(ok);
          if (!ok) {
            socket.close();
          } else if (event === 'join_room') {
            joined = true;
            socket.setInterval(() => {
              if (Date.now() - authenticatedAt + ackTimeout >= session * 1000) return;
              typing = !typing;
              send('typing', { typing });
            }, eventInterval);
          }
        }
      });
      socket.on('close', () => { if (pending) finishAck(false); });
      socket.setTimeout(() => { if (!(publicProbe ? engineReady : authenticatedAt)) socket.close(); }, ackTimeout);
    });
  } catch {
    // Une tentative de connexion échouée reste un échantillon de résultat.
  }
  const ready = publicProbe ? engineReady : authenticatedAt && joined;
  const failed = !ready || !plannedClose;
  connectError.add(failed, startTags);
  if (failed) sleep(2);
}

export function handleSummary(data) {
  const metrics = data.metrics;
  const values = (name) => metrics[name]?.values;
  const failed = Object.entries(metrics).flatMap(([name, metric]) =>
    Object.entries(metric.thresholds ?? {}).filter(([, result]) => !result.ok).map(([rule]) => name + ' ' + rule));
  const result = {
    configuration: { publicProbe, ramp, hold, session, eventInterval, restRates, socketVus, comptes: fixtures.length },
    metrics,
    thresholdsFailed: failed,
  };
  const lines = [
    'TEST-03 · ' + (failed.length ? failed.length + ' seuil(s) en échec' : 'seuils atteints'),
    'Requêtes REST ' + (values('app_rest_status')?.count ?? 0),
    'Connexions Engine.IO ' + (values('app_ws_engine_ms')?.count ?? 0),
    'Connexions Socket.IO authentifiées ' + (values('app_ws_auth_ms')?.count ?? 0),
    'Rapport JSON ' + (SUMMARY_FILE ?? 'désactivé'),
  ];
  return {
    stdout: lines.join('\n') + '\n',
    ...(SUMMARY_FILE ? { [SUMMARY_FILE]: JSON.stringify(result, null, 2) + '\n' } : {}),
  };
}
