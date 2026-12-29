import { useCallback, useContext, useState } from 'react'
import { useTranslation } from 'react-i18next'
import getMeta from '@/utils/meta'
import GitFork from '@/shared/svgs/git-fork'
import IntegrationCard from '@/features/integrations-panel/integration-card'
import { ProjectContext } from '@/shared/context/project-context'
import { IdeReactContext } from '@/features/ide-react/context/ide-react-context'
import { GitBridgeCloneModal } from './git-bridge-clone-modal'

function GitBridgeIntegration() {
  const { t } = useTranslation()
  const [showModal, setShowModal] = useState(false)

  const projectContext = useContext(ProjectContext)
  const ideReactContext = useContext(IdeReactContext)

  const gitBridgeEnabled = Boolean(getMeta('ol-gitBridgeEnabled'))
  const anonymous = Boolean(getMeta('ol-anonymous'))
  const isTokenMember = Boolean(getMeta('ol-isTokenMember'))
  const isRestrictedTokenMember = Boolean(getMeta('ol-isRestrictedTokenMember'))
  const projectId = projectContext?.projectId || getMeta('ol-project_id')
  const permissionsLevel = ideReactContext?.permissionsLevel

  const handleOpen = useCallback(() => {
    setShowModal(true)
  }, [])

  const handleClose = useCallback(() => {
    setShowModal(false)
  }, [])

  if (
    !gitBridgeEnabled ||
    anonymous ||
    isTokenMember ||
    isRestrictedTokenMember ||
    !projectId
  ) {
    return null
  }

  return (
    <>
      <IntegrationCard
        title={t('git')}
        description={t('git_clone_this_project')}
        icon={<GitFork />}
        showPaywallBadge={false}
        onClick={handleOpen}
      />
      <GitBridgeCloneModal
        show={showModal}
        projectId={projectId}
        permissionsLevel={permissionsLevel}
        onHide={handleClose}
      />
    </>
  )
}

export default GitBridgeIntegration
