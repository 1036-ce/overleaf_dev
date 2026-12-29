import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'vitest'
import Settings from '@overleaf/settings'
import GitBridgeBlobSigner from '../../app/src/GitBridgeBlobSigner.mjs'

const TEST_SECRET = 'test-blob-signing-secret-32-chars-long!!'
const PROJECT_ID = '507f191e810c19729de860ea'
const OTHER_PROJECT_ID = '507f191e810c19729de860eb'
const HASH = 'a'.repeat(40)
const OTHER_HASH = 'b'.repeat(40)

describe('GitBridgeBlobSigner', () => {
  let savedOauth2Server

  beforeEach(() => {
    savedOauth2Server = Settings.oauth2Server
    Settings.oauth2Server = {
      accessTokenEncryptorOptions: {
        cipherLabel: '2026.1-v3',
        cipherPasswords: {
          '2026.1-v3': TEST_SECRET,
        },
      },
    }
  })

  afterEach(() => {
    Settings.oauth2Server = savedOauth2Server
  })

  it('signs and verifies a valid blob token bound to projectId and hash', () => {
    const nowMs = 1_700_000_000_000
    const token = GitBridgeBlobSigner.signBlobToken(PROJECT_ID, HASH, {
      ttlSeconds: 300,
      nowMs,
    })

    // Must not contain '&' so git-bridge's token=[^&]* stripping works cleanly
    assert.equal(token.includes('&'), false)
    assert.equal(
      GitBridgeBlobSigner.verifyBlobToken(PROJECT_ID, HASH, token, {
        nowMs: nowMs + 100_000,
      }),
      true
    )
  })

  it('rejects tampered projectId, hash, signature, or expired tokens', () => {
    const nowMs = 1_700_000_000_000
    const token = GitBridgeBlobSigner.signBlobToken(PROJECT_ID, HASH, {
      ttlSeconds: 60,
      nowMs,
    })

    assert.equal(
      GitBridgeBlobSigner.verifyBlobToken(OTHER_PROJECT_ID, HASH, token, {
        nowMs,
      }),
      false
    )
    assert.equal(
      GitBridgeBlobSigner.verifyBlobToken(PROJECT_ID, OTHER_HASH, token, {
        nowMs,
      }),
      false
    )
    assert.equal(
      GitBridgeBlobSigner.verifyBlobToken(PROJECT_ID, HASH, `${token}x`, {
        nowMs,
      }),
      false
    )
    assert.equal(
      GitBridgeBlobSigner.verifyBlobToken(PROJECT_ID, HASH, token, {
        nowMs: nowMs + 61_000,
      }),
      false
    )
    assert.equal(
      GitBridgeBlobSigner.verifyBlobToken(PROJECT_ID, HASH, 'malformed', {
        nowMs,
      }),
      false
    )
  })
})
