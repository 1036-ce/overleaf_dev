import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'vitest'
import sinon from 'sinon'
import Settings from '@overleaf/settings'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import Oauth2ServerController from '../../app/src/Oauth2ServerController.mjs'
import Oauth2TokenManager, {
  GIT_BRIDGE_SCOPE,
  InvalidTokenExpiryError,
  TokenLimitExceededError,
} from '../../app/src/Oauth2TokenManager.mjs'

function makeRes() {
  const res = {
    statusCode: 200,
    jsonBody: undefined,
    status: sinon.stub().callsFake(code => {
      res.statusCode = code
      return res
    }),
    json: sinon.stub().callsFake(body => {
      res.jsonBody = body
      return res
    }),
    sendStatus: sinon.stub().callsFake(code => {
      res.statusCode = code
      return res
    }),
  }
  return res
}

describe('Oauth2ServerController', () => {
  const userId = new ObjectId().toString()
  const tokenId = new ObjectId().toString()
  let savedEnableGitBridge

  beforeEach(() => {
    savedEnableGitBridge = Settings.enableGitBridge
    Settings.enableGitBridge = true
    sinon.stub(SessionManager, 'getLoggedInUserId').returns(userId)
  })

  afterEach(() => {
    Settings.enableGitBridge = savedEnableGitBridge
    sinon.restore()
  })

  it('blocks requests with 404 when ENABLE_GIT_BRIDGE is disabled', () => {
    Settings.enableGitBridge = false
    const res = makeRes()
    const next = sinon.stub()

    Oauth2ServerController.ensureGitBridgeEnabled({}, res, next)
    assert.equal(next.called, false)
    assert.equal(res.statusCode, 404)
    assert.equal(res.jsonBody.error, 'git_bridge_disabled')
  })

  it('returns token info for authenticated oauth requests', async () => {
    const req = {
      query: { client_ip: '127.0.0.1' },
      oauth_token: {
        scope: [GIT_BRIDGE_SCOPE],
        isNonExpiring: true,
        accessTokenExpiresAt: new Date('9999-12-31T23:59:59.999Z'),
      },
      oauth_user: { _id: new ObjectId(userId) },
    }
    const res = makeRes()

    await new Promise((resolve, reject) => {
      res.json.callsFake(body => {
        res.jsonBody = body
        resolve()
        return res
      })
      Oauth2ServerController.tokenInfo(req, res, reject)
    })

    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.jsonBody, {
      scope: [GIT_BRIDGE_SCOPE],
      user_id: userId,
      expires_at: null,
    })
  })

  it('creates a git token and returns 201 with plaintext token once', async () => {
    const created = {
      id: tokenId,
      accessToken: 'olp_secret_plaintext',
      accessTokenPartial: 'olp_secret_p',
      scope: GIT_BRIDGE_SCOPE,
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: null,
      lastUsedAt: null,
    }
    sinon.stub(Oauth2TokenManager, 'createPersonalToken').resolves(created)

    const req = { session: {}, body: {} }
    const res = makeRes()

    await new Promise((resolve, reject) => {
      res.json.callsFake(body => {
        res.jsonBody = body
        resolve()
        return res
      })
      Oauth2ServerController.createGitToken(req, res, reject)
    })

    assert.equal(res.statusCode, 201)
    assert.deepEqual(res.jsonBody, { token: created })
  })

  it('returns 409 when per-user token limit is exceeded and 400 for invalid expiry', async () => {
    sinon
      .stub(Oauth2TokenManager, 'createPersonalToken')
      .onFirstCall()
      .rejects(new TokenLimitExceededError(10))
      .onSecondCall()
      .rejects(new InvalidTokenExpiryError())

    const res409 = makeRes()
    await new Promise((resolve, reject) => {
      res409.json.callsFake(body => {
        res409.jsonBody = body
        resolve()
        return res409
      })
      Oauth2ServerController.createGitToken({ session: {}, body: {} }, res409, reject)
    })
    assert.equal(res409.statusCode, 409)
    assert.equal(res409.jsonBody.error, 'token_limit_exceeded')

    const res400 = makeRes()
    await new Promise((resolve, reject) => {
      res400.json.callsFake(body => {
        res400.jsonBody = body
        resolve()
        return res400
      })
      Oauth2ServerController.createGitToken(
        { session: {}, body: { expiresAt: '2000-01-01T00:00:00.000Z' } },
        res400,
        reject
      )
    })
    assert.equal(res400.statusCode, 400)
    assert.equal(res400.jsonBody.error, 'invalid_expires_at')
  })

  it('lists tokens and handles revocation (204 found / 404 not found)', async () => {
    sinon.stub(Oauth2TokenManager, 'listPersonalTokens').resolves([
      {
        id: tokenId,
        accessTokenPartial: 'olp_12345678',
        scope: GIT_BRIDGE_SCOPE,
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: null,
        lastUsedAt: null,
      },
    ])
    sinon
      .stub(Oauth2TokenManager, 'revokePersonalToken')
      .onFirstCall()
      .resolves(true)
      .onSecondCall()
      .resolves(false)

    const resList = makeRes()
    await new Promise((resolve, reject) => {
      resList.json.callsFake(body => {
        resList.jsonBody = body
        resolve()
        return resList
      })
      Oauth2ServerController.listGitTokens({ session: {} }, resList, reject)
    })
    assert.equal(resList.statusCode, 200)
    assert.equal(resList.jsonBody.tokens.length, 1)

    const res204 = makeRes()
    await new Promise((resolve, reject) => {
      res204.sendStatus.callsFake(code => {
        res204.statusCode = code
        resolve()
        return res204
      })
      Oauth2ServerController.revokeGitToken(
        { session: {}, params: { tokenId } },
        res204,
        reject
      )
    })
    assert.equal(res204.statusCode, 204)

    const res404 = makeRes()
    await new Promise((resolve, reject) => {
      res404.json.callsFake(body => {
        res404.jsonBody = body
        resolve()
        return res404
      })
      Oauth2ServerController.revokeGitToken(
        { session: {}, params: { tokenId } },
        res404,
        reject
      )
    })
    assert.equal(res404.statusCode, 404)
    assert.equal(res404.jsonBody.error, 'token_not_found')
  })
})
