import { expect } from 'chai'
import UserHelper from '../../../../../test/acceptance/src/helpers/UserHelper.mjs'
import { db, ObjectId } from '../../../../../app/src/infrastructure/mongodb.mjs'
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

async function insertProject({
  ownerId,
  rwIds = [],
  roIds = [],
  tokenRoIds = [],
  publicAccesLevel = 'private',
  historyId = 1001,
  extraFolders = [],
}) {
  const projectId = new ObjectId()
  await db.projects.insertOne({
    _id: projectId,
    name: 'Git Bridge Test Project',
    owner_ref: ownerId,
    collaberator_refs: rwIds,
    readOnly_refs: roIds,
    tokenAccessReadOnly_refs: tokenRoIds,
    tokenAccessReadAndWrite_refs: [],
    publicAccesLevel,
    overleaf: {
      history: { id: historyId },
    },
    rootFolder: [
      {
        _id: new ObjectId(),
        name: 'rootFolder',
        docs: [{ _id: new ObjectId(), name: 'main.tex' }],
        fileRefs: [],
        folders: extraFolders,
      },
    ],
  })
  return projectId.toString()
}

describe('Git Bridge Read Sync API', function () {
  let MockProjectHistoryApi
  let MockV1HistoryApi

  before(function () {
    MockProjectHistoryApi = MockProjectHistoryApiClass.instance()
    MockV1HistoryApi = MockV1HistoryApiClass.instance()
  })

  beforeEach(async function () {
    MockProjectHistoryApi.reset()
    MockV1HistoryApi.reset()
    await Oauth2TokenManager.ensureGitBridgeApplication()
  })

  it('enforces member read permissions and rejects non-members, link-sharing users, unauthenticated requests, and missing projects', async function () {
    const owner = await createUserWithGitToken({
      first_name: 'Alice',
      last_name: 'Owner',
    })
    const rw = await createUserWithGitToken({ first_name: 'Bob' })
    const ro = await createUserWithGitToken({ first_name: 'Carol' })
    const linkUser = await createUserWithGitToken({ first_name: 'Link' })
    const outsider = await createUserWithGitToken({ first_name: 'Eve' })

    const projectId = await insertProject({
      ownerId: owner.user._id,
      rwIds: [rw.user._id],
      roIds: [ro.user._id],
      tokenRoIds: [linkUser.user._id],
      publicAccesLevel: 'tokenBased',
    })

    MockProjectHistoryApi.setProjectVersionInfo(projectId, {
      version: 12,
      timestamp: '2026-06-01T10:00:00.000Z',
      v2Authors: [owner.user._id.toString()],
    })

    // Owner, RW, and RO members can read
    for (const actor of [owner, rw, ro]) {
      const res = await fetch(UserHelper.url(`/api/v0/docs/${projectId}`), {
        headers: { Authorization: `Bearer ${actor.token}` },
      })
      expect(res.status).to.equal(200)
      const body = await res.json()
      expect(body).to.deep.equal({
        latestVerId: 12,
        latestVerAt: '2026-06-01T10:00:00.000Z',
        latestVerBy: {
          name: 'Alice Owner',
          email: owner.user.email,
        },
      })
    }

    // Outsider is rejected with 403
    const outsiderRes = await fetch(
      UserHelper.url(`/api/v0/docs/${projectId}`),
      { headers: { Authorization: `Bearer ${outsider.token}` } }
    )
    expect(outsiderRes.status).to.equal(403)

    // Link-sharing (token-only) user is rejected with 403
    const linkRes = await fetch(UserHelper.url(`/api/v0/docs/${projectId}`), {
      headers: { Authorization: `Bearer ${linkUser.token}` },
    })
    expect(linkRes.status).to.equal(403)

    // Unauthenticated request is rejected with 401
    const unauthRes = await fetch(UserHelper.url(`/api/v0/docs/${projectId}`))
    expect(unauthRes.status).to.equal(401)

    // Non-existent project returns 404
    const missingId = new ObjectId().toString()
    const missingRes = await fetch(
      UserHelper.url(`/api/v0/docs/${missingId}`),
      { headers: { Authorization: `Bearer ${owner.token}` } }
    )
    expect(missingRes.status).to.equal(404)
  })

  it('returns 409 projectHasDotGit when the project contains a .git folder', async function () {
    const owner = await createUserWithGitToken()
    const projectId = await insertProject({
      ownerId: owner.user._id,
      extraFolders: [
        { _id: new ObjectId(), name: '.git', docs: [], fileRefs: [], folders: [] },
      ],
    })

    const res = await fetch(UserHelper.url(`/api/v0/docs/${projectId}`), {
      headers: { Authorization: `Bearer ${owner.token}` },
    })
    expect(res.status).to.equal(409)
    expect((await res.json()).code).to.equal('projectHasDotGit')
  })

  it('maps manually saved labels on /saved_vers and returns [] when no labels exist', async function () {
    const owner = await createUserWithGitToken({
      first_name: 'Grace',
      last_name: 'Hopper',
    })
    const projectId = await insertProject({ ownerId: owner.user._id })

    // No labels set in MockProjectHistoryApi -> returns []
    const emptyRes = await fetch(
      UserHelper.url(`/api/v0/docs/${projectId}/saved_vers`),
      { headers: { Authorization: `Bearer ${owner.token}` } }
    )
    expect(emptyRes.status).to.equal(200)
    expect(await emptyRes.json()).to.deep.equal([])

    // Add label
    MockProjectHistoryApi.addLabel(projectId, {
      version: 5,
      comment: 'Initial submission',
      user_id: owner.user._id.toString(),
      created_at: '2026-05-10T12:30:00.000Z',
    })

    const labelsRes = await fetch(
      UserHelper.url(`/api/v0/docs/${projectId}/saved_vers`),
      { headers: { Authorization: `Bearer ${owner.token}` } }
    )
    expect(labelsRes.status).to.equal(200)
    expect(await labelsRes.json()).to.deep.equal([
      {
        versionId: 5,
        comment: 'Initial submission',
        user: {
          name: 'Grace Hopper',
          email: owner.user.email,
        },
        createdAt: '2026-05-10T12:30:00.000Z',
      },
    ])
  })

  it('exports snapshot srcs/atts and serves binary blobs via short-lived signed URLs without Authorization header', async function () {
    const owner = await createUserWithGitToken()
    const historyId = 2048
    const projectId = await insertProject({
      ownerId: owner.user._id,
      historyId,
    })

    const blobHash = '0123456789abcdef0123456789abcdef01234567'
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    MockV1HistoryApi.addBlob(historyId, blobHash, pngBytes)

    MockProjectHistoryApi.addProjectSnapshot(projectId, 9, {
      projectId,
      files: {
        '/main.tex': { data: { content: '\\documentclass{article}\n' } },
        'figs/diagram.png': { data: { hash: blobHash } },
      },
    })

    const snapRes = await fetch(
      UserHelper.url(`/api/v0/docs/${projectId}/snapshots/9`),
      { headers: { Authorization: `Bearer ${owner.token}` } }
    )
    expect(snapRes.status).to.equal(200)
    const snap = await snapRes.json()

    expect(snap.srcs).to.deep.equal([
      ['\\documentclass{article}\n', 'main.tex'],
    ])
    expect(snap.atts).to.have.lengthOf(1)
    const [blobUrl, relPath] = snap.atts[0]
    expect(relPath).to.equal('figs/diagram.png')

    // Compatible with git-bridge UrlResourceCache token stripping
    expect(blobUrl.replace(/token=[^&]*/g, 'token=REMOVED')).to.equal(
      `http://127.0.0.1:23000/api/v0/docs/${projectId}/blobs/${blobHash}?token=REMOVED`
    )

    // Unauthenticated GET to signed blob URL succeeds and streams exact bytes
    const blobRes = await fetch(blobUrl)
    expect(blobRes.status).to.equal(200)
    expect(blobRes.headers.get('content-length')).to.equal(
      String(pngBytes.length)
    )
    const downloaded = Buffer.from(await blobRes.arrayBuffer())
    expect(downloaded.equals(pngBytes)).to.equal(true)

    // Tampered token is rejected with 401
    const tamperedRes = await fetch(`${blobUrl}tampered`)
    expect(tamperedRes.status).to.equal(401)

    // Token bound to one hash cannot download another hash
    const otherHash = 'fedcba9876543210fedcba9876543210fedcba98'
    const swappedHashUrl = blobUrl.replace(blobHash, otherHash)
    const swappedRes = await fetch(swappedHashUrl)
    expect(swappedRes.status).to.equal(401)
  })
})
