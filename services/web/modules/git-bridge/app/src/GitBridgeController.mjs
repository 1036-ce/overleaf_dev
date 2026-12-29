import { pipeline } from 'node:stream/promises'
import { expressify } from '@overleaf/promise-utils'
import { RequestFailedError } from '@overleaf/fetch-utils'
import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { parseReq, z } from '../../../../app/src/infrastructure/Validation.mjs'
import ProjectGetter from '../../../../app/src/Features/Project/ProjectGetter.mjs'
import HistoryManager from '../../../../app/src/Features/History/HistoryManager.mjs'
import Errors from '../../../../app/src/Features/Errors/Errors.js'
import GitBridgeAuthorization from './GitBridgeAuthorization.mjs'
import GitBridgeHistoryClient from './GitBridgeHistoryClient.mjs'
import GitBridgeBlobSigner from './GitBridgeBlobSigner.mjs'
import GitBridgePushHandler from './GitBridgePushHandler.mjs'

const projectIdSchema = z.string().regex(/^[0-9a-f]{24}$/i, 'Invalid projectId')
const MAX_CONCURRENT_SNAPSHOTS = 8
const MAX_QUEUED_SNAPSHOTS = 256
const MAX_PUSH_SCHEMA_FILES = 10_000
const HISTORY_ID_CACHE_TTL_MS = 60_000
const MAX_HISTORY_ID_CACHE_ENTRIES = 2000

let activeSnapshotCount = 0
const snapshotWaiters = []
const historyIdCache = new Map()

function isTestEnv() {
  return process.env.NODE_ENV === 'test' || process.env.VITEST === 'true'
}

class SnapshotQueueFullError extends Error {
  constructor() {
    super('Too many concurrent snapshot requests')
    this.name = 'SnapshotQueueFullError'
  }
}

class ClientDisconnectedError extends Error {
  constructor() {
    super('Client disconnected before snapshot started')
    this.name = 'ClientDisconnectedError'
  }
}

function releaseSnapshotSlot() {
  while (snapshotWaiters.length > 0) {
    const waiter = snapshotWaiters.shift()
    if (!waiter.cancelled) {
      // Hand slot directly to next live waiter without decrementing activeSnapshotCount
      waiter.resolve()
      return
    }
  }
  activeSnapshotCount--
}

async function runWithSnapshotLimit(res, fn) {
  if (res?.destroyed || (res?.closed && !res?.writableEnded)) {
    throw new ClientDisconnectedError()
  }

  const abortController = new AbortController()
  let waiterEntry = null
  const onClose = () => {
    if (!res?.writableEnded) {
      abortController.abort()
      if (waiterEntry && !waiterEntry.started) {
        waiterEntry.cancelled = true
        const idx = snapshotWaiters.indexOf(waiterEntry)
        if (idx !== -1) {
          snapshotWaiters.splice(idx, 1)
        }
        waiterEntry.reject(new ClientDisconnectedError())
      }
    }
  }

  if (typeof res?.once === 'function') {
    res.once('close', onClose)
  }

  let acquired = false
  try {
    if (activeSnapshotCount < MAX_CONCURRENT_SNAPSHOTS) {
      activeSnapshotCount++
      acquired = true
    } else {
      if (snapshotWaiters.length >= MAX_QUEUED_SNAPSHOTS) {
        throw new SnapshotQueueFullError()
      }
      await new Promise((resolve, reject) => {
        waiterEntry = {
          resolve: () => {
            waiterEntry.started = true
            resolve()
          },
          reject,
          cancelled: false,
          started: false,
        }
        snapshotWaiters.push(waiterEntry)
      })
      acquired = true
    }

    if (abortController.signal.aborted) {
      throw new ClientDisconnectedError()
    }

    try {
      return await fn(abortController.signal)
    } catch (err) {
      if (abortController.signal.aborted && err?.name === 'AbortError') {
        throw new ClientDisconnectedError()
      }
      throw err
    }
  } finally {
    if (typeof res?.off === 'function') {
      res.off('close', onClose)
    } else if (typeof res?.removeListener === 'function') {
      res.removeListener('close', onClose)
    }
    if (acquired) {
      releaseSnapshotSlot()
    }
  }
}

async function resolveProjectHistoryId(projectId) {
  const key = String(projectId)
  const useCache = !isTestEnv()
  const now = Date.now()
  if (useCache) {
    const cached = historyIdCache.get(key)
    if (cached && cached.expiresAt > now) {
      return cached.historyId
    }
  }
  const project = await ProjectGetter.promises.getProjectWithoutLock(
    projectId,
    { 'overleaf.history.id': 1 }
  )
  const historyId = project?.overleaf?.history?.id ?? null
  if (useCache && historyId != null) {
    if (historyIdCache.size >= MAX_HISTORY_ID_CACHE_ENTRIES) {
      historyIdCache.clear()
    }
    historyIdCache.set(key, {
      historyId,
      expiresAt: now + HISTORY_ID_CACHE_TTL_MS,
    })
  }
  return historyId
}

