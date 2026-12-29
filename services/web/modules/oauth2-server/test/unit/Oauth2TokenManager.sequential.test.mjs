import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import Path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'vitest'
import sinon from 'sinon'
import Settings from '@overleaf/settings'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import { OauthApplication } from '../../../../app/src/models/OauthApplication.mjs'
import { OauthAccessToken } from '../../../../app/src/models/OauthAccessToken.mjs'
import { User } from '../../../../app/src/models/User.mjs'
import Oauth2TokenManager, {
  GIT_BRIDGE_APP_ID,
  GIT_BRIDGE_SCOPE,
  InvalidTokenExpiryError,
  OauthTokenConfigError,
  PERSONAL_TOKEN_TYPE,
  TOKEN_PARTIAL_LENGTH,
  TOKEN_PREFIX,
  TokenLimitExceededError,
} from '../../app/src/Oauth2TokenManager.mjs'

const require = createRequire(import.meta.url)
const CE_SETTINGS_PATH = Path.resolve(
  import.meta.dirname,
  '../../../../../../server-ce/config/settings.js'
)

const TEST_SECRET = 'test-oauth-token-secret-at-least-32-chars!!'

describe('Oauth2TokenManager', () => {
  const userId = new ObjectId()
  const appId = new ObjectId()
  let savedEnableGitBridge
  let savedOauth2Server
  let tokenStore

  beforeEach(() => {
    savedEnableGitBridge = Settings.enableGitBridge
    savedOauth2Server = Settings.oauth2Server

    Settings.enableGitBridge = true
    Settings.oauth2Server = {
      maxTokensPerUser: 10,
      accessTokenEncryptorOptions: {
        cipherLabel: '2026.1-v3',
        cipherPasswords: {
          '2026.1-v3': TEST_SECRET,
        },
      },
    }

    tokenStore = []

    sinon
      .stub(LockManager.promises, 'runWithLock')
      .callsFake(async (_ns, _id, fn) => await fn())

    sinon.stub(OauthApplication, 'findOneAndUpdate').returns({
      lean: sinon.stub().resolves({
        _id: appId,
        id: GIT_BRIDGE_APP_ID,
        name: 'Overleaf Git Bridge',
        scopes: [GIT_BRIDGE_SCOPE],
      }),
    })

    if (OauthApplication.collection?.createIndex) {
      sinon.stub(OauthApplication.collection, 'createIndex').resolves()
    }
    if (OauthAccessToken.collection?.createIndex) {
      sinon.stub(OauthAccessToken.collection, 'createIndex').resolves()
    }

    sinon.stub(OauthAccessToken, 'countDocuments').callsFake(async query => {
      return tokenStore.filter(doc => {
        if (String(doc.user_id) !== String(query.user_id)) return false
        if (query.scope && doc.scope !== query.scope) return false
        if (query.type && doc.type !== query.type) return false
        if (doc.accessTokenExpiresAt && doc.accessTokenExpiresAt <= new Date()) {
          return false
        }
        return true
      }).length
    })

    sinon.stub(OauthAccessToken, 'create').callsFake(async record => {
      const doc = { _id: new ObjectId(), ...record }
      tokenStore.push(doc)
      return doc
    })

    sinon.stub(OauthAccessToken, 'find').callsFake(query => {
      const matched = tokenStore.filter(doc => {
        if (
          query.accessTokenPartial &&
          doc.accessTokenPartial !== query.accessTokenPartial
        ) {
          return false
        }
        if (query.user_id && String(doc.user_id) !== String(query.user_id)) {
          return false
        }
        if (query.scope && doc.scope !== query.scope) return false
        if (query.type && doc.type !== query.type) return false
        if (
          query.$or &&
          doc.accessTokenExpiresAt &&
          doc.accessTokenExpiresAt <= new Date()
        ) {
          return false
        }
        return true
      })
      return {
        sort: () => ({
          lean: async () =>
            [...matched].sort(
              (a, b) => b.createdAt.getTime() - a.createdAt.getTime()
            ),
        }),
        lean: async () => matched,
      }
    })

    sinon.stub(OauthAccessToken, 'deleteOne').callsFake(async query => {
      const idx = tokenStore.findIndex(
        doc =>
          String(doc._id) === String(query._id) &&
          String(doc.user_id) === String(query.user_id) &&
          doc.scope === query.scope &&
          doc.type === query.type
      )
      if (idx === -1) {
        return { deletedCount: 0 }
      }
      tokenStore.splice(idx, 1)
      return { deletedCount: 1 }
    })

    sinon.stub(OauthAccessToken, 'deleteMany').callsFake(async query => {
      const before = tokenStore.length
      tokenStore = tokenStore.filter(doc => {
        if (String(doc.user_id) !== String(query.user_id)) return true
        if (query.scope?.$in && !query.scope.$in.includes(doc.scope)) return true
        return false
      })
      return { deletedCount: before - tokenStore.length }
    })

    sinon.stub(OauthAccessToken, 'updateOne').callsFake(async (filter, update) => {
      const doc = tokenStore.find(d => String(d._id) === String(filter._id))
      if (doc && update?.$set) {
        Object.assign(doc, update.$set)
      }
      return { modifiedCount: doc ? 1 : 0 }
    })

    sinon.stub(User, 'findById').callsFake(id => ({
      lean: async () =>
        String(id) === String(userId)
          ? { _id: userId, email: 'alice@example.com', first_name: 'Alice' }
          : null,
    }))
  })

  afterEach(() => {
    Settings.enableGitBridge = savedEnableGitBridge
    Settings.oauth2Server = savedOauth2Server
    sinon.restore()
  })

  it('creates an encrypted olp_ token, stores ciphertext (not plaintext), and verifies round-trip', async () => {
    const created = await Oauth2TokenManager.createPersonalToken(userId)

    assert.ok(created.accessToken.startsWith(TOKEN_PREFIX))
    assert.equal(
      created.accessTokenPartial,
      created.accessToken.slice(0, TOKEN_PARTIAL_LENGTH)
    )
    assert.equal(created.scope, GIT_BRIDGE_SCOPE)
    assert.equal(created.expiresAt, null)

    assert.equal(tokenStore.length, 1)
    assert.notEqual(tokenStore[0].accessToken, created.accessToken)
    assert.ok(!tokenStore[0].accessToken.includes(created.accessToken))
    assert.equal(tokenStore[0].type, PERSONAL_TOKEN_TYPE)
    assert.equal(tokenStore[0].accessTokenExpiresAt, undefined)

    const verified = await Oauth2TokenManager.verifyAccessToken(
      created.accessToken
    )
    assert.ok(verified)
    assert.equal(verified.expired, false)
    assert.equal(String(verified.user._id), String(userId))
    assert.ok(tokenStore[0].lastUsedAt instanceof Date)
  })

  it('rejects unknown or tampered tokens', async () => {
    const created = await Oauth2TokenManager.createPersonalToken(userId)
    const tampered =
      created.accessToken.slice(0, -1) +
      (created.accessToken.endsWith('a') ? 'b' : 'a')

    assert.equal(await Oauth2TokenManager.verifyAccessToken(tampered), null)
    assert.equal(await Oauth2TokenManager.verifyAccessToken('olp_nonexistent'), null)
    assert.equal(await Oauth2TokenManager.verifyAccessToken('short'), null)
  })

  it('detects expired tokens while distinguishing them from invalid tokens', async () => {
    const future = new Date(Date.now() + 60_000)
    const created = await Oauth2TokenManager.createPersonalToken(userId, {
      expiresAt: future,
    })
    assert.equal(created.expiresAt, future.toISOString())

    // Simulate expiration in DB
    tokenStore[0].accessTokenExpiresAt = new Date(Date.now() - 1_000)

    const verified = await Oauth2TokenManager.verifyAccessToken(
      created.accessToken
    )
    assert.ok(verified)
    assert.equal(verified.expired, true)
  })

  it('rejects past or invalid expiresAt values', async () => {
    await assert.rejects(
      () =>
        Oauth2TokenManager.createPersonalToken(userId, {
          expiresAt: new Date(Date.now() - 10_000),
        }),
      InvalidTokenExpiryError
    )
    await assert.rejects(
      () =>
        Oauth2TokenManager.createPersonalToken(userId, {
          expiresAt: 'not-a-date',
        }),
      InvalidTokenExpiryError
    )
  })

  it('enforces max active tokens per user', async () => {
    Settings.oauth2Server.maxTokensPerUser = 2
    await Oauth2TokenManager.createPersonalToken(userId)
    await Oauth2TokenManager.createPersonalToken(userId)

    await assert.rejects(
      () => Oauth2TokenManager.createPersonalToken(userId),
      TokenLimitExceededError
    )
  })

  it('lists only token metadata without plaintext or ciphertext and supports revocation', async () => {
    const created = await Oauth2TokenManager.createPersonalToken(userId)
    const list = await Oauth2TokenManager.listPersonalTokens(userId)

    assert.equal(list.length, 1)
    assert.equal(list[0].id, created.id)
    assert.equal(list[0].accessTokenPartial, created.accessTokenPartial)
    assert.equal('accessToken' in list[0], false)

    // Another user cannot revoke it
    const otherUserId = new ObjectId()
    assert.equal(
      await Oauth2TokenManager.revokePersonalToken(otherUserId, created.id),
      false
    )
    assert.equal(tokenStore.length, 1)

    // Owner can revoke it
    assert.equal(
      await Oauth2TokenManager.revokePersonalToken(userId, created.id),
      true
    )
    assert.equal(tokenStore.length, 0)
    assert.equal(
      await Oauth2TokenManager.verifyAccessToken(created.accessToken),
      null
    )
  })

  it('rejects valid and expired tokens belonging to a suspended user', async () => {
    const created = await Oauth2TokenManager.createPersonalToken(userId)
    User.findById.restore()
    sinon.stub(User, 'findById').returns({
      lean: async () => ({
        _id: userId,
        email: 'suspended@example.com',
        suspended: true,
      }),
    })

    const verified = await Oauth2TokenManager.verifyAccessToken(
      created.accessToken
    )
    assert.equal(verified, null)

    // Even if the token is expired, suspended user returns null (not expired=true)
    tokenStore[0].accessTokenExpiresAt = new Date(Date.now() - 10_000)
    assert.equal(
      await Oauth2TokenManager.verifyAccessToken(created.accessToken),
      null
    )
  })

  it('throttles lastUsedAt writes within 60s and creates user_id and 30d TTL indexes', async () => {
    const created = await Oauth2TokenManager.createPersonalToken(userId)
    if (OauthAccessToken.collection?.createIndex) {
      assert.equal(
        OauthAccessToken.collection.createIndex.calledWithMatch({
          user_id: 1,
          scope: 1,
          type: 1,
          createdAt: -1,
        }),
        true
      )
      assert.equal(
        OauthAccessToken.collection.createIndex.calledWithMatch(
          { accessTokenExpiresAt: 1 },
          { expireAfterSeconds: 30 * 24 * 60 * 60 }
        ),
        true
      )
    }

    await Oauth2TokenManager.verifyAccessToken(created.accessToken)
    const writesAfterFirst = OauthAccessToken.updateOne.callCount
    assert.equal(writesAfterFirst, 1)

    // Simulate freshly updated lastUsedAt on stored token
    tokenStore[0].lastUsedAt = new Date()
    await Oauth2TokenManager.verifyAccessToken(created.accessToken)
    assert.equal(OauthAccessToken.updateOne.callCount, 1)
  })

  it('recovers from E11000 startup race in ensureGitBridgeApplication', async () => {
    const dupErr = Object.assign(new Error('duplicate key'), { code: 11000 })
    OauthApplication.findOneAndUpdate.returns({
      lean: sinon.stub().rejects(dupErr),
    })
    const existingApp = { _id: appId, id: GIT_BRIDGE_APP_ID }
    sinon.stub(OauthApplication, 'findOne').returns({
      lean: sinon.stub().resolves(existingApp),
    })

    const app = await Oauth2TokenManager.ensureGitBridgeApplication()
    assert.deepEqual(app, existingApp)
  })

  it('cleans up user tokens on user deletion hook', async () => {
    const otherUserId = new ObjectId()
    await Oauth2TokenManager.createPersonalToken(userId)
    await Oauth2TokenManager.createPersonalToken(userId)
    tokenStore.push({
      _id: new ObjectId(),
      user_id: otherUserId,
      scope: GIT_BRIDGE_SCOPE,
      type: PERSONAL_TOKEN_TYPE,
      accessToken: 'enc',
      accessTokenPartial: 'olp_other123',
      createdAt: new Date(),
    })

    const deleted = await Oauth2TokenManager.cleanupUserTokens(userId, [
      'collabratec',
      'git_bridge',
    ])
    assert.equal(deleted, 2)
    assert.equal(tokenStore.length, 1)
    assert.equal(String(tokenStore[0].user_id), String(otherUserId))
  })

  it('throws OauthTokenConfigError when enabled without valid encryption secret', () => {
    Settings.enableGitBridge = true
    Settings.oauth2Server = { maxTokensPerUser: 10 }
    assert.throws(
      () => Oauth2TokenManager.validateStartupConfig(),
      OauthTokenConfigError
    )

    Settings.enableGitBridge = false
    assert.doesNotThrow(() => Oauth2TokenManager.validateStartupConfig())
  })

  describe('server-ce/config/settings.js startup validation', () => {
    const savedEnv = {}
    const envKeys = [
      'ENABLE_GIT_BRIDGE',
      'OVERLEAF_OAUTH_TOKEN_SECRET',
      'OVERLEAF_GIT_BRIDGE_PUBLIC_BASE_URL',
      'OVERLEAF_GIT_BRIDGE_URL',
      'OVERLEAF_SITE_URL',
    ]

    beforeEach(() => {
      for (const k of envKeys) {
        savedEnv[k] = process.env[k]
      }
      delete require.cache[CE_SETTINGS_PATH]
    })

    afterEach(() => {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) {
          delete process.env[k]
        } else {
          process.env[k] = savedEnv[k]
        }
      }
      delete require.cache[CE_SETTINGS_PATH]
    })

    it('throws on startup when ENABLE_GIT_BRIDGE=true and secret is missing or too short', () => {
      process.env.ENABLE_GIT_BRIDGE = 'true'
      delete process.env.OVERLEAF_OAUTH_TOKEN_SECRET
      assert.throws(() => require(CE_SETTINGS_PATH), /OVERLEAF_OAUTH_TOKEN_SECRET/)

      delete require.cache[CE_SETTINGS_PATH]
      process.env.OVERLEAF_OAUTH_TOKEN_SECRET = 'too-short'
      assert.throws(() => require(CE_SETTINGS_PATH), /OVERLEAF_OAUTH_TOKEN_SECRET/)
    })

    it('loads Git Bridge settings cleanly when ENABLE_GIT_BRIDGE=true with valid secret', () => {
      process.env.ENABLE_GIT_BRIDGE = 'true'
      process.env.OVERLEAF_OAUTH_TOKEN_SECRET = TEST_SECRET
      process.env.OVERLEAF_SITE_URL = 'https://overleaf.example.com/'

      const ceSettings = require(CE_SETTINGS_PATH)
      assert.equal(ceSettings.enableGitBridge, true)
      assert.equal(
        ceSettings.gitBridgePublicBaseUrl,
        'https://overleaf.example.com/git'
      )
      assert.equal(ceSettings.apis.gitBridge.url, 'http://git-bridge:8000')
      assert.equal(
        ceSettings.oauth2Server.accessTokenEncryptorOptions.cipherPasswords[
          '2026.1-v3'
        ],
        TEST_SECRET
      )
    })
  })
})
