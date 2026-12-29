import crypto from 'node:crypto'
import AccessTokenEncryptor from '@overleaf/access-token-encryptor'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import { OauthApplication } from '../../../../app/src/models/OauthApplication.mjs'
import { OauthAccessToken } from '../../../../app/src/models/OauthAccessToken.mjs'
import { User } from '../../../../app/src/models/User.mjs'

export const GIT_BRIDGE_SCOPE = 'git_bridge'
export const PERSONAL_TOKEN_TYPE = 'personal'
export const TOKEN_PREFIX = 'olp_'
export const TOKEN_PARTIAL_LENGTH = 12
export const TOKEN_RANDOM_BYTES = 32
export const GIT_BRIDGE_APP_ID = 'overleaf-git-bridge'
export const GIT_BRIDGE_APP_NAME = 'Overleaf Git Bridge'
export const DEFAULT_MAX_TOKENS_PER_USER = 10
const LAST_USED_AT_THROTTLE_MS = 60_000
const EXPIRED_TOKEN_RETENTION_SECONDS = 30 * 24 * 60 * 60 // 30 days
const MAX_LAST_USED_CACHE_ENTRIES = 10_000
const TOKEN_CREATE_LOCK_NAMESPACE = 'oauth2-token-create'

let indexesEnsured = false
let cachedGitBridgeApp = null
const recentLastUsedWrites = new Map()

export function resetCaches() {
  indexesEnsured = false
  cachedGitBridgeApp = null
  recentLastUsedWrites.clear()
}

export class TokenLimitExceededError extends Error {
  constructor(maxTokens) {
    super(`Maximum number of active Git tokens (${maxTokens}) reached`)
    this.name = 'TokenLimitExceededError'
    this.code = 'token_limit_exceeded'
  }
}

export class InvalidTokenExpiryError extends Error {
  constructor(message = 'Token expiration date must be a valid future date') {
    super(message)
    this.name = 'InvalidTokenExpiryError'
    this.code = 'invalid_expires_at'
  }
}

export class OauthTokenConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'OauthTokenConfigError'
    this.code = 'oauth_token_config_error'
  }
}

let cachedEncryptorKey = null
let cachedEncryptor = null

function getEncryptor() {
  const options = Settings.oauth2Server?.accessTokenEncryptorOptions
  if (
    !options ||
    !options.cipherLabel ||
    !options.cipherPasswords ||
    !options.cipherPasswords[options.cipherLabel]
  ) {
    throw new OauthTokenConfigError(
      'OVERLEAF_OAUTH_TOKEN_SECRET must be configured when Git Bridge is enabled'
    )
  }

  const cacheKey = JSON.stringify(options)
  if (cachedEncryptor && cachedEncryptorKey === cacheKey) {
    return cachedEncryptor
  }

  try {
    cachedEncryptor = new AccessTokenEncryptor(options)
    cachedEncryptorKey = cacheKey
    return cachedEncryptor
  } catch (err) {
    throw new OauthTokenConfigError(err.message)
  }
}

function getMaxTokensPerUser() {
  const configured = Number(Settings.oauth2Server?.maxTokensPerUser)
  if (Number.isInteger(configured) && configured > 0) {
    return configured
  }
  return DEFAULT_MAX_TOKENS_PER_USER
}

function toObjectId(id) {
  if (id instanceof ObjectId) {
    return id
  }
  return new ObjectId(String(id))
}

function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false
  }
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) {
    return false
  }
  return crypto.timingSafeEqual(bufA, bufB)
}

function activeTokenFilter(now) {
  return {
    $or: [
      { accessTokenExpiresAt: { $exists: false } },
      { accessTokenExpiresAt: null },
      { accessTokenExpiresAt: { $gt: now } },
    ],
  }
}

function serializeTokenMetadata(doc) {
  return {
    id: doc._id.toString(),
    accessTokenPartial: doc.accessTokenPartial,
    scope: doc.scope,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    expiresAt: doc.accessTokenExpiresAt
      ? new Date(doc.accessTokenExpiresAt).toISOString()
      : null,
    lastUsedAt: doc.lastUsedAt ? new Date(doc.lastUsedAt).toISOString() : null,
  }
}

function validateStartupConfig() {
  if (!Settings.enableGitBridge) {
    return
  }
  getEncryptor()
}

function isTestEnv() {
  return process.env.NODE_ENV === 'test' || process.env.VITEST === 'true'
}

