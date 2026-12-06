import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { createServer } from 'vite'

test('les deux participants reçoivent les pistes audio et vidéo', { timeout: 40_000 }, async () => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 } })
  let browser
  try {
    await server.listen()
    const { port } = server.httpServer.address()
    browser = await chromium.launch({
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    })
    const page = await browser.newPage()
    page.setDefaultTimeout(10_000)
    await page.goto(`http://127.0.0.1:${port}/test/browser/webrtc.html`)
    await page.getByRole('button', { name: 'Appeler' }).click()
    await page.getByText('incoming', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Accepter' }).click()
    const expected = [['audio', 'video'], ['audio', 'video']]
    let received
    for (let attempt = 0; attempt < 100; attempt++) {
      received = await page.evaluate(() => window.receivedTracks())
      if (JSON.stringify(received) === JSON.stringify(expected)) break
      await delay(100)
    }
    assert.deepEqual(received, expected)
  } finally {
    await browser?.close()
    await server.close()
  }
})
