import assert from 'node:assert/strict'
import http from 'node:http'
import fsPromises from 'node:fs/promises'
import { afterEach, beforeEach, describe, it } from 'vitest'
import sinon from 'sinon'
import Settings from '@overleaf/settings'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import FileWriter from '../../../../app/src/infrastructure/FileWriter.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import EditorController from '../../../../app/src/Features/Editor/EditorController.mjs'
import FileTypeManager from '../../../../app/src/Features/Uploads/FileTypeManager.mjs'
import HistoryManager from '../../../../app/src/Features/History/HistoryManager.mjs'
import PrivilegeLevels from '../../../../app/src/Features/Authorization/PrivilegeLevels.mjs'
import Errors, {
  FileTooLargeError,
} from '../../../../app/src/Features/Errors/Errors.js'
import GitBridgeAuthorization from '../../app/src/GitBridgeAuthorization.mjs'
import GitBridgeHistoryClient from '../../app/src/GitBridgeHistoryClient.mjs'
import GitBridgePushHandler, {
  GIT_BRIDGE_SOURCE,
  validatePushFiles,
  validateTrustedGitBridgeUrl,
} from '../../app/src/GitBridgePushHandler.mjs'
import GitBridgeController from '../../app/src/GitBridgeController.mjs'

async function startMockGitBridgeServer({
  files = {},
  redirects = {},
} = {}) {
  const postbacks = []
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'POST' && parsed.pathname.endsWith('/postback')) {
      let data = ''
      req.on('data', chunk => (data += chunk))
      req.on('end', () => {
        postbacks.push(JSON.parse(data))
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ code: 'success' }))
      })
      return
    }
    if (req.method === 'GET' && redirects[parsed.pathname]) {
      res.writeHead(302, { Location: redirects[parsed.pathname] })
      res.end()
      return
    }
    if (req.method === 'GET' && files[parsed.pathname] !== undefined) {
      const buf = Buffer.from(files[parsed.pathname])
      res.writeHead(200, { 'Content-Length': buf.length })
      res.end(buf)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    postbacks,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

describe('GitBridgePushHandler & pushSnapshot', () => {
  const projectId = new ObjectId().toString()
  const userId = new ObjectId().toString()
  let savedEnableGitBridge
  let savedMaxEntities
  let savedGitBridgeUrl
  let runWithLockStub
  let withTimeoutStub

  beforeEach(() => {
    savedEnableGitBridge = Settings.enableGitBridge
    savedMaxEntities = Settings.maxEntitiesPerProject
    savedGitBridgeUrl = Settings.apis?.gitBridge?.url
    Settings.enableGitBridge = true
    Settings.maxEntitiesPerProject = 2000
    Settings.apis = Settings.apis || {}
    Settings.apis.gitBridge = { url: 'http://git-bridge:8000' }

    runWithLockStub = sinon.stub().callsFake(async (_ns, _id, fn) => await fn())
    withTimeoutStub = sinon
      .stub(LockManager, 'withTimeout')
      .returns({ promises: { runWithLock: runWithLockStub } })

    sinon.stub(fsPromises, 'unlink').resolves()
    sinon.stub(fsPromises, 'readFile').resolves('updated content')
    sinon
      .stub(FileTypeManager.promises, 'getType')
      .resolves({ binary: false, encoding: 'utf-8' })
  })

  afterEach(() => {
    Settings.enableGitBridge = savedEnableGitBridge
    Settings.maxEntitiesPerProject = savedMaxEntities
    if (Settings.apis?.gitBridge) {
      Settings.apis.gitBridge.url = savedGitBridgeUrl
    }
    sinon.restore()
  })

  describe('validateTrustedGitBridgeUrl', () => {
    it('accepts exact git-bridge postback and file URLs and rejects SSRF attempts', () => {
      assert.equal(
        validateTrustedGitBridgeUrl(
          `http://git-bridge:8000/api/${projectId}/abc-123/postback`,
          projectId,
          'postback'
        ).ok,
        true
      )
      assert.equal(
        validateTrustedGitBridgeUrl(
          `http://git-bridge:8000/api/${projectId}/file-uuid-1?key=abc-123`,
          projectId,
          'file'
        ).ok,
        true
      )

      assert.equal(
        validateTrustedGitBridgeUrl(
          `http://127.0.0.1:3054/api/${projectId}/abc/postback`,
          projectId,
          'postback'
        ).ok,
        false
      )
      assert.equal(
        validateTrustedGitBridgeUrl(
          'http://169.254.169.254/latest/meta-data',
          projectId,
          'file'
        ).ok,
        false
      )
      const otherProjectId = new ObjectId().toString()
      assert.equal(
        validateTrustedGitBridgeUrl(
          `http://git-bridge:8000/api/${otherProjectId}/abc/postback`,
          projectId,
          'postback'
        ).ok,
        false
      )
      assert.equal(
        validateTrustedGitBridgeUrl(
          `http://user:pass@git-bridge:8000/api/${projectId}/abc/postback`,
          projectId,
          'postback'
        ).ok,
        false
      )
      assert.equal(
        validateTrustedGitBridgeUrl(
          `http://git-bridge:8000/api/${projectId}/../projects/${otherProjectId}?key=k`,
          projectId,
          'file'
        ).ok,
        false
      )
      assert.equal(
        validateTrustedGitBridgeUrl(
          `http://git-bridge:8000/api/${projectId}/file-uuid-1`,
          projectId,
          'file'
        ).ok,
        false
      )
    })
  })

  describe('validatePushFiles', () => {
    it('accepts clean relative paths and rejects .git, traversal, unclean names, duplicates, prefix/case conflicts, and over-limit counts', () => {
      assert.deepEqual(
        validatePushFiles([
          {
            name: 'main.tex',
            url: `http://git-bridge:8000/api/${projectId}/1?key=k`,
          },
          { name: 'sections/intro.tex' },
          { name: 'figs/plot.png' },
        ]),
        { ok: true }
      )

      for (const badDotGit of ['.git/config', '.GIT/HEAD', 'sub/.Git/index']) {
        const dotGit = validatePushFiles([{ name: badDotGit }])
        assert.equal(dotGit.ok, false)
        assert.equal(dotGit.code, 'invalidFiles')
        assert.equal(dotGit.errors[0].state, 'disallowed')
      }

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

      const prefixConflict = validatePushFiles([
        { name: 'foo' },
        { name: 'foo/bar.tex' },
      ])
      assert.equal(prefixConflict.ok, false)
      assert.equal(prefixConflict.code, 'invalidFiles')

      const dirCaseConflict = validatePushFiles([
        { name: 'Src/a.tex' },
        { name: 'src/b.tex' },
      ])
      assert.equal(dirCaseConflict.ok, false)
      assert.equal(dirCaseConflict.code, 'invalidFiles')

      Settings.maxEntitiesPerProject = 1
      const tooMany = validatePushFiles([
        { name: 'a.tex' },
        { name: 'b.tex' },
      ])
      assert.equal(tooMany.ok, false)
      assert.equal(tooMany.code, 'invalidProject')

      // Folders + files combined count exceeds maxEntitiesPerProject
      Settings.maxEntitiesPerProject = 2
      const tooManyWithFolders = validatePushFiles([
        { name: 'a/b/c.tex' }, // 1 file + 2 folders = 3 > 2
      ])
      assert.equal(tooManyWithFolders.ok, false)
      assert.equal(tooManyWithFolders.code, 'invalidProject')

      // 1024-char relativePath becomes 1025 with leading '/' (> MAX_PATH=1024)
      Settings.maxEntitiesPerProject = 2000
      const seg = 'a'.repeat(100)
      const path1024 = `${Array.from({ length: 10 }, () => seg).join('/')}/${'b'.repeat(14)}`
      assert.equal(path1024.length, 1024)
      const tooLongWithSlash = validatePushFiles([{ name: path1024 }])
      assert.equal(tooLongWithSlash.ok, false)
      assert.equal(tooLongWithSlash.code, 'invalidFiles')
    })
  })

  describe('processPush', () => {
    it('deletes removed files before upserting via O(N) single entity load, uses extended lock TTL, flushes history, and posts upToDate once', async () => {
      const server = await startMockGitBridgeServer({
        files: { [`/api/${projectId}/file-1`]: 'updated content' },
      })
      Settings.apis.gitBridge.url = server.baseUrl

      const callOrder = []
      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .onFirstCall()
        .resolves({ latestVerId: 10 })
        .onSecondCall()
        .resolves({ latestVerId: 10 })
        .onThirdCall()
        .resolves({ latestVerId: 11 })

      sinon
        .stub(FileWriter.promises, 'writeStreamToDisk')
        .resolves('/tmp/git-bridge-file-1')

      const getAllStub = sinon
        .stub(ProjectEntityHandler.promises, 'getAllEntities')
        .resolves({
          docs: [{ path: '/main.tex' }, { path: '/old.tex' }],
          files: [{ path: '/keep.png' }, { path: '/removed.png' }],
          folders: [{ path: '/' }],
        })
      const deleteStub = sinon
        .stub(EditorController.promises, 'deleteEntityWithPath')
        .callsFake(async (_pid, p) => {
          callOrder.push(`delete:${p}`)
        })
      const upsertDocStub = sinon
        .stub(EditorController.promises, 'upsertDocWithPath')
        .callsFake(async (_pid, p) => {
          callOrder.push(`upsertDoc:${p}`)
          return {}
        })
      const flushStub = sinon
        .stub(HistoryManager.promises, 'flushProject')
        .resolves()

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [
            {
              name: 'main.tex',
              url: `${server.baseUrl}/api/${projectId}/file-1?key=k1`,
            },
            { name: 'keep.png' },
          ],
          postbackUrl: `${server.baseUrl}/api/${projectId}/k1/postback`,
        })
      } finally {
        await server.close()
      }

      assert.equal(withTimeoutStub.calledOnceWith(300), true)
      assert.equal(getAllStub.calledOnce, true)
      assert.deepEqual(callOrder, [
        'delete:/old.tex',
        'delete:/removed.png',
        'upsertDoc:/main.tex',
      ])
      assert.equal(upsertDocStub.calledOnce, true)
      assert.deepEqual(upsertDocStub.firstCall.args, [
        projectId,
        '/main.tex',
        ['updated content'],
        GIT_BRIDGE_SOURCE,
        userId,
      ])
      assert.equal(deleteStub.callCount, 2)
      assert.deepEqual(
        deleteStub.getCalls().map(c => c.args),
        [
          [projectId, '/old.tex', GIT_BRIDGE_SOURCE, userId],
          [projectId, '/removed.png', GIT_BRIDGE_SOURCE, userId],
        ]
      )
      assert.equal(flushStub.calledOnceWith(projectId), true)
      assert.equal(
        fsPromises.unlink.calledOnceWith('/tmp/git-bridge-file-1'),
        true
      )
      assert.deepEqual(server.postbacks, [{ code: 'upToDate', latestVerId: 11 }])
    })

    it('handles case-only folder rename without losing files (deletes old file, prunes old folder, then upserts)', async () => {
      const server = await startMockGitBridgeServer({
        files: { [`/api/${projectId}/file-1`]: 'hello' },
      })
      Settings.apis.gitBridge.url = server.baseUrl

      const callOrder = []
      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .onFirstCall()
        .resolves({ latestVerId: 3 })
        .onSecondCall()
        .resolves({ latestVerId: 3 })
        .onThirdCall()
        .resolves({ latestVerId: 4 })
      sinon
        .stub(FileWriter.promises, 'writeStreamToDisk')
        .resolves('/tmp/git-bridge-case-1')
      sinon.stub(ProjectEntityHandler.promises, 'getAllEntities').resolves({
        docs: [{ path: '/src/sub/a.tex' }],
        files: [],
        folders: [{ path: '/' }, { path: '/src' }, { path: '/src/sub' }],
      })
      sinon
        .stub(EditorController.promises, 'deleteEntityWithPath')
        .callsFake(async (_pid, p) => {
          callOrder.push(`delete:${p}`)
        })
      sinon
        .stub(EditorController.promises, 'upsertDocWithPath')
        .callsFake(async (_pid, p) => {
          callOrder.push(`upsertDoc:${p}`)
          return {}
        })
      sinon.stub(HistoryManager.promises, 'flushProject').resolves()

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 3,
          files: [
            {
              name: 'Src/sub/a.tex',
              url: `${server.baseUrl}/api/${projectId}/file-1?key=k1`,
            },
          ],
          postbackUrl: `${server.baseUrl}/api/${projectId}/k1/postback`,
        })
      } finally {
        await server.close()
      }

      assert.deepEqual(callOrder, [
        'delete:/src/sub/a.tex',
        'delete:/src/sub',
        'delete:/src',
        'upsertDoc:/Src/sub/a.tex',
      ])
      assert.deepEqual(server.postbacks, [{ code: 'upToDate', latestVerId: 4 }])
    })

    it('delivers upToDate once if lock release fails AFTER commit & flush succeeded (no false error postback)', async () => {
      const server = await startMockGitBridgeServer()
      Settings.apis.gitBridge.url = server.baseUrl

      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .resolves({ latestVerId: 10 })
      sinon.stub(ProjectEntityHandler.promises, 'getAllEntities').resolves({
        docs: [{ path: '/main.tex' }],
        files: [],
        folders: [{ path: '/' }],
      })
      sinon.stub(HistoryManager.promises, 'flushProject').resolves()
      runWithLockStub.callsFake(async (_ns, _id, fn) => {
        await fn()
        throw new Error('tried to release timed out lock')
      })

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [{ name: 'main.tex' }],
          postbackUrl: `${server.baseUrl}/api/${projectId}/k1/postback`,
        })
      } finally {
        await server.close()
      }

      assert.deepEqual(server.postbacks, [{ code: 'upToDate', latestVerId: 10 }])
    })

    it('uses entity IDs and cached folderId when entities include _id', async () => {
      const server = await startMockGitBridgeServer({
        files: {
          [`/api/${projectId}/f1`]: 'ch1',
          [`/api/${projectId}/f2`]: 'ch2',
        },
      })
      Settings.apis.gitBridge.url = server.baseUrl

      const rootId = new ObjectId()
      const oldDocId = new ObjectId()
      const secFolderId = new ObjectId()

      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .onFirstCall()
        .resolves({ latestVerId: 1 })
        .onSecondCall()
        .resolves({ latestVerId: 1 })
        .onThirdCall()
        .resolves({ latestVerId: 2 })
      sinon
        .stub(FileWriter.promises, 'writeStreamToDisk')
        .onFirstCall()
        .resolves('/tmp/f1')
        .onSecondCall()
        .resolves('/tmp/f2')
      sinon.stub(ProjectEntityHandler.promises, 'getAllEntities').resolves({
        docs: [{ path: '/old.tex', doc: { _id: oldDocId } }],
        files: [],
        folders: [{ path: '/', folder: { _id: rootId } }],
      })

      const deleteByIdStub = sinon
        .stub(EditorController.promises, 'deleteEntity')
        .resolves()
      const mkdirpStub = sinon
        .stub(EditorController.promises, 'mkdirp')
        .resolves({ lastFolder: { _id: secFolderId }, newFolders: [] })
      const upsertDocByIdStub = sinon
        .stub(EditorController.promises, 'upsertDoc')
        .resolves({})
      sinon.stub(HistoryManager.promises, 'flushProject').resolves()

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 1,
          files: [
            {
              name: 'sections/ch1.tex',
              url: `${server.baseUrl}/api/${projectId}/f1?key=k1`,
            },
            {
              name: 'sections/ch2.tex',
              url: `${server.baseUrl}/api/${projectId}/f2?key=k1`,
            },
          ],
          postbackUrl: `${server.baseUrl}/api/${projectId}/k1/postback`,
        })
      } finally {
        await server.close()
      }

      assert.equal(deleteByIdStub.calledOnceWith(projectId, oldDocId, 'doc', GIT_BRIDGE_SOURCE, userId), true)
      // mkdirp called only ONCE for both files in sections/
      assert.equal(mkdirpStub.calledOnceWith(projectId, '/sections', userId), true)
      assert.equal(upsertDocByIdStub.callCount, 2)
      assert.equal(upsertDocByIdStub.firstCall.args[1], secFolderId)
      assert.equal(upsertDocByIdStub.firstCall.args[2], 'ch1.tex')
      assert.equal(upsertDocByIdStub.secondCall.args[1], secFolderId)
      assert.equal(upsertDocByIdStub.secondCall.args[2], 'ch2.tex')
      assert.deepEqual(server.postbacks, [{ code: 'upToDate', latestVerId: 2 }])
    })

    it('rejects invalid paths before acquiring push lock', async () => {
      const server = await startMockGitBridgeServer()
      Settings.apis.gitBridge.url = server.baseUrl

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [{ name: '.git/config' }],
          postbackUrl: `${server.baseUrl}/api/${projectId}/k1/postback`,
        })
      } finally {
        await server.close()
      }

      assert.equal(runWithLockStub.called, false)
      assert.equal(server.postbacks.length, 1)
      assert.equal(server.postbacks[0].code, 'invalidFiles')
    })

    it('propagates non-NotFoundError deletion failures as error postback instead of upToDate', async () => {
      const server = await startMockGitBridgeServer()
      Settings.apis.gitBridge.url = server.baseUrl

      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .resolves({ latestVerId: 10 })
      sinon.stub(ProjectEntityHandler.promises, 'getAllEntities').resolves({
        docs: [{ path: '/main.tex' }, { path: '/stuck.tex' }],
        files: [],
        folders: [{ path: '/' }],
      })
      sinon
        .stub(EditorController.promises, 'deleteEntityWithPath')
        .rejects(new Error('mongo write error'))

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [{ name: 'main.tex' }],
          postbackUrl: `${server.baseUrl}/api/${projectId}/k1/postback`,
        })
      } finally {
        await server.close()
      }

      assert.deepEqual(server.postbacks, [{ code: 'error' }])
    })

    it('ignores NotFoundError during deletion and continues cleanly', async () => {
      const server = await startMockGitBridgeServer()
      Settings.apis.gitBridge.url = server.baseUrl

      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .onFirstCall()
        .resolves({ latestVerId: 10 })
        .onSecondCall()
        .resolves({ latestVerId: 10 })
        .onThirdCall()
        .resolves({ latestVerId: 11 })
      sinon.stub(ProjectEntityHandler.promises, 'getAllEntities').resolves({
        docs: [{ path: '/main.tex' }, { path: '/already-gone.tex' }],
        files: [],
        folders: [{ path: '/' }],
      })
      sinon
        .stub(EditorController.promises, 'deleteEntityWithPath')
        .rejects(new Errors.NotFoundError('gone'))
      sinon.stub(HistoryManager.promises, 'flushProject').resolves()

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [{ name: 'main.tex' }],
          postbackUrl: `${server.baseUrl}/api/${projectId}/k1/postback`,
        })
      } finally {
        await server.close()
      }

      assert.deepEqual(server.postbacks, [{ code: 'upToDate', latestVerId: 11 }])
    })

    it('sends outOfDate postback when version advances after acquiring lock', async () => {
      const server = await startMockGitBridgeServer()
      Settings.apis.gitBridge.url = server.baseUrl

      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .onFirstCall()
        .resolves({ latestVerId: 10 })
        .onSecondCall()
        .resolves({ latestVerId: 12 })
      const upsertStub = sinon.stub(
        EditorController.promises,
        'upsertDocWithPath'
      )

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [{ name: 'main.tex' }],
          postbackUrl: `${server.baseUrl}/api/${projectId}/k1/postback`,
        })
      } finally {
        await server.close()
      }

      assert.equal(upsertStub.called, false)
      assert.equal(server.postbacks.length, 1)
      assert.equal(server.postbacks[0].code, 'outOfDate')
    })

    it('sends invalidFiles postback on oversized download or redirect without mutating project or acquiring lock', async () => {
      const server = await startMockGitBridgeServer({
        files: { [`/api/${projectId}/huge`]: Buffer.alloc(64, 0x41) },
        redirects: {
          [`/api/${projectId}/redir`]: 'http://127.0.0.1:3054/internal',
        },
      })
      Settings.apis.gitBridge.url = server.baseUrl

      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .resolves({ latestVerId: 10 })
      sinon
        .stub(FileWriter.promises, 'writeStreamToDisk')
        .rejects(new FileTooLargeError('too large'))
      const upsertStub = sinon.stub(
        EditorController.promises,
        'upsertDocWithPath'
      )

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [
            {
              name: 'huge.bin',
              url: `${server.baseUrl}/api/${projectId}/huge?key=k1`,
            },
            {
              name: 'redir.tex',
              url: `${server.baseUrl}/api/${projectId}/redir?key=k1`,
            },
          ],
          postbackUrl: `${server.baseUrl}/api/${projectId}/k1/postback`,
        })
      } finally {
        await server.close()
      }

      assert.equal(runWithLockStub.called, false)
      assert.equal(upsertStub.called, false)
      assert.equal(server.postbacks.length, 1)
      assert.equal(server.postbacks[0].code, 'invalidFiles')
      assert.ok(server.postbacks[0].errors.length >= 1)
    })

    it('sends error postback when an unexpected failure occurs', async () => {
      const server = await startMockGitBridgeServer()
      Settings.apis.gitBridge.url = server.baseUrl

      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .rejects(new Error('history down'))

      try {
        await GitBridgePushHandler.processPush({
          userId,
          projectId,
          latestVerId: 10,
          files: [{ name: 'main.tex' }],
          postbackUrl: `${server.baseUrl}/api/${projectId}/k1/postback`,
        })
      } finally {
        await server.close()
      }

      assert.deepEqual(server.postbacks, [{ code: 'error' }])
    })
  })

  describe('GitBridgeController.pushSnapshot', () => {
    const validPostbackUrl = `http://git-bridge:8000/api/${projectId}/key123/postback`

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

    it('rejects push with 503 when server is shutting down or push queue is full', async () => {
      sinon.stub(GitBridgePushHandler, 'canAcceptPush').returns(false)
      const res = makeRes()
      res.setHeader = sinon.stub()
      await new Promise((resolve, reject) => {
        res.json.callsFake(body => {
          res.jsonBody = body
          resolve()
          return res
        })
        GitBridgeController.pushSnapshot(
          {
            params: { projectId },
            body: { latestVerId: 5, files: [], postbackUrl: validPostbackUrl },
            oauth_user: { _id: userId },
          },
          res,
          reject
        )
      })
      assert.equal(res.statusCode, 503)
    })

    it('rejects read-only collaborators with 403', async () => {
      sinon.stub(GitBridgeAuthorization, 'resolveProjectAccess').resolves({
        exists: true,
        project: null,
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
            body: { latestVerId: 5, files: [], postbackUrl: validPostbackUrl },
            oauth_user: { _id: userId },
          },
          res,
          reject
        )
      })
      assert.equal(res.statusCode, 403)
    })

    it('rejects untrusted postbackUrl or file.url with 400 (SSRF protection)', async () => {
      sinon.stub(GitBridgeAuthorization, 'resolveProjectAccess').resolves({
        exists: true,
        project: null,
        privilegeLevel: PrivilegeLevels.OWNER,
      })
      const pushStub = sinon.stub(GitBridgePushHandler, 'enqueuePush')

      const resBadPb = makeRes()
      await new Promise((resolve, reject) => {
        resBadPb.json.callsFake(body => {
          resBadPb.jsonBody = body
          resolve()
          return resBadPb
        })
        GitBridgeController.pushSnapshot(
          {
            params: { projectId },
            body: {
              latestVerId: 5,
              files: [],
              postbackUrl: `http://127.0.0.1:3054/api/${projectId}/k/postback`,
            },
            oauth_user: { _id: userId },
          },
          resBadPb,
          reject
        )
      })
      assert.equal(resBadPb.statusCode, 400)
      assert.equal(resBadPb.jsonBody.error, 'invalid_postback_url')

      const resBadFile = makeRes()
      await new Promise((resolve, reject) => {
        resBadFile.json.callsFake(body => {
          resBadFile.jsonBody = body
          resolve()
          return resBadFile
        })
        GitBridgeController.pushSnapshot(
          {
            params: { projectId },
            body: {
              latestVerId: 5,
              files: [
                { name: 'leak.txt', url: 'http://127.0.0.1:3054/status' },
              ],
              postbackUrl: validPostbackUrl,
            },
            oauth_user: { _id: userId },
          },
          resBadFile,
          reject
        )
      })
      assert.equal(resBadFile.statusCode, 400)
      assert.equal(resBadFile.jsonBody.error, 'invalid_file_url')
      assert.equal(pushStub.called, false)
    })

    it('immediately returns outOfDate when latestVerId lags behind current version', async () => {
      sinon.stub(GitBridgeAuthorization, 'resolveProjectAccess').resolves({
        exists: true,
        project: null,
        privilegeLevel: PrivilegeLevels.READ_AND_WRITE,
      })
      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .resolves({ latestVerId: 9 })
      const pushStub = sinon.stub(GitBridgePushHandler, 'enqueuePush')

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
            body: { latestVerId: 7, files: [], postbackUrl: validPostbackUrl },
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

    it('returns 202 accepted and schedules enqueuePush when up-to-date', async () => {
      sinon.stub(GitBridgeAuthorization, 'resolveProjectAccess').resolves({
        exists: true,
        project: null,
        privilegeLevel: PrivilegeLevels.OWNER,
      })
      sinon
        .stub(GitBridgeHistoryClient, 'getLatestVersionInfo')
        .resolves({ latestVerId: 7 })
      const pushStub = sinon
        .stub(GitBridgePushHandler, 'enqueuePush')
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
            body: {
              latestVerId: 7,
              files: [{ name: 'main.tex' }],
              postbackUrl: validPostbackUrl,
            },
            oauth_user: { _id: userId },
          },
          res,
          reject
        )
      })

      assert.equal(res.statusCode, 202)
      assert.equal(res.jsonBody.code, 'accepted')

      await new Promise(resolve => setImmediate(resolve))
      assert.equal(pushStub.calledOnce, true)
    })
  })
})
