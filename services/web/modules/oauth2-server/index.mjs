import Settings from '@overleaf/settings'
import logger from '@overleaf/logger'
import Oauth2ServerRouter from './app/src/Oauth2ServerRouter.mjs'
import Oauth2TokenManager from './app/src/Oauth2TokenManager.mjs'

/** @import { WebModule } from "../../types/web-module" */

Oauth2TokenManager.validateStartupConfig()

/** @type {WebModule} */
const Oauth2ServerModule = {
  router: Oauth2ServerRouter,
  hooks: {
    promises: {
      cleanupPersonalAccessTokens: Oauth2TokenManager.cleanupUserTokens,
      listPersonalAccessTokens: async userId => {
        if (!Settings.enableGitBridge) {
          return []
        }
        const tokens = await Oauth2TokenManager.listPersonalTokens(userId)
        return tokens.map(token => ({
          _id: token.id,
          accessTokenPartial: token.accessTokenPartial,
          createdAt: token.createdAt,
          accessTokenExpiresAt: token.expiresAt,
          ...(token.lastUsedAt ? { lastUsedAt: token.lastUsedAt } : {}),
        }))
      },
    },
  },
  async start() {
    if (!Settings.enableGitBridge) {
      return
    }
    Oauth2TokenManager.validateStartupConfig()
    logger.info({}, 'Ensuring Overleaf Git Bridge OAuth2 application exists')
    await Oauth2TokenManager.ensureGitBridgeApplication()
  },
}

export default Oauth2ServerModule
