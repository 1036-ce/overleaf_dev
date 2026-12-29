import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, it } from 'vitest'
import sinon from 'sinon'
import Settings from '@overleaf/settings'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import PrivilegeLevels from '../../../../app/src/Features/Authorization/PrivilegeLevels.mjs'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import HistoryManager from '../../../../app/src/Features/History/HistoryManager.mjs'
import Errors from '../../../../app/src/Features/Errors/Errors.js'
import GitBridgeAuthorization from '../../app/src/GitBridgeAuthorization.mjs'
import GitBridgeHistoryClient from '../../app/src/GitBridgeHistoryClient.mjs'
import GitBridgeBlobSigner from '../../app/src/GitBridgeBlobSigner.mjs'
import GitBridgeController from '../../app/src/GitBridgeController.mjs'

function makeRes() {
  const chunks = []
  const res = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk))
      cb()
    },
  })
  res.statusCode = 200
  res.headers = {}
  res.headersSent = false
  res.jsonBody = undefined
  res.setHeader = sinon.stub().callsFake((k, v) => {
    res.headers[k.toLowerCase()] = v
  })
  res.status = sinon.stub().callsFake(code => {
    res.statusCode = code
    return res
  })
  res.json = sinon.stub().callsFake(body => {
    res.headersSent = true
    res.jsonBody = body
    return res
  })
  res.getBodyBuffer = () => Buffer.concat(chunks)
  return res
}

