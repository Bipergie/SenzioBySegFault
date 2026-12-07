import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'

const microsoft = 'https://login.microsoftonline.com'
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

export async function stubEntra(context, appOrigin, { tenantId, clientId }, account) {
  const authority = `${microsoft}/${tenantId}`
  const issuer = `${authority}/v2.0`
  const authorize = `${authority}/oauth2/v2.0/authorize`
  const token = `${authority}/oauth2/v2.0/token`
  const headers = { 'access-control-allow-origin': appOrigin }
  const codes = new Map()

  await context.route(`${microsoft}/**`, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const endpoint = url.origin + url.pathname

    if (endpoint === `${issuer}/.well-known/openid-configuration`) {
      return route.fulfill({ headers, json: { issuer, authorization_endpoint: authorize, token_endpoint: token } })
    }

    if (endpoint === authorize && request.method() === 'GET') {
      const params = url.searchParams
      const redirect = new URL(params.get('redirect_uri'))
      assert.equal(redirect.origin, appOrigin)
      assert.equal(params.get('client_id'), clientId)
      assert.equal(params.get('response_type'), 'code')
      assert.equal(params.get('response_mode'), 'fragment')
      assert.equal(params.get('code_challenge_method'), 'S256')
      const state = params.get('state')
      const nonce = params.get('nonce')
      const challenge = params.get('code_challenge')
      assert.ok(state && nonce && challenge)
      const code = randomUUID()
      codes.set(code, { nonce, challenge })
      redirect.hash = new URLSearchParams({ code, state }).toString()
      return route.fulfill({ status: 302, headers: { location: redirect.href } })
    }

    if (endpoint === token && request.method() === 'POST') {
      const form = new URLSearchParams(request.postData())
      assert.equal(form.get('grant_type'), 'authorization_code')
      assert.equal(form.get('client_id'), clientId)
      const code = form.get('code')
      const authorization = codes.get(code)
      assert.ok(authorization, 'Le code doit provenir de la requête d’autorisation de ce navigateur.')
      codes.delete(code)
      const verifier = form.get('code_verifier')
      assert.ok(verifier)
      assert.equal(createHash('sha256').update(verifier).digest('base64url'), authorization.challenge)

      const iat = Math.floor(Date.now() / 1000)
      const claims = {
        iss: issuer, aud: clientId, iat, exp: iat + 3600, nonce: authorization.nonce,
        sub: account.objectId, oid: account.objectId, tid: tenantId,
        name: `${account.name} Senzio`, preferred_username: account.email,
      }
      const payload = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}`
      const signature = sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url')
      return route.fulfill({ headers, json: {
        token_type: 'Bearer', expires_in: 3600, scope: `api://${clientId}/access_as_user`,
        client_info: encode({ uid: account.objectId, utid: tenantId }),
        id_token: `${payload}.${signature}`, access_token: account.token,
      } })
    }

    return route.fulfill({ status: 404, headers, json: { error: 'Endpoint Entra inattendu' } })
  })
}