const docParamsSchema = z.object({
  params: z.object({
    projectId: projectIdSchema,
  }),
})

const snapshotParamsSchema = z.object({
  params: z.object({
    projectId: projectIdSchema,
    version: z.coerce.number().int().min(0),
  }),
})

const blobRequestSchema = z.object({
  params: z.object({
    projectId: projectIdSchema,
    hash: z.string().regex(/^[0-9a-f]{40}$/i, 'Invalid blob hash'),
  }),
  query: z.object({
    token: z.string().min(1),
  }),
})

const pushSnapshotSchema = z.object({
  params: z.object({
    projectId: projectIdSchema,
  }),
  body: z.object({
    latestVerId: z.number().int().min(0),
    files: z
      .array(
        z.object({
          name: z.string(),
          url: z
            .string()
            .url()
            .refine(
              val => val.startsWith('http://') || val.startsWith('https://'),
              'Only http/https file URLs are allowed'
            )
            .optional(),
        })
      )
      .max(MAX_PUSH_SCHEMA_FILES),
    postbackUrl: z
      .string()
      .url()
      .refine(
        val => val.startsWith('http://') || val.startsWith('https://'),
        'Only http/https postback URLs are allowed'
      ),
  }),
})

function ensureGitBridgeEnabled(req, res, next) {
  if (!Settings.enableGitBridge) {
    return res.status(404).json({
      error: 'git_bridge_disabled',
      message: 'Git Bridge is not enabled',
    })
  }
  return next()
}

function resolveBlobBaseUrl(req) {
  if (Settings.apis?.web?.urlForGitBridge) {
    return Settings.apis.web.urlForGitBridge
  }
  const host = req.get?.('host')
  if (host) {
    const protocol = req.protocol || 'http'
    return `${protocol}://${host}`
  }
  return Settings.apis?.web?.url || 'http://127.0.0.1:3000'
}

async function authorizeReadAccess(
  req,
  res,
  projectId,
  { checkDotGit = false } = {}
) {
  const userId = req.oauth_user?._id
  const { exists, hasDotGit, privilegeLevel } =
    await GitBridgeAuthorization.resolveProjectAccess(userId, projectId, {
      checkDotGit,
    })

  if (!exists) {
    res.status(404).json({ status: 404, message: 'Not Found' })
    return null
  }
  if (!GitBridgeAuthorization.canReadWithPrivilege(privilegeLevel)) {
    res.status(403).json({ status: 403, message: 'Forbidden' })
    return null
  }
  if (checkDotGit && hasDotGit) {
    res.status(409).json({
      code: 'projectHasDotGit',
      message: 'Project contains a .git folder',
    })
    return null
  }
  return { privilegeLevel }
}

async function getDoc(req, res) {
  const { params } = parseReq(req, docParamsSchema)
  const { projectId } = params

  const access = await authorizeReadAccess(req, res, projectId, {
    checkDotGit: true,
  })
  if (!access) {
    return
  }

  try {
    const docInfo = await GitBridgeHistoryClient.getLatestVersionInfo(projectId)
    return res.status(200).json(docInfo)
  } catch (err) {
    if (err instanceof RequestFailedError && err.response?.status === 404) {
      return res.status(404).json({ status: 404, message: 'Not Found' })
    }
    throw err
  }
}

async function getSavedVers(req, res) {
  const { params } = parseReq(req, docParamsSchema)
  const { projectId } = params

  const access = await authorizeReadAccess(req, res, projectId, {
    checkDotGit: true,
  })
  if (!access) {
    return
  }

  const savedVers = await GitBridgeHistoryClient.getSavedVersions(projectId)
  return res.status(200).json(savedVers)
}

async function getSnapshotForVersion(req, res) {
  const { params } = parseReq(req, snapshotParamsSchema)
  const { projectId, version } = params

  const access = await authorizeReadAccess(req, res, projectId, {
    checkDotGit: true,
  })
  if (!access) {
    return
  }

  const blobBaseUrl = resolveBlobBaseUrl(req)
  try {
    const snapshot = await runWithSnapshotLimit(res, signal =>
      GitBridgeHistoryClient.getSnapshotForVersion(
        projectId,
        version,
        blobBaseUrl,
        { signal }
      )
    )
    if (res.writableEnded) {
      return
    }
    return res.status(200).json(snapshot)
  } catch (err) {
    if (err instanceof SnapshotQueueFullError) {
      res.setHeader('Retry-After', '5')
      return res.status(503).json({
        error: 'service_busy',
        message: 'Too many concurrent snapshot requests, please retry',
      })
    }
    if (err instanceof ClientDisconnectedError) {
      if (!res.headersSent && !res.writableEnded) {
        return res.status(499).end?.()
      }
      return
    }
    if (err instanceof RequestFailedError && err.response?.status === 404) {
      return res.status(404).json({ status: 404, message: 'Not Found' })
    }
    throw err
  }
}