describe('GitBridgeController (read sync)', () => {
  const projectId = new ObjectId().toString()
  const userId = new ObjectId().toString()
  const blobHash = 'c'.repeat(40)
  let savedEnableGitBridge
  let savedOauth2Server

  beforeEach(() => {
    savedEnableGitBridge = Settings.enableGitBridge
    savedOauth2Server = Settings.oauth2Server
    Settings.enableGitBridge = true
    Settings.oauth2Server = {
      accessTokenEncryptorOptions: {
        cipherLabel: '2026.1-v3',
        cipherPasswords: {
          '2026.1-v3': 'controller-test-secret-32-chars-long!!',
        },
      },
    }
  })

  afterEach(() => {
    Settings.enableGitBridge = savedEnableGitBridge
    Settings.oauth2Server = savedOauth2Server
    sinon.restore()
  })

  it('rejects requests with 404 when ENABLE_GIT_BRIDGE is disabled', () => {
    Settings.enableGitBridge = false
    const res = makeRes()
    const next = sinon.stub()
    GitBridgeController.ensureGitBridgeEnabled({}, res, next)
    assert.equal(next.called, false)
    assert.equal(res.statusCode, 404)
  })

  it('returns 409 projectHasDotGit on getDoc, getSavedVers, getSnapshotForVersion, and pushSnapshot when project contains a .git folder', async () => {
    sinon.stub(GitBridgeAuthorization, 'resolveProjectAccess').resolves({
      exists: true,
      hasDotGit: true,
      privilegeLevel: PrivilegeLevels.OWNER,
    })

    for (const [handler, req] of [
      [
        GitBridgeController.getDoc,
        { params: { projectId }, oauth_user: { _id: userId } },
      ],
      [
        GitBridgeController.getSavedVers,
        { params: { projectId }, oauth_user: { _id: userId } },
      ],
      [
        GitBridgeController.getSnapshotForVersion,
        { params: { projectId, version: '1' }, oauth_user: { _id: userId } },
      ],
      [
        GitBridgeController.pushSnapshot,
        {
          params: { projectId },
          body: {
            latestVerId: 1,
            files: [],
            postbackUrl: `http://git-bridge:8000/api/${projectId}/k1/postback`,
          },
          oauth_user: { _id: userId },
        },
      ],
    ]) {
      const res = makeRes()
      await new Promise((resolve, reject) => {
        res.json.callsFake(body => {
          res.jsonBody = body
          resolve()
          return res
        })
        handler(req, res, reject)
      })
      assert.equal(res.statusCode, 409)
      assert.equal(res.jsonBody.code, 'projectHasDotGit')
    }
  })

  it('returns 403 for unauthorized user and 404 for missing project', async () => {
    sinon
      .stub(GitBridgeAuthorization, 'resolveProjectAccess')
      .onFirstCall()
      .resolves({
        exists: true,
        hasDotGit: false,
        privilegeLevel: false,
      })
      .onSecondCall()
      .resolves({ exists: false, hasDotGit: false, privilegeLevel: false })

    const res403 = makeRes()
    await new Promise((resolve, reject) => {
      res403.json.callsFake(body => {
        res403.jsonBody = body
        resolve()
        return res403
      })
      GitBridgeController.getDoc(
        { params: { projectId }, oauth_user: { _id: userId } },
        res403,
        reject
      )
    })
    assert.equal(res403.statusCode, 403)

    const res404 = makeRes()
    await new Promise((resolve, reject) => {
      res404.json.callsFake(body => {
        res404.jsonBody = body
        resolve()
        return res404
      })
      GitBridgeController.getDoc(
        { params: { projectId }, oauth_user: { _id: userId } },
        res404,
        reject
      )
    })
    assert.equal(res404.statusCode, 404)
  })

  it('returns latest doc info, saved versions, and version snapshot for authorized reader', async () => {
    sinon.stub(GitBridgeAuthorization, 'resolveProjectAccess').resolves({
      exists: true,
      hasDotGit: false,
      privilegeLevel: PrivilegeLevels.READ_ONLY,
    })
    sinon.stub(GitBridgeHistoryClient, 'getLatestVersionInfo').resolves({
      latestVerId: 7,
      latestVerAt: '2026-01-01T00:00:00.000Z',
      latestVerBy: { name: 'Alice', email: 'alice@example.com' },
    })
    sinon.stub(GitBridgeHistoryClient, 'getSavedVersions').resolves([
      {
        versionId: 5,
        comment: 'v1',
        user: { name: 'Alice', email: 'alice@example.com' },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ])
    sinon.stub(GitBridgeHistoryClient, 'getSnapshotForVersion').resolves({
      srcs: [['\\documentclass{article}', 'main.tex']],
      atts: [[`http://sharelatex:80/api/v0/docs/${projectId}/blobs/${blobHash}?token=abc`, 'fig.png']],
    })

    const resDoc = makeRes()
    await new Promise((resolve, reject) => {
      resDoc.json.callsFake(body => {
        resDoc.jsonBody = body
        resolve()
        return resDoc
      })
      GitBridgeController.getDoc(
        { params: { projectId }, oauth_user: { _id: userId } },
        resDoc,
        reject
      )
    })
    assert.equal(resDoc.statusCode, 200)
    assert.equal(resDoc.jsonBody.latestVerId, 7)

    const resVers = makeRes()
    await new Promise((resolve, reject) => {
      resVers.json.callsFake(body => {
        resVers.jsonBody = body
        resolve()
        return resVers
      })
      GitBridgeController.getSavedVers(
        { params: { projectId }, oauth_user: { _id: userId } },
        resVers,
        reject
      )
    })
    assert.equal(resVers.statusCode, 200)
    assert.equal(resVers.jsonBody.length, 1)

    const resSnap = makeRes()
    await new Promise((resolve, reject) => {
      resSnap.json.callsFake(body => {
        resSnap.jsonBody = body
        resolve()
        return resSnap
      })
      GitBridgeController.getSnapshotForVersion(
        {
          params: { projectId, version: '7' },
          oauth_user: { _id: userId },
          protocol: 'http',
          get: () => 'sharelatex:80',
        },
        resSnap,
        reject
      )
    })
    assert.equal(resSnap.statusCode, 200)
    assert.equal(resSnap.jsonBody.srcs.length, 1)
    assert.equal(resSnap.jsonBody.atts.length, 1)
  })

  it('streams binary blobs with valid signed token, disables nginx buffering, and returns 404 for deleted projects or missing blobs', async () => {
    const validToken = GitBridgeBlobSigner.signBlobToken(projectId, blobHash)
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
    sinon
      .stub(ProjectGetter.promises, 'getProjectWithoutLock')
      .resolves({ _id: projectId, overleaf: { history: { id: 42 } } })
    sinon.stub(HistoryManager.promises, 'requestBlob').resolves({
      stream: Readable.from([payload]),
      contentLength: payload.length,
    })

    // Valid token streams bytes with X-Accel-Buffering: no
    const resOk = makeRes()
    await new Promise((resolve, reject) => {
      resOk.on('finish', resolve)
      GitBridgeController.getBlob(
        { params: { projectId, hash: blobHash }, query: { token: validToken } },
        resOk,
        reject
      )
    })
    assert.equal(resOk.statusCode, 200)
    assert.equal(resOk.headers['content-length'], String(payload.length))
    assert.equal(resOk.headers['x-accel-buffering'], 'no')
    assert.deepEqual(resOk.getBodyBuffer(), payload)

    // Bad token returns 401
    const res401 = makeRes()
    await new Promise((resolve, reject) => {
      res401.json.callsFake(body => {
        res401.jsonBody = body
        resolve()
        return res401
      })
      GitBridgeController.getBlob(
        { params: { projectId, hash: blobHash }, query: { token: '123.invalid' } },
        res401,
        reject
      )
    })
    assert.equal(res401.statusCode, 401)

    // Deleted project returns 404 (not 500 TypeError)
    ProjectGetter.promises.getProjectWithoutLock.resolves(null)
    const resDeleted = makeRes()
    await new Promise((resolve, reject) => {
      resDeleted.json.callsFake(body => {
        resDeleted.jsonBody = body
        resolve()
        return resDeleted
      })
      GitBridgeController.getBlob(
        { params: { projectId, hash: blobHash }, query: { token: validToken } },
        resDeleted,
        reject
      )
    })
    assert.equal(resDeleted.statusCode, 404)

    // Missing blob returns 404
    ProjectGetter.promises.getProjectWithoutLock.resolves({
      _id: projectId,
      overleaf: { history: { id: 42 } },
    })
    HistoryManager.promises.requestBlob.rejects(new Errors.NotFoundError())
    const res404 = makeRes()
    await new Promise((resolve, reject) => {
      res404.json.callsFake(body => {
        res404.jsonBody = body
        resolve()
        return res404
      })
      GitBridgeController.getBlob(
        { params: { projectId, hash: blobHash }, query: { token: validToken } },
        res404,
        reject
      )
    })
    assert.equal(res404.statusCode, 404)
  })

  it('propagates upstream snapshot AbortError timeout to error middleware instead of swallowing as 499', async () => {
    sinon.stub(GitBridgeAuthorization, 'resolveProjectAccess').resolves({
      exists: true,
      hasDotGit: false,
      privilegeLevel: PrivilegeLevels.OWNER,
    })
    const timeoutErr = Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
    })
    sinon
      .stub(GitBridgeHistoryClient, 'getSnapshotForVersion')
      .rejects(timeoutErr)

    const res = makeRes()
    const nextErr = await new Promise(resolve => {
      GitBridgeController.getSnapshotForVersion(
        {
          params: { projectId, version: '3' },
          oauth_user: { _id: userId },
          protocol: 'http',
          get: () => 'sharelatex:80',
        },
        res,
        err => resolve(err)
      )
    })
    assert.equal(nextErr, timeoutErr)
  })
})
