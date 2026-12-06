import { render } from 'preact'
import '../../src/index.css'
import '../../src/app.css'
import { createChatApi } from '../../src/chat/chat-api.ts'
import { Messenger } from '../../src/chat/Messenger.tsx'

const identity = JSON.parse(sessionStorage.getItem('messenger-test-account')!)

const BrowserPeer = window.RTCPeerConnection
const peers: RTCPeerConnection[] = []
window.RTCPeerConnection = class extends BrowserPeer {
  constructor(config: RTCConfiguration) {
    super(config)
    peers.push(this)
  }
}

Object.assign(window, {
  setTestTabVisibility(visible: boolean) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: visible ? 'visible' : 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  },
  async receivedAudioPackets() {
    const peer = peers.at(-1)
    if (!peer) return 0
    const stats = await peer.getStats()
    let packets = 0
    stats.forEach((value) => {
      if (value.type === 'inbound-rtp' && value.kind === 'audio') packets += value.packetsReceived
    })
    return packets
  },
})

render(<Messenger identity={identity} api={createChatApi(new URL('/api/v1', location.origin), async () => identity.token)}
  error={null} logout={async () => undefined} />, document.getElementById('app')!)
