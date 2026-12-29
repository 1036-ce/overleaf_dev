import net from 'node:net'
import logger from '@overleaf/logger'
import { RateLimiter } from '../../../../app/src/infrastructure/RateLimiter.mjs'
import { getRawReqInput } from '../../../../app/src/infrastructure/Validation.mjs'
import RateLimiterMiddleware from '../../../../app/src/Features/Security/RateLimiterMiddleware.mjs'
import AuthenticationController from '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
import Oauth2ServerController from './Oauth2ServerController.mjs'
import { GIT_BRIDGE_SCOPE } from './Oauth2TokenManager.mjs'

const rateLimiters = {
  tokenInfo: new RateLimiter('oauth2-token-info', {
    points: 300,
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

function normalizeIp(ip) {
  if (typeof ip !== 'string') {
    return ''
  }
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip
}

function isTrustedInternalPeer(rawIp) {
  const ip = normalizeIp(rawIp)
  if (!ip) {
    return false
  }
  if (ip === '::1' || ip.startsWith('127.') || ip.startsWith('10.')) {
    return true
  }
  if (ip.startsWith('192.168.')) {
    return true
  }
  if (ip.startsWith('172.')) {
    const secondOctet = Number(ip.split('.')[1])
    if (secondOctet >= 16 && secondOctet <= 31) {
      return true
    }
  }
  const lower = ip.toLowerCase()
  if (lower.startsWith('fc') || lower.startsWith('fd')) {
    return true
  }
  return false
}

function resolveTokenInfoRateLimitKey(req) {
  // Only trust git-bridge's ?client_ip= query param when the request comes from
  // a private/internal network peer, preventing both cross-tenant shared-bucket
  // DoS on git-bridge's container IP and external client_ip spoofing.
  if (isTrustedInternalPeer(req.ip)) {
    const rawQuery = getRawReqInput(req).query
    const clientIp =
      typeof rawQuery?.client_ip === 'string'
        ? normalizeIp(rawQuery.client_ip.trim())
        : ''
    if (clientIp && net.isIP(clientIp)) {
      return clientIp
    }
  }
  return req.ip
}

export default {
  applyNonCsrfRouter(webRouter, privateApiRouter, publicApiRouter) {
    logger.debug({}, 'Init oauth2-server non-CSRF router')

    const tokenInfoHandlers = [
      Oauth2ServerController.ensureGitBridgeEnabled,
      RateLimiterMiddleware.rateLimit(rateLimiters.tokenInfo, {
        getUserId: resolveTokenInfoRateLimitKey,
      }),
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
