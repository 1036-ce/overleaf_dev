import logger from '@overleaf/logger'
import AuthenticationController from '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
import Oauth2ServerController from './Oauth2ServerController.mjs'
import { GIT_BRIDGE_SCOPE } from './Oauth2TokenManager.mjs'

export default {
  applyNonCsrfRouter(webRouter, privateApiRouter, publicApiRouter) {
    logger.debug({}, 'Init oauth2-server non-CSRF router')

    const tokenInfoHandlers = [
      Oauth2ServerController.ensureGitBridgeEnabled,
      AuthenticationController.requireOauth(GIT_BRIDGE_SCOPE),
      Oauth2ServerController.tokenInfo,
    ]

    publicApiRouter.get('/oauth/token/info', ...tokenInfoHandlers)
    privateApiRouter.get('/oauth/token/info', ...tokenInfoHandlers)
  },

  apply(webRouter) {
    logger.debug({}, 'Init oauth2-server web router')

    webRouter.get(
      '/user/settings/oauth2/git-bridge/tokens',
      Oauth2ServerController.ensureGitBridgeEnabled,
      AuthenticationController.requireLogin(),
      Oauth2ServerController.listGitTokens
    )

    webRouter.post(
      '/user/settings/oauth2/git-bridge/tokens',
      Oauth2ServerController.ensureGitBridgeEnabled,
      AuthenticationController.requireLogin(),
      Oauth2ServerController.createGitToken
    )

    webRouter.delete(
      '/user/settings/oauth2/git-bridge/tokens/:tokenId',
      Oauth2ServerController.ensureGitBridgeEnabled,
      AuthenticationController.requireLogin(),
      Oauth2ServerController.revokeGitToken
    )
  },
}
