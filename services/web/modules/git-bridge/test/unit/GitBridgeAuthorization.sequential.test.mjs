import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'vitest'
import sinon from 'sinon'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import AuthorizationManager from '../../../../app/src/Features/Authorization/AuthorizationManager.mjs'
import PrivilegeLevels from '../../../../app/src/Features/Authorization/PrivilegeLevels.mjs'
import CollaboratorsGetter from '../../../../app/src/Features/Collaborators/CollaboratorsGetter.mjs'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import GitBridgeAuthorization from '../../app/src/GitBridgeAuthorization.mjs'

describe('GitBridgeAuthorization', () => {
  const userId = new ObjectId().toString()
  const projectId = new ObjectId().toString()
  let fakeProject

  beforeEach(() => {
    fakeProject = {
      _id: new ObjectId(projectId),
      rootFolder: [{ _id: new ObjectId(), name: 'rootFolder', docs: [], fileRefs: [], folders: [] }],
    }
    sinon.stub(ProjectGetter.promises, 'getProject').resolves(fakeProject)
    sinon.stub(CollaboratorsGetter.promises, 'getProjectAccess').resolves({
      isUserTokenMember: sinon.stub().returns(false),
    })
    sinon
      .stub(CollaboratorsGetter.promises, 'isUserInvitedMemberOfProject')
      .resolves(false)
    sinon
      .stub(AuthorizationManager.promises, 'getPrivilegeLevelForProject')
      .resolves(PrivilegeLevels.OWNER)
  })

  afterEach(() => {
    sinon.restore()
  })

  it('returns exists=false for missing or invalid project IDs', async () => {
    const invalid = await GitBridgeAuthorization.resolveProjectAccess(
      userId,
      'not-an-object-id'
    )
    assert.equal(invalid.exists, false)

    ProjectGetter.promises.getProject.resolves(null)
    const missing = await GitBridgeAuthorization.resolveProjectAccess(
      userId,
      projectId
    )
    assert.equal(missing.exists, false)
  })

  it('allows owner, readAndWrite, and readOnly members for read, and restricts write to owner/RW', async () => {
    for (const level of [
      PrivilegeLevels.OWNER,
      PrivilegeLevels.READ_AND_WRITE,
      PrivilegeLevels.READ_ONLY,
    ]) {
      AuthorizationManager.promises.getPrivilegeLevelForProject.resolves(level)
      const result = await GitBridgeAuthorization.resolveProjectAccess(
        userId,
        projectId
      )
      assert.equal(result.exists, true)
      assert.equal(
        GitBridgeAuthorization.canReadWithPrivilege(result.privilegeLevel),
        true
      )
      assert.equal(
        GitBridgeAuthorization.canWriteWithPrivilege(result.privilegeLevel),
        level !== PrivilegeLevels.READ_ONLY
      )
    }

    assert.equal(
      AuthorizationManager.promises.getPrivilegeLevelForProject.lastCall.args[3]
        .ignorePublicAccess,
      true
    )
  })

  it('rejects token-only (link-sharing) members and anonymous callers', async () => {
    CollaboratorsGetter.promises.getProjectAccess.resolves({
      isUserTokenMember: sinon.stub().returns(true),
    })
    CollaboratorsGetter.promises.isUserInvitedMemberOfProject.resolves(false)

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

  it('detects .git folder or file paths anywhere in the project tree', () => {
    sinon.stub(ProjectEntityHandler, 'getAllEntitiesFromProject').returns({
      folders: [{ path: '/' }, { path: '/.git' }],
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
