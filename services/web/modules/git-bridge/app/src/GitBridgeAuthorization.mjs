import AuthorizationManager from '../../../../app/src/Features/Authorization/AuthorizationManager.mjs'
import PrivilegeLevels from '../../../../app/src/Features/Authorization/PrivilegeLevels.mjs'
import CollaboratorsGetter from '../../../../app/src/Features/Collaborators/CollaboratorsGetter.mjs'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import Errors from '../../../../app/src/Features/Errors/Errors.js'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'

const READ_PRIVILEGE_LEVELS = new Set([
  PrivilegeLevels.OWNER,
  PrivilegeLevels.READ_AND_WRITE,
  PrivilegeLevels.READ_ONLY,
])

const WRITE_PRIVILEGE_LEVELS = new Set([
  PrivilegeLevels.OWNER,
  PrivilegeLevels.READ_AND_WRITE,
])

const DOT_GIT_SEGMENT_RE = /(^|\/)\.git(\/|$)/i

export function projectHasDotGit(project) {
  if (!project) {
    return false
  }
  const { docs, files, folders } =
    ProjectEntityHandler.getAllEntitiesFromProject(project)
  for (const folderEntry of folders || []) {
    if (folderEntry?.path && DOT_GIT_SEGMENT_RE.test(folderEntry.path)) {
      return true
    }
  }
  for (const docEntry of docs || []) {
    if (docEntry?.path && DOT_GIT_SEGMENT_RE.test(docEntry.path)) {
      return true
    }
  }
  for (const fileEntry of files || []) {
    if (fileEntry?.path && DOT_GIT_SEGMENT_RE.test(fileEntry.path)) {
      return true
    }
  }
  return false
}

/**
 * Resolve direct member privilege level for Git Bridge access without acquiring
 * the global project mutation lock. Anonymous and link-sharing (token-only /
 * publicAccess) access are rejected.
 *
 * @param {string | ObjectId | null} userId
 * @param {string} projectId
 * @param {{ includeRootFolder?: boolean }} [opts]
 * @returns {Promise<{ exists: boolean, project: object | null, privilegeLevel: string | false }>}
 */
export async function resolveProjectAccess(
  userId,
  projectId,
  { includeRootFolder = false } = {}
) {
  if (!ObjectId.isValid(projectId)) {
    return { exists: false, project: null, privilegeLevel: false }
  }

  let projectAccess
  try {
    projectAccess =
      await CollaboratorsGetter.promises.getProjectAccess(projectId)
  } catch (err) {
    if (err instanceof Errors.NotFoundError) {
      return { exists: false, project: null, privilegeLevel: false }
    }
    throw err
  }

  if (!projectAccess) {
    return { exists: false, project: null, privilegeLevel: false }
  }

  if (!userId) {
    return { exists: true, project: null, privilegeLevel: false }
  }

  if (
    projectAccess.isUserTokenMember(userId) &&
    !projectAccess.isUserInvitedMember(userId)
  ) {
    return { exists: true, project: null, privilegeLevel: false }
  }

  const privilegeLevel =
    await AuthorizationManager.promises.getPrivilegeLevelForProjectWithProjectAccess(
      userId,
      projectId,
      null,
      projectAccess,
      { ignorePublicAccess: true }
    )

  let project = null
  if (includeRootFolder && canReadWithPrivilege(privilegeLevel)) {
    project = await ProjectGetter.promises.getProjectWithoutLock(projectId, {
      rootFolder: 1,
    })
    if (!project) {
      return { exists: false, project: null, privilegeLevel: false }
    }
  }

  return { exists: true, project, privilegeLevel }
}

export function canReadWithPrivilege(privilegeLevel) {
  return READ_PRIVILEGE_LEVELS.has(privilegeLevel)
}

export function canWriteWithPrivilege(privilegeLevel) {
  return WRITE_PRIVILEGE_LEVELS.has(privilegeLevel)
}

export default {
  projectHasDotGit,
  resolveProjectAccess,
  canReadWithPrivilege,
  canWriteWithPrivilege,
}
