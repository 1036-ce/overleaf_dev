import OAuth2Server from '@node-oauth/oauth2-server'
import logger from '@overleaf/logger'
import Settings from '@overleaf/settings'
import Oauth2TokenManager, { GIT_BRIDGE_APP_ID } from './Oauth2TokenManager.mjs'

// @node-oauth/oauth2-server requires accessTokenExpiresAt to be a Date instance.
// For non-expiring personal tokens, supply a far-future sentinel date.
export const NON_EXPIRING_TOKEN_DATE = new Date('9999-12-31T23:59:59.999Z')

function parseScopes(scope) {
  if (Array.isArray(scope)) {
    return scope.flatMap(s => String(s).split(/\s+/)).filter(Boolean)
  }
  if (typeof scope === 'string') {
    return scope.split(/\s+/).filter(Boolean)
  }
  return []
}

const Oauth2ServerModel = {
  async getAccessToken(bearerToken) {
    if (!Settings.enableGitBridge) {
      return null
    }

    let verified
    try {
      verified = await Oauth2TokenManager.verifyAccessToken(bearerToken)
    } catch (err) {
      if (err instanceof OAuth2Server.OAuthError) {
        throw err
      }
      logger.err({ err }, 'internal error verifying oauth2 access token')
      throw new OAuth2Server.ServerError('Internal OAuth2 verification error', {
        code: 500,
      })
    }
    if (!verified) {
      return null
    }

    if (verified.expired) {
      const err = new OAuth2Server.InvalidTokenError(
        'Invalid token: access token has expired'
      )
      err.overleafErrorCode = 'token_expired'
      throw err
    }

    const { tokenDoc, user } = verified
    const hasExpiry = Boolean(tokenDoc.accessTokenExpiresAt)
    return {
      accessToken: bearerToken,
      accessTokenExpiresAt: hasExpiry
        ? new Date(tokenDoc.accessTokenExpiresAt)
        : NON_EXPIRING_TOKEN_DATE,
      isNonExpiring: !hasExpiry,
      scope: parseScopes(tokenDoc.scope),
      user,
      client: {
        id: tokenDoc.oauthApplication_id?.toString() || GIT_BRIDGE_APP_ID,
      },
      _id: tokenDoc._id,
    }
  },

  async verifyScope(token, scope) {
    const tokenScopes = parseScopes(token?.scope)
    const requiredScopes = parseScopes(scope)
    if (requiredScopes.length === 0) {
      return true
    }
    return requiredScopes.every(required => tokenScopes.includes(required))
  },
}

export default Oauth2ServerModel
