import http from 'node:http'
import { expect } from 'chai'
import sinon from 'sinon'
import Settings from '@overleaf/settings'
import UserHelper from '../../../../../test/acceptance/src/helpers/UserHelper.mjs'
import { db, ObjectId } from '../../../../../app/src/infrastructure/mongodb.mjs'
import ProjectRootDocManager from '../../../../../app/src/Features/Project/ProjectRootDocManager.mjs'
import ProjectEntityHandler from '../../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import MockDocstoreApiClass from '../../../../../test/acceptance/src/mocks/MockDocstoreApi.mjs'
import MockDocUpdaterApiClass from '../../../../../test/acceptance/src/mocks/MockDocUpdaterApi.mjs'
import MockProjectHistoryApiClass from '../../../../../test/acceptance/src/mocks/MockProjectHistoryApi.mjs'
import MockV1HistoryApiClass from '../../../../../test/acceptance/src/mocks/MockV1HistoryApi.mjs'
import Oauth2TokenManager from '../../../../oauth2-server/app/src/Oauth2TokenManager.mjs'

async function createUserWithGitToken(extra = {}) {
  const helper = await UserHelper.createUser({
    password: 'test-password-123456',
    first_name: extra.first_name || 'Test',
    last_name: extra.last_name || 'User',
    ...extra,
  })
  const created = await Oauth2TokenManager.createPersonalToken(helper.user._id)
  return { user: helper.user, token: created.accessToken }
}

async function insertProjectWithDocs({
  ownerId,
  rwIds = [],
  roIds = [],
  historyId = 3001,
  rootFolder = null,
}) {
  const projectId = new ObjectId()
  const mainDocId = new ObjectId()
  const obsoleteDocId = new ObjectId()
  await db.projects.insertOne({
    _id: projectId,
    name: 'Git Bridge Push Project',
    owner_ref: ownerId,
    collaberator_refs: rwIds,
    readOnly_refs: roIds,
    tokenAccessReadOnly_refs: [],
    tokenAccessReadAndWrite_refs: [],
    publicAccesLevel: 'private',
    overleaf: {
      history: { id: historyId },
    },
    rootFolder: rootFolder || [
      {
        _id: new ObjectId(),
        name: 'rootFolder',
        docs: [
          { _id: mainDocId, name: 'main.tex' },
          { _id: obsoleteDocId, name: 'obsolete.tex' },
        ],
        fileRefs: [],
        folders: [],
      },
    ],
  })
  return {
    projectId: projectId.toString(),
    mainDocId: mainDocId.toString(),
    obsoleteDocId: obsoleteDocId.toString(),
  }
}

