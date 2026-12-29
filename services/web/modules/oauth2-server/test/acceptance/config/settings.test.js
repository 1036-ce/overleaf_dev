const base = require(process.env.BASE_CONFIG)

module.exports = base.mergeWith({
  allowPublicAccess: true,
  recaptcha: {
    siteKey: '',
  },
  enableGitBridge: true,
  gitBridgePublicBaseUrl: 'http://127.0.0.1:23000/git',
  oauth2Server: {
    maxTokensPerUser: 3,
    accessTokenEncryptorOptions: {
      cipherLabel: '2026.1-v3',
      cipherPasswords: {
        '2026.1-v3': 'acceptance-test-oauth-token-secret-32-chars!!',
      },
    },
  },
  test: {
    counterInit: 250000,
  },
})
