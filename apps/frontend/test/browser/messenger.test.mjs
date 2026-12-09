import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { startMessengerBackend } from '../helpers/messenger-backend.mjs'

const db = process.env.TEST_DATABASE_URL
const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLuoAAAAASUVORK5CYII=', 'base64')
const portrait = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAwCAIAAACXPW0AAAAALklEQVR4nGMwF4slCTGMahjVMIw1vEzoIgmNahjVMJw1eB5eSxIa1TCqYRhrAADvtjY9OiFa5QAAAABJRU5ErkJggg==', 'base64')
const button = (page, name) => page.getByRole('button', { name, exact: true })
const sidebar = (page) => page.getByRole('navigation', { name: 'Conversations', exact: true })
const room = (page, name) => sidebar(page).getByRole('button', { name: new RegExp(name) })
const thread = (page) => page.getByRole('region', { name: 'Fil de discussion' })
const composer = (page) => page.getByRole('textbox', { name: 'Écrire un message' })
const heart = (article, pressed) => article.getByRole('button', { name: 'Réagir avec un cœur', pressed })
const camera = (page) => button(page, 'Caméra')
const mic = (page) => button(page, 'Microphone')
const remote = (page) => page.locator('.call-tile').first()
const remoteVideo = (page) => page.getByLabel('Vidéo de ton interlocuteur')
const openedAvatar = (page) => thread(page).locator('.thread-head .avatar img')
const privateName = 'Alice Senzio'
const peerName = 'Bob Senzio'
const groupName = 'Groupe démo'
const updatedName = 'Groupe renommé'

async function send(page, text) {
  await composer(page).fill(text)
  await button(page, 'Envoyer').click()
  return thread(page).locator('article').filter({ hasText: text })
}

async function expectText(locator, text) {
  await locator.getByText(text, { exact: true }).waitFor()
}

