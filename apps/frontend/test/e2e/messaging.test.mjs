import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { startMessengerBackend } from '../helpers/messenger-backend.mjs'
import { stubEntra } from './entra-provider.mjs'

const button = (page, name) => page.getByRole('button', { name, exact: true })
const status = (page, name) => page.getByRole('banner').getByText(name, { exact: true })
const sidebar = (page) => page.getByRole('navigation', { name: 'Conversations' })
const thread = (page) => page.getByRole('region', { name: 'Fil de discussion' })
const composer = (page) => thread(page).getByRole('textbox', { name: 'Écrire un message' })
const message = (page, text) => thread(page).getByRole('article').filter({
  has: page.getByText(text, { exact: true }),
})

async function send(page, text) {
  await composer(page).fill(text)
  await button(page, 'Envoyer').click()
}

async function expectDelivered(sender, recipient, text) {
  const outgoing = message(sender, text)
  const incoming = message(recipient, text)
  await outgoing.getByRole('img', { name: /^(Envoyé|Lu)$/ }).waitFor()
  await incoming.waitFor()
  assert.equal(await incoming.getAttribute('id'), await outgoing.getAttribute('id'))
}

test('TEST-02 · parcours de messagerie Senzio', { timeout: 90_000 }, async (t) => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Renseigner TEST_DATABASE_URL avec une base PostgreSQL de test.')
  const backend = await startMessengerBackend(t)
  const [aliceAccount, bobAccount] = backend.accounts
  const vite = await createServer({
    envDir: false,
    define: {
      'import.meta.env.VITE_AZURE_CLIENT_ID': JSON.stringify(backend.clientId),
      'import.meta.env.VITE_AZURE_TENANT_ID': JSON.stringify(backend.tenantId),
      'import.meta.env.VITE_SENZIO_API_CLIENT_ID': JSON.stringify(backend.clientId),
      'import.meta.env.VITE_SENZIO_API_BASE_URL': '"/api/v1"',
    },
    server: { host: '127.0.0.1', port: 0, proxy: {
      '/api/': { target: backend.origin },
      '/socket.io/': { target: backend.origin, ws: true },
    } },
  })

  let browser
  try {
    await vite.listen()
    const app = `http://127.0.0.1:${vite.httpServer.address().port}`
    browser = await chromium.launch()

    async function signIn(scenario, account, beforeLogin) {
      const context = await browser.newContext()
      scenario.after(() => context.close())
      await stubEntra(context, app, backend, account)
      const page = await context.newPage()
      page.setDefaultTimeout(10_000)
      await page.goto(app)
      await page.getByRole('heading', { name: 'Bienvenue sur Senzio' }).waitFor()
      await beforeLogin?.(page)
      const [response] = await Promise.all([
        page.waitForResponse((response) =>
          new URL(response.url()).pathname === '/api/v1/me' && response.request().method() === 'GET'),
        button(page, 'Se connecter avec Microsoft').click(),
      ])
      assert.equal(response.status(), 200)
      await status(page, 'Réseau disponible').waitFor()
      await button(page, 'Mon profil').click()
      const profile = page.getByRole('main', { name: 'Paramètres' })
      await profile.getByText(account.email, { exact: true }).waitFor()
      await button(profile, 'Messagerie').click()
      return page
    }

    async function privateChat(scenario) {
      const [alice, bob] = await Promise.all([signIn(scenario, aliceAccount), signIn(scenario, bobAccount)])
      await button(alice, 'Nouvelle conversation').click()
      await alice.getByRole('checkbox', { name: 'Bob Senzio' }).check()
      await button(alice, 'Ouvrir la discussion').click()
      await sidebar(bob).getByRole('button', { name: /Alice Senzio/ }).click()
      await Promise.all([composer(alice).waitFor(), composer(bob).waitFor()])
      return { alice, bob }
    }

    await t.test('connexion Microsoft simulée et restauration de la session au rechargement', async (scenario) => {
      const alice = await signIn(scenario, aliceAccount, async (page) => {
        assert.equal((await page.request.get(app + '/api/v1/me')).status(), 401)
        assert.equal(await sidebar(page).count(), 0)
      })
      await alice.reload()
      await sidebar(alice).waitFor()
      await status(alice, 'Réseau disponible').waitFor()
    })

    await t.test('envoi dans les deux sens entre deux sessions Chromium isolées', async (scenario) => {
      const { alice, bob } = await privateChat(scenario)
      await send(alice, 'Bonjour Bob')
      await expectDelivered(alice, bob, 'Bonjour Bob')
      await send(bob, 'Bonjour Alice')
      await expectDelivered(bob, alice, 'Bonjour Alice')
    })

    await t.test('coupure, rattrapage de l’historique et reprise de l’envoi sans doublon', async (scenario) => {
      const visibility = await fetch(backend.origin + '/api/v1/me', {
        method: 'PATCH',
        headers: { authorization: 'Bearer ' + aliceAccount.token, 'content-type': 'application/json' },
        body: JSON.stringify({ presence_visibility: 'all' }),
      })
      assert.equal(visibility.status, 200)
      const { alice, bob } = await privateChat(scenario)
      const before = 'Message avant la coupure'
      await send(alice, before)
      await expectDelivered(alice, bob, before)
      await thread(bob).getByText('En ligne', { exact: true }).waitFor()
      const blockSocket = (route) => route.abort()
      await alice.route('**/socket.io/**', blockSocket)
      await alice.context().setOffline(true)
      await status(alice, 'Réseau indisponible').waitFor()
      // Ferme aussi le transport existant pour garantir que le message suivant est manqué.
      backend.dropConnection(aliceAccount.id)
      await thread(bob).getByText('Hors ligne', { exact: true }).waitFor()
      await status(bob, 'Réseau disponible').waitFor()

      const missed = 'Message envoyé pendant la coupure'
      const queued = 'Message mis en attente'
      await send(bob, missed)
      await message(bob, missed).getByRole('img', { name: 'Envoyé' }).waitFor()
      assert.equal(await message(alice, missed).count(), 0)
      await send(alice, queued)
      await message(alice, queued).getByRole('img', { name: 'En attente' }).waitFor()
      assert.equal(await message(bob, queued).count(), 0)

      await alice.unroute('**/socket.io/**', blockSocket)
      await alice.context().setOffline(false)
      await status(alice, 'Réseau disponible').waitFor()
      await expectDelivered(bob, alice, missed)
      await expectDelivered(alice, bob, queued)
      const resumed = 'Message après la reconnexion'
      await send(bob, resumed)
      await expectDelivered(bob, alice, resumed)

      await alice.reload()
      await sidebar(alice).getByRole('button', { name: /Bob Senzio/ }).click()
      await message(alice, resumed).waitFor()
      for (const page of [alice, bob]) {
        for (const text of [before, missed, queued, resumed]) {
          assert.equal(await message(page, text).count(), 1, text)
        }
      }
    })

    await t.test('la création de groupe suit uniquement la case cochée', async (scenario) => {
      const alice = await signIn(scenario, aliceAccount)
      await button(alice, 'Mon profil').click()
      assert.equal(await button(alice, 'Administration').count(), 0)
      await button(alice, 'Messagerie').click()

      await button(alice, 'Nouvelle conversation').click()
      const dialog = alice.getByRole('dialog', { name: 'Nouvelle conversation' })
      await dialog.getByLabel('Type de conversation').selectOption('groupe')
      await dialog.getByLabel('Nom du salon').fill('Groupe sans Bob')
      const bob = dialog.getByRole('checkbox', { name: 'Bob Senzio' })
      await bob.check()
      assert.equal(await dialog.getByRole('button', { name: /^Retirer/ }).count(), 0)
      await bob.uncheck()
      const [created] = await Promise.all([
        alice.waitForResponse((response) =>
          new URL(response.url()).pathname === '/api/v1/conversations' && response.request().method() === 'POST'),
        button(dialog, 'Créer le salon').click(),
      ])
      assert.equal(created.status(), 201)
      assert.deepEqual(created.request().postDataJSON().member_ids, [])
    })

    await t.test('le nom affiché est visible pour le correspondant et persiste au rechargement', async (scenario) => {
      const { alice, bob } = await privateChat(scenario)
      await button(alice, 'Mon profil').click()
      const name = alice.getByRole('textbox', { name: 'Nom affiché' })
      await name.fill('Alice atelier')
      await button(alice, 'Enregistrer le nom').click()
      await alice.getByText('Nom affiché enregistré.', { exact: true }).waitFor()
      await thread(bob).getByRole('heading', { name: 'Alice atelier', exact: true }).waitFor()
      await alice.reload()
      await button(alice, 'Mon profil').click()
      await alice.waitForFunction(() => document.querySelector('input[maxlength="80"]')?.value === 'Alice atelier')
      await name.fill('')
      await button(alice, 'Enregistrer le nom').click()
      await thread(bob).getByRole('heading', { name: 'Alice Senzio', exact: true }).waitFor()
    })
  } finally {
    await browser?.close()
    await vite.close()
  }
})