async function safeCreateIndex(collection, spec, options) {
  if (typeof collection?.createIndex !== 'function') {
    return
  }
  try {
    await collection.createIndex(spec, options)
  } catch (err) {
    logger.warn(
      { err, indexName: options?.name },
      'failed to ensure oauth2-server index (may already exist with different options)'
    )
  }
}

async function ensureIndexes() {
  if (indexesEnsured && !isTestEnv()) {
    return
  }
  await safeCreateIndex(
    OauthApplication.collection,
    { id: 1 },
    { unique: true, name: 'id_1' }
  )
  await safeCreateIndex(
    OauthAccessToken.collection,
    { accessTokenPartial: 1 },
    { sparse: true, name: 'accessTokenPartial_1' }
  )
  await safeCreateIndex(
    OauthAccessToken.collection,
    { user_id: 1, scope: 1, type: 1, createdAt: -1 },
    { name: 'user_id_1_scope_1_type_1_createdAt_-1' }
  )
  await safeCreateIndex(
    OauthAccessToken.collection,
    { accessTokenExpiresAt: 1 },
    {
      expireAfterSeconds: EXPIRED_TOKEN_RETENTION_SECONDS,
      name: 'accessTokenExpiresAt_ttl_30d',
    }
  )
  indexesEnsured = true
}

async function ensureGitBridgeApplication() {
  if (cachedGitBridgeApp && !isTestEnv()) {
    return cachedGitBridgeApp
  }
  await ensureIndexes()
  let app
  try {
    app = await OauthApplication.findOneAndUpdate(
      { id: GIT_BRIDGE_APP_ID },
      {
        $setOnInsert: {
          id: GIT_BRIDGE_APP_ID,
          name: GIT_BRIDGE_APP_NAME,
          grants: ['password'],
          redirectUris: [],
          scopes: [GIT_BRIDGE_SCOPE],
        },
      },
      { upsert: true, new: true }
    ).lean()
  } catch (err) {
    if (err?.code === 11000) {
      app = await OauthApplication.findOne({ id: GIT_BRIDGE_APP_ID }).lean()
    } else {
      throw err
    }
  }
  cachedGitBridgeApp = app
  return app
}

async function createPersonalToken(
  userId,
  { scope = GIT_BRIDGE_SCOPE, expiresAt } = {}
) {
  const encryptor = getEncryptor()
  const now = new Date()

  let parsedExpiresAt
  if (expiresAt !== undefined && expiresAt !== null) {
    parsedExpiresAt = expiresAt instanceof Date ? expiresAt : new Date(expiresAt)
    if (
      Number.isNaN(parsedExpiresAt.getTime()) ||
      parsedExpiresAt.getTime() <= now.getTime()
    ) {
      throw new InvalidTokenExpiryError()
    }
  }

  const userObjectId = toObjectId(userId)
  const maxTokens = getMaxTokensPerUser()

  const app = await ensureGitBridgeApplication()
  const rawToken =
    TOKEN_PREFIX + crypto.randomBytes(TOKEN_RANDOM_BYTES).toString('base64url')
  const accessTokenPartial = rawToken.slice(0, TOKEN_PARTIAL_LENGTH)
  const encryptedToken = await encryptor.promises.encryptJson({
    accessToken: rawToken,
  })

  const created = await LockManager.promises.runWithLock(
    TOKEN_CREATE_LOCK_NAMESPACE,
    userObjectId.toString(),
    async () => {
      const activeCount = await OauthAccessToken.countDocuments({
        user_id: userObjectId,
        scope,
        type: PERSONAL_TOKEN_TYPE,
        ...activeTokenFilter(now),
      })

      if (activeCount >= maxTokens) {
        throw new TokenLimitExceededError(maxTokens)
      }

      const tokenRecord = {
        accessToken: encryptedToken,
        accessTokenPartial,
        type: PERSONAL_TOKEN_TYPE,
        oauthApplication_id: app._id,
        scope,
        user_id: userObjectId,
        createdAt: now,
      }
      if (parsedExpiresAt) {
        tokenRecord.accessTokenExpiresAt = parsedExpiresAt
      }

      return await OauthAccessToken.create(tokenRecord)
    }
  )

  return {
    ...serializeTokenMetadata(created),
    accessToken: rawToken,
  }
}

async function listPersonalTokens(userId, { scope = GIT_BRIDGE_SCOPE } = {}) {
  const userObjectId = toObjectId(userId)
  const now = new Date()
  const docs = await OauthAccessToken.find({
    user_id: userObjectId,
    scope,
    type: PERSONAL_TOKEN_TYPE,
    ...activeTokenFilter(now),
  })
    .sort({ createdAt: -1 })
    .lean()

  return docs.map(serializeTokenMetadata)
}

