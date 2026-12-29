import crypto from 'node:crypto'
import Settings from '@overleaf/settings'

export const DEFAULT_BLOB_TOKEN_TTL_SECONDS = 30 * 60

function getSigningSecret() {
  const opts = Settings.oauth2Server?.accessTokenEncryptorOptions
  const secret = opts?.cipherLabel
    ? opts.cipherPasswords?.[opts.cipherLabel]
    : undefined
  if (!secret || secret.length < 16) {
    throw new Error(
      'OVERLEAF_OAUTH_TOKEN_SECRET must be configured to sign Git Bridge blob URLs'
    )
  }
  return secret
}

function computeSignature(secret, projectId, hash, expiresAtSec) {
  return crypto
    .createHmac('sha256', secret)
    .update(`git-bridge-blob:${projectId}:${hash}:${expiresAtSec}`)
    .digest('base64url')
}

function safeEqual(a, b) {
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

export function signBlobToken(
  projectId,
  hash,
  { ttlSeconds = DEFAULT_BLOB_TOKEN_TTL_SECONDS, nowMs = Date.now() } = {}
) {
  const secret = getSigningSecret()
  const expiresAtSec = Math.floor(nowMs / 1000) + ttlSeconds
  const sig = computeSignature(secret, String(projectId), String(hash), expiresAtSec)
  return `${expiresAtSec}.${sig}`
}

export function verifyBlobToken(
  projectId,
  hash,
  token,
  { nowMs = Date.now() } = {}
) {
  if (typeof token !== 'string') {
    return false
  }
  const dotIdx = token.indexOf('.')
  if (dotIdx <= 0 || dotIdx === token.length - 1) {
    return false
  }
  const expStr = token.slice(0, dotIdx)
  const sig = token.slice(dotIdx + 1)
  if (!/^\d+$/.test(expStr)) {
    return false
  }
  const expiresAtSec = Number(expStr)
  if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec <= Math.floor(nowMs / 1000)) {
    return false
  }

  let secret
  try {
    secret = getSigningSecret()
  } catch {
    return false
  }

  const expected = computeSignature(
    secret,
    String(projectId),
    String(hash),
    expiresAtSec
  )
  return safeEqual(sig, expected)
}

export default {
  DEFAULT_BLOB_TOKEN_TTL_SECONDS,
  signBlobToken,
  verifyBlobToken,
}
