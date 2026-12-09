import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { calculateCallNetworkStats, collectCallNetworkStats, getCallNetworkQuality } from '../src/calls/call-network-stats.ts'
import type { CallNetworkStat } from '../src/calls/call-network-stats.ts'

function report(...stats: CallNetworkStat[]): RTCStatsReport {
  return new Map(stats.map((stat) => [stat.id, stat]))
}

test('mesure le RTT sélectionné, le jitter maximal, la perte pondérée et le débit des deux sens', () => {
  const previous = report(
    { id: 'audio', type: 'inbound-rtp', timestamp: 1000, packetsReceived: 100, packetsLost: 1, bytesReceived: 1000 },
    { id: 'video', type: 'inbound-rtp', timestamp: 1000, packetsReceived: 200, packetsLost: 4, bytesReceived: 2000 },
    { id: 'sent', type: 'outbound-rtp', timestamp: 1000, bytesSent: 3000 },
  )
  const current = report(
    { id: 'transport', type: 'transport', timestamp: 3000, selectedCandidatePairId: 'selected' },
    { id: 'selected', type: 'candidate-pair', timestamp: 3000, currentRoundTripTime: 0.125 },
    { id: 'other', type: 'candidate-pair', timestamp: 3000, currentRoundTripTime: 0.9 },
    { id: 'remote', type: 'remote-inbound-rtp', timestamp: 3000, roundTripTime: 0.4, jitter: 0.04, fractionLost: 0.08 },
    { id: 'audio', type: 'inbound-rtp', timestamp: 2000, packetsReceived: 198, packetsLost: 3, bytesReceived: 2000, jitter: 0.012 },
    { id: 'video', type: 'inbound-rtp', timestamp: 3000, packetsReceived: 290, packetsLost: 14, bytesReceived: 12000, jitter: 0.025 },
    { id: 'sent', type: 'outbound-rtp', timestamp: 3000, bytesSent: 23000 },
  )

  assert.deepEqual(calculateCallNetworkStats(current, previous), {
    rttMs: 125, jitterMs: 25, packetLossPercent: 6, bitrateKbps: 128,
  })
  assert.deepEqual(calculateCallNetworkStats(current), {
    rttMs: 125, jitterMs: 25, packetLossPercent: 8, bitrateKbps: undefined,
  })
})

test('identifie un relais TURN à partir de la paire ICE sélectionnée', () => {
  const snapshot = (candidateType: string) => report(
    { id: 'transport', type: 'transport', timestamp: 1000, selectedCandidatePairId: 'pair' },
    { id: 'pair', type: 'candidate-pair', timestamp: 1000, localCandidateId: 'local', remoteCandidateId: 'remote' },
    { id: 'local', type: 'local-candidate', timestamp: 1000, candidateType: 'host' },
    { id: 'remote', type: 'remote-candidate', timestamp: 1000, candidateType },
  )
  assert.equal(calculateCallNetworkStats(snapshot('relay')).viaRelayTurn, true)
  assert.equal(calculateCallNetworkStats(snapshot('srflx')).viaRelayTurn, false)
  assert.equal(calculateCallNetworkStats(report()).viaRelayTurn, undefined)
})

test('ignore les données absentes, les flux nouveaux et les compteurs sans progression valide', () => {
  const previous = report(
    { id: 'reset', type: 'inbound-rtp', timestamp: 1000, packetsReceived: 20, packetsLost: 2, bytesReceived: 500 },
    { id: 'cached', type: 'outbound-rtp', timestamp: 1000, bytesSent: 200 },
    { id: 'missing', type: 'inbound-rtp', timestamp: 1000, packetsReceived: 20, bytesReceived: 500 },
  )
  const current = report(
    { id: 'reset', type: 'inbound-rtp', timestamp: 2000, packetsReceived: 2, packetsLost: 1, bytesReceived: 100, jitter: NaN },
    { id: 'cached', type: 'outbound-rtp', timestamp: 1000, bytesSent: 200 },
    { id: 'missing', type: 'inbound-rtp', timestamp: 2000, packetsReceived: 25, packetsLost: 1 },
    { id: 'new', type: 'inbound-rtp', timestamp: 2000, packetsReceived: 0, packetsLost: 0, bytesReceived: 1000, jitter: 0 },
    { id: 'transport', type: 'transport', timestamp: 2000, selectedCandidatePairId: 'absent' },
    { id: 'remote', type: 'remote-inbound-rtp', timestamp: 2000, roundTripTime: 0.06 },
  )

  assert.deepEqual(calculateCallNetworkStats(current, previous), {
    rttMs: 60, jitterMs: undefined, packetLossPercent: undefined, bitrateKbps: undefined,
  })
  assert.equal(getCallNetworkQuality(calculateCallNetworkStats(report())), 'unknown')
})

