import { Trans, useTranslation } from 'react-i18next'
import OLButton from '@/shared/components/ol/ol-button'
import {
  OLModal,
  OLModalBody,
  OLModalFooter,
  OLModalHeader,
  OLModalTitle,
} from '@/shared/components/ol/ol-modal'
import { CreatedGitToken, GIT_TOKENS_HELP_URL } from '../api/git-tokens-api'
import { GitCopyButton } from './git-copy-button'

type GitTokenCreateModalProps = {
  token: CreatedGitToken | null
  onHide: () => void
}

export function GitTokenCreateModal({
  token,
  onHide,
}: GitTokenCreateModalProps) {
  const { t } = useTranslation()

  return (
    <OLModal show={token !== null} onHide={onHide}>
      <OLModalHeader>
        <OLModalTitle>{t('git_authentication_token')}</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        {token ? (
          <>
            <p>{t('git_authentication_token_create_modal_info_1')}</p>
            <div className="git-bridge-copy">
              <code data-testid="created-git-token">{token.accessToken}</code>
              <GitCopyButton
                content={token.accessToken}
                tooltipId="git-token-create-copy-tooltip"
                kind="icon"
                accessibilityLabel={t('copy')}
              />
            </div>
            <p>
              <Trans
                i18nKey="git_authentication_token_create_modal_info_2"
                components={[
                  // eslint-disable-next-line react/jsx-key
                  <strong />,
                  // eslint-disable-next-line jsx-a11y/anchor-has-content, react/jsx-key
                  <a
                    href={GIT_TOKENS_HELP_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                  />,
                ]}
              />
            </p>
          </>
        ) : null}
      </OLModalBody>
      <OLModalFooter>
        <OLButton type="button" variant="primary" onClick={onHide}>
          {t('close')}
        </OLButton>
      </OLModalFooter>
    </OLModal>
  )
}