describe('Git Bridge Push Sync API', function () {
  let MockDocstoreApi
  let MockDocUpdaterApi
  let MockProjectHistoryApi
  let MockV1HistoryApi
  let gitBridgeServer
  let gitBridgeBaseUrl
  let servedFiles
  let pendingPostbacks
  let setRootDocStub
  let savedMaxUploadSize
  let savedGitBridgeUrl

  function registerPostback(projectId, key) {
    const mapKey = `${projectId}:${key}`
    return new Promise(resolve => {
      pendingPostbacks.set(mapKey, resolve)
    })
  }

  before(async function () {
    MockDocstoreApi = MockDocstoreApiClass.instance()
    MockDocUpdaterApi = MockDocUpdaterApiClass.instance()
    MockProjectHistoryApi = MockProjectHistoryApiClass.instance()
    MockV1HistoryApi = MockV1HistoryApiClass.instance()

    servedFiles = new Map()
    pendingPostbacks = new Map()
    gitBridgeServer = http.createServer((req, res) => {
      const parsed = new URL(req.url, 'http://127.0.0.1')
      const pbMatch = parsed.pathname.match(/^\/api\/([^/]+)\/([^/]+)\/postback$/)
      if (req.method === 'POST' && pbMatch) {
        let body = ''
        req.on('data', chunk => (body += chunk))
        req.on('end', () => {
          const resolve = pendingPostbacks.get(`${pbMatch[1]}:${pbMatch[2]}`)
          if (resolve) {
            pendingPostbacks.delete(`${pbMatch[1]}:${pbMatch[2]}`)
            resolve(JSON.parse(body))
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ code: 'success' }))
        })
        return
      }
      if (req.method === 'GET' && servedFiles.has(parsed.pathname)) {
        const buf = servedFiles.get(parsed.pathname)
        res.writeHead(200, { 'Content-Length': buf.length })
        res.end(buf)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise(resolve => gitBridgeServer.listen(0, '127.0.0.1', resolve))
    const { port } = gitBridgeServer.address()
    gitBridgeBaseUrl = `http://127.0.0.1:${port}`
    savedGitBridgeUrl = Settings.apis?.gitBridge?.url
    Settings.apis = Settings.apis || {}
    Settings.apis.gitBridge = { url: gitBridgeBaseUrl }
  })

  after(async function () {
    if (Settings.apis?.gitBridge) {
      Settings.apis.gitBridge.url = savedGitBridgeUrl
    }
    if (gitBridgeServer) {
      await new Promise(resolve => gitBridgeServer.close(resolve))
    }
  })

  beforeEach(async function () {
    MockDocstoreApi.reset()
    MockDocUpdaterApi.reset()
    MockProjectHistoryApi.reset()
    MockV1HistoryApi.reset()
    servedFiles.clear()
    pendingPostbacks.clear()
    savedMaxUploadSize = Settings.maxUploadSize
    setRootDocStub = sinon.stub(
      ProjectRootDocManager,
      'setRootDocAutomaticallyInBackground'
    )
    await Oauth2TokenManager.ensureGitBridgeApplication()
  })

  afterEach(function () {
    Settings.maxUploadSize = savedMaxUploadSize
    setRootDocStub.restore()
  })

  it('rejects push from read-only collaborators and non-members with 403', async function () {
    const owner = await createUserWithGitToken()
    const ro = await createUserWithGitToken()
    const outsider = await createUserWithGitToken()
    const { projectId } = await insertProjectWithDocs({
      ownerId: owner.user._id,
      roIds: [ro.user._id],
    })

    for (const actor of [ro, outsider]) {
      const res = await fetch(
        UserHelper.url(`/api/v0/docs/${projectId}/snapshots`),
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${actor.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            latestVerId: 1,
            files: [{ name: 'main.tex' }],
            postbackUrl: `${gitBridgeBaseUrl}/api/${projectId}/ro-denied/postback`,
          }),
        }
      )
      expect(res.status).to.equal(403)
    }
  })

  it('rejects untrusted postbackUrl and files[].url with 400 (SSRF protection)', async function () {
    const owner = await createUserWithGitToken()
    const { projectId } = await insertProjectWithDocs({
      ownerId: owner.user._id,
    })

    const badPostback = await fetch(
      UserHelper.url(`/api/v0/docs/${projectId}/snapshots`),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${owner.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          latestVerId: 1,
          files: [{ name: 'main.tex' }],
          postbackUrl: 'http://127.0.0.1:3054/internal/hook',
        }),
      }
    )
    expect(badPostback.status).to.equal(400)

    const badFileUrl = await fetch(
      UserHelper.url(`/api/v0/docs/${projectId}/snapshots`),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${owner.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          latestVerId: 1,
          files: [
            { name: 'leak.txt', url: 'http://169.254.169.254/latest/meta-data' },
          ],
          postbackUrl: `${gitBridgeBaseUrl}/api/${projectId}/ssrf/postback`,
        }),
      }
    )
    expect(badFileUrl.status).to.equal(400)
  })

  it('immediately returns outOfDate when latestVerId lags behind current version', async function () {
    const owner = await createUserWithGitToken()
    const rw = await createUserWithGitToken()
    const { projectId } = await insertProjectWithDocs({
      ownerId: owner.user._id,
      rwIds: [rw.user._id],
    })

    MockProjectHistoryApi.setProjectVersionInfo(projectId, {
      version: 15,
      timestamp: '2026-06-01T10:00:00.000Z',
      v2Authors: [owner.user._id.toString()],
    })

    const res = await fetch(
      UserHelper.url(`/api/v0/docs/${projectId}/snapshots`),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${rw.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          latestVerId: 12,
          files: [{ name: 'main.tex' }],
          postbackUrl: `${gitBridgeBaseUrl}/api/${projectId}/stale/postback`,
        }),
      }
    )
    expect(res.status).to.equal(200)
    expect((await res.json()).code).to.equal('outOfDate')
  })

  it('merges added/modified text and binary files, deletes omitted files with git-bridge source, and delivers upToDate postback', async function () {
    const owner = await createUserWithGitToken()
    const { projectId, mainDocId, obsoleteDocId } =
      await insertProjectWithDocs({ ownerId: owner.user._id })

    MockDocstoreApi.docs[projectId] = {
      [mainDocId]: { lines: ['old content'], rev: 1 },
      [obsoleteDocId]: { lines: ['to delete'], rev: 1 },
    }
    MockProjectHistoryApi.setProjectVersionInfo(projectId, {
      version: 10,
      timestamp: '2026-06-01T10:00:00.000Z',
      v2Authors: [owner.user._id.toString()],
    })

    const updatedMain = Buffer.from('\\documentclass{article}\nHello Git!\n')
    const newSec = Buffer.from('\\section{Intro}\n')
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ])
    servedFiles.set(`/api/${projectId}/main-uuid`, updatedMain)
    servedFiles.set(`/api/${projectId}/intro-uuid`, newSec)
    servedFiles.set(`/api/${projectId}/logo-uuid`, pngBytes)

    const postbackPromise = registerPostback(projectId, 'push-ok')

    const res = await fetch(
      UserHelper.url(`/api/v0/docs/${projectId}/snapshots`),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${owner.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          latestVerId: 10,
          files: [
            {
              name: 'main.tex',
              url: `${gitBridgeBaseUrl}/api/${projectId}/main-uuid?key=push-ok`,
            },
            {
              name: 'sections/intro.tex',
              url: `${gitBridgeBaseUrl}/api/${projectId}/intro-uuid?key=push-ok`,
            },
            {
              name: 'figs/logo.png',
              url: `${gitBridgeBaseUrl}/api/${projectId}/logo-uuid?key=push-ok`,
            },
          ],
          postbackUrl: `${gitBridgeBaseUrl}/api/${projectId}/push-ok/postback`,
        }),
      }
    )

    expect(res.status).to.equal(202)
    expect((await res.json()).code).to.equal('accepted')

    const postback = await postbackPromise
    expect(postback).to.deep.equal({
      code: 'upToDate',
      latestVerId: 10,
    })

    expect(MockProjectHistoryApi.flushedProjects).to.include(projectId)

    const { docs, files } =
      await ProjectEntityHandler.promises.getAllEntities(projectId)
    const docPaths = docs.map(d => d.path).sort()
    const filePaths = files.map(f => f.path).sort()
    expect(docPaths).to.deep.equal(['/main.tex', '/sections/intro.tex'])
    expect(filePaths).to.deep.equal(['/figs/logo.png'])

    const setDocReq = MockDocUpdaterApi.receivedSetDocRequests.find(
      r => r.docId === mainDocId
    )
    expect(setDocReq).to.exist
    expect(setDocReq.body.source).to.equal('git-bridge')
    expect(setDocReq.body.lines).to.deep.equal([
      '\\documentclass{article}',
      'Hello Git!',
      '',
    ])
  })

  it('handles case-only folder rename and file/folder replacements without data loss', async function () {
    const owner = await createUserWithGitToken()
    const srcDocId = new ObjectId()
    const fooDocId = new ObjectId()
    const dirDocId = new ObjectId()
    const { projectId } = await insertProjectWithDocs({
      ownerId: owner.user._id,
      rootFolder: [
        {
          _id: new ObjectId(),
          name: 'rootFolder',
          docs: [{ _id: fooDocId, name: 'foo' }],
          fileRefs: [],
          folders: [
            {
              _id: new ObjectId(),
              name: 'src',
              docs: [{ _id: srcDocId, name: 'a.tex' }],
              fileRefs: [],
              folders: [],
            },
            {
              _id: new ObjectId(),
              name: 'bar',
              docs: [{ _id: dirDocId, name: 'inner.tex' }],
              fileRefs: [],
              folders: [],
            },
          ],
        },
      ],
    })

    MockDocstoreApi.docs[projectId] = {
      [srcDocId.toString()]: { lines: ['src content'], rev: 1 },
      [fooDocId.toString()]: { lines: ['foo file'], rev: 1 },
      [dirDocId.toString()]: { lines: ['bar inner'], rev: 1 },
    }
    MockProjectHistoryApi.setProjectVersionInfo(projectId, {
      version: 3,
      timestamp: '2026-06-01T10:00:00.000Z',
      v2Authors: [owner.user._id.toString()],
    })

    servedFiles.set(`/api/${projectId}/src-renamed`, Buffer.from('renamed src'))
    servedFiles.set(`/api/${projectId}/foo-child`, Buffer.from('inside foo dir'))
    servedFiles.set(`/api/${projectId}/bar-file`, Buffer.from('bar is now file'))

    const postbackPromise = registerPostback(projectId, 'rename-swap')

    const res = await fetch(
      UserHelper.url(`/api/v0/docs/${projectId}/snapshots`),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${owner.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          latestVerId: 3,
          files: [
            {
              name: 'Src/a.tex',
              url: `${gitBridgeBaseUrl}/api/${projectId}/src-renamed?key=rename-swap`,
            },
            {
              name: 'foo/child.tex',
              url: `${gitBridgeBaseUrl}/api/${projectId}/foo-child?key=rename-swap`,
            },
            {
              name: 'bar',
              url: `${gitBridgeBaseUrl}/api/${projectId}/bar-file?key=rename-swap`,
            },
          ],
          postbackUrl: `${gitBridgeBaseUrl}/api/${projectId}/rename-swap/postback`,
        }),
      }
    )

    expect(res.status).to.equal(202)
    const postback = await postbackPromise
    expect(postback).to.deep.equal({ code: 'upToDate', latestVerId: 3 })

    const { docs, files, folders } =
      await ProjectEntityHandler.promises.getAllEntities(projectId)
    expect(docs.map(d => d.path).sort()).to.deep.equal([
      '/Src/a.tex',
      '/foo/child.tex',
    ])
    expect(files.map(f => f.path).sort()).to.deep.equal(['/bar'])
    expect(folders.map(f => f.path).sort()).to.deep.equal([
      '/',
      '/Src',
      '/foo',
    ])
  })

  it('delivers invalidFiles postback for disallowed/unclean paths and oversized files without mutating the project', async function () {
    const owner = await createUserWithGitToken()
    const { projectId } = await insertProjectWithDocs({
      ownerId: owner.user._id,
    })
    MockProjectHistoryApi.setProjectVersionInfo(projectId, {
      version: 5,
      timestamp: '2026-06-01T10:00:00.000Z',
      v2Authors: [owner.user._id.toString()],
    })

    // 1. Disallowed & unclean filenames
    const badNamesPostback = registerPostback(projectId, 'bad-names')
    const res1 = await fetch(
      UserHelper.url(`/api/v0/docs/${projectId}/snapshots`),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${owner.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          latestVerId: 5,
          files: [
            { name: 'main.tex' },
            { name: 'bad*name.tex' },
            { name: '.git/config' },
          ],
          postbackUrl: `${gitBridgeBaseUrl}/api/${projectId}/bad-names/postback`,
        }),
      }
    )
    expect(res1.status).to.equal(202)
    const pb1 = await badNamesPostback
    expect(pb1.code).to.equal('invalidFiles')
    expect(pb1.errors).to.have.lengthOf(2)
    expect(pb1.errors[0]).to.deep.equal({
      file: 'bad*name.tex',
      state: 'unclean_name',
      cleanFile: 'bad_name.tex',
    })
    expect(pb1.errors[1]).to.deep.equal({
      file: '.git/config',
      state: 'disallowed',
    })

    // 2. Oversized file download
    Settings.maxUploadSize = 16
    servedFiles.set(`/api/${projectId}/huge-uuid`, Buffer.alloc(64, 0x41))
    const oversizedPostback = registerPostback(projectId, 'oversized')
    const res2 = await fetch(
      UserHelper.url(`/api/v0/docs/${projectId}/snapshots`),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${owner.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          latestVerId: 5,
          files: [
            { name: 'main.tex' },
            {
              name: 'huge.bin',
              url: `${gitBridgeBaseUrl}/api/${projectId}/huge-uuid?key=oversized`,
            },
          ],
          postbackUrl: `${gitBridgeBaseUrl}/api/${projectId}/oversized/postback`,
        }),
      }
    )
    expect(res2.status).to.equal(202)
    const pb2 = await oversizedPostback
    expect(pb2).to.deep.equal({
      code: 'invalidFiles',
      errors: [{ file: 'huge.bin', state: 'error' }],
    })

    // Project docs remain untouched
    const { docs } =
      await ProjectEntityHandler.promises.getAllEntities(projectId)
    expect(docs.map(d => d.path).sort()).to.deep.equal([
      '/main.tex',
      '/obsolete.tex',
    ])
  })
})
