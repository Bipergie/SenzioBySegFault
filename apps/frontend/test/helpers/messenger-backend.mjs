import { fork } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

const fixture = fileURLToPath(new URL('../../../backend/test/helpers/messenger-browser.ts', import.meta.url))
const tsx = new URL('../../../backend/node_modules/tsx/dist/loader.mjs', import.meta.url)

export async function startMessengerBackend(test) {
  const child = fork(fixture, [], { execArgv: ['--import', tsx.href], env: { ...process.env, NODE_ENV: 'test' } })
  const exit = once(child, 'exit')
  test.after(async () => {
    if (child.connected) child.send({ stop: true })
    const [code, signal] = await exit
    if (code !== 0) throw new Error(`Serveur de test arrêté (${code ?? signal}).`)
  })

  const [fixtureData] = await Promise.race([
    once(child, 'message'),
    exit.then(([code, signal]) => { throw new Error(`Serveur de test arrêté avant le démarrage (${code ?? signal}).`) }),
  ])
  return { ...fixtureData, dropConnection: (userId) => child.send({ drop: userId }) }
}
