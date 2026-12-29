import fsPromises from 'node:fs/promises'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { fetchNothing, fetchStream } from '@overleaf/fetch-utils'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import FileWriter from '../../../../app/src/infrastructure/FileWriter.mjs'
import SafePath from '../../../../app/src/Features/Project/SafePath.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import EditorController from '../../../../app/src/Features/Editor/EditorController.mjs'
import UpdateMerger from '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs'
import HistoryManager from '../../../../app/src/Features/History/HistoryManager.mjs'
import Errors, {
  FileTooLargeError,
} from '../../../../app/src/Features/Errors/Errors.js'
import GitBridgeHistoryClient from './GitBridgeHistoryClient.mjs'

export const GIT_BRIDGE_SOURCE = 'git-bridge'
const PUSH_LOCK_NAMESPACE = 'git-bridge-push'
const DOT_GIT_SEGMENT_RE = /(^|\/)\.git(\/|$)/i
const DEFAULT_MAX_ENTITIES = 2000
const FILE_DOWNLOAD_TIMEOUT_MS = 60_000
const URL_SEGMENT_RE = /^[A-Za-z0-9._-]+$/
const RAW_TRAVERSAL_RE = /(^|[/\\])\.\.([/\\]|$)|%2e%2e|\\/i

function normalizeRelativePath(rawName) {
  if (typeof rawName !== 'string') {
    return ''
  }
  return rawName.replace(/^\/+/, '')
}

export function validateTrustedGitBridgeUrl(rawUrl, projectId, kind) {
  const configuredBase = Settings.apis?.gitBridge?.url
  if (!configuredBase || typeof configuredBase !== 'string') {
    return {
      ok: false,
      reason: 'Git Bridge internal URL is not configured',
    }
  }

  let trustedBase
  try {
    trustedBase = new URL(configuredBase)
  } catch {
    return {
      ok: false,
      reason: 'Git Bridge internal URL configuration is invalid',
    }
  }

  if (trustedBase.protocol !== 'http:' && trustedBase.protocol !== 'https:') {
    return {
      ok: false,
      reason: 'Git Bridge internal URL must use http or https',
    }
  }

  if (typeof rawUrl !== 'string' || !rawUrl || RAW_TRAVERSAL_RE.test(rawUrl)) {
    return {
      ok: false,
      reason: 'URL is malformed or contains disallowed path traversal',
    }
  }

  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'Invalid URL' }
  }

  if (parsed.protocol !== trustedBase.protocol || parsed.origin !== trustedBase.origin) {
    return {
      ok: false,
      reason: 'URL origin does not match configured git-bridge service',
    }
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URL must not contain credentials' }
  }

  if (parsed.hash) {
    return { ok: false, reason: 'URL must not contain fragment' }
  }

  const basePath = trustedBase.pathname.replace(/\/+$/, '')
  const projectPrefix = `${basePath}/api/${projectId}/`
  if (!parsed.pathname.startsWith(projectPrefix)) {
    return {
      ok: false,
      reason: 'URL path does not match expected git-bridge project API prefix',
    }
  }

  const remainder = parsed.pathname.slice(projectPrefix.length)
  if (kind === 'postback') {
    const match = remainder.match(/^([^/]+)\/postback$/)
    if (!match || !URL_SEGMENT_RE.test(match[1]) || parsed.search) {
      return {
        ok: false,
        reason: 'Postback URL path must match /api/<projectId>/<key>/postback',
      }
    }
    return { ok: true }
  }

  if (kind === 'file') {
    if (!URL_SEGMENT_RE.test(remainder)) {
      return {
        ok: false,
        reason: 'File URL path must match /api/<projectId>/<identifier>',
      }
    }
    const key = parsed.searchParams.get('key')
    if (!key || !URL_SEGMENT_RE.test(key)) {
      return {
        ok: false,
        reason: 'File URL must include a valid postback key query parameter',
      }
    }
    return { ok: true }
  }

  return { ok: false, reason: 'Unknown URL validation kind' }
}

function getAncestorFolderPaths(leadingSlashPath) {
  const parts = leadingSlashPath.replace(/^\/+/, '').split('/')
  const ancestors = []
  for (let i = 0; i < parts.length - 1; i++) {
    ancestors.push(`/${parts.slice(0, i + 1).join('/')}`)
  }
  return ancestors
}

function buildCleanPathSuggestion(relativePath) {
  const segments = relativePath.split('/').filter(Boolean)
  if (segments.length === 0) {
    return null
  }
  const cleaned = segments.map(seg => SafePath.clean(seg)).join('/')
  if (
    !cleaned ||
    cleaned === relativePath ||
    DOT_GIT_SEGMENT_RE.test(cleaned) ||
    !SafePath.isAllowedLength(cleaned) ||
    !SafePath.isCleanPath(cleaned)
  ) {
    return null
  }
  return cleaned
}

