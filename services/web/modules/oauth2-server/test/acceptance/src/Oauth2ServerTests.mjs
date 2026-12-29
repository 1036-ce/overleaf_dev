import { expect } from 'chai'
import UserHelper from '../../../../../test/acceptance/src/helpers/UserHelper.mjs'
import { db, ObjectId } from '../../../../../app/src/infrastructure/mongodb.mjs'
import UserDeleter from '../../../../../app/src/Features/User/UserDeleter.mjs'
import Oauth2TokenManager, {
  GIT_BRIDGE_APP_ID,
  GIT_BRIDGE_SCOPE,
} from '../../../app/src/Oauth2TokenManager.mjs'

async function createAndLoginUser() {
  const password = 'test-password-123456'
  const created = await UserHelper.createUser({ password })
  const loggedIn = await UserHelper.loginUser({
    email: created.user.email,
    password,
  })
  loggedIn.user = created.user
  return loggedIn
}

describe('OAuth2 Server (Git Bridge Tokens)', function () {
  beforeEach(async function () {
    // MongoHelper purges collections afterEach, so ensure the bootstrap app exists
    await Oauth2TokenManager.ensureGitBridgeApplication()
  })

  it('bootstraps the built-in Overleaf Git Bridge OAuth application idempotently', async function () {
    await Oauth2TokenManager.ensureGitBridgeApplication()
    const apps = await db.oauthApplications
      .find({ id: GIT_BRIDGE_APP_ID })
      .toArray()
    expect(apps).to.have.lengthOf(1)
    expect(apps[0].name).to.equal('Overleaf Git Bridge')
    expect(apps[0].scopes).to.include(GIT_BRIDGE_SCOPE)
  })

  it('requires login and CSRF protection on user token management endpoints', async function () {
    const anon = new UserHelper()
    const unauthRes = await anon.fetch(
      '/user/settings/oauth2/git-bridge/tokens',
      { headers: { Accept: 'application/json' } }
    )
    expect(unauthRes.status).to.equal(401)

    const user = await createAndLoginUser()
    // Clear CSRF token header auto-injected by UserHelper so request hits CSRF middleware
    user._csrfToken = ''
    const noCsrfRes = await user.fetch(
      '/user/settings/oauth2/git-bridge/tokens',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({}),
      }
    )
    expect(noCsrfRes.status).to.equal(403)
  })

  it('creates encrypted tokens, verifies via /oauth/token/info, lists metadata, and revokes', async function () {
    const alice = await createAndLoginUser()
    const bob = await createAndLoginUser()

    await alice.getCsrfToken()
    const csrfToken = alice._csrfToken
    const createRes = await alice.fetch(
      '/user/settings/oauth2/git-bridge/tokens',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ _csrf: csrfToken }),
      }
    )
    expect(createRes.status).to.equal(201)
    const { token } = await createRes.json()
    expect(token.accessToken).to.match(/^olp_/)
    expect(token.accessTokenPartial).to.equal(token.accessToken.slice(0, 12))
    expect(token.scope).to.equal(GIT_BRIDGE_SCOPE)
    expect(token.expiresAt).to.equal(null)

    // Verify DB stores ciphertext, not plaintext
    const dbDoc = await db.oauthAccessTokens.findOne({
      _id: new ObjectId(token.id),
    })
    expect(dbDoc).to.exist
    expect(dbDoc.accessToken).to.be.a('string')
    expect(dbDoc.accessToken).to.not.equal(token.accessToken)
    expect(dbDoc.accessToken).to.not.include(token.accessToken)
    expect(dbDoc.accessTokenPartial).to.equal(token.accessTokenPartial)

    // List tokens does not return plaintext or ciphertext
    const listRes = await alice.fetch(
      '/user/settings/oauth2/git-bridge/tokens',
      { headers: { Accept: 'application/json' } }
    )
    expect(listRes.status).to.equal(200)
    const { tokens } = await listRes.json()
    expect(tokens).to.have.lengthOf(1)
    expect(tokens[0].id).to.equal(token.id)
    expect(tokens[0]).to.not.have.property('accessToken')

    // Verify Bearer token via non-CSRF /oauth/token/info
    const infoRes = await fetch(
      UserHelper.url('/oauth/token/info?client_ip=127.0.0.1'),
      {
        headers: { Authorization: `Bearer ${token.accessToken}` },
      }
    )
    expect(infoRes.status).to.equal(200)
    const infoBody = await infoRes.json()
    expect(infoBody.user_id).to.equal(alice.user._id.toString())
    expect(infoBody.scope).to.deep.equal([GIT_BRIDGE_SCOPE])
    expect(infoBody.expires_at).to.equal(null)

    // lastUsedAt updated
    const updatedDoc = await db.oauthAccessTokens.findOne({
      _id: new ObjectId(token.id),
    })
    expect(updatedDoc.lastUsedAt).to.be.instanceOf(Date)

    // Bob cannot revoke Alice's token
    await bob.getCsrfToken()
    const bobCsrf = bob._csrfToken
    const bobRevokeRes = await bob.fetch(
      `/user/settings/oauth2/git-bridge/tokens/${token.id}`,
      {
        method: 'DELETE',
        headers: {
          'x-csrf-token': bobCsrf,
          Accept: 'application/json',
        },
      }
    )
    expect(bobRevokeRes.status).to.equal(404)

    // Alice revokes her own token
    const revokeRes = await alice.fetch(
      `/user/settings/oauth2/git-bridge/tokens/${token.id}`,
      {
        method: 'DELETE',
        headers: {
          'x-csrf-token': csrfToken,
          Accept: 'application/json',
        },
      }
    )
    expect(revokeRes.status).to.equal(204)

    // Revoked token immediately fails verification
    const afterRevokeRes = await fetch(UserHelper.url('/oauth/token/info'), {
      headers: { Authorization: `Bearer ${token.accessToken}` },
    })
    expect(afterRevokeRes.status).to.equal(401)
    const afterRevokeBody = await afterRevokeRes.json()
    expect(afterRevokeBody.error_code).to.equal('token_invalid')
  })

  it('distinguishes expired, invalid, and malformed tokens on /oauth/token/info', async function () {
    const alice = await createAndLoginUser()
    const csrfToken = await alice.getCsrfToken()

    const future = new Date(Date.now() + 60_000).toISOString()
    const createRes = await alice.fetch(
      '/user/settings/oauth2/git-bridge/tokens',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ _csrf: csrfToken, expiresAt: future }),
      }
    )
    expect(createRes.status).to.equal(201)
    const { token } = await createRes.json()

    // Expire token in DB
    await db.oauthAccessTokens.updateOne(
      { _id: new ObjectId(token.id) },
      { $set: { accessTokenExpiresAt: new Date(Date.now() - 1000) } }
    )

    const expiredRes = await fetch(UserHelper.url('/oauth/token/info'), {
      headers: { Authorization: `Bearer ${token.accessToken}` },
    })
    expect(expiredRes.status).to.equal(401)
    expect((await expiredRes.json()).error_code).to.equal('token_expired')

    const invalidRes = await fetch(UserHelper.url('/oauth/token/info'), {
      headers: { Authorization: 'Bearer olp_unknown_token_value' },
    })
    expect(invalidRes.status).to.equal(401)
    expect((await invalidRes.json()).error_code).to.equal('token_invalid')

    const malformedRes = await fetch(UserHelper.url('/oauth/token/info'), {
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    })
    expect(malformedRes.status).to.equal(401)
    expect((await malformedRes.json()).error_code).to.equal('token_malformed')
  })

  it('enforces max active tokens per user and cleans up tokens on user deletion', async function () {
    const alice = await createAndLoginUser()
    const csrfToken = await alice.getCsrfToken()

    // maxTokensPerUser is set to 3 in acceptance settings
    for (let i = 0; i < 3; i++) {
      const res = await alice.fetch(
        '/user/settings/oauth2/git-bridge/tokens',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ _csrf: csrfToken }),
        }
      )
      expect(res.status).to.equal(201)
    }

    const overLimitRes = await alice.fetch(
      '/user/settings/oauth2/git-bridge/tokens',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ _csrf: csrfToken }),
      }
    )
    expect(overLimitRes.status).to.equal(409)
    expect((await overLimitRes.json()).error).to.equal('token_limit_exceeded')

    // Deleting the user removes all of their OAuth tokens via cleanupPersonalAccessTokens hook
    await UserDeleter.promises.deleteUser(alice.user._id.toString(), {
      skip_email: true,
      ipAddress: '127.0.0.1',
    })
    const remaining = await db.oauthAccessTokens.countDocuments({
      user_id: new ObjectId(alice.user._id),
    })
    expect(remaining).to.equal(0)
  })
})
