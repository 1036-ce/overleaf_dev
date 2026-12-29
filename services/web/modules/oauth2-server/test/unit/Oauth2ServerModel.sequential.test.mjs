import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'vitest'
import sinon from 'sinon'
import Settings from '@overleaf/settings'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'

function makeReqRes(authHeader) {
  const req = {
    method: 'GET',
    headers: authHeader ? { authorization: authHeader } : {},
    query: {},
    body: {},
  }
  const responseHeaders = {}
  const res = {
    statusCode: 200,
    headers: responseHeaders,
    set: (k, v) => {
      responseHeaders[k.toLowerCase()] = v
    },
    setHeader: (k, v) => {
      responseHeaders[k.toLowerCase()] = v
    },
    status: sinon.stub().callsFake(code => {
      res.statusCode = code
      return res
    }),
    json: sinon.stub().callsFake(body => {
      res.jsonBody = body
      return res
    }),
  }
  return { req, res }
}

describe('Oauth2ServerModel & AuthenticationController.requireOauth integration', () => {
  const userId = new ObjectId()
  const tokenId = new ObjectId()
  const appId = new ObjectId()
  let savedEnableGitBridge
  let Oauth2Server
  let Oauth2TokenManager
  let GIT_BRIDGE_SCOPE
  let AuthenticationController

  beforeEach(async () => {
    savedEnableGitBridge = Settings.enableGitBridge
    Settings.enableGitBridge = true
    ;({ default: Oauth2Server } = await import('../../app/src/Oauth2Server.mjs'))
    const tmMod = await import('../../app/src/Oauth2TokenManager.mjs')
    Oauth2TokenManager = tmMod.default
    GIT_BRIDGE_SCOPE = tmMod.GIT_BRIDGE_SCOPE
    ;({ default: AuthenticationController } = await import(
      '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
    ))
  })

  afterEach(() => {
    Settings.enableGitBridge = savedEnableGitBridge
    sinon.restore()
  })

  it('authenticates a valid non-expiring git_bridge bearer token via requireOauth', async () => {
    sinon.stub(Oauth2TokenManager, 'verifyAccessToken').resolves({
      expired: false,
      tokenDoc: {
        _id: tokenId,
        oauthApplication_id: appId,
        scope: GIT_BRIDGE_SCOPE,
      },
      user: { _id: userId, email: 'alice@example.com' },
    })

    const middleware = AuthenticationController.requireOauth(GIT_BRIDGE_SCOPE)
    const { req, res } = makeReqRes('Bearer olp_validtoken123456')
    const next = sinon.stub()

    await new Promise((resolve, reject) => {
      middleware(req, res, err => {
        if (err) return reject(err)
        next()
        resolve()
      })
    })

    assert.equal(next.calledOnce, true)
    assert.equal(String(req.oauth_user._id), String(userId))
    assert.equal(req.oauth_token.isNonExpiring, true)
    assert.deepEqual(req.oauth_token.scope, [GIT_BRIDGE_SCOPE])
  })

  it('returns 401 with error_code=token_expired for expired tokens', async () => {
    sinon.stub(Oauth2TokenManager, 'verifyAccessToken').resolves({
      expired: true,
      tokenDoc: { _id: tokenId, scope: GIT_BRIDGE_SCOPE },
      user: null,
    })

    const middleware = AuthenticationController.requireOauth(GIT_BRIDGE_SCOPE)
    const { req, res } = makeReqRes('Bearer olp_expiredtoken1234')

    await new Promise(resolve => {
      res.json.callsFake(body => {
        res.jsonBody = body
        resolve()
        return res
      })
      middleware(req, res, () => resolve())
    })

    assert.equal(res.statusCode, 401, JSON.stringify(res.jsonBody))
    assert.equal(res.jsonBody.error_code, 'token_expired')
  })

  it('returns 401 with error_code=token_invalid for unknown tokens', async () => {
    sinon.stub(Oauth2TokenManager, 'verifyAccessToken').resolves(null)

    const middleware = AuthenticationController.requireOauth(GIT_BRIDGE_SCOPE)
    const { req, res } = makeReqRes('Bearer olp_unknowntoken1234')

    await new Promise(resolve => {
      res.json.callsFake(body => {
        res.jsonBody = body
        resolve()
        return res
      })
      middleware(req, res, () => resolve())
    })

    assert.equal(res.statusCode, 401, JSON.stringify(res.jsonBody))
    assert.equal(res.jsonBody.error_code, 'token_invalid')
  })

  it('returns 401 with error_code=token_malformed for malformed Authorization headers', async () => {
    const middleware = AuthenticationController.requireOauth(GIT_BRIDGE_SCOPE)
    const { req, res } = makeReqRes('Basic dXNlcjpwYXNz')

    await new Promise(resolve => {
      res.json.callsFake(body => {
        res.jsonBody = body
        resolve()
        return res
      })
      middleware(req, res, () => resolve())
    })

    assert.equal(res.statusCode, 401, JSON.stringify(res.jsonBody))
    assert.equal(res.jsonBody.error_code, 'token_malformed')
  })

  it('returns 403 with error_code=insufficient_scope when token lacks git_bridge scope', async () => {
    sinon.stub(Oauth2TokenManager, 'verifyAccessToken').resolves({
      expired: false,
      tokenDoc: {
        _id: tokenId,
        oauthApplication_id: appId,
        scope: 'other_scope',
      },
      user: { _id: userId, email: 'alice@example.com' },
    })

    const middleware = AuthenticationController.requireOauth(GIT_BRIDGE_SCOPE)
    const { req, res } = makeReqRes('Bearer olp_otherscope123456')

    await new Promise(resolve => {
      res.json.callsFake(body => {
        res.jsonBody = body
        resolve()
        return res
      })
      middleware(req, res, () => resolve())
    })

    assert.equal(res.statusCode, 403, JSON.stringify(res.jsonBody))
    assert.equal(res.jsonBody.error_code, 'insufficient_scope')
  })

  it('wraps unexpected config/DB errors into HTTP 500 ServerError instead of crashing Express status()', async () => {
    const configErr = Object.assign(new Error('missing secret'), {
      code: 'oauth_token_config_error',
    })
    sinon.stub(Oauth2TokenManager, 'verifyAccessToken').rejects(configErr)

    const middleware = AuthenticationController.requireOauth(GIT_BRIDGE_SCOPE)
    const { req, res } = makeReqRes('Bearer olp_triggerconfigerr')

    await new Promise(resolve => {
      res.json.callsFake(body => {
        res.jsonBody = body
        resolve()
        return res
      })
      middleware(req, res, () => resolve())
    })

    assert.equal(res.statusCode, 500, JSON.stringify(res.jsonBody))
    assert.equal(
      res.jsonBody.error_description,
      'Internal OAuth2 verification error'
    )
  })

  it('exposes server, Request, and Response on Oauth2Server default export', () => {
    assert.equal(typeof Oauth2Server.server.authenticate, 'function')
    assert.equal(typeof Oauth2Server.Request, 'function')
    assert.equal(typeof Oauth2Server.Response, 'function')
  })
})
