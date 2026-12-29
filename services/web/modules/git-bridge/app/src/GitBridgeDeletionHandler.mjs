import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import { fetchNothing } from '@overleaf/fetch-utils'

const DELETE_TIMEOUT_MS = 10_000

export async function deleteProjectFromGitBridge(projectId) {
  if (!Settings.enableGitBridge) {
    return
  }

  const baseUrl = Settings.apis?.gitBridge?.url
  if (!baseUrl) {
    logger.warn(
      { projectId: String(projectId) },
      'ENABLE_GIT_BRIDGE is true, but apis.gitBridge.url is not configured; skipping git-bridge project cleanup'
    )
    return
  }

  const url = `${baseUrl.replace(/\/$/, '')}/api/projects/${String(projectId)}`
  try {
    await fetchNothing(url, {
      method: 'DELETE',
      signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
    })
    logger.info(
      { projectId: String(projectId) },
      'deleted expired project from git-bridge'
    )
  } catch (err) {
    logger.warn(
      { err, projectId: String(projectId), url },
      'failed to delete expired project from git-bridge; continuing project expiration'
    )
  }
}

export default {
  deleteProjectFromGitBridge,
}
