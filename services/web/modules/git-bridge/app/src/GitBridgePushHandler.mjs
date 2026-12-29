import fsPromises from 'node:fs/promises'
import path from 'node:path'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { fetchNothing, fetchStream } from '@overleaf/fetch-utils'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import FileWriter from '../../../../app/src/infrastructure/FileWriter.mjs'
import SafePath from '../../../../app/src/Features/Project/SafePath.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import EditorController from '../../../../app/src/Features/Editor/EditorController.mjs'
import FileTypeManager from '../../../../app/src/Features/Uploads/FileTypeManager.mjs'
import HistoryManager from '../../../../app/src/Features/History/HistoryManager.mjs'
import Errors, {
  FileTooLargeError,
} from '../../../../app/src/Features/Errors/Errors.js'
import GitBridgeHistoryClient from './GitBridgeHistoryClient.mjs'

export const GIT_BRIDGE_SOURCE = 'git-bridge'
const PUSH_LOCK_NAMESPACE = 'git-bridge-push'
const PUSH_LOCK_TTL_SECONDS = 300
const DOT_GIT_SEGMENT_RE = /(^|\/)\.git(\/|$)/i
const DEFAULT_MAX_ENTITIES = 2000
const FILE_DOWNLOAD_TIMEOUT_MS = 60_000
const FILE_DOWNLOAD_CONCURRENCY = 4
const DEFAULT_MAX_CONCURRENT_PUSHES = 4
const DEFAULT_MAX_QUEUED_PUSHES = 32
const URL_SEGMENT_RE = /^[A-Za-z0-9._-]+$/
const RAW_TRAVERSAL_RE = /(^|[/\\])\.\.([/\\]|$)|%2e%2e|\\/i

let pushLockManagerInstance = null
let activePushCount = 0
const pushWaiters = []
const activePushPromises = new Set()

function getPushLockManager() {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    return typeof LockManager.withTimeout === 'function'
      ? LockManager.withTimeout(PUSH_LOCK_TTL_SECONDS)
      : LockManager
  }
  if (!pushLockManagerInstance) {
    pushLockManagerInstance =
      typeof LockManager.withTimeout === 'function'
        ? LockManager.withTimeout(PUSH_LOCK_TTL_SECONDS)
        : LockManager
  }
  return pushLockManagerInstance
}

function getMaxConcurrentPushes() {
  return (
    Settings.gitBridge?.maxConcurrentPushes || DEFAULT_MAX_CONCURRENT_PUSHES
  )
}

function getMaxQueuedPushes() {
  return Settings.gitBridge?.maxQueuedPushes || DEFAULT_MAX_QUEUED_PUSHES
}

