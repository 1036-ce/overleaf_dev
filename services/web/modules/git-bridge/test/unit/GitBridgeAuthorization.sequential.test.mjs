import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'vitest'
import sinon from 'sinon'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import AuthorizationManager from '../../../../app/src/Features/Authorization/AuthorizationManager.mjs'
import PrivilegeLevels from '../../../../app/src/Features/Authorization/PrivilegeLevels.mjs'
import CollaboratorsGetter from '../../../../app/src/Features/Collaborators/CollaboratorsGetter.mjs'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import Errors from '../../../../app/src/Features/Errors/Errors.js'
import GitBridgeAuthorization from '../../app/src/GitBridgeAuthorization.mjs'

describe('GitBridgeAuthorization', () => {
  const userId = new ObjectId().toString()
  const projectId = new ObjectId().toString()
  let fakeProject
  let fakeProjectAccess

  beforeEach(() => {
    GitBridgeAuthorization.resetDotGitCache()
    fakeProject = {
      _id: new ObjectId(projectId),
      rootFolder: [
        {
          _id: new ObjectId(),
          name: 'rootFolder',
          docs: [],
          fileRefs: [],
          folders: [],
        },
      ],
    }
    fakeProjectAccess = {
      isUserTokenMember: sinon.stub().returns(false),
      isUserInvitedMember: sinon.stub().returns(true),
    }

    sinon.stub(ProjectGetter.promises, 'getProject').resolves(fakeProject)
    sinon
      .stub(ProjectGetter.promises, 'getProjectWithoutLock')
      .resolves(fakeProject)
    sinon
      .stub(CollaboratorsGetter.promises, 'getProjectAccess')
      .resolves(fakeProjectAccess)
    sinon
      .stub(
        AuthorizationManager.promises,
        'getPrivilegeLevelForProjectWithProjectAccess'
      )
      .resolves(PrivilegeLevels.OWNER)
  })

  afterEach(() => {
    GitBridgeAuthorization.resetDotGitCache()
    sinon.restore()
  })

  it('returns exists=false for missing or invalid project IDs without acquiring global lock', async () => {
    const invalid = await GitBridgeAuthorization.resolveProjectAccess(
      userId,
      'not-an-object-id'
    )
    assert.equal(invalid.exists, false)

    CollaboratorsGetter.promises.getProjectAccess.rejects(
      new Errors.NotFoundError('project not found')
    )
    const missing = await GitBridgeAuthorization.resolveProjectAccess(
      userId,
      projectId
    )
    assert.equal(missing.exists, false)
    assert.equal(ProjectGetter.promises.getProject.called, false)
  })

  it('allows owner, RW, RO, and REVIEW for read, restricts write to owner/RW, ignores siteAdmin, and singleflights checkDotGit', async () => {
    for (const level of [
      PrivilegeLevels.OWNER,
      PrivilegeLevels.READ_AND_WRITE,
      PrivilegeLevels.READ_ONLY,
      PrivilegeLevels.REVIEW,
    ]) {
      AuthorizationManager.promises.getPrivilegeLevelForProjectWithProjectAccess.resolves(
        level
      )
      const result = await GitBridgeAuthorization.resolveProjectAccess(
        userId,
        projectId
      )
      assert.equal(result.exists, true)
      assert.equal(result.hasDotGit, false)
      assert.equal(
        GitBridgeAuthorization.canReadWithPrivilege(result.privilegeLevel),
        true
      )
      assert.equal(
        GitBridgeAuthorization.canWriteWithPrivilege(result.privilegeLevel),
        level === PrivilegeLevels.OWNER ||
          level === PrivilegeLevels.READ_AND_WRITE
      )
    }

    assert.equal(ProjectGetter.promises.getProject.called, false)
    assert.equal(ProjectGetter.promises.getProjectWithoutLock.called, false)
    const authOpts =
      AuthorizationManager.promises.getPrivilegeLevelForProjectWithProjectAccess
        .lastCall.args[4]
    assert.equal(authOpts.ignorePublicAccess, true)
    assert.equal(authOpts.ignoreSiteAdmin, true)

    // Parallel checkProjectHasDotGit calls coalesce into a single lock-free DB read
    const results = await Promise.all([
      GitBridgeAuthorization.checkProjectHasDotGit(projectId),
      GitBridgeAuthorization.checkProjectHasDotGit(projectId),
      GitBridgeAuthorization.checkProjectHasDotGit(projectId),
    ])
    assert.equal(results.every(r => r.exists && !r.hasDotGit), true)
    assert.equal(ProjectGetter.promises.getProject.called, false)
    assert.equal(ProjectGetter.promises.getProjectWithoutLock.calledOnce, true)
    assert.deepEqual(
      ProjectGetter.promises.getProjectWithoutLock.firstCall.args,
      [projectId, { rootFolder: 1 }]
    )
  })

  it('rejects token-only (link-sharing) members and anonymous callers', async () => {
    fakeProjectAccess.isUserTokenMember.returns(true)
    fakeProjectAccess.isUserInvitedMember.returns(false)

    const tokenOnly = await GitBridgeAuthorization.resolveProjectAccess(
      userId,
      projectId
    )
    assert.equal(tokenOnly.exists, true)
    assert.equal(tokenOnly.privilegeLevel, false)
    assert.equal(
      GitBridgeAuthorization.canReadWithPrivilege(tokenOnly.privilegeLevel),
      false
    )

    const anon = await GitBridgeAuthorization.resolveProjectAccess(
      null,
      projectId
    )
    assert.equal(anon.privilegeLevel, false)
  })

  it('detects .git folder or file paths anywhere in the project tree (case-insensitive)', () => {
    sinon.stub(ProjectEntityHandler, 'getAllEntitiesFromProject').returns({
      folders: [{ path: '/' }, { path: '/.git' }],
      docs: [],
      files: [],
    })
    assert.equal(GitBridgeAuthorization.projectHasDotGit(fakeProject), true)

    ProjectEntityHandler.getAllEntitiesFromProject.returns({
      folders: [{ path: '/' }, { path: '/.GIT' }],
      docs: [],
      files: [],
    })
    assert.equal(GitBridgeAuthorization.projectHasDotGit(fakeProject), true)

    ProjectEntityHandler.getAllEntitiesFromProject.returns({
      folders: [{ path: '/' }, { path: '/sections' }],
      docs: [{ path: '/main.tex' }],
      files: [{ path: '/figures/plot.png' }],
    })
    assert.equal(GitBridgeAuthorization.projectHasDotGit(fakeProject), false)
  })
})
