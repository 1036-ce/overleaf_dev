import assert from 'node:assert/strict'
import fsPromises from 'node:fs/promises'
import { afterEach, beforeEach, describe, it } from 'vitest'
import sinon from 'sinon'
import Settings from '@overleaf/settings'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import FileWriter from '../../../../app/src/infrastructure/FileWriter.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import UpdateMerger from '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs'
import HistoryManager from '../../../../app/src/Features/History/HistoryManager.mjs'
import PrivilegeLevels from '../../../../app/src/Features/Authorization/PrivilegeLevels.mjs'
import { FileTooLargeError } from '../../../../app/src/Features/Errors/Errors.js'
import GitBridgeAuthorization from '../../app/src/GitBridgeAuthorization.mjs'
import GitBridgeHistoryClient from '../../app/src/GitBridgeHistoryClient.mjs'
import GitBridgePushHandler, {
  GIT_BRIDGE_SOURCE,
  validatePushFiles,
} from '../../app/src/GitBridgePushHandler.mjs'
import GitBridgeController from '../../app/src/GitBridgeController.mjs'

describe('GitBridgePushHandler & pushSnapshot', () => {
  const projectId = new ObjectId().toString()
  const userId = new ObjectId().toString()
  const postbackUrl = 'http://git-bridge:8000/api/proj/key/postback'
  let savedEnableGitBridge
  let savedMaxEntities
  let postbacks

  beforeEach(() => {
    savedEnableGitBridge = Settings.enableGitBridge
    savedMaxEntities = Settings.maxEntitiesPerProject
    Settings.enableGitBridge = true
    Settings.maxEntitiesPerProject = 2000
    postbacks = []

    sinon
      .stub(LockManager.promises, 'runWithLock')
      .callsFake(async (_ns, _id, fn) => await fn())
    sinon.stub(fsPromises, 'unlink').resolves()
    sinon.stub(globalThis, 'fetch')
  })

  afterEach(() => {
    Settings.enableGitBridge = savedEnableGitBridge
    Settings.maxEntitiesPerProject = savedMaxEntities
    sinon.restore()
  })

  describe('validatePushFiles', () => {
    it('accepts clean relative paths and rejects .git, traversal, unclean names, duplicates, and over-limit counts', () => {
      assert.deepEqual(
        validatePushFiles([
          { name: 'main.tex', url: 'http://git-bridge:8000/api/p/1' },
          { name: 'sections/intro.tex' },
          { name: 'figs/plot.png' },
        ]),
        { ok: true }
      )

      const dotGit = validatePushFiles([{ name: '.git/config' }])
      assert.equal(dotGit.ok, false)
      assert.equal(dotGit.code, 'invalidFiles')
      assert.equal(dotGit.errors[0].state, 'disallowed')

      const traversal = validatePushFiles([{ name: '../secret.tex' }])
      assert.equal(traversal.ok, false)
      assert.equal(traversal.errors[0].state, 'disallowed')

      const unclean = validatePushFiles([{ name: 'bad*name.tex' }])
      assert.equal(unclean.ok, false)
      assert.equal(unclean.code, 'invalidFiles')
      assert.equal(unclean.errors[0].state, 'unclean_name')
      assert.equal(unclean.errors[0].cleanFile, 'bad_name.tex')

      const dup = validatePushFiles([
        { name: 'Main.tex' },
        { name: 'main.tex' },
      ])
      assert.equal(dup.ok, false)
      assert.equal(dup.errors[0].state, 'error')

      Settings.maxEntitiesPerProject = 1
      const tooMany = validatePushFiles([
        { name: 'a.tex' },
        { name: 'b.tex' },
      ])
      assert.equal(tooMany.ok, false)
      assert.equal(tooMany.code, 'invalidProject')
    })
  })

  describe('processPush', () => {
    it('merges added/modified files, deletes removed files with git-bridge source, flushes history, and posts upToDate', async () => {
      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .onFirstCall()
        .resolves({ latestVerId: 10 })
        .onSecondCall()
        .resolves({ latestVerId: 11 })

      sinon
        .stub(FileWriter.promises, 'writeUrlToDisk')
        .resolves('/tmp/git-bridge-file-1')

      sinon.stub(ProjectEntityHandler.promises, 'getAllEntities').resolves({
        docs: [{ path: '/main.tex' }, { path: '/old.tex' }],
        files: [{ path: '/keep.png' }, { path: '/removed.png' }],
      })
      const mergeStub = sinon
        .stub(UpdateMerger.promises, '_mergeUpdate')
        .resolves({})
      const deleteStub = sinon
        .stub(UpdateMerger.promises, 'deleteUpdate')
        .resolves()
      const flushStub = sinon
        .stub(HistoryManager.promises, 'flushProject')
        .resolves()

      // Intercept postback via fetchNothing -> node-fetch uses global/mock; let's stub fetchNothing?
      // Instead, test with a local HTTP server or spy on sendPostback? We want to test real behavior:
      // Spin up a tiny ephemeral in-process HTTP server for postback!
      const http = await import('node:http')
      const server = http.createServer((req, res) => {
        let data = ''
        req.on('data', chunk => (data += chunk))
        req.on('end', () => {
          postbacks.push(JSON.parse(data))
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ code: 'success' }))
        })
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address()

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [
            { name: 'main.tex', url: 'http://git-bridge:8000/api/p/1?key=k' },
            { name: 'keep.png' },
          ],
          postbackUrl: `http://127.0.0.1:${port}/postback`,
        })
      } finally {
        await new Promise(resolve => server.close(resolve))
      }

      assert.equal(mergeStub.calledOnce, true)
      assert.deepEqual(mergeStub.firstCall.args, [
        userId,
        projectId,
        '/main.tex',
        '/tmp/git-bridge-file-1',
        GIT_BRIDGE_SOURCE,
      ])
      assert.equal(deleteStub.callCount, 2)
      assert.deepEqual(
        deleteStub.getCalls().map(c => c.args),
        [
          [userId, projectId, '/old.tex', GIT_BRIDGE_SOURCE],
          [userId, projectId, '/removed.png', GIT_BRIDGE_SOURCE],
        ]
      )
      assert.equal(flushStub.calledOnceWith(projectId), true)
      assert.equal(fsPromises.unlink.calledOnceWith('/tmp/git-bridge-file-1'), true)
      assert.deepEqual(postbacks, [{ code: 'upToDate', latestVerId: 11 }])
    })

    it('sends outOfDate postback when version advances after acquiring lock', async () => {
      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .resolves({ latestVerId: 12 })
      const mergeStub = sinon.stub(UpdateMerger.promises, '_mergeUpdate')

      const http = await import('node:http')
      const server = http.createServer((req, res) => {
        let data = ''
        req.on('data', chunk => (data += chunk))
        req.on('end', () => {
          postbacks.push(JSON.parse(data))
          res.writeHead(204)
          res.end()
        })
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address()

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [{ name: 'main.tex' }],
          postbackUrl: `http://127.0.0.1:${port}/postback`,
        })
      } finally {
        await new Promise(resolve => server.close(resolve))
      }

      assert.equal(mergeStub.called, false)
      assert.equal(postbacks.length, 1)
      assert.equal(postbacks[0].code, 'outOfDate')
    })

    it('sends invalidFiles postback on oversized download without mutating project', async () => {
      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .resolves({ latestVerId: 10 })
      sinon
        .stub(FileWriter.promises, 'writeUrlToDisk')
        .rejects(new FileTooLargeError('too large'))
      const mergeStub = sinon.stub(UpdateMerger.promises, '_mergeUpdate')

      const http = await import('node:http')
      const server = http.createServer((req, res) => {
        let data = ''
        req.on('data', chunk => (data += chunk))
        req.on('end', () => {
          postbacks.push(JSON.parse(data))
          res.writeHead(204)
          res.end()
        })
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address()

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [
            { name: 'huge.bin', url: 'http://git-bridge:8000/api/p/1?key=k' },
          ],
          postbackUrl: `http://127.0.0.1:${port}/postback`,
        })
      } finally {
        await new Promise(resolve => server.close(resolve))
      }

      assert.equal(mergeStub.called, false)
      assert.deepEqual(postbacks, [
        {
          code: 'invalidFiles',
          errors: [{ file: 'huge.bin', state: 'error' }],
        },
      ])
    })

    it('sends error postback when an unexpected failure occurs', async () => {
      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .rejects(new Error('history down'))

      const http = await import('node:http')
      const server = http.createServer((req, res) => {
        let data = ''
        req.on('data', chunk => (data += chunk))
        req.on('end', () => {
          postbacks.push(JSON.parse(data))
          res.writeHead(204)
          res.end()
        })
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address()

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [{ name: 'main.tex' }],
          postbackUrl: `http://127.0.0.1:${port}/postback`,
        })
      } finally {
        await new Promise(resolve => server.close(resolve))
      }

      assert.deepEqual(postbacks, [{ code: 'error' }])
    })
  })

  describe('GitBridgeController.pushSnapshot', () => {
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
      }
      return res
    }

    it('rejects read-only collaborators with 403', async () => {
      sinon.stub(GitBridgeAuthorization, 'resolveProjectAccess').resolves({
        exists: true,
        project: { _id: projectId },
        privilegeLevel: PrivilegeLevels.READ_ONLY,
      })

      const res = makeRes()
      await new Promise((resolve, reject) => {
        res.json.callsFake(body => {
          res.jsonBody = body
          resolve()
          return res
        })
        GitBridgeController.pushSnapshot(
          {
            params: { projectId },
            body: { latestVerId: 5, files: [], postbackUrl },
            oauth_user: { _id: userId },
          },
          res,
          reject
        )
      })
      assert.equal(res.statusCode, 403)
    })

    it('immediately returns outOfDate when latestVerId lags behind current version', async () => {
      sinon.stub(GitBridgeAuthorization, 'resolveProjectAccess').resolves({
        exists: true,
        project: { _id: projectId },
        privilegeLevel: PrivilegeLevels.READ_AND_WRITE,
      })
      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .resolves({ latestVerId: 9 })
      const pushStub = sinon.stub(GitBridgePushHandler, 'processPush')

      const res = makeRes()
      await new Promise((resolve, reject) => {
        res.json.callsFake(body => {
          res.jsonBody = body
          resolve()
          return res
        })
        GitBridgeController.pushSnapshot(
          {
            params: { projectId },
            body: { latestVerId: 7, files: [], postbackUrl },
            oauth_user: { _id: userId },
          },
          res,
          reject
        )
      })
      assert.equal(res.statusCode, 200)
      assert.equal(res.jsonBody.code, 'outOfDate')
      assert.equal(pushStub.called, false)
    })

    it('returns 202 accepted and schedules processPush when up-to-date', async () => {
      sinon.stub(GitBridgeAuthorization, 'resolveProjectAccess').resolves({
        exists: true,
        project: { _id: projectId },
        privilegeLevel: PrivilegeLevels.OWNER,
      })
      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .resolves({ latestVerId: 7 })
      const pushStub = sinon
        .stub(GitBridgePushHandler, 'processPush')
        .resolves()

      const res = makeRes()
      await new Promise((resolve, reject) => {
        res.json.callsFake(body => {
          res.jsonBody = body
          resolve()
          return res
        })
        GitBridgeController.pushSnapshot(
          {
            params: { projectId },
            body: { latestVerId: 7, files: [{ name: 'main.tex' }], postbackUrl },
            oauth_user: { _id: userId },
          },
          res,
          reject
        )
      })

      assert.equal(res.statusCode, 202)
      assert.equal(res.jsonBody.code, 'accepted')

      // Wait for setImmediate to fire
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(pushStub.calledOnce, true)
    })
  })
})
