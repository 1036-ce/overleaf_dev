import assert from 'node:assert/strict'
import http from 'node:http'
import { afterEach, beforeEach, describe, it } from 'vitest'
import Settings from '@overleaf/settings'
import { ObjectId } from '../../../../app/src/infrastructure/mongodb.mjs'
import GitBridgeDeletionHandler from '../../app/src/GitBridgeDeletionHandler.mjs'

describe('GitBridgeDeletionHandler', () => {
  const projectId = new ObjectId().toString()
  let savedEnableGitBridge
  let savedGitBridgeApi
  let receivedRequests
  let server
  let serverPort

  beforeEach(async () => {
    savedEnableGitBridge = Settings.enableGitBridge
    savedGitBridgeApi = Settings.apis?.gitBridge
    receivedRequests = []

    server = http.createServer((req, res) => {
      receivedRequests.push({ method: req.method, url: req.url })
      if (req.url.includes('fail500')) {
        res.writeHead(500)
        res.end('internal error')
        return
      }
      res.writeHead(204)
      res.end()
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    serverPort = server.address().port

    Settings.enableGitBridge = true
    Settings.apis.gitBridge = { url: `http://127.0.0.1:${serverPort}` }
  })

  afterEach(async () => {
    Settings.enableGitBridge = savedEnableGitBridge
    Settings.apis.gitBridge = savedGitBridgeApi
    if (server) {
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('sends DELETE /api/projects/:projectId when ENABLE_GIT_BRIDGE is true', async () => {
    await GitBridgeDeletionHandler.deleteProjectFromGitBridge(projectId)
    assert.deepEqual(receivedRequests, [
      { method: 'DELETE', url: `/api/projects/${projectId}` },
    ])
  })

  it('skips sending any request when ENABLE_GIT_BRIDGE is false', async () => {
    Settings.enableGitBridge = false
    await GitBridgeDeletionHandler.deleteProjectFromGitBridge(projectId)
    assert.deepEqual(receivedRequests, [])
  })

  it('degrades gracefully without throwing when git-bridge returns 500 or is unreachable', async () => {
    // Non-2xx response
    await assert.doesNotReject(() =>
      GitBridgeDeletionHandler.deleteProjectFromGitBridge('fail500')
    )
    assert.equal(receivedRequests.length, 1)

    // Unreachable server
    await new Promise(resolve => server.close(resolve))
    server = null
    await assert.doesNotReject(() =>
      GitBridgeDeletionHandler.deleteProjectFromGitBridge(projectId)
    )
  })
})