export function validatePushFiles(files) {
  const maxEntities = Settings.maxEntitiesPerProject || DEFAULT_MAX_ENTITIES
  if (files.length > maxEntities) {
    return {
      ok: false,
      code: 'invalidProject',
      errors: [
        `Project exceeds maximum allowed file count (${maxEntities})`,
      ],
    }
  }

  const invalidFiles = []
  const seenLowerPaths = new Set()
  const seenLowerDirs = new Map()
  const acceptedEntries = []

  for (const file of files) {
    const rawName = typeof file?.name === 'string' ? file.name : ''
    const relativePath = normalizeRelativePath(rawName)

    if (!relativePath || rawName.endsWith('/') || relativePath.includes('//')) {
      invalidFiles.push({ file: rawName, state: 'disallowed' })
      continue
    }

    const segments = relativePath.split('/')
    if (
      DOT_GIT_SEGMENT_RE.test(relativePath) ||
      segments.some(seg => seg === '.' || seg === '..')
    ) {
      invalidFiles.push({ file: rawName, state: 'disallowed' })
      continue
    }

    if (
      !SafePath.isAllowedLength(relativePath) ||
      segments.some(seg => SafePath.isBlockedFilename(seg)) ||
      !SafePath.isCleanPath(relativePath)
    ) {
      const cleanFile = buildCleanPathSuggestion(relativePath)
      if (cleanFile) {
        invalidFiles.push({
          file: rawName,
          state: 'unclean_name',
          cleanFile,
        })
      } else {
        invalidFiles.push({ file: rawName, state: 'disallowed' })
      }
      continue
    }

    const lowerKey = relativePath.toLowerCase()
    if (seenLowerPaths.has(lowerKey)) {
      invalidFiles.push({ file: rawName, state: 'error' })
      continue
    }

    let dirCaseConflict = false
    for (let i = 0; i < segments.length - 1; i++) {
      const exactDir = segments.slice(0, i + 1).join('/')
      const lowerDir = exactDir.toLowerCase()
      const existingExactDir = seenLowerDirs.get(lowerDir)
      if (existingExactDir && existingExactDir !== exactDir) {
        dirCaseConflict = true
        break
      }
    }
    if (dirCaseConflict) {
      invalidFiles.push({ file: rawName, state: 'error' })
      continue
    }

    seenLowerPaths.add(lowerKey)
    for (let i = 0; i < segments.length - 1; i++) {
      const exactDir = segments.slice(0, i + 1).join('/')
      seenLowerDirs.set(exactDir.toLowerCase(), exactDir)
    }
    acceptedEntries.push({ rawName, lowerKey })
  }

  for (const entry of acceptedEntries) {
    if (seenLowerDirs.has(entry.lowerKey)) {
      invalidFiles.push({ file: entry.rawName, state: 'error' })
    }
  }

  if (invalidFiles.length > 0) {
    return {
      ok: false,
      code: 'invalidFiles',
      errors: invalidFiles,
    }
  }

  return { ok: true }
}

export async function sendPostback(postbackUrl, payload) {
  try {
    await fetchNothing(postbackUrl, {
      method: 'POST',
      json: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
  } catch (err) {
    logger.warn(
      { err, postbackUrl, code: payload?.code },
      'failed to deliver git-bridge push postback'
    )
  }
}

async function cleanupTempFiles(tempFiles) {
  await Promise.all(
    tempFiles.map(async fsPath => {
      try {
        await fsPromises.unlink(fsPath)
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          logger.warn(
            { err, fsPath },
            'failed to unlink temporary git-bridge push file'
          )
        }
      }
    })
  )
}

async function downloadChangedFiles(projectId, files) {
  const downloaded = []
  const fileErrors = []
  const maxSizeBytes = Settings.maxUploadSize

  for (const file of files) {
    if (!file.url) {
      continue
    }
    const urlCheck = validateTrustedGitBridgeUrl(file.url, projectId, 'file')
    if (!urlCheck.ok) {
      logger.warn(
        { projectId, file: file.name, reason: urlCheck.reason },
        'rejected untrusted file download URL in git-bridge push'
      )
      fileErrors.push({ file: file.name, state: 'error' })
      continue
    }
    const relativePath = normalizeRelativePath(file.name)
    try {
      const stream = await fetchStream(file.url, {
        redirect: 'error',
        signal: AbortSignal.timeout(FILE_DOWNLOAD_TIMEOUT_MS),
      })
      const fsPath = await FileWriter.promises.writeStreamToDisk(
        `git-bridge-${projectId}`,
        stream,
        { maxSizeBytes }
      )
      downloaded.push({
        name: file.name,
        relativePath,
        leadingSlashPath: `/${relativePath}`,
        fsPath,
      })
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        fileErrors.push({ file: file.name, state: 'error' })
      } else {
        logger.warn(
          { err, projectId, file: file.name },
          'failed to download pushed file from git-bridge'
        )
        fileErrors.push({ file: file.name, state: 'error' })
      }
    }
  }

  return { downloaded, fileErrors }
}