test('messagerie et appel avec trois comptes et des sessions Chromium distinctes', { skip: !db, timeout: 125_000 }, async (t) => {
  const { origin, accounts, dropConnection } = await startMessengerBackend(t)
  let vite
  let browser
  try {
    vite = await createServer({
      server: { host: '127.0.0.1', port: 0, proxy: {
        '/api/': { target: origin },
        '/socket.io/': { target: origin, ws: true },
      } },
    })
    await vite.listen()
    const base = `http://127.0.0.1:${vite.httpServer.address().port}`
    browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] })
    const [contextA, contextB, outsiderContext] = await Promise.all([
      browser.newContext({ viewport: { width: 1300, height: 900 } }),
      browser.newContext({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true }),
      browser.newContext(),
    ])
    async function open(context, account) {
      const page = await context.newPage()
      page.setDefaultTimeout(7500)
      await page.addInitScript((profile) => sessionStorage.setItem('messenger-test-account', JSON.stringify(profile)), account)
      await page.goto(base + '/test/browser/messenger.html')
      await page.getByText('Réseau disponible', { exact: true }).waitFor()
      return page
    }
    const [alice, bob, charlie] = await Promise.all([
      open(contextA, accounts[0]), open(contextB, accounts[1]), open(outsiderContext, accounts[2]),
    ])

    const api = async (account, method, path, body) => {
      const response = await fetch(origin + '/api/v1' + path, {
        method, headers: { authorization: 'Bearer ' + account.token, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
      })
      assert.ok(response.ok, `${method} ${path} (${response.status})`)
      return response.json()
    }
    const aliceProfile = () => api(accounts[0], 'GET', '/me')
    const getAliceDirectoryChoice = () =>
      charlie.locator('label').filter({ has: charlie.getByRole('checkbox', { name: privateName }) })
    let privateId

    await t.test('sélection en privé et en groupe, renommage et réactions en temps réel', async () => {
      await api(accounts[1], 'PATCH', '/me', { presence_visibility: 'all' })
      await button(alice, 'Nouvelle conversation').click()
      const peerChoice = alice.getByRole('checkbox', { name: peerName })
      const charlieChoice = alice.getByRole('checkbox', { name: 'Charlie Senzio' })
      await peerChoice.check()
      await peerChoice.uncheck()
      assert.equal(await button(alice, 'Ouvrir la discussion').isDisabled(), true)
      await charlieChoice.check()
      await peerChoice.check()
      assert.equal(await charlieChoice.isChecked(), false)
      await button(alice, 'Ouvrir la discussion').click()
      await composer(alice).waitFor()
      await room(bob, privateName).waitFor()
      await expectText(thread(alice), 'En ligne')
      const onlineDot = thread(alice).locator('.avatar-dot.is-online')
      const onlineColor = () => onlineDot.evaluate((dot) => getComputedStyle(dot).backgroundColor)
      const darkGreen = await onlineColor()
      await button(alice, 'Activer le mode clair').click()
      assert.equal(await onlineColor(), darkGreen)
      await button(alice, 'Activer le mode sombre').click()
      const rooms = await api(accounts[0], 'GET', '/conversations')
      privateId = rooms.items.find(({ type }) => type === 'privee').id

      await button(alice, 'Nouvelle conversation').click()
      await alice.getByLabel('Type de conversation').selectOption('groupe')
      await alice.getByLabel('Nom du salon').fill(groupName)
      await alice.getByRole('checkbox', { name: peerName }).check()
      await alice.getByRole('checkbox', { name: 'Charlie Senzio' }).check()
      assert.equal(await button(alice, 'Retirer Charlie Senzio').count(), 0)
      await charlieChoice.uncheck()
      assert.equal(await alice.getByRole('checkbox', { name: 'Charlie Senzio' }).isChecked(), false)
      assert.equal(await alice.getByRole('checkbox', { name: peerName }).isChecked(), true)
      await button(alice, 'Créer le salon').click()
      await thread(alice).getByRole('heading', { name: groupName }).waitFor()
      await room(bob, privateName).click()
      await button(alice, 'Renommer le groupe').click()
      await alice.getByLabel('Nom du groupe').fill(updatedName)
      await button(alice, 'Confirmer').click()
      await thread(alice).getByRole('heading', { name: updatedName }).waitFor()
      await expectText(alice.getByRole('complementary', { name: 'Détails de la conversation' }), updatedName)
      await expectText(thread(bob), privateName)
      await button(bob, 'Retour aux salons').click()
      await room(bob, updatedName).click()
      await thread(bob).getByRole('heading', { name: updatedName }).waitFor()

      const article = await send(alice, 'Réaction en groupe')
      await heart(article, false).click()
      await heart(article, true).getByText('1', { exact: true }).waitFor()
      assert.equal(await heart(article, true).locator('svg').evaluate((icon) => getComputedStyle(icon).fill), 'rgb(235, 52, 88)')
      const observed = thread(bob).locator('article').filter({ hasText: 'Réaction en groupe' })
      await heart(observed, false).getByText('1', { exact: true }).waitFor()
      assert.equal(await observed.locator('.reaction').count(), 0)
      await heart(observed, false).click()
      await heart(article, true).getByText('2', { exact: true }).waitFor()
      await bob.reload()
      await room(bob, updatedName).click()
      await heart(observed, true).getByText('2', { exact: true }).waitFor()
      await heart(observed, true).click()
      await heart(article, true).getByText('1', { exact: true }).waitFor()
    })

    await t.test('le transfert s’affiche immédiatement pour les deux membres et retire les anciens droits', async () => {
      await button(bob, 'Afficher les détails').tap()
      const details = bob.getByRole('complementary', { name: 'Détails de la conversation' })
      const bobMembership = details.getByRole('listitem').filter({ hasText: peerName })
      await expectText(bobMembership, 'Membre · En ligne')
      await button(alice, 'Transférer la propriété').click()
      await alice.getByRole('combobox', { name: 'Nouveau propriétaire' }).selectOption(accounts[1].id)
      await button(alice, 'Confirmer').click()
      await expectText(bobMembership, 'Propriétaire · En ligne')
      await button(bob, 'Transférer la propriété').waitFor()
      await button(alice, 'Renommer le groupe').waitFor({ state: 'hidden' })
      assert.equal(await button(alice, 'Ajouter des membres').count(), 0)
      await button(bob, 'Fermer les détails').tap()
    })

    await t.test('émojis sur écran étroit, réaction privée et lecture visible persistante', async () => {
      await composer(bob).fill('AvantAprès')
      await composer(bob).evaluate((field) => field.setSelectionRange(5, 5))
      await button(bob, 'Émojis').tap()
      const picker = bob.getByRole('group', { name: 'Ajouter un émoji' })
      const category = picker.getByLabel('Catégorie d’émojis')
      assert.equal(await category.locator('option').count(), 7)
      assert.equal(await category.locator('option:checked').textContent(), 'Tout')
      assert.equal(await picker.getByRole('button').count(), 108)
      const bounds = await picker.boundingBox()
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 375)
      const categoryBeforeScroll = await category.boundingBox()
      await picker.getByRole('button', { name: 'Avion', exact: true }).scrollIntoViewIfNeeded()
      assert.ok(await picker.locator('.emoji-choices').evaluate((choices) => choices.scrollTop > 0))
      assert.deepEqual(await category.boundingBox(), categoryBeforeScroll)
      await category.selectOption({ label: 'Cuisine' })
      await bob.keyboard.press('Tab')
      await bob.keyboard.press('ArrowRight')
      await bob.keyboard.press('Enter')
      assert.equal(await composer(bob).inputValue(), 'Avant🍓Après')
      assert.equal(await composer(bob).evaluate((field) => field.selectionStart), 7)
      await button(bob, 'Émojis').tap()
      await picker.waitFor()
      await bob.keyboard.press('Escape')
      await picker.waitFor({ state: 'hidden' })
      assert.equal(await button(bob, 'Émojis').evaluate((node) => node === document.activeElement), true)
      await button(bob, 'Émojis').tap()
      await thread(bob).getByRole('heading').tap()
      await picker.waitFor({ state: 'hidden' })
      await button(bob, 'Émojis').tap()
      await button(bob, 'Retour aux salons').tap()
      await room(bob, privateName).click()
      await picker.waitFor({ state: 'hidden' })
      await bob.evaluate(() => window.setTestTabVisibility(false))
      await room(alice, peerName).click()
      const first = await send(alice, 'Première lecture')
      const second = await send(alice, 'Deuxième lecture')
      await first.getByRole('img', { name: 'Envoyé' }).waitFor()
      await second.getByRole('img', { name: 'Envoyé' }).waitFor()
      const inbound = thread(bob).locator('article').filter({ hasText: 'Deuxième lecture' })
      await inbound.waitFor()
      assert.equal(await second.getByRole('img', { name: 'Lu', exact: true }).count(), 0)
      await bob.evaluate(() => window.setTestTabVisibility(true))
      await second.getByRole('img', { name: 'Lu', exact: true }).waitFor()
      const firstId = (await first.getAttribute('id')).slice('message-'.length)
      const secondId = (await second.getAttribute('id')).slice('message-'.length)
      const follow = await api(accounts[1], 'PATCH', `/conversations/${privateId}/follow`, { dernier_message_lu_id: firstId })
      assert.equal(follow.dernier_message_lu_id, secondId)

      await heart(second, false).click()
      await heart(inbound, false).getByText('1', { exact: true }).waitFor()
      await alice.reload()
      await room(alice, peerName).click()
      await second.getByRole('img', { name: 'Lu', exact: true }).waitFor()
      await heart(second, true).click()
      await heart(inbound, false).getByText('1', { exact: true }).waitFor({ state: 'hidden' })
    })

    await t.test('l’historique défile entre l’en-tête et la saisie dans une fenêtre basse', async () => {
      await send(alice, ['Historique long', ...Array(60).fill('Une ligne')].join('\n'))
      await thread(bob).getByText('Historique long', { exact: false }).waitFor()
      await bob.setViewportSize({ width: 375, height: 320 })
      try {
        const history = thread(bob).getByRole('log', { name: 'Messages' })
        assert.ok(await history.evaluate((feed) => feed.clientHeight > 0 && feed.scrollHeight > feed.clientHeight))
        const headerBounds = await thread(bob).getByRole('heading', { name: privateName }).boundingBox()
        const inputBounds = await composer(bob).boundingBox()
        const panelBounds = await thread(bob).boundingBox()
        assert.ok(headerBounds.y >= panelBounds.y && inputBounds.y + inputBounds.height <= panelBounds.y + panelBounds.height)
        assert.ok(inputBounds.y + inputBounds.height <= 320)
        await composer(bob).fill('Brouillon dans une fenêtre basse')
        assert.equal(await bob.evaluate(() => window.scrollY), 0)
        await composer(bob).clear()
      } finally {
        await bob.setViewportSize({ width: 375, height: 740 })
      }
    })

    await t.test('présence sur deux onglets et confidentialité avec un troisième compte', async () => {
      await button(charlie, 'Nouvelle conversation').click()
      await getAliceDirectoryChoice().waitFor()
      assert.equal(await getAliceDirectoryChoice().locator('.avatar-dot').count(), 0)
      await expectText(thread(bob), 'Statut indisponible')
      await button(alice, 'Mon profil').click()
      await button(alice, 'Confidentialité').click()
      const visibility = alice.getByLabel('Qui peut voir mon statut en ligne ?')
      assert.deepEqual(await visibility.locator('option').allTextContents(), ['Tout le monde', 'Personne'])
      await visibility.selectOption('all')
      await getAliceDirectoryChoice().locator('.avatar-dot.is-online').waitFor()
      await expectText(thread(bob), 'En ligne')
      const secondAlice = await open(contextA, accounts[0])
      await secondAlice.close()
      await expectText(thread(bob), 'En ligne')

      await visibility.selectOption('hidden')
      await getAliceDirectoryChoice().locator('.avatar-dot').waitFor({ state: 'hidden' })
      await expectText(thread(bob), 'Statut indisponible')
      await alice.reload()
      await button(alice, 'Mon profil').click()
      await button(alice, 'Confidentialité').click()
      await visibility.locator('option:checked').filter({ hasText: 'Personne' }).waitFor({ state: 'attached' })
      await expectText(thread(bob), 'Statut indisponible')
      assert.equal(await getAliceDirectoryChoice().locator('.avatar-dot').count(), 0)
    })

    await t.test('photo de profil actualisée chez le contact et préservée après échec', async () => {
      await alice.getByRole('navigation', { name: 'Sections des paramètres' }).getByRole('button', { name: 'Mon profil' }).click()
      const fileInput = alice.locator('input[type=file]')
      await fileInput.setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: photo })
      await openedAvatar(bob).waitFor()
      await bob.waitForFunction(() => document.querySelector('.thread-head img')?.naturalWidth === 1)
      assert.equal(await getAliceDirectoryChoice().locator('img').count(), 0)
      const { avatar_file_id: previous } = await aliceProfile()
      const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
      await fileInput.setInputFiles({ name: 'autre.gif', mimeType: 'image/gif', buffer: gif })
      await bob.waitForFunction(() => document.querySelector('.thread-head img')?.src.startsWith('data:image/gif'))
      const { avatar_file_id: replaced } = await aliceProfile()
      assert.ok(replaced && replaced !== previous)
      await fileInput.setInputFiles({ name: 'invalide.png', mimeType: 'image/png', buffer: Buffer.from('faux PNG') })
      await alice.getByRole('alert').filter({ hasText: 'Type de fichier non pris en charge' }).waitFor()
      assert.equal((await aliceProfile()).avatar_file_id, replaced)
      assert.match(await openedAvatar(bob).getAttribute('src'), /^data:image\/gif/)
      await button(alice, 'Retirer la photo').click()
      await openedAvatar(bob).waitFor({ state: 'hidden' })
      assert.equal((await aliceProfile()).avatar_file_id, null)
      await button(charlie, 'Annuler').click()
    })

    await t.test('appel vidéo sur écran étroit, messagerie et resynchronisation caméra', async () => {
      await alice.locator('input[type=file]').setInputFiles({ name: 'portrait.png', mimeType: 'image/png', buffer: portrait })
      await openedAvatar(bob).waitFor()
      await button(alice, 'Messagerie').click()
      await room(alice, peerName).click()
      await button(alice, 'Préparer un appel').click()
      await alice.getByRole('dialog', { name: 'Appel vidéo' }).waitFor()
      assert.equal(await button(alice, 'Fermer').count(), 0)
      await mic(alice).click()
      await alice.locator('button[aria-label=Microphone][aria-pressed=true]').waitFor()
      await camera(alice).click()
      await alice.getByLabel('Aperçu de ta caméra').waitFor()
      await button(alice, 'Appeler').click()
      await bob.getByText('Appel entrant', { exact: true }).waitFor()
      await mic(bob).tap()
      await bob.locator('button[aria-label=Microphone][aria-pressed=true]').waitFor()
      await camera(bob).tap()
      await bob.getByLabel('Aperçu de ta caméra').waitFor()
      await button(bob, 'Accepter').tap()
      await Promise.all([remoteVideo(alice).waitFor(), remoteVideo(bob).waitFor()])
      const bounds = await bob.getByRole('dialog').boundingBox()
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 375 && bounds.y + bounds.height <= 740)
      assert.equal(await button(bob, 'Ouvrir la conversation de l’appel').count(), 0)
      await bob.setViewportSize({ width: 320, height: 568 })
      const shortDialog = await bob.getByRole('dialog').boundingBox()
      const hangup = await button(bob, 'Raccrocher').boundingBox()
      assert.ok(hangup.y + hangup.height <= shortDialog.y + shortDialog.height)
      await bob.setViewportSize({ width: 375, height: 740 })

      await button(alice, 'Réduire l’appel').click()
      await thread(alice).getByRole('group', { name: 'Contrôles de l’appel réduit' }).waitFor()
      assert.equal(await alice.getByRole('dialog').count(), 0)
      await room(alice, updatedName).click()
      await alice.getByRole('banner').getByRole('button', { name: 'Agrandir l’appel' }).click()
      await button(alice, 'Réduire l’appel').click()
      await thread(alice).getByRole('heading', { name: peerName }).waitFor()
      await button(bob, 'Réduire l’appel').tap()
      await thread(bob).getByRole('group', { name: 'Contrôles de l’appel réduit' }).waitFor()
      await mic(bob).tap()
      await bob.getByRole('button', { name: 'Microphone', pressed: false }).waitFor()
      await mic(bob).tap()
      await bob.getByRole('button', { name: 'Microphone', pressed: true }).waitFor()
      await send(alice, 'Message pendant l’appel')
      await expectText(thread(bob), 'Message pendant l’appel')
      await send(bob, 'Réponse pendant l’appel')
      await expectText(thread(alice), 'Réponse pendant l’appel')
      const list = await api(accounts[0], 'GET', `/conversations/${privateId}/messages`)
      assert.equal(list.items.at(-1).texte, 'Réponse pendant l’appel')

      await button(alice, 'Agrandir l’appel').click()
      await button(bob, 'Agrandir l’appel').tap()
      for (const page of [alice, bob]) {
        assert.equal(await camera(page).getAttribute('aria-pressed'), 'true')
        assert.equal(await mic(page).getAttribute('aria-pressed'), 'true')
      }
      for (const [source, target] of [[alice, bob], [bob, alice], [alice, bob], [bob, alice]]) {
        await camera(source).click()
        await expectText(remote(target), 'Caméra coupée')
        await remoteVideo(target).waitFor({ state: 'hidden' })
        const before = await target.evaluate(() => window.receivedAudioPackets())
        await target.waitForFunction((previous) => window.receivedAudioPackets().then((current) => current > previous), before)
        await camera(source).click()
        await remoteVideo(target).waitFor()
      }

      const blockSocket = (route) => route.abort()
      await alice.route('**/socket.io/**', blockSocket)
      dropConnection(accounts[0].id)
      await alice.getByText('Connexion à la messagerie…', { exact: true }).waitFor()
      await camera(bob).tap()
      await alice.unroute('**/socket.io/**', blockSocket)
      await expectText(remote(alice), 'Caméra coupée')
      await camera(bob).tap()
      await remoteVideo(alice).waitFor()
      await button(alice, 'Réduire l’appel').click()
      await thread(alice).getByRole('button', { name: 'Raccrocher' }).click()
      await bob.getByText('Appel terminé', { exact: true }).waitFor()
      const avatar = bob.getByRole('dialog').locator('.call-ended .avatar')
      const frame = await avatar.boundingBox()
      const image = await avatar.locator('img').boundingBox()
      assert.equal(frame.width, frame.height)
      assert.equal(image.width, image.height)
      assert.ok(image.y >= frame.y && image.y + image.height <= frame.y + frame.height)
    })
  } finally {
    await browser?.close()
    await vite?.close()
  }
})
