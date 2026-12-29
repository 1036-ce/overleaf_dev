import { Fragment, useCallback, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import getMeta from '@/utils/meta'
import { formatDate } from '@/utils/dates'
import GitLogoOrange from '@/shared/svgs/git-logo-orange'
import OLButton from '@/shared/components/ol/ol-button'
import OLBadge from '@/shared/components/ol/ol-badge'
import OLCol from '@/shared/components/ol/ol-col'
import OLRow from '@/shared/components/ol/ol-row'
import Notification from '@/shared/components/notification'
import {
  CreatedGitToken,
  DEFAULT_MAX_GIT_TOKENS,
  GIT_INTEGRATION_HELP_URL,
  NormalizedGitToken,
  createGitToken,
  getGitTokenErrorMessage,
  isNotFoundError,
  isTokenExpiringSoon,
  isTokenLimitError,
  normalizeMetaAccessToken,
  revokeGitToken,
} from '../api/git-tokens-api'
import { GitTokenCreateModal } from './git-token-create-modal'
import { GitTokenDeleteModal } from './git-token-delete-modal'

const TOKEN_DATE_FORMAT = 'Do MMM YYYY'

function GitBridgeTokensWidget() {
  const { t } = useTranslation()
  const gitBridgeEnabled = Boolean(getMeta('ol-gitBridgeEnabled'))

  const [tokens, setTokens] = useState<NormalizedGitToken[]>(() => {
    const initialTokens = getMeta('ol-personalAccessTokens') ?? []
    return initialTokens.map(normalizeMetaAccessToken)
  })
  const [isCreating, setIsCreating] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [limitReached, setLimitReached] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [createdToken, setCreatedToken] = useState<CreatedGitToken | null>(null)
  const [tokenToDelete, setTokenToDelete] = useState<NormalizedGitToken | null>(
    null
  )

  const handleGenerateClick = useCallback(async () => {
    setErrorMessage(null)
    setIsCreating(true)
    try {
      const created = await createGitToken()
      const { accessToken: _plaintext, ...summary } = created
      setTokens(prev => [summary, ...prev])
      setLimitReached(false)
      setCreatedToken(created)
    } catch (error) {
      if (isTokenLimitError(error)) {
        setLimitReached(true)
      }
      setErrorMessage(getGitTokenErrorMessage(error, t))
    } finally {
      setIsCreating(false)
    }
  }, [t])

  const handleCloseCreateModal = useCallback(() => {
    setCreatedToken(null)
  }, [])

  const handleCancelDeleteModal = useCallback(() => {
    if (!isDeleting) {
      setTokenToDelete(null)
    }
  }, [isDeleting])

  const handleConfirmDelete = useCallback(async () => {
    if (!tokenToDelete) {
      return
    }
    const targetId = tokenToDelete.id
    setErrorMessage(null)
    setIsDeleting(true)
    try {
      await revokeGitToken(targetId)
      setTokens(prev => prev.filter(item => item.id !== targetId))
      setLimitReached(false)
      setTokenToDelete(null)
    } catch (error) {
      if (isNotFoundError(error)) {
        setTokens(prev => prev.filter(item => item.id !== targetId))
        setLimitReached(false)
        setTokenToDelete(null)
      } else {
        setErrorMessage(getGitTokenErrorMessage(error, t))
        setTokenToDelete(null)
      }
    } finally {
      setIsDeleting(false)
    }
  }, [t, tokenToDelete])

  if (!gitBridgeEnabled) {
    return null
  }

  const isAtLimit = limitReached || tokens.length >= DEFAULT_MAX_GIT_TOKENS

  return (
    <div className="settings-widget-container">
      <div className="linking-icon-fixed-position">
        <GitLogoOrange />
      </div>
      <div className="description-container">
        <div className="title-row">
          <h4 id="git-integration">{t('git_integration')}</h4>
        </div>
        <p className="small">
          <Trans
            i18nKey="git_integration_info"
            components={[
              // eslint-disable-next-line jsx-a11y/anchor-has-content, react/jsx-key
              <a
                href={GIT_INTEGRATION_HELP_URL}
                target="_blank"
                rel="noopener noreferrer"
              />,
            ]}
          />
        </p>

        <h5>{t('your_git_access_tokens')}</h5>
        <p className="small">{t('your_git_access_info')}</p>

        {tokens.length === 0 ? (
          <ul className="small">
            <li>{t('your_git_access_info_bullet_1')}</li>
            <li>{t('your_git_access_info_bullet_2')}</li>
            <li>
              <Trans
                i18nKey="your_git_access_info_bullet_3"
                components={[
                  // eslint-disable-next-line react/jsx-key
                  <strong />,
                ]}
              />
            </li>
            <li>{t('your_git_access_info_bullet_4')}</li>
            <li>{t('your_git_access_info_bullet_5')}</li>
          </ul>
        ) : (
          <div className="mb-3" data-testid="git-tokens-table">
            <OLRow>
              <OLCol sm={3} className="linking-git-bridge-table-cell">
                <div className="affiliations-table-cell">
                  <strong>{t('token')}</strong>
                </div>
              </OLCol>
              <OLCol sm={2} className="linking-git-bridge-table-cell">
                <div className="affiliations-table-cell">
                  <strong>{t('created')}</strong>
                </div>
              </OLCol>
              <OLCol sm={2} className="linking-git-bridge-table-cell">
                <div className="affiliations-table-cell">
                  <strong>{t('last_used')}</strong>
                </div>
              </OLCol>
              <OLCol sm={3} className="linking-git-bridge-table-cell">
                <div className="affiliations-table-cell">
                  <strong>{t('expires')}</strong>
                </div>
              </OLCol>
              <OLCol sm={2} className="linking-git-bridge-table-cell">
                <div className="affiliations-table-cell" />
              </OLCol>
            </OLRow>
            <div className="horizontal-divider" />
            {tokens.map(token => {
              const expiringSoon = isTokenExpiringSoon(token.expiresAt)
              const partialDisplay = `${token.accessTokenPartial}...`
              return (
                <Fragment key={token.id}>
                  <OLRow
                    className="align-items-center"
                    data-testid={`git-token-row-${token.id}`}
                  >
                    <OLCol sm={3} className="linking-git-bridge-table-cell">
                      <div className="affiliations-table-cell">
                        <code>{partialDisplay}</code>
                      </div>
                    </OLCol>
                    <OLCol sm={2} className="linking-git-bridge-table-cell">
                      <div className="affiliations-table-cell small">
                        {token.createdAt
                          ? formatDate(token.createdAt, TOKEN_DATE_FORMAT)
                          : '-'}
                      </div>
                    </OLCol>
                    <OLCol sm={2} className="linking-git-bridge-table-cell">
                      <div className="affiliations-table-cell small">
                        {token.lastUsedAt
                          ? formatDate(token.lastUsedAt, TOKEN_DATE_FORMAT)
                          : '-'}
                      </div>
                    </OLCol>
                    <OLCol sm={3} className="linking-git-bridge-table-cell">
                      <div className="affiliations-table-cell small d-flex flex-wrap align-items-center gap-2">
                        <span>
                          {token.expiresAt
                            ? formatDate(token.expiresAt, TOKEN_DATE_FORMAT)
                            : t('never_expires')}
                        </span>
                        {expiringSoon ? (
                          <OLBadge bg="warning">
                            {t('token_expiring_soon')}
                          </OLBadge>
                        ) : null}
                      </div>
                    </OLCol>
                    <OLCol sm={2} className="linking-git-bridge-table-cell">
                      <div className="affiliations-table-cell text-sm-end">
                        <OLButton
                          type="button"
                          variant="danger-ghost"
                          size="sm"
                          className="linking-git-bridge-revoke-button"
                          aria-label={`${t('delete_token')} ${partialDisplay}`}
                          onClick={() => {
                            setErrorMessage(null)
                            setTokenToDelete(token)
                          }}
                        >
                          {t('delete_token')}
                        </OLButton>
                      </div>
                    </OLCol>
                  </OLRow>
                  <div className="horizontal-divider" />
                </Fragment>
              )
            })}
          </div>
        )}

        {isAtLimit ? (
          <div className="notification-list mb-3">
            <Notification type="warning" content={t('token_limit_reached')} />
          </div>
        ) : null}

        {errorMessage && !(isAtLimit && errorMessage === t('token_limit_reached')) ? (
          <div className="notification-list mb-3">
            <Notification type="error" content={errorMessage} />
          </div>
        ) : null}

        <div>
          <OLButton
            type="button"
            variant="primary"
            isLoading={isCreating}
            disabled={isAtLimit || isCreating}
            onClick={() => {
              void handleGenerateClick()
            }}
          >
            {tokens.length > 0 ? t('add_another_token') : t('generate_token')}
          </OLButton>
        </div>
      </div>

      <GitTokenCreateModal
        token={createdToken}
        onHide={handleCloseCreateModal}
      />
      <GitTokenDeleteModal
        token={tokenToDelete}
        isDeleting={isDeleting}
        onCancel={handleCancelDeleteModal}
        onConfirm={() => {
          void handleConfirmDelete()
        }}
      />
    </div>
  )
}

export default GitBridgeTokensWidget