async function deleteEntityStrict(userId, projectId, entityPath) {
  try {
    await EditorController.promises.deleteEntityWithPath(
      projectId,
      entityPath,
      GIT_BRIDGE_SOURCE,
      userId
    )
  } catch (err) {
    if (err instanceof Errors.NotFoundError) {
      return
    }
    throw err
  }
}

async function applyProjectChanges(userId, projectId, files, downloaded) {
  const {
    docs,
    files: existingFiles,
    folders: existingFolders,
  } = await ProjectEntityHandler.promises.getAllEntities(projectId)

  const targetPathSet = new Set(
    files.map(f => `/${normalizeRelativePath(f.name)}`)
  )
  const targetPathLowerSet = new Set(
    [...targetPathSet].map(p => p.toLowerCase())
  )
  const neededFolders = new Set()
  const neededFoldersLower = new Set()
  for (const targetPath of targetPathSet) {
    for (const ancestor of getAncestorFolderPaths(targetPath)) {
      neededFolders.add(ancestor)
      neededFoldersLower.add(ancestor.toLowerCase())
    }
  }

  const existingPaths = [
    ...(docs || []).map(d => d.path),
    ...(existingFiles || []).map(f => f.path),
  ]

  // 1. Delete removed docs and files first to avoid file/folder collisions and
  //    case-only folder rename data loss.
  const touchedAncestorFolders = new Set()
  for (const existingPath of existingPaths) {
    if (!targetPathSet.has(existingPath)) {
      await deleteEntityStrict(userId, projectId, existingPath)
      for (const ancestor of getAncestorFolderPaths(existingPath)) {
        touchedAncestorFolders.add(ancestor)
      }
    }
  }

  // 2. Prune folders that became empty due to deletions or conflict with
  //    target files/case-renamed folders, deepest-first.
  const foldersToDelete = (existingFolders || [])
    .map(f => f.path)
    .filter(folderPath => {
      if (!folderPath || folderPath === '/') {
        return false
      }
      if (neededFolders.has(folderPath)) {
        return false
      }
      const lowerFolder = folderPath.toLowerCase()
      return (
        touchedAncestorFolders.has(folderPath) ||
        targetPathLowerSet.has(lowerFolder) ||
        neededFoldersLower.has(lowerFolder)
      )
    })
    .sort((a, b) => b.split('/').length - a.split('/').length)

  for (const folderPath of foldersToDelete) {
    await deleteEntityStrict(userId, projectId, folderPath)
  }

  // 3. Upsert changed/added files into clean folder hierarchy.
  for (const item of downloaded) {
    await UpdateMerger.promises._mergeUpdate(
      userId,
      projectId,
      item.leadingSlashPath,
      item.fsPath,
      GIT_BRIDGE_SOURCE
    )
  }
}

export async function processPush({
  userId,
  projectId,
  latestVerId,
  files,
  postbackUrl,
}) {
  const postbackCheck = validateTrustedGitBridgeUrl(
    postbackUrl,
    projectId,
    'postback'
  )
  if (!postbackCheck.ok) {
    logger.warn(
      { projectId, userId, reason: postbackCheck.reason },
      'refusing to process git-bridge push with untrusted postbackUrl'
    )
    return
  }

  try {
    await LockManager.promises.runWithLock(
      PUSH_LOCK_NAMESPACE,
      projectId,
      async () => {
        // Re-check latest version under project lock (strict optimistic lock)
        const currentInfo =
          await GitBridgeHistoryClient.getLatestVersionInfo(projectId)
        if (currentInfo.latestVerId !== latestVerId) {
          await sendPostback(postbackUrl, {
            code: 'outOfDate',
            message: 'Out of Date',
          })
          return
        }

        // Validate all target file paths and project limits before mutating anything
        const validation = validatePushFiles(files)
        if (!validation.ok) {
          await sendPostback(postbackUrl, {
            code: validation.code,
            errors: validation.errors,
          })
          return
        }

        const { downloaded, fileErrors } = await downloadChangedFiles(
          projectId,
          files
        )
        const tempPaths = downloaded.map(d => d.fsPath)

        try {
          if (fileErrors.length > 0) {
            await sendPostback(postbackUrl, {
              code: 'invalidFiles',
              errors: fileErrors,
            })
            return
          }

          await applyProjectChanges(userId, projectId, files, downloaded)

          await HistoryManager.promises.flushProject(projectId)
          const updatedInfo =
            await GitBridgeHistoryClient.getLatestVersionInfo(projectId)

          await sendPostback(postbackUrl, {
            code: 'upToDate',
            latestVerId: updatedInfo.latestVerId,
          })
        } finally {
          await cleanupTempFiles(tempPaths)
        }
      }
    )
  } catch (err) {
    logger.err({ err, projectId, userId }, 'error processing git-bridge push')
    await sendPostback(postbackUrl, { code: 'error' })
  }
}

export default {
  GIT_BRIDGE_SOURCE,
  validateTrustedGitBridgeUrl,
  validatePushFiles,
  sendPostback,
  processPush,
}
