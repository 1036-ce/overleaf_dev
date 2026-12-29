export type AccessToken = {
  _id: string
  accessTokenPartial: string
  createdAt: Date | string
  accessTokenExpiresAt: Date | string | null
  lastUsedAt?: Date | string | null
}

export type SAMLError = {
  translatedMessage?: string
  message?: string
  tryAgain?: boolean
  name?: string
}

export type InstitutionLink = {
  universityName: string
  hasEntitlement?: boolean
}
