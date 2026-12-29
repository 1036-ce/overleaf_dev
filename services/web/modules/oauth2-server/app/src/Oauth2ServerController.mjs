import { expressify } from '@overleaf/promise-utils'
import Settings from '@overleaf/settings'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import { parseReq, z } from '../../../../app/src/infrastructure/Validation.mjs'
import Oauth2TokenManager, {
  GIT_BRIDGE_SCOPE,
  InvalidTokenExpiryError,
  TokenLimitExceededError,
} from './Oauth2TokenManager.mjs'

const tokenInfoSchema = z.object({
  query: z.object({
    client_ip: z.string().optional(),
  }),
})

const createGitTokenSchema = z.object({
  body: z
    .object({
      expiresAt: z.string().nullable().optional(),
    })
    .optional(),
})

const revokeGitTokenSchema = z.object({
  params: z.object({
    tokenId: z.string().regex(/^[0-9a-f]{24}$/i, 'Invalid tokenId'),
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

async function tokenInfo(req, res) {
  parseReq(req, tokenInfoSchema)
  const token = req.oauth_token
  const user = req.oauth_user
  return res.status(200).json({
    scope: token.scope,
    user_id: user._id.toString(),
    expires_at: token.isNonExpiring
      ? null
      : token.accessTokenExpiresAt.toISOString(),
  })
}

async function listGitTokens(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const tokens = await Oauth2TokenManager.listPersonalTokens(userId, {
    scope: GIT_BRIDGE_SCOPE,
  })
  return res.status(200).json({ tokens })
}

async function createGitToken(req, res) {
  const { body } = parseReq(req, createGitTokenSchema)
  const userId = SessionManager.getLoggedInUserId(req.session)

  try {
    const token = await Oauth2TokenManager.createPersonalToken(userId, {
      scope: GIT_BRIDGE_SCOPE,
      expiresAt: body?.expiresAt ?? undefined,
    })
    return res.status(201).json({ token })
  } catch (err) {
    if (err instanceof TokenLimitExceededError) {
      return res.status(409).json({
        error: err.code,
        message: err.message,
      })
    }
    if (err instanceof InvalidTokenExpiryError) {
      return res.status(400).json({
        error: err.code,
        message: err.message,
      })
    }
    throw err
  }
}

async function revokeGitToken(req, res) {
  const { params } = parseReq(req, revokeGitTokenSchema)
  const userId = SessionManager.getLoggedInUserId(req.session)
  const revoked = await Oauth2TokenManager.revokePersonalToken(
    userId,
    params.tokenId,
    { scope: GIT_BRIDGE_SCOPE }
  )
  if (!revoked) {
    return res.status(404).json({
      error: 'token_not_found',
      message: 'Git token not found',
    })
  }
  return res.sendStatus(204)
}

export default {
  ensureGitBridgeEnabled,
  tokenInfo: expressify(tokenInfo),
  listGitTokens: expressify(listGitTokens),
  createGitToken: expressify(createGitToken),
  revokeGitToken: expressify(revokeGitToken),
}
