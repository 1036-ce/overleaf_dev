import { expect } from 'chai'
import Settings from '@overleaf/settings'
import UserHelper from '../../../../../test/acceptance/src/helpers/UserHelper.mjs'
import { db, ObjectId } from '../../../../../app/src/infrastructure/mongodb.mjs'
import ProjectDeleter from '../../../../../app/src/Features/Project/ProjectDeleter.mjs'
import MockGitBridgeApiClass from '../../../../../test/acceptance/src/mocks/MockGitBridgeApi.mjs'

async function insertDeletableProject(ownerId, historyId = 4001) {
  const projectId = new ObjectId()
  await db.projects.insertOne({
    _id: projectId,
    name: 'Project To Delete',
    owner_ref: ownerId,
    collaberator_refs: [],
    readOnly_refs: [],
    tokenAccessReadOnly_refs: [],
    tokenAccessReadAndWrite_refs: [],
    publicAccesLevel: 'private',
    overleaf: {
      history: { id: historyId },
    },
    rootFolder: [
      {
        _id: new ObjectId(),
        name: 'rootFolder',
        docs: [{ _id: new ObjectId(), name: 'main.tex' }],
        fileRefs: [],
        folders: [],
      },
    ],
  })
  return projectId.toString()
}

describe('Git Bridge Project Deletion Cleanup', function () {
  let MockGitBridgeApi
  let savedEnableGitBridge
  let savedGitBridgeUrl

  before(function () {
    MockGitBridgeApi = MockGitBridgeApiClass.instance()
  })

  beforeEach(function () {
    MockGitBridgeApi.reset()
    savedEnableGitBridge = Settings.enableGitBridge
    savedGitBridgeUrl = Settings.apis.gitBridge.url
    Settings.enableGitBridge = true
    Settings.apis.gitBridge.url = 'http://127.0.0.1:28000'
  })

  afterEach(function () {
    Settings.enableGitBridge = savedEnableGitBridge
    Settings.apis.gitBridge.url = savedGitBridgeUrl
  })

  it('does not delete from git-bridge on soft delete, and deletes on permanent project expiration', async function () {
    const owner = await UserHelper.createUser({
      password: 'test-password-123456',
    })
    const projectId = await insertDeletableProject(owner.user._id)
    MockGitBridgeApi.projects[projectId] = { cached: true }

    // Soft delete moves project to deletedProjects without calling git-bridge
    await ProjectDeleter.promises.deleteProject(projectId, {
      deleterUser: owner.user,
      ipAddress: '127.0.0.1',
    })
    expect(MockGitBridgeApi.projects[projectId]).to.exist

    // Permanent expiration fires projectExpired hook and removes repo in git-bridge
    await ProjectDeleter.promises.expireDeletedProject(projectId)
    expect(MockGitBridgeApi.projects[projectId]).to.be.undefined
  })

  it('skips git-bridge cleanup when ENABLE_GIT_BRIDGE is disabled', async function () {
    Settings.enableGitBridge = false
    const owner = await UserHelper.createUser({
      password: 'test-password-123456',
    })
    const projectId = await insertDeletableProject(owner.user._id, 4002)
    MockGitBridgeApi.projects[projectId] = { cached: true }

    await ProjectDeleter.promises.deleteProject(projectId, {
      deleterUser: owner.user,
      ipAddress: '127.0.0.1',
    })
    await ProjectDeleter.promises.expireDeletedProject(projectId)
    expect(MockGitBridgeApi.projects[projectId]).to.exist
  })

  it('completes project expiration cleanly even when git-bridge is unreachable', async function () {
    Settings.apis.gitBridge.url = 'http://127.0.0.1:28999'
    const owner = await UserHelper.createUser({
      password: 'test-password-123456',
    })
    const projectId = await insertDeletableProject(owner.user._id, 4003)

    await ProjectDeleter.promises.deleteProject(projectId, {
      deleterUser: owner.user,
      ipAddress: '127.0.0.1',
    })
    await ProjectDeleter.promises.expireDeletedProject(projectId)

    const deletedRecord = await db.deletedProjects.findOne({
      'deleterData.deletedProjectId': new ObjectId(projectId),
    })
    expect(deletedRecord).to.exist
    expect(deletedRecord.project).to.equal(null)
  })
})
