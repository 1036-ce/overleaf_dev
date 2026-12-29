import logger from '@overleaf/logger'
import AsyncLocalStorage from '../../../../app/src/infrastructure/AsyncLocalStorage.mjs'
import AuthenticationController from '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
import { GIT_BRIDGE_SCOPE } from '../../../oauth2-server/app/src/Oauth2TokenManager.mjs'
import GitBridgeController from './GitBridgeController.mjs'

function mountRoutes(router) {
  const oauthReadHandlers = [
    GitBridgeController.ensureGitBridgeEnabled,
    AsyncLocalStorage.middleware,
    AuthenticationController.requireOauth(GIT_BRIDGE_SCOPE),
  ]

  router.get(
    '/api/v0/docs/:projectId',
    ...oauthReadHandlers,
    GitBridgeController.getDoc
  )

  router.get(
    '/api/v0/docs/:projectId/saved_vers',
    ...oauthReadHandlers,
    GitBridgeController.getSavedVers
  )

  router.get(
    '/api/v0/docs/:projectId/snapshots/:version',
    ...oauthReadHandlers,
    GitBridgeController.getSnapshotForVersion
  )

  router.post(
    '/api/v0/docs/:projectId/snapshots',
    ...oauthReadHandlers,
    GitBridgeController.pushSnapshot
  )

  // Signed short-lived blob proxy fetched directly by git-bridge without Authorization header
  router.get(
    '/api/v0/docs/:projectId/blobs/:hash',
    GitBridgeController.ensureGitBridgeEnabled,
    AsyncLocalStorage.middleware,
    GitBridgeController.getBlob
  )
}

export default {
  applyNonCsrfRouter(webRouter, privateApiRouter, publicApiRouter) {
    logger.debug({}, 'Init git-bridge non-CSRF router')
    mountRoutes(publicApiRouter)
    mountRoutes(privateApiRouter)
  },
}