async function getBlob(req, res) {
  const { params, query } = parseReq(req, blobRequestSchema)
  const { projectId, hash } = params

  if (!GitBridgeBlobSigner.verifyBlobToken(projectId, hash, query.token)) {
    return res.status(401).json({
      error: 'invalid_blob_token',
      message: 'Blob download token is invalid or expired',
    })
  }

  try {
    const historyId = await resolveProjectHistoryId(projectId)
    if (historyId == null) {
      return res.status(404).json({ status: 404, message: 'Not Found' })
    }

    const blob = await HistoryManager.promises.requestBlob(historyId, hash)
    if (Number.isFinite(blob.contentLength)) {
      res.setHeader('Content-Length', String(blob.contentLength))
    }
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Cache-Control', 'private, max-age=300')
    res.setHeader('X-Accel-Buffering', 'no')
    await pipeline(blob.stream, res)
  } catch (err) {
    if (err instanceof Errors.NotFoundError) {
      if (!res.headersSent) {
        return res.status(404).json({ status: 404, message: 'Not Found' })
      }
      return
    }
    if (err?.code === 'ERR_STREAM_PREMATURE_CLOSE') {
      logger.warn({ err, projectId, hash }, 'git-bridge blob stream closed early')
      return
    }
    throw err
  }
}

async function authorizeWriteAccess(
  req,
  res,
  projectId,
  { checkDotGit = false } = {}
) {
  const userId = req.oauth_user?._id
  const { exists, hasDotGit, privilegeLevel } =
    await GitBridgeAuthorization.resolveProjectAccess(userId, projectId, {
      checkDotGit,
    })

  if (!exists) {
    res.status(404).json({ status: 404, message: 'Not Found' })
    return null
  }
  if (!GitBridgeAuthorization.canWriteWithPrivilege(privilegeLevel)) {
    res.status(403).json({ status: 403, message: 'Forbidden' })
    return null
  }
  if (checkDotGit && hasDotGit) {
    res.status(409).json({
      code: 'projectHasDotGit',
      message: 'Project contains a .git folder',
    })
    return null
  }
  return { privilegeLevel }
}

async function pushSnapshot(req, res) {
  const { params, body } = parseReq(req, pushSnapshotSchema)
  const { projectId } = params
  const { latestVerId, files, postbackUrl } = body

  if (Settings.shuttingDown || !GitBridgePushHandler.canAcceptPush()) {
    res.setHeader('Retry-After', '5')
    return res.status(503).json({
      error: 'service_busy',
      message: 'Git Bridge push queue is busy or shutting down, please retry',
    })
  }

  const access = await authorizeWriteAccess(req, res, projectId, {
    checkDotGit: true,
  })
  if (!access) {
    return
  }

  const postbackCheck = GitBridgePushHandler.validateTrustedGitBridgeUrl(
    postbackUrl,
    projectId,
    'postback'
  )
  if (!postbackCheck.ok) {
    return res.status(400).json({
      error: 'invalid_postback_url',
      message: postbackCheck.reason,
    })
  }

  for (const file of files) {
    if (file.url !== undefined) {
      const fileUrlCheck = GitBridgePushHandler.validateTrustedGitBridgeUrl(
        file.url,
        projectId,
        'file'
      )
      if (!fileUrlCheck.ok) {
        return res.status(400).json({
          error: 'invalid_file_url',
          message: fileUrlCheck.reason,
        })
      }
    }
  }

  let currentInfo
  try {
    currentInfo = await GitBridgeHistoryClient.getLatestVersionInfo(projectId)
  } catch (err) {
    if (err instanceof RequestFailedError && err.response?.status === 404) {
      return res.status(404).json({ status: 404, message: 'Not Found' })
    }
    throw err
  }

  if (currentInfo.latestVerId !== latestVerId) {
    return res.status(200).json({
      code: 'outOfDate',
      message: 'Out of Date',
    })
  }

  const userId = req.oauth_user._id.toString()
  res.status(202).json({
    code: 'accepted',
    message: 'Accepted',
  })

  // Register synchronously into activePushPromises before returning so
  // GracefulShutdown cannot miss an accepted push in a setImmediate gap.
  GitBridgePushHandler.enqueuePush({
    userId,
    projectId,
    latestVerId,
    files,
    postbackUrl,
  }).catch(err => {
    logger.err({ err, projectId, userId }, 'unhandled error in git-bridge push')
  })
}

export default {
  ensureGitBridgeEnabled,
  getDoc: expressify(getDoc),
  getSavedVers: expressify(getSavedVers),
  getSnapshotForVersion: expressify(getSnapshotForVersion),
  getBlob: expressify(getBlob),
  pushSnapshot: expressify(pushSnapshot),
}
