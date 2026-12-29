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
  PrivilegeLevels.REVIEW,
])

const WRITE_PRIVILEGE_LEVELS = new Set([
  PrivilegeLevels.OWNER,
  PrivilegeLevels.READ_AND_WRITE,
])

const DOT_GIT_SEGMENT_RE = /(^|\/)\.git(\/|$)/i
const DOT_GIT_CACHE_TTL_MS = 10_000
const MAX_DOT_GIT_CACHE_ENTRIES = 2000

const dotGitCache = new Map()
const inFlightDotGitChecks = new Map()

function isTestEnv() {
  return process.env.NODE_ENV === 'test' || process.env.VITEST === 'true'
}

export function resetDotGitCache() {
  dotGitCache.clear()
  inFlightDotGitChecks.clear()
}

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
 * Singleflight + short-TTL cached `.git` check so 100+ parallel snapshot
 * requests during a `git clone` perform only 1 lock-free `rootFolder` read and
 * never pin `rootFolder` objects in queued request closures.
 *
 * @param {string} projectId
 * @returns {Promise<{ exists: boolean, hasDotGit: boolean }>}
 */
export async function checkProjectHasDotGit(projectId) {
  const key = String(projectId)
  const useCache = !isTestEnv()
  const now = Date.now()

  if (useCache) {
    const cached = dotGitCache.get(key)
    if (cached && cached.expiresAt > now) {
      return { exists: cached.exists, hasDotGit: cached.hasDotGit }
    }
  }

  let promise = inFlightDotGitChecks.get(key)
  if (!promise) {
    promise = (async () => {
      const project = await ProjectGetter.promises.getProjectWithoutLock(
        projectId,
        { rootFolder: 1 }
      )
      if (!project) {
        return { exists: false, hasDotGit: false }
      }
      return { exists: true, hasDotGit: projectHasDotGit(project) }
    })()
    inFlightDotGitChecks.set(key, promise)
  }

  try {
    const result = await promise
    if (useCache) {
      if (dotGitCache.size >= MAX_DOT_GIT_CACHE_ENTRIES) {
        dotGitCache.clear()
      }
      dotGitCache.set(key, {
        ...result,
        expiresAt: Date.now() + DOT_GIT_CACHE_TTL_MS,
      })
    }
    return result
  } finally {
    if (inFlightDotGitChecks.get(key) === promise) {
      inFlightDotGitChecks.delete(key)
    }
  }
}

/**
 * Resolve direct member privilege level for Git Bridge access without acquiring
 * the global project mutation lock. Anonymous, link-sharing (token-only /
 * publicAccess), and non-member site-admin access are rejected.
 *
 * @param {string | ObjectId | null} userId
 * @param {string} projectId
 * @param {{ checkDotGit?: boolean }} [opts]
 * @returns {Promise<{ exists: boolean, hasDotGit: boolean, privilegeLevel: string | false }>}
 */
export async function resolveProjectAccess(
  userId,
  projectId,
  { checkDotGit = false } = {}
) {
  if (!ObjectId.isValid(projectId)) {
    return { exists: false, hasDotGit: false, privilegeLevel: false }
  }

  let projectAccess
  try {
    projectAccess =
      await CollaboratorsGetter.promises.getProjectAccess(projectId)
  } catch (err) {
    if (err instanceof Errors.NotFoundError) {
      return { exists: false, hasDotGit: false, privilegeLevel: false }
    }
    throw err
  }

  if (!projectAccess) {
    return { exists: false, hasDotGit: false, privilegeLevel: false }
  }

  if (!userId) {
    return { exists: true, hasDotGit: false, privilegeLevel: false }
  }

  if (
    projectAccess.isUserTokenMember(userId) &&
    !projectAccess.isUserInvitedMember(userId)
  ) {
    return { exists: true, hasDotGit: false, privilegeLevel: false }
  }

  const privilegeLevel =
    await AuthorizationManager.promises.getPrivilegeLevelForProjectWithProjectAccess(
      userId,
      projectId,
      null,
      projectAccess,
      { ignorePublicAccess: true, ignoreSiteAdmin: true }
    )

  let hasDotGit = false
  if (checkDotGit && canReadWithPrivilege(privilegeLevel)) {
    const dotGitResult = await checkProjectHasDotGit(projectId)
    if (!dotGitResult.exists) {
      return { exists: false, hasDotGit: false, privilegeLevel: false }
    }
    hasDotGit = dotGitResult.hasDotGit
  }

  return { exists: true, hasDotGit, privilegeLevel }
}

export function canReadWithPrivilege(privilegeLevel) {
  return READ_PRIVILEGE_LEVELS.has(privilegeLevel)
}

export function canWriteWithPrivilege(privilegeLevel) {
  return WRITE_PRIVILEGE_LEVELS.has(privilegeLevel)
}

export default {
  projectHasDotGit,
  checkProjectHasDotGit,
  resolveProjectAccess,
  canReadWithPrivilege,
  canWriteWithPrivilege,
  resetDotGitCache,
}
