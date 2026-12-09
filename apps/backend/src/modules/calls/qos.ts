import type { Queryable } from '../../shared/index.js';

export interface CallQosSample {
  via_relais_turn: boolean | null;
  rtt_ms?: number;
  gigue_ms?: number;
  perte_paquets_pct?: number;
  debit_kbps?: number;
}

export async function saveCallQos(db: Queryable, userId: string, callId: string, sample: CallQosSample) {
  const { rowCount } = await db.query(
    `INSERT INTO metriques_qos_appel
       (appel_id, utilisateur_id, via_relais_turn, rtt_ms, gigue_ms, perte_paquets_pct, debit_kbps)
     SELECT a.id, $2, $3, $4, $5, $6, $7
       FROM appels a
       JOIN conversations c ON c.id = a.conversation_id
       JOIN utilisateurs u ON u.id = $2 AND u.etat_compte = 'actif'
      WHERE a.id = $1 AND a.demarre_le IS NOT NULL AND a.termine_le IS NULL
        AND u.id IN (c.participant_1_id, c.participant_2_id)
        FOR SHARE OF a`,
    [callId, userId, sample.via_relais_turn, sample.rtt_ms, sample.gigue_ms,
      sample.perte_paquets_pct, sample.debit_kbps],
  );
  return rowCount === 1;
}
