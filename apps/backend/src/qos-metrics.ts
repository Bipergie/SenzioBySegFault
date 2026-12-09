import { Gauge, type Registry } from '@prometheus-io/client';
import { withTransaction, type ConnectionSource } from './shared/index.js';

type Path = 'direct' | 'turn' | 'unknown';
type QosRow = {
  via_relais_turn: boolean | null;
  samples: number;
  rtt: number | null;
  jitter: number | null;
  packet_loss: number | null;
  bitrate: number | null;
};

const REFRESH_INTERVAL_MS = 60_000;

export function registerQosMetrics(registry: Registry, db: ConnectionSource, logError: () => void) {
  const gauges = {
    samples: gauge('senzio_qos_samples', 'Nombre de mesures WebRTC sur cinq minutes.'),
    rtt: gauge('senzio_qos_rtt_ms', 'RTT moyen sur cinq minutes en millisecondes.'),
    jitter: gauge('senzio_qos_jitter_ms', 'Gigue moyenne sur cinq minutes en millisecondes.'),
    packet_loss: gauge('senzio_qos_packet_loss_percent', 'Perte moyenne de paquets sur cinq minutes en pourcentage.'),
    bitrate: gauge('senzio_qos_bitrate_kbps', 'Débit moyen sur cinq minutes en kilobits par seconde.'),
  };
  let nextRefresh = 0;
  let pending = false;

  function gauge(name: string, help: string) {
    return new Gauge({ name, help, labelNames: ['path'] as const, registers: [registry] });
  }

  function clearSeries() {
    for (const metric of Object.values(gauges)) metric.reset();
  }

  return function refresh() {
    if (pending || Date.now() < nextRefresh) return;
    pending = true;
    nextRefresh = Date.now() + REFRESH_INTERVAL_MS;

    // Exécuté en arrière-plan pour conserver les métriques HTTP accessibles quand la base est indisponible.
    void withTransaction(async (client) => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      return client.query<QosRow>(`
        SELECT via_relais_turn, count(*)::float8 AS samples,
               avg(rtt_ms) FILTER (WHERE rtt_ms < 'Infinity'::real) AS rtt,
               avg(gigue_ms) FILTER (WHERE gigue_ms < 'Infinity'::real) AS jitter,
               avg(perte_paquets_pct) AS packet_loss, avg(debit_kbps)::float8 AS bitrate
        FROM metriques_qos_appel
        WHERE mesuree_le BETWEEN now() - interval '5 minutes' AND now()
        GROUP BY via_relais_turn
      `);
    }, db).then(({ rows }) => {
      clearSeries();
      gauges.samples.set({ path: 'direct' }, 0);
      gauges.samples.set({ path: 'turn' }, 0);
      for (const row of rows) {
        const path: Path = row.via_relais_turn === null ? 'unknown' : row.via_relais_turn ? 'turn' : 'direct';
        for (const name of Object.keys(gauges) as Array<keyof typeof gauges>) {
          const value = row[name];
          if (value !== null) gauges[name].set({ path }, value);
        }
      }
    }).catch(() => {
      clearSeries();
      logError();
    }).finally(() => {
      pending = false;
    });
  };
}
