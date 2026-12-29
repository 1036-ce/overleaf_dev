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

  it('allows owner, readAndWrite, and readOnly members for read, restricts write to owner/RW, and skips rootFolder by default', async () => {
    for (const level of [
      PrivilegeLevels.OWNER,
      PrivilegeLevels.READ_AND_WRITE,
      PrivilegeLevels.READ_ONLY,
    ]) {
      AuthorizationManager.promises.getPrivilegeLevelForProjectWithProjectAccess.resolves(
        level
      )
      const result = await GitBridgeAuthorization.resolveProjectAccess(
        userId,
        projectId
      )
      assert.equal(result.exists, true)
      assert.equal(result.project, null)
      assert.equal(
        GitBridgeAuthorization.canReadWithPrivilege(result.privilegeLevel),
        true
      )
      assert.equal(
        GitBridgeAuthorization.canWriteWithPrivilege(result.privilegeLevel),
        level !== PrivilegeLevels.READ_ONLY
      )
    }

    assert.equal(ProjectGetter.promises.getProject.called, false)
    assert.equal(ProjectGetter.promises.getProjectWithoutLock.called, false)
    assert.equal(
      AuthorizationManager.promises.getPrivilegeLevelForProjectWithProjectAccess
        .lastCall.args[4].ignorePublicAccess,
      true
    )

    // When includeRootFolder is requested, uses getProjectWithoutLock with { rootFolder: 1 }
    const withRoot = await GitBridgeAuthorization.resolveProjectAccess(
      userId,
      projectId,
      { includeRootFolder: true }
    )
    assert.equal(withRoot.exists, true)
    assert.equal(withRoot.project, fakeProject)
    assert.equal(ProjectGetter.promises.getProject.called, false)
    assert.equal(
      ProjectGetter.promises.getProjectWithoutLock.calledOnceWith(projectId, {
        rootFolder: 1,
      }),
      true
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
