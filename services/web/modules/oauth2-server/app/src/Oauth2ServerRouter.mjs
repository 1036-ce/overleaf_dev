import logger from '@overleaf/logger'
import { RateLimiter } from '../../../../app/src/infrastructure/RateLimiter.mjs'
import RateLimiterMiddleware from '../../../../app/src/Features/Security/RateLimiterMiddleware.mjs'
import AuthenticationController from '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
import Oauth2ServerController from './Oauth2ServerController.mjs'
import { GIT_BRIDGE_SCOPE } from './Oauth2TokenManager.mjs'

const rateLimiters = {
  tokenInfo: new RateLimiter('oauth2-token-info', {
    points: 1000,
    duration: 60,
  }),
  tokenCreate: new RateLimiter('oauth2-git-token-create', {
    points: 30,
    duration: 60,
  }),
  tokenManage: new RateLimiter('oauth2-git-token-manage', {
    points: 120,
    duration: 60,
  }),
}

export default {
  applyNonCsrfRouter(webRouter, privateApiRouter, publicApiRouter) {
    logger.debug({}, 'Init oauth2-server non-CSRF router')

    const tokenInfoHandlers = [
      Oauth2ServerController.ensureGitBridgeEnabled,
      RateLimiterMiddleware.rateLimit(rateLimiters.tokenInfo, { ipOnly: true }),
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
      RateLimiterMiddleware.rateLimit(rateLimiters.tokenManage),
      Oauth2ServerController.listGitTokens
    )

    webRouter.post(
      '/user/settings/oauth2/git-bridge/tokens',
      Oauth2ServerController.ensureGitBridgeEnabled,
      AuthenticationController.requireLogin(),
      RateLimiterMiddleware.rateLimit(rateLimiters.tokenCreate),
      Oauth2ServerController.createGitToken
    )

    webRouter.delete(
      '/user/settings/oauth2/git-bridge/tokens/:tokenId',
      Oauth2ServerController.ensureGitBridgeEnabled,
      AuthenticationController.requireLogin(),
      RateLimiterMiddleware.rateLimit(rateLimiters.tokenManage),
      Oauth2ServerController.revokeGitToken
    )
  },
}