test('lit le jitter et la fraction perdue signalés à distance en l’absence de valeurs locales', () => {
  const current = report(
    { id: 'outgoing-audio', type: 'remote-inbound-rtp', timestamp: 1000, jitter: 0.01, fractionLost: 0 },
    { id: 'outgoing-video', type: 'remote-inbound-rtp', timestamp: 1000, jitter: 0.02, fractionLost: 0.03 },
    { id: 'invalid', type: 'remote-inbound-rtp', timestamp: 1000, jitter: -1, fractionLost: 2 },
  )

  assert.deepEqual(calculateCallNetworkStats(current), {
    rttMs: undefined, jitterMs: 20, packetLossPercent: 3, bitrateKbps: undefined,
  })
})

test('préserve les zéros mesurés et neutralise la baisse du compteur de pertes', () => {
  const previous = report(
    { id: 'audio', type: 'inbound-rtp', timestamp: 1000, packetsReceived: 50, packetsLost: 3 },
    { id: 'sent', type: 'outbound-rtp', timestamp: 1000, bytesSent: 10 },
  )
  const current = report(
    { id: 'audio', type: 'inbound-rtp', timestamp: 2000, packetsReceived: 51, packetsLost: 2, jitter: 0 },
    { id: 'sent', type: 'outbound-rtp', timestamp: 2000, bytesSent: 10 },
  )
  assert.deepEqual(calculateCallNetworkStats(current, previous), {
    rttMs: undefined, jitterMs: 0, packetLossPercent: 0, bitrateKbps: 0,
  })
})

test('classe l’appel selon la moins bonne des mesures réseau disponibles', () => {
  assert.equal(getCallNetworkQuality({ bitrateKbps: 5 }), 'unknown')
  assert.equal(getCallNetworkQuality({ rttMs: 149, jitterMs: 29, packetLossPercent: 1, bitrateKbps: 0 }), 'good')
  assert.equal(getCallNetworkQuality({ rttMs: 150 }), 'fair')
  assert.equal(getCallNetworkQuality({ jitterMs: 30 }), 'fair')
  assert.equal(getCallNetworkQuality({ packetLossPercent: 2 }), 'fair')
  assert.equal(getCallNetworkQuality({ rttMs: 300 }), 'poor')
  assert.equal(getCallNetworkQuality({ jitterMs: 60 }), 'poor')
  assert.equal(getCallNetworkQuality({ rttMs: 20, packetLossPercent: 5 }), 'poor')
})

test('arrête le minuteur de collecte dès la fin de l’appel', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const call = new AbortController()
  const getStats = mock.fn(async () => report())
  const publish = mock.fn()
  collectCallNetworkStats({ connectionState: 'connected', getStats }, call.signal, publish)
  await setImmediate()
  mock.timers.tick(2000)
  await setImmediate()
  assert.equal(getStats.mock.callCount(), 2)
  assert.equal(publish.mock.callCount(), 2)

  call.abort()
  mock.timers.tick(10_000)
  await setImmediate()
  assert.equal(getStats.mock.callCount(), 2)
  assert.equal(publish.mock.callCount(), 2)
})

test('ignore la réponse en cours après raccrochage et ne superpose pas les lectures', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const call = new AbortController()
  const pending = Promise.withResolvers<RTCStatsReport>()
  const getStats = mock.fn(() => pending.promise)
  const publish = mock.fn()
  collectCallNetworkStats({ connectionState: 'connected', getStats }, call.signal, publish)
  mock.timers.tick(10_000)
  assert.equal(getStats.mock.callCount(), 1)

  call.abort()
  pending.resolve(report())
  await setImmediate()
  mock.timers.tick(10_000)
  assert.equal(getStats.mock.callCount(), 1)
  assert.equal(publish.mock.callCount(), 0)
})

test('signale un échec de lecture et reprend avec une nouvelle base de calcul', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const call = new AbortController()
  const first = report({ id: 'sent', type: 'outbound-rtp', timestamp: 1000, bytesSent: 10 })
  const recovery = report({ id: 'sent', type: 'outbound-rtp', timestamp: 5000, bytesSent: 1000 })
  const getStats = mock.fn(async () => recovery)
  getStats.mock.mockImplementationOnce(async () => first, 0)
  getStats.mock.mockImplementationOnce(async () => { throw new Error('lecture impossible') }, 1)
  const publish = mock.fn()
  collectCallNetworkStats({ connectionState: 'connected', getStats }, call.signal, publish)

  await setImmediate()
  mock.timers.tick(2000)
  await setImmediate()
  assert.equal(publish.mock.calls[1].arguments[0], undefined)
  mock.timers.tick(2000)
  await setImmediate()
  assert.equal(publish.mock.calls[2].arguments[0].bitrateKbps, undefined)
  call.abort()
})
