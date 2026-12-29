import type { TFunction } from 'i18next'
import type { AccessToken } from '@ol-types/settings-page'
import {
  FetchError,
  deleteJSON,
  getJSON,
  postJSON,
} from '@/infrastructure/fetch-json'

export const DEFAULT_MAX_GIT_TOKENS = 10
export const EXPIRING_SOON_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
export const GIT_INTEGRATION_HELP_URL =
  'https://www.overleaf.com/learn/how-to/Git_integration'
export const GIT_TOKENS_HELP_URL =
  'https://www.overleaf.com/learn/how-to/Git_integration_authentication_tokens'

const GIT_TOKENS_ENDPOINT = '/user/settings/oauth2/git-bridge/tokens'

export type ApiGitToken = {
  id: string
  accessTokenPartial: string
  scope?: string
  createdAt: string
  expiresAt?: string | null
  lastUsedAt?: string | null
}

export type NormalizedGitToken = {
  id: string
  accessTokenPartial: string
  createdAt: string
  expiresAt: string | null
  lastUsedAt: string | null
}

export type CreatedGitToken = NormalizedGitToken & {
  accessToken: string
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (value == null || value === '') {
    return null
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  return String(value)
}

export function normalizeMetaAccessToken(
  token: AccessToken
): NormalizedGitToken {
  return {
    id: String(token._id),
    accessTokenPartial: token.accessTokenPartial,
    createdAt: toIsoOrNull(token.createdAt) ?? '',
    expiresAt: toIsoOrNull(token.accessTokenExpiresAt),
    lastUsedAt: toIsoOrNull(token.lastUsedAt),
  }
}

export function normalizeApiGitToken(token: ApiGitToken): NormalizedGitToken {
  return {
    id: String(token.id),
    accessTokenPartial: token.accessTokenPartial,
    createdAt: toIsoOrNull(token.createdAt) ?? '',
    expiresAt: toIsoOrNull(token.expiresAt),
    lastUsedAt: toIsoOrNull(token.lastUsedAt),
  }
}

export function isTokenExpiringSoon(
  expiresAt: string | null,
  nowMs: number = Date.now()
): boolean {
  if (!expiresAt) {
    return false
  }
  const expiresMs = Date.parse(expiresAt)
  if (Number.isNaN(expiresMs)) {
    return false
  }
  return expiresMs <= nowMs + EXPIRING_SOON_WINDOW_MS
}

export function isTokenLimitError(error: unknown): boolean {
  if (!(error instanceof FetchError)) {
    return false
  }
  return (
    error.response?.status === 409 ||
    error.data?.error === 'token_limit_exceeded'
  )
}

export function isNotFoundError(error: unknown): boolean {
  return error instanceof FetchError && error.response?.status === 404
}

export function getGitTokenErrorMessage(error: unknown, t: TFunction): string {
  if (isTokenLimitError(error)) {
    return t('token_limit_reached')
  }
  if (error instanceof FetchError) {
    if (error.response?.status === 429) {
      return t('git_token_rate_limited')
    }
    return error.getUserFacingMessage()
  }
  return t('error_performing_request')
}

export async function listGitTokens(
  signal?: AbortSignal
): Promise<NormalizedGitToken[]> {
  const response = await getJSON<{ tokens?: ApiGitToken[] }>(
    GIT_TOKENS_ENDPOINT,
    { signal }
  )
  return (response?.tokens ?? []).map(normalizeApiGitToken)
}

export async function createGitToken(): Promise<CreatedGitToken> {
  const response = await postJSON<{
    token: ApiGitToken & { accessToken: string }
  }>(GIT_TOKENS_ENDPOINT, {
    body: {},
  })
  return {
    ...normalizeApiGitToken(response.token),
    accessToken: response.token.accessToken,
  }
}

export async function revokeGitToken(tokenId: string): Promise<void> {
  await deleteJSON(`${GIT_TOKENS_ENDPOINT}/${encodeURIComponent(tokenId)}`)
}