export function canAcceptPush() {
  if (Settings.shuttingDown) {
    return false
  }
  return (
    activePushCount + pushWaiters.length <
    getMaxConcurrentPushes() + getMaxQueuedPushes()
  )
}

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

  if (
    parsed.protocol !== trustedBase.protocol ||
    parsed.origin !== trustedBase.origin
  ) {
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

function getParentFolderPath(leadingSlashPath) {
  const idx = leadingSlashPath.lastIndexOf('/')
  if (idx <= 0) {
    return '/'
  }
  return leadingSlashPath.slice(0, idx)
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
    !SafePath.isAllowedLength(`/${cleaned}`) ||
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
      !SafePath.isAllowedLength(`/${relativePath}`) ||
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

  // MongoDB's _countElements counts folders + docs + files against maxEntitiesPerProject
  if (acceptedEntries.length + seenLowerDirs.size > maxEntities) {
    return {
      ok: false,
      code: 'invalidProject',
      errors: [
        `Project exceeds maximum allowed file and folder count (${maxEntities})`,
      ],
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

async function unlinkTempFile(fsPath) {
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
}

async function cleanupTempFiles(tempFileSet) {
  const paths = [...tempFileSet]
  tempFileSet.clear()
  await Promise.all(paths.map(unlinkTempFile))
}

async function downloadChangedFiles(projectId, files) {
  const filesToDownload = files.filter(f => Boolean(f.url))
  const results = new Array(filesToDownload.length)
  const maxSizeBytes = Settings.maxUploadSize
  let cursor = 0
  let hadError = false

  async function worker() {
    while (cursor < filesToDownload.length && !hadError) {
      const index = cursor++
      const file = filesToDownload[index]
      const urlCheck = validateTrustedGitBridgeUrl(file.url, projectId, 'file')
      if (!urlCheck.ok) {
        logger.warn(
          { projectId, file: file.name, reason: urlCheck.reason },
          'rejected untrusted file download URL in git-bridge push'
        )
        results[index] = { error: { file: file.name, state: 'error' } }
        hadError = true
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
        results[index] = {
          downloaded: {
            name: file.name,
            relativePath,
            leadingSlashPath: `/${relativePath}`,
            fsPath,
          },
        }
      } catch (err) {
        if (!(err instanceof FileTooLargeError)) {
          logger.warn(
            { err, projectId, file: file.name },
            'failed to download pushed file from git-bridge'
          )
        }
        results[index] = { error: { file: file.name, state: 'error' } }
        hadError = true
      }
    }
  }

  const workerCount = Math.min(FILE_DOWNLOAD_CONCURRENCY, filesToDownload.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  const downloaded = []
  const fileErrors = []
  for (const res of results) {
    if (res?.downloaded) {
      downloaded.push(res.downloaded)
    } else if (res?.error) {
      fileErrors.push(res.error)
    }
  }
  return { downloaded, fileErrors }
}

async function deleteEntityStrict(userId, projectId, entityInfo) {
  try {
    if (entityInfo.entityId && entityInfo.entityType) {
      await EditorController.promises.deleteEntity(
        projectId,
        entityInfo.entityId,
        entityInfo.entityType,
        GIT_BRIDGE_SOURCE,
        userId
      )
    } else {
      await EditorController.promises.deleteEntityWithPath(
        projectId,
        entityInfo.path,
        GIT_BRIDGE_SOURCE,
        userId
      )
    }
  } catch (err) {
    if (err instanceof Errors.NotFoundError) {
      return
    }
    throw err
  }
}

async function ensureFolderId(projectId, userId, folderPath, folderIdByPath) {
  if (folderIdByPath.has(folderPath)) {
    return folderIdByPath.get(folderPath)
  }
  const { lastFolder } = await EditorController.promises.mkdirp(
    projectId,
    folderPath,
    userId
  )
  const folderId = lastFolder?._id
  if (folderId) {
    folderIdByPath.set(folderPath, folderId)
  }
  return folderId
}

async function upsertDownloadedEntity(
  userId,
  projectId,
  leadingSlashPath,
  fsPath,
  existingFileType,
  folderIdByPath
) {
  const { binary, encoding } = await FileTypeManager.promises.getType(
    leadingSlashPath,
    fsPath,
    existingFileType
  )
  const isBinary = binary || encoding !== 'utf-8'
  const targetType =
    existingFileType === 'file' ? 'file' : isBinary ? 'file' : 'doc'

  const parentDir = getParentFolderPath(leadingSlashPath)
  const basename = path.posix.basename(leadingSlashPath)
  const folderId =
    folderIdByPath.size > 0
      ? await ensureFolderId(projectId, userId, parentDir, folderIdByPath)
      : null

  if (targetType === 'file') {
    if (folderId) {
      await EditorController.promises.upsertFile(
        projectId,
        folderId,
        basename,
        fsPath,
        null,
        GIT_BRIDGE_SOURCE,
        userId
      )
    } else {
      await EditorController.promises.upsertFileWithPath(
        projectId,
        leadingSlashPath,
        fsPath,
        null,
        GIT_BRIDGE_SOURCE,
        userId
      )
    }
    return 'file'
  }

  const content = await fsPromises.readFile(fsPath, 'utf8')
  const docLines = (content ?? '').split(/\r\n|\n|\r/)
  if (folderId) {
    await EditorController.promises.upsertDoc(
      projectId,
      folderId,
      basename,
      docLines,
      GIT_BRIDGE_SOURCE,
      userId
    )
  } else {
    await EditorController.promises.upsertDocWithPath(
      projectId,
      leadingSlashPath,
      docLines,
      GIT_BRIDGE_SOURCE,
      userId
    )
  }
  return 'doc'
}

async function applyProjectChanges(
  userId,
  projectId,
  files,
  downloaded,
  remainingTempPaths
) {
  const {
    docs,
    files: existingFiles,
    folders: existingFolders,
  } = await ProjectEntityHandler.promises.getAllEntities(projectId)

  const existingEntityByPath = new Map()
  for (const docEntry of docs || []) {
    existingEntityByPath.set(docEntry.path, {
      path: docEntry.path,
      entityType: 'doc',
      entityId: docEntry.doc?._id ?? null,
    })
  }
  for (const fileEntry of existingFiles || []) {
    existingEntityByPath.set(fileEntry.path, {
      path: fileEntry.path,
      entityType: 'file',
      entityId: fileEntry.file?._id ?? null,
    })
  }

  const folderIdByPath = new Map()
  const existingFolderEntries = []
  for (const folderEntry of existingFolders || []) {
    if (folderEntry?.path) {
      existingFolderEntries.push({
        path: folderEntry.path,
        entityType: 'folder',
        entityId: folderEntry.folder?._id ?? null,
      })
      if (folderEntry.folder?._id) {
        folderIdByPath.set(folderEntry.path, folderEntry.folder._id)
      }
    }
  }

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

  // 1. Delete removed docs and files first (using pre-fetched IDs when available)
  const touchedAncestorFolders = new Set()
  for (const [existingPath, entityInfo] of existingEntityByPath.entries()) {
    if (!targetPathSet.has(existingPath)) {
      await deleteEntityStrict(userId, projectId, entityInfo)
      existingEntityByPath.delete(existingPath)
      for (const ancestor of getAncestorFolderPaths(existingPath)) {
        touchedAncestorFolders.add(ancestor)
      }
    }
  }

  // 2. Prune folders that became empty due to deletions or conflict with
  //    target files/case-renamed folders, deepest-first.
  const foldersToDelete = existingFolderEntries
    .filter(({ path: folderPath }) => {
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
    .sort((a, b) => b.path.split('/').length - a.path.split('/').length)

  for (const folderInfo of foldersToDelete) {
    await deleteEntityStrict(userId, projectId, folderInfo)
    folderIdByPath.delete(folderInfo.path)
  }

  // 3. Upsert changed/added files directly via cached folderId + entity types
  //    and unlink each temp file immediately after merge.
  for (const item of downloaded) {
    const existingType =
      existingEntityByPath.get(item.leadingSlashPath)?.entityType ?? null
    const finalType = await upsertDownloadedEntity(
      userId,
      projectId,
      item.leadingSlashPath,
      item.fsPath,
      existingType,
      folderIdByPath
    )
    existingEntityByPath.set(item.leadingSlashPath, {
      path: item.leadingSlashPath,
      entityType: finalType,
      entityId: null,
    })
    remainingTempPaths.delete(item.fsPath)
    await unlinkTempFile(item.fsPath)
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

  const remainingTempPaths = new Set()
  let postbackPayload
  let committedPayload = null

  try {
    // 1. Validate target file paths and limits outside the lock (pure CPU)
    const validation = validatePushFiles(files)
    if (!validation.ok) {
      postbackPayload = {
        code: validation.code,
        errors: validation.errors,
      }
    } else {
      // 2. Fast pre-check version before spending bandwidth downloading files
      const preCheckInfo =
        await GitBridgeHistoryClient.getLatestVersionInfo(projectId)
      if (preCheckInfo.latestVerId !== latestVerId) {
        postbackPayload = {
          code: 'outOfDate',
          message: 'Out of Date',
        }
      } else {
        // 3. Download changed files outside the lock with bounded concurrency
        const { downloaded, fileErrors } = await downloadChangedFiles(
          projectId,
          files
        )
        for (const item of downloaded) {
          remainingTempPaths.add(item.fsPath)
        }

        if (fileErrors.length > 0) {
          postbackPayload = {
            code: 'invalidFiles',
            errors: fileErrors,
          }
        } else {
          // 4. Acquire extended-TTL project lock only for version re-check,
          //    mutations, and history flush (postback runs after lock release).
          const pushLock = getPushLockManager()
          postbackPayload = await pushLock.promises.runWithLock(
            PUSH_LOCK_NAMESPACE,
            projectId,
            async () => {
              const currentInfo =
                await GitBridgeHistoryClient.getLatestVersionInfo(projectId)
              if (currentInfo.latestVerId !== latestVerId) {
                return {
                  code: 'outOfDate',
                  message: 'Out of Date',
                }
              }

              await applyProjectChanges(
                userId,
                projectId,
                files,
                downloaded,
                remainingTempPaths
              )

              await HistoryManager.promises.flushProject(projectId)
              const updatedInfo =
                await GitBridgeHistoryClient.getLatestVersionInfo(projectId)

              committedPayload = {
                code: 'upToDate',
                latestVerId: updatedInfo.latestVerId,
              }
              return committedPayload
            }
          )
        }
      }
    }
  } catch (err) {
    if (committedPayload) {
      logger.warn(
        { err, projectId, userId },
        'git-bridge push lock release error after commit & flush succeeded; delivering upToDate'
      )
      postbackPayload = committedPayload
    } else {
      logger.err({ err, projectId, userId }, 'error processing git-bridge push')
      postbackPayload = { code: 'error' }
    }
  } finally {
    await cleanupTempFiles(remainingTempPaths)
  }

  // Send exactly one postback after lock release and temp cleanup
  if (postbackPayload) {
    await sendPostback(postbackUrl, postbackPayload)
  }
}

function releasePushSlot() {
  while (pushWaiters.length > 0) {
    const waiter = pushWaiters.shift()
    if (!waiter.cancelled) {
      // Direct slot hand-off without decrementing activePushCount
      waiter.resolve()
      return
    }
  }
  activePushCount--
}

export function enqueuePush(params) {
  const taskPromise = (async () => {
    if (Settings.shuttingDown) {
      await sendPostback(params.postbackUrl, { code: 'error' })
      return
    }

    const maxConcurrent = getMaxConcurrentPushes()
    let acquired = false

    if (activePushCount < maxConcurrent) {
      activePushCount++
      acquired = true
    } else {
      if (pushWaiters.length >= getMaxQueuedPushes()) {
        logger.warn(
          { projectId: params.projectId },
          'git-bridge push queue full; sending error postback'
        )
        await sendPostback(params.postbackUrl, { code: 'error' })
        return
      }
      const granted = await new Promise(resolve => {
        pushWaiters.push({
          resolve: () => resolve(true),
          cancel: () => resolve(false),
          cancelled: false,
          params,
        })
      })
      if (!granted || Settings.shuttingDown) {
        if (granted) {
          releasePushSlot()
        }
        await sendPostback(params.postbackUrl, { code: 'error' })
        return
      }
      acquired = true
    }

    try {
      await processPush(params)
    } finally {
      if (acquired) {
        releasePushSlot()
      }
    }
  })()

  const tracked = taskPromise.finally(() => {
    activePushPromises.delete(tracked)
  })
  activePushPromises.add(tracked)
  return tracked
}

export async function drainActivePushes() {
  while (pushWaiters.length > 0 || activePushPromises.size > 0) {
    // Fast-fail queued pushes that have not started so git-bridge does not wait 360s
    while (pushWaiters.length > 0) {
      const waiter = pushWaiters.shift()
      waiter.cancelled = true
      waiter.cancel()
    }
    if (activePushPromises.size > 0) {
      await Promise.allSettled([...activePushPromises])
    }
  }
}

export default {
  GIT_BRIDGE_SOURCE,
  canAcceptPush,
  validateTrustedGitBridgeUrl,
  validatePushFiles,
  sendPostback,
  processPush,
  enqueuePush,
  drainActivePushes,
}
