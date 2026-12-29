import fsPromises from 'node:fs/promises'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { fetchNothing } from '@overleaf/fetch-utils'
import LockManager from '../../../../app/src/infrastructure/LockManager.mjs'
import FileWriter from '../../../../app/src/infrastructure/FileWriter.mjs'
import SafePath from '../../../../app/src/Features/Project/SafePath.mjs'
import ProjectEntityHandler from '../../../../app/src/Features/Project/ProjectEntityHandler.mjs'
import UpdateMerger from '../../../../app/src/Features/ThirdPartyDataStore/UpdateMerger.mjs'
import HistoryManager from '../../../../app/src/Features/History/HistoryManager.mjs'
import { FileTooLargeError } from '../../../../app/src/Features/Errors/Errors.js'
import GitBridgeHistoryClient from './GitBridgeHistoryClient.mjs'

export const GIT_BRIDGE_SOURCE = 'git-bridge'
const PUSH_LOCK_NAMESPACE = 'git-bridge-push'
const DOT_GIT_SEGMENT_RE = /(^|\/)\.git(\/|$)/
const DEFAULT_MAX_ENTITIES = 2000

function normalizeRelativePath(rawName) {
  if (typeof rawName !== 'string') {
    return ''
  }
  return rawName.replace(/^\/+/, '')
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
    seenLowerPaths.add(lowerKey)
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
    const relativePath = normalizeRelativePath(file.name)
    try {
      const fsPath = await FileWriter.promises.writeUrlToDisk(
        `git-bridge-${projectId}`,
        file.url,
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

async function applyProjectChanges(userId, projectId, files, downloaded) {
  const { docs, files: existingFiles } =
    await ProjectEntityHandler.promises.getAllEntities(projectId)

  const targetPathSet = new Set(
    files.map(f => `/${normalizeRelativePath(f.name)}`)
  )

  for (const item of downloaded) {
    await UpdateMerger.promises._mergeUpdate(
      userId,
      projectId,
      item.leadingSlashPath,
      item.fsPath,
      GIT_BRIDGE_SOURCE
    )
  }

  const existingPaths = [
    ...(docs || []).map(d => d.path),
    ...(existingFiles || []).map(f => f.path),
  ]

  for (const existingPath of existingPaths) {
    if (!targetPathSet.has(existingPath)) {
      await UpdateMerger.promises.deleteUpdate(
        userId,
        projectId,
        existingPath,
        GIT_BRIDGE_SOURCE
      )
    }
  }
}

export async function processPush({
  userId,
  projectId,
  latestVerId,
  files,
  postbackUrl,
}) {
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
  validatePushFiles,
  sendPostback,
  processPush,
}
