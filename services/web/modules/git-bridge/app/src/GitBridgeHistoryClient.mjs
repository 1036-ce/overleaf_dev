import Settings from '@overleaf/settings'
import { fetchJson, RequestFailedError } from '@overleaf/fetch-utils'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import { User } from '../../../../app/src/models/User.mjs'
import GitBridgeBlobSigner from './GitBridgeBlobSigner.mjs'

const VERSION_TIMEOUT_MS = 30_000
const LABELS_TIMEOUT_MS = 30_000
const SNAPSHOT_TIMEOUT_MS = 120_000

function getProjectHistoryBaseUrl() {
  return Settings.apis.project_history.url.replace(/\/$/, '')
}

function formatUserDisplayName(user) {
  if (!user) {
    return 'Anonymous'
  }
  const parts = [user.first_name, user.last_name]
    .map(p => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
  if (parts.length > 0) {
    return parts.join(' ')
  }
  if (typeof user.email === 'string' && user.email.trim()) {
    return user.email.trim()
  }
  return 'Anonymous'
}

function formatWLUser(user) {
  if (!user) {
    return null
  }
  return {
    name: formatUserDisplayName(user),
    email: typeof user.email === 'string' ? user.email : '',
  }
}

async function loadUsersByIds(userIds) {
  const validIds = [
    ...new Set(
      (userIds || [])
        .map(id => (id != null ? String(id) : null))
        .filter(id => id && ObjectId.isValid(id))
    ),
  ]
  if (validIds.length === 0) {
    return new Map()
  }

  const users = await User.find(
    { _id: { $in: validIds.map(id => new ObjectId(id)) } },
    { first_name: 1, last_name: 1, email: 1 }
  ).lean()

  const map = new Map()
  for (const user of users || []) {
    map.set(user._id.toString(), user)
  }
  return map
}

function toIsoStringOrNull(value) {
  if (value === undefined || value === null || value === '') {
    return null
  }
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) {
    return null
  }
  return d.toISOString()
}

export async function getLatestVersionInfo(projectId) {
  const url = `${getProjectHistoryBaseUrl()}/project/${projectId}/version`
  const versionInfo = await fetchJson(url, {
    signal: AbortSignal.timeout(VERSION_TIMEOUT_MS),
  })

  const latestVerId = Number(versionInfo.version)
  const latestVerAt = toIsoStringOrNull(versionInfo.timestamp)

  const authorIds = Array.isArray(versionInfo.v2Authors)
    ? versionInfo.v2Authors
    : []
  let lastAuthorId = null
  for (let i = authorIds.length - 1; i >= 0; i--) {
    const candidate = authorIds[i] != null ? String(authorIds[i]) : null
    if (candidate && ObjectId.isValid(candidate)) {
      lastAuthorId = candidate
      break
    }
  }
  const usersById = await loadUsersByIds(lastAuthorId ? [lastAuthorId] : [])
  const authorDoc = lastAuthorId ? usersById.get(lastAuthorId) : null

  const response = {
    latestVerId,
    latestVerBy: formatWLUser(authorDoc),
  }
  if (latestVerAt) {
    response.latestVerAt = latestVerAt
  }
  return response
}

export async function getSavedVersions(projectId) {
  const url = `${getProjectHistoryBaseUrl()}/project/${projectId}/labels`
  let labels
  try {
    labels = await fetchJson(url, {
      signal: AbortSignal.timeout(LABELS_TIMEOUT_MS),
    })
  } catch (err) {
    if (
      err instanceof RequestFailedError &&
      (err.response?.status === 404 || err.response?.status === 409)
    ) {
      return []
    }
    throw err
  }

  if (!Array.isArray(labels) || labels.length === 0) {
    return []
  }

  const usersById = await loadUsersByIds(labels.map(label => label.user_id))

  return labels.map(label => {
    const userDoc = label.user_id
      ? usersById.get(String(label.user_id))
      : null
    const wlUser = formatWLUser(userDoc)
    const createdAt =
      toIsoStringOrNull(label.created_at) || new Date(0).toISOString()
    return {
      versionId: Number(label.version),
      comment: typeof label.comment === 'string' ? label.comment : '',
      user: wlUser,
      createdAt,
    }
  })
}

export async function getSnapshotForVersion(
  projectId,
  version,
  blobBaseUrl,
  { signal } = {}
) {
  const url = `${getProjectHistoryBaseUrl()}/project/${projectId}/version/${version}`
  const timeoutSignal = AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS)
  const combinedSignal = signal
    ? AbortSignal.any([timeoutSignal, signal])
    : timeoutSignal
  const snapshot = await fetchJson(url, {
    signal: combinedSignal,
  })

  const normalizedBase = blobBaseUrl.replace(/\/$/, '')
  const srcs = []
  const atts = []

  const filesMap = snapshot?.files || {}
  for (const [pathname, entry] of Object.entries(filesMap)) {
    if (!entry || !entry.data) {
      continue
    }
    const relativePath = pathname.replace(/^\/+/, '')
    if (!relativePath) {
      continue
    }
    if (entry.data.content !== undefined && entry.data.content !== null) {
      srcs.push([String(entry.data.content), relativePath])
    } else if (entry.data.hash) {
      const hash = String(entry.data.hash)
      const token = GitBridgeBlobSigner.signBlobToken(projectId, hash)
      const blobUrl = `${normalizedBase}/api/v0/docs/${projectId}/blobs/${hash}?token=${token}`
      atts.push([blobUrl, relativePath])
    }
  }

  return { srcs, atts }
}

export default {
  getLatestVersionInfo,
  getSavedVersions,
  getSnapshotForVersion,
}
