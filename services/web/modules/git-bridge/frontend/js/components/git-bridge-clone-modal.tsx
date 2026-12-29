import { useCallback, useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import getMeta from '@/utils/meta'
import OLButton from '@/shared/components/ol/ol-button'
import {
  OLModal,
  OLModalBody,
  OLModalFooter,
  OLModalHeader,
  OLModalTitle,
} from '@/shared/components/ol/ol-modal'
import Notification from '@/shared/components/notification'
import LoadingSpinner from '@/shared/components/loading-spinner'
import type { PermissionsLevel } from '@/features/ide-react/types/permissions'
import {
  CreatedGitToken,
  DEFAULT_MAX_GIT_TOKENS,
  GIT_TOKENS_HELP_URL,
  createGitToken,
  getGitTokenErrorMessage,
  isTokenLimitError,
  listGitTokens,
} from '../../../../oauth2-server/frontend/js/api/git-tokens-api'
import { GitCopyButton } from '../../../../oauth2-server/frontend/js/components/git-copy-button'

type TokenSectionStatus =
  | 'loading'
  | 'empty'
  | 'has_tokens'
  | 'limit_reached'
  | 'generated'
  | 'error'

export type GitBridgeCloneModalProps = {
  show: boolean
  projectId: string
  permissionsLevel?: PermissionsLevel
  onHide: () => void
}

function buildCloneCommand(projectId: string): string {
  const configuredBaseUrl = getMeta('ol-gitBridgePublicBaseUrl')
  const fallbackBaseUrl =
    typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}/git`
      : '/git'
  const baseUrl = (configuredBaseUrl || fallbackBaseUrl).replace(/\/+$/, '')
  return `git clone ${baseUrl}/${projectId}`
}

export function GitBridgeCloneModal({
  show,
  projectId,
  permissionsLevel,
  onHide,
}: GitBridgeCloneModalProps) {
  const { t } = useTranslation()
  const appName = getMeta('ol-ExposedSettings')?.appName || 'Overleaf'
  const cloneCommand = buildCloneCommand(projectId)

  const [status, setStatus] = useState<TokenSectionStatus>('loading')
  const [isGenerating, setIsGenerating] = useState(false)
  const [generatedToken, setGeneratedToken] = useState<CreatedGitToken | null>(
    null
  )
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)

  const isOpenRef = useRef(show)
  isOpenRef.current = show

  useEffect(() => {
    if (!show) {
      setGeneratedToken(null)
      setErrorMessage(null)
      setIsGenerating(false)
      setStatus('loading')
      return
    }

    const abortController = new AbortController()
    setStatus('loading')
    setErrorMessage(null)
    setGeneratedToken(null)

    listGitTokens(abortController.signal)
      .then(tokens => {
        if (abortController.signal.aborted || !isOpenRef.current) {
          return
        }
        if (tokens.length === 0) {
          setStatus('empty')
        } else if (tokens.length >= DEFAULT_MAX_GIT_TOKENS) {
          setStatus('limit_reached')
        } else {
          setStatus('has_tokens')
        }
      })
      .catch(error => {
        if (
          abortController.signal.aborted ||
          !isOpenRef.current ||
          (error as { name?: string })?.name === 'AbortError'
        ) {
          return
        }
        setErrorMessage(getGitTokenErrorMessage(error, t))
        setStatus('error')
      })

    return () => {
      abortController.abort()
    }
  }, [show, reloadNonce, t])

  const handleGenerateToken = useCallback(async () => {
    setErrorMessage(null)
    setIsGenerating(true)
    try {
      const created = await createGitToken()
      if (!isOpenRef.current) {
        return
      }
      setGeneratedToken(created)
      setStatus('generated')
    } catch (error) {
      if (!isOpenRef.current) {
        return
      }
      if (isTokenLimitError(error)) {
        setStatus('limit_reached')
        setErrorMessage(null)
      } else {
        setErrorMessage(getGitTokenErrorMessage(error, t))
      }
    } finally {
      if (isOpenRef.current) {
        setIsGenerating(false)
      }
    }
  }, [t])

  const handleRetryLoad = useCallback(() => {
    setReloadNonce(prev => prev + 1)
  }, [])

  return (
    <OLModal show={show} onHide={onHide}>
      <OLModalHeader>
        <OLModalTitle>{t('git_integration')}</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        {permissionsLevel === 'readOnly' ? (
          <div className="notification-list mb-3">
            <Notification
              type="info"
              content={
                <Trans
                  i18nKey="git_bridge_modal_read_only"
                  values={{ appName }}
                  components={{ strong: <strong /> }}
                />
              }
            />
          </div>
        ) : null}

        {permissionsLevel === 'review' ? (
          <div className="notification-list mb-3">
            <Notification
              type="info"
              content={
                <Trans
                  i18nKey="git_bridge_modal_review_access"
                  values={{ appName }}
                  components={[
                    // eslint-disable-next-line react/jsx-key
                    <strong />,
                  ]}
                />
              }
            />
          </div>
        ) : null}

        <p>{t('git_bridge_modal_git_clone_your_project')}</p>

        <div className="git-bridge-copy">
          <code data-testid="git-clone-command">{cloneCommand}</code>
          <GitCopyButton
            content={cloneCommand}
            tooltipId="git-bridge-clone-copy-tooltip"
            kind="icon"
            accessibilityLabel={t('git_clone_project_command')}
          />
        </div>

        <div
          className="git-bridge-optional-tokens"
          data-testid="git-bridge-modal-tokens-section"
        >
          <div className="git-bridge-optional-tokens-header">
            {t('git_authentication_token')}
          </div>

          {status === 'loading' ? (
            <div className="py-2">
              <LoadingSpinner size="sm" />
            </div>
          ) : null}

          {status === 'empty' ? (
            <>
              <p>
                <Trans
                  i18nKey="git_bridge_modal_click_generate"
                  components={{ strong: <strong /> }}
                />
              </p>
              {errorMessage ? (
                <div className="notification-list mb-3">
                  <Notification type="error" content={errorMessage} />
                </div>
              ) : null}
              <div className="git-bridge-optional-tokens-actions d-flex align-items-center gap-3">
                <OLButton
                  type="button"
                  variant="primary"
                  isLoading={isGenerating}
                  onClick={() => {
                    void handleGenerateToken()
                  }}
                >
                  {t('generate_token')}
                </OLButton>
                <a href="/user/settings">{t('account_settings')}</a>
              </div>
            </>
          ) : null}

          {status === 'has_tokens' ? (
            <>
              <p>
                <Trans
                  i18nKey="git_bridge_modal_use_previous_token"
                  components={[
                    // eslint-disable-next-line jsx-a11y/anchor-has-content, react/jsx-key
                    <a
                      href={GIT_TOKENS_HELP_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                    />,
                  ]}
                />
              </p>
              {errorMessage ? (
                <div className="notification-list mb-3">
                  <Notification type="error" content={errorMessage} />
                </div>
              ) : null}
              <div className="git-bridge-optional-tokens-actions d-flex align-items-center gap-3">
                <OLButton
                  type="button"
                  variant="secondary"
                  isLoading={isGenerating}
                  onClick={() => {
                    void handleGenerateToken()
                  }}
                >
                  {t('generate_token')}
                </OLButton>
                <a href="/user/settings">{t('account_settings')}</a>
              </div>
            </>
          ) : null}

          {status === 'limit_reached' ? (
            <>
              <div className="notification-list mb-3">
                <Notification
                  type="warning"
                  content={t('token_limit_reached')}
                />
              </div>
              <div className="git-bridge-optional-tokens-actions d-flex align-items-center gap-3">
                <OLButton type="button" variant="secondary" disabled>
                  {t('generate_token')}
                </OLButton>
                <a href="/user/settings">{t('account_settings')}</a>
              </div>
            </>
          ) : null}

          {status === 'generated' && generatedToken ? (
            <>
              <p>{t('git_bridge_modal_enter_authentication_token')}</p>
              <div className="git-bridge-copy">
                <code data-testid="modal-generated-git-token">
                  {generatedToken.accessToken}
                </code>
                <GitCopyButton
                  content={generatedToken.accessToken}
                  tooltipId="git-bridge-modal-token-copy-tooltip"
                  kind="icon"
                  accessibilityLabel={t('copy')}
                />
              </div>
              <p>
                <Trans
                  i18nKey="git_bridge_modal_see_once"
                  components={[
                    // eslint-disable-next-line jsx-a11y/anchor-has-content, react/jsx-key
                    <a
                      href={GIT_TOKENS_HELP_URL}
                      target="_blank"
                      rel="noopener noreferrer"
                    />,
                  ]}
                />
              </p>
              <div className="git-bridge-optional-tokens-actions">
                <a href="/user/settings">{t('account_settings')}</a>
              </div>
            </>
          ) : null}

          {status === 'error' ? (
            <>
              <div className="notification-list mb-3">
                <Notification
                  type="error"
                  content={errorMessage ?? t('error_performing_request')}
                />
              </div>
              <div className="git-bridge-optional-tokens-actions d-flex align-items-center gap-3">
                <OLButton
                  type="button"
                  variant="secondary"
                  onClick={handleRetryLoad}
                >
                  {t('try_again')}
                </OLButton>
                <a href="/user/settings">{t('account_settings')}</a>
              </div>
            </>
          ) : null}
        </div>
      </OLModalBody>
      <OLModalFooter className="justify-content-between">
        <a
          href={GIT_TOKENS_HELP_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('git_bridge_modal_learn_more_about_authentication_tokens')}
        </a>
        <OLButton type="button" variant="primary" onClick={onHide}>
          {t('close')}
        </OLButton>
      </OLModalFooter>
    </OLModal>
  )
}
