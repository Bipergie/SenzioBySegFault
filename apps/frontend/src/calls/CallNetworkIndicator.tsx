import { getCallNetworkQuality } from './call-network-stats.ts'
import type { CallNetworkQuality, CallNetworkStats } from './call-network-stats.ts'

const qualityLabels: Record<CallNetworkQuality, string> = {
  good: 'Bonne',
  fair: 'Moyenne',
  poor: 'Faible',
  unknown: 'Indisponible',
}

const formatNumber = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 })

function formatMetric(value: number | undefined, unit: string) {
  return value === undefined ? 'Indisponible' : `${formatNumber.format(value)} ${unit}`
}

export function CallNetworkIndicator({ stats }: { stats?: CallNetworkStats }) {
  const quality = getCallNetworkQuality(stats)

  return <details class="call-network">
    <summary>
      <span class="call-network-status" role="status" data-quality={quality}>
        Qualité réseau · {qualityLabels[quality]}
      </span>
    </summary>
    <dl>
      <dt>Latence (RTT)</dt><dd>{formatMetric(stats?.rttMs, 'ms')}</dd>
      <dt>Jitter</dt><dd>{formatMetric(stats?.jitterMs, 'ms')}</dd>
      <dt>Perte de paquets</dt><dd>{formatMetric(stats?.packetLossPercent, '%')}</dd>
      <dt>Débit total</dt><dd>{formatMetric(stats?.bitrateKbps, 'kbit/s')}</dd>
    </dl>
  </details>
}
