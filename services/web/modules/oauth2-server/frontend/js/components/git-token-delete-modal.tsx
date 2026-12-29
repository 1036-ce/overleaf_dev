import { useTranslation } from 'react-i18next'
import OLButton from '@/shared/components/ol/ol-button'
import {
  OLModal,
  OLModalBody,
  OLModalFooter,
  OLModalHeader,
  OLModalTitle,
} from '@/shared/components/ol/ol-modal'
import { NormalizedGitToken } from '../api/git-tokens-api'

type GitTokenDeleteModalProps = {
  token: NormalizedGitToken | null
  isDeleting: boolean
  onCancel: () => void
  onConfirm: () => void
}

export function GitTokenDeleteModal({
  token,
  isDeleting,
  onCancel,
  onConfirm,
}: GitTokenDeleteModalProps) {
  const { t } = useTranslation()

  return (
    <OLModal show={token !== null} onHide={onCancel}>
      <OLModalHeader>
        <OLModalTitle>{t('delete_authentication_token')}</OLModalTitle>
      </OLModalHeader>
      <OLModalBody>
        {token ? (
          <>
            <p>{t('delete_authentication_token_info')}</p>
            <p className="mb-0">
              <code>{`${token.accessTokenPartial}...`}</code>
            </p>
          </>
        ) : null}
      </OLModalBody>
      <OLModalFooter>
        <OLButton
          type="button"
          variant="secondary"
          disabled={isDeleting}
          onClick={onCancel}
        >
          {t('cancel')}
        </OLButton>
        <OLButton
          type="button"
          variant="danger"
          isLoading={isDeleting}
          onClick={onConfirm}
        >
          {t('delete_token')}
        </OLButton>
      </OLModalFooter>
    </OLModal>
  )
}
