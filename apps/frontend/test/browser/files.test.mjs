import assert from 'node:assert/strict'
import test from 'node:test'
import { chromium } from 'playwright'
import { createServer } from 'vite'

test('joint et télécharge un fichier dans un message sans texte', { timeout: 30_000 }, async () => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 } })
  let browser
  try {
    await server.listen()
    const { port } = server.httpServer.address()
    browser = await chromium.launch()
    const page = await browser.newPage()
    page.setDefaultTimeout(10_000)
    const file = Buffer.from('%PDF-1.5\n%%EOF')
    await page.route('**/api/v1/files', (route) => route.fulfill({
      status: 201,
      json: { id: 'fichier-1', usage: 'piece_jointe', etat: 'valide', nom_original: 'dossier.pdf',
        type_mime: 'application/pdf', taille_octets: file.length },
    }))
    await page.route('**/api/v1/files/fichier-1/download', (route) => route.fulfill({
      json: { url: `http://127.0.0.1:${port}/objet-signe` },
    }))
    await page.route('**/objet-signe', (route) => route.fulfill({
      contentType: 'application/pdf',
      headers: { 'Content-Disposition': 'attachment; filename="dossier.pdf"' },
      body: file,
    }))
    await page.goto(`http://127.0.0.1:${port}/test/browser/files.html`)
    await page.locator('input[type=file]').setInputFiles({ name: 'dossier.pdf', mimeType: 'application/pdf', buffer: file })
    await page.getByRole('button', { name: 'Envoyer', exact: true }).click()
    const downloading = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Télécharger dossier.pdf' }).click()
    const download = await downloading
    assert.equal(download.suggestedFilename(), 'dossier.pdf')
    assert.match(page.url(), /files\.html$/)
  } finally {
    await browser?.close()
    await server.close()
  }
})
