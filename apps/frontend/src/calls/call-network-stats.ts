export type CallNetworkStat = RTCStats & {
  selectedCandidatePairId?: string
  localCandidateId?: string
  remoteCandidateId?: string
  candidateType?: string
  currentRoundTripTime?: number
  roundTripTime?: number
  jitter?: number
  packetsReceived?: number
  packetsLost?: number
  fractionLost?: number
  bytesReceived?: number
  bytesSent?: number
}

type StatsSnapshot = {
  get(id: string): CallNetworkStat | undefined
  forEach(callback: (stat: CallNetworkStat) => void): void
}

export type CallNetworkStats = {
  rttMs?: number
  jitterMs?: number
  packetLossPercent?: number
  bitrateKbps?: number
  viaRelayTurn?: boolean
}

export type CallNetworkQuality = 'good' | 'fair' | 'poor' | 'unknown'

function isFiniteNumber(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value)
}

function isNonnegative(value: number | undefined): value is number {
  return isFiniteNumber(value) && value >= 0
}

function maxDefined(previous: number | undefined, value: number): number {
  return previous === undefined ? value : Math.max(previous, value)
}

function counterDelta(current: number | undefined, previous: number | undefined) {
  if (isNonnegative(current) && isNonnegative(previous) && current >= previous) {
    return current - previous
  }
}

export function calculateCallNetworkStats(current: StatsSnapshot, previous?: StatsSnapshot): CallNetworkStats {
  let iceRtt: number | undefined
  let viaRelayTurn: boolean | undefined
  let mediaRtt: number | undefined
  let localJitter: number | undefined
  let remoteJitter: number | undefined
  let remoteLoss: number | undefined
  let received = 0
  let lost = 0
  let bitrateKbps: number | undefined

  current.forEach((stat) => {
    if (stat.type === 'transport' && stat.selectedCandidatePairId) {
      const pair = current.get(stat.selectedCandidatePairId)
      if (pair?.type === 'candidate-pair') {
        if (isNonnegative(pair.currentRoundTripTime)) iceRtt = maxDefined(iceRtt, pair.currentRoundTripTime)
        const localType = pair.localCandidateId && current.get(pair.localCandidateId)?.candidateType
        const remoteType = pair.remoteCandidateId && current.get(pair.remoteCandidateId)?.candidateType
        if (localType === 'relay' || remoteType === 'relay') viaRelayTurn = true
        else if (viaRelayTurn === undefined && localType && remoteType) viaRelayTurn = false
      }
    }

    if (stat.type === 'remote-inbound-rtp') {
      if (isNonnegative(stat.roundTripTime)) mediaRtt = maxDefined(mediaRtt, stat.roundTripTime)
      if (isNonnegative(stat.jitter)) remoteJitter = maxDefined(remoteJitter, stat.jitter)
      if (isNonnegative(stat.fractionLost) && stat.fractionLost <= 1) {
        remoteLoss = maxDefined(remoteLoss, stat.fractionLost)
      }
    }

    const inbound = stat.type === 'inbound-rtp'
    if (inbound && stat.packetsReceived !== 0 && isNonnegative(stat.jitter)) {
      localJitter = maxDefined(localJitter, stat.jitter)
    }

    if (!inbound && stat.type !== 'outbound-rtp') return
    const before = previous?.get(stat.id)
    if (!before || before.type !== stat.type) return
    const elapsedMs = stat.timestamp - before.timestamp
    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return

    const byteCounter = inbound ? 'bytesReceived' : 'bytesSent'
    const bytes = counterDelta(stat[byteCounter], before[byteCounter])
    if (bytes !== undefined) bitrateKbps = (bitrateKbps ?? 0) + bytes * 8 / elapsedMs

    if (!inbound) return
    const receivedDelta = counterDelta(stat.packetsReceived, before.packetsReceived)
    if (receivedDelta === undefined || !isFiniteNumber(stat.packetsLost) || !isFiniteNumber(before.packetsLost)) return

    received += receivedDelta
    // Des paquets arrivés en retard peuvent réduire le compteur de pertes.
    lost += Math.max(0, stat.packetsLost - before.packetsLost)
  })

  const rtt = iceRtt ?? mediaRtt
  const jitter = localJitter ?? remoteJitter
  const loss = received + lost > 0 ? lost / (received + lost) : remoteLoss
  return {
    rttMs: rtt === undefined ? undefined : rtt * 1000,
    jitterMs: jitter === undefined ? undefined : jitter * 1000,
    packetLossPercent: loss === undefined ? undefined : loss * 100,
    bitrateKbps,
    ...(viaRelayTurn !== undefined && { viaRelayTurn }),
  }
}

export function getCallNetworkQuality(stats?: CallNetworkStats): CallNetworkQuality {
  const { rttMs, jitterMs, packetLossPercent } = stats ?? {}
  const checks = [
    { value: rttMs, fair: 150, poor: 300 },
    { value: jitterMs, fair: 30, poor: 60 },
    { value: packetLossPercent, fair: 2, poor: 5 },
  ]

  if (checks.some(({ value, poor }) => value !== undefined && value >= poor)) return 'poor'
  if (checks.some(({ value, fair }) => value !== undefined && value >= fair)) return 'fair'
  if (checks.some(({ value }) => value !== undefined)) return 'good'
  return 'unknown'
}

const STATS_INTERVAL_MS = 2000

export function collectCallNetworkStats(
  peer: Pick<RTCPeerConnection, 'connectionState' | 'getStats'>,
  signal: AbortSignal,
  publish: (stats: CallNetworkStats | undefined) => void,
): void {
  if (signal.aborted || typeof peer.getStats !== 'function') return
  let previous: StatsSnapshot | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })

  async function poll() {
    let current: StatsSnapshot | undefined
    if (peer.connectionState === 'connected') {
      try {
        current = await peer.getStats()
      } catch {
        // Une lecture peut échouer pendant une transition de connexion.
      }
    }

    if (signal.aborted) return
    if (peer.connectionState !== 'connected') current = undefined
    publish(current && calculateCallNetworkStats(current, previous))
    previous = current
    if (!signal.aborted) timer = setTimeout(poll, STATS_INTERVAL_MS)
  }

  void poll()
}