async function revokePersonalToken(
  userId,
  tokenId,
  { scope = GIT_BRIDGE_SCOPE } = {}
) {
  if (!ObjectId.isValid(tokenId)) {
    return false
  }
  const result = await OauthAccessToken.deleteOne({
    _id: toObjectId(tokenId),
    user_id: toObjectId(userId),
    scope,
    type: PERSONAL_TOKEN_TYPE,
  })
  return (result?.deletedCount || 0) > 0
}

async function verifyAccessToken(rawToken) {
  if (typeof rawToken !== 'string' || rawToken.length < TOKEN_PARTIAL_LENGTH) {
    return null
  }

  const encryptor = getEncryptor()
  const accessTokenPartial = rawToken.slice(0, TOKEN_PARTIAL_LENGTH)
  const candidates = await OauthAccessToken.find({ accessTokenPartial }).lean()
  if (!candidates || candidates.length === 0) {
    return null
  }

  let matchedDoc = null
  for (const candidate of candidates) {
    if (typeof candidate.accessToken !== 'string') {
      continue
    }
    try {
      const decrypted = await encryptor.promises.decryptToJson(
        candidate.accessToken
      )
      if (safeTokenEquals(decrypted?.accessToken, rawToken)) {
        matchedDoc = candidate
        break
      }
    } catch (err) {
      logger.warn(
        { err, tokenId: candidate._id?.toString() },
        'failed to decrypt candidate oauth access token'
      )
    }
  }

  if (!matchedDoc) {
    return null
  }

  const user = await User.findById(matchedDoc.user_id, {
    _id: 1,
    email: 1,
    isAdmin: 1,
    suspended: 1,
  }).lean()
  if (!user || user.suspended) {
    return null
  }

  const now = new Date()
  if (
    matchedDoc.accessTokenExpiresAt &&
    new Date(matchedDoc.accessTokenExpiresAt) <= now
  ) {
    return { expired: true, tokenDoc: matchedDoc, user: null }
  }

  const tokenKey = matchedDoc._id?.toString()
  const nowMs = now.getTime()
  const dbLastUsedMs = matchedDoc.lastUsedAt
    ? new Date(matchedDoc.lastUsedAt).getTime()
    : 0
  const memLastUsedMs =
    !isTestEnv() && tokenKey ? recentLastUsedWrites.get(tokenKey) || 0 : 0
  const effectiveLastUsedMs = Math.max(dbLastUsedMs, memLastUsedMs)

  if (
    !effectiveLastUsedMs ||
    nowMs - effectiveLastUsedMs >= LAST_USED_AT_THROTTLE_MS
  ) {
    if (!isTestEnv() && tokenKey) {
      if (recentLastUsedWrites.size >= MAX_LAST_USED_CACHE_ENTRIES) {
        recentLastUsedWrites.clear()
      }
      recentLastUsedWrites.set(tokenKey, nowMs)
    }
    const cutoff = new Date(nowMs - LAST_USED_AT_THROTTLE_MS)
    Promise.resolve(
      OauthAccessToken.updateOne(
        {
          _id: matchedDoc._id,
          $or: [
            { lastUsedAt: { $exists: false } },
            { lastUsedAt: null },
            { lastUsedAt: { $lte: cutoff } },
          ],
        },
        { $set: { lastUsedAt: now } }
      )
    ).catch(err => {
      logger.warn(
        { err, tokenId: tokenKey },
        'failed to update oauth access token lastUsedAt'
      )
    })
  }

  return { expired: false, tokenDoc: matchedDoc, user }
}

async function cleanupUserTokens(userId, scopes) {
  const query = { user_id: toObjectId(userId) }
  if (Array.isArray(scopes) && scopes.length > 0) {
    query.scope = { $in: scopes }
  }
  const result = await OauthAccessToken.deleteMany(query)
  logger.info(
    { userId: String(userId), scopes, deletedCount: result?.deletedCount || 0 },
    'cleaned up user oauth access tokens'
  )
  return result?.deletedCount || 0
}

export default {
  GIT_BRIDGE_SCOPE,
  PERSONAL_TOKEN_TYPE,
  TOKEN_PREFIX,
  TOKEN_PARTIAL_LENGTH,
  GIT_BRIDGE_APP_ID,
  GIT_BRIDGE_APP_NAME,
  DEFAULT_MAX_TOKENS_PER_USER,
  validateStartupConfig,
  ensureGitBridgeApplication,
  createPersonalToken,
  listPersonalTokens,
  revokePersonalToken,
  verifyAccessToken,
  cleanupUserTokens,
  resetCaches,
}
