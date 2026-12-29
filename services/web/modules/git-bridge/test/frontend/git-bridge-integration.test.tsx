import { expect } from 'chai'
import sinon from 'sinon'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import fetchMock from 'fetch-mock'
import IntegrationsPanel from '@/features/integrations-panel/integrations-panel'
import { IdeReactContext } from '@/features/ide-react/context/ide-react-context'
import { RailProvider } from '@/features/ide-react/context/rail-context'
import { ProjectProvider } from '@/shared/context/project-context'
import type { PermissionsLevel } from '@/features/ide-react/types/permissions'
import GitBridgeIntegration from '../../frontend/js/components/git-bridge-integration'

const TOKENS_URL = '/user/settings/oauth2/git-bridge/tokens'
const PROJECT_ID = '507f1f77bcf86cd799439011'

function renderWithEditorContext(
  ui: React.ReactElement,
  permissionsLevel: PermissionsLevel = 'owner'
) {
  const ideContextValue = {
    projectId: PROJECT_ID,
    eventEmitter: {} as any,
    startedFreeTrial: false,
    setStartedFreeTrial: () => {},
    reportError: () => {},
    projectJoined: true,
    permissionsLevel,
    setPermissionsLevel: () => {},
    outOfSync: false,
    setOutOfSync: () => {},
  }

  return render(
    <ProjectProvider>
      <IdeReactContext.Provider value={ideContextValue}>
        <RailProvider>{ui}</RailProvider>
      </IdeReactContext.Provider>
    </ProjectProvider>
  )
}

describe('<GitBridgeIntegration />', function () {
  let originalClipboard: Clipboard | undefined
  let originalExecCommand: Document['execCommand'] | undefined

  beforeEach(function () {
    window.metaAttributesCache.set('ol-project_id', PROJECT_ID)
    window.metaAttributesCache.set('ol-csrfToken', 'editor-csrf-token')
    window.metaAttributesCache.set('ol-gitBridgeEnabled', true)
    window.metaAttributesCache.set(
      'ol-gitBridgePublicBaseUrl',
      'https://overleaf.example.com/git/'
    )
    window.metaAttributesCache.set('ol-anonymous', false)
    window.metaAttributesCache.set('ol-isTokenMember', false)
    window.metaAttributesCache.set('ol-isRestrictedTokenMember', false)
    window.metaAttributesCache.set('ol-ExposedSettings', {
      appName: 'Overleaf',
    })

    originalClipboard = navigator.clipboard
    originalExecCommand = document.execCommand
  })

  afterEach(function () {
    fetchMock.removeRoutes().clearHistory()
    sinon.restore()

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    })
    if (originalExecCommand !== undefined) {
      document.execCommand = originalExecCommand
    } else {
      delete (document as Partial<Document>).execCommand
    }
  })

  it('renders nothing when git bridge is disabled', function () {
    window.metaAttributesCache.set('ol-gitBridgeEnabled', false)

    renderWithEditorContext(<GitBridgeIntegration />)
    expect(screen.queryByRole('button', { name: /Git/ })).to.not.exist
  })

  it('hides the Git card for anonymous and link-sharing-only visitors', function () {
    window.metaAttributesCache.set('ol-anonymous', true)
    const { unmount } = renderWithEditorContext(<GitBridgeIntegration />)
    expect(screen.queryByRole('button', { name: /Git/ })).to.not.exist
    unmount()

    window.metaAttributesCache.set('ol-anonymous', false)
    window.metaAttributesCache.set('ol-isTokenMember', true)
    const { unmount: unmountToken } = renderWithEditorContext(
      <GitBridgeIntegration />
    )
    expect(screen.queryByRole('button', { name: /Git/ })).to.not.exist
    unmountToken()

    window.metaAttributesCache.set('ol-isTokenMember', false)
    window.metaAttributesCache.set('ol-isRestrictedTokenMember', true)
    renderWithEditorContext(<GitBridgeIntegration />)
    expect(screen.queryByRole('button', { name: /Git/ })).to.not.exist
  })

  it('renders inside IntegrationsPanel and displays normalized clone command with copy support', async function () {
    const writeTextStub = sinon.stub().resolves()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextStub },
    })

    fetchMock.get(TOKENS_URL, { status: 200, body: { tokens: [] } })

    renderWithEditorContext(<IntegrationsPanel />, 'owner')

    fireEvent.click(screen.getByRole('button', { name: /Git/ }))

    const dialog = await screen.findByRole('dialog')
    const expectedCommand = `git clone https://overleaf.example.com/git/${PROJECT_ID}`
    within(dialog).getByText(expectedCommand)

    // Owner should not see read-only or review notices
    expect(within(dialog).queryByText(/read-only access/)).to.not.exist
    expect(within(dialog).queryByText(/review access/)).to.not.exist

    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Git clone project command' })
    )
    await waitFor(() => {
      expect(writeTextStub).to.have.been.calledOnceWith(expectedCommand)
    })

    // Empty state guidance appears after GET resolves
    await within(dialog).findByRole('button', { name: 'Generate token' })
    const helpLink = within(dialog).getByRole('link', {
      name: 'Learn more about Git integration authentication tokens.',
    })
    expect(helpLink.getAttribute('href')).to.equal(
      'https://www.overleaf.com/learn/how-to/Git_integration_authentication_tokens'
    )
    expect(helpLink.getAttribute('target')).to.equal('_blank')
    expect(helpLink.getAttribute('rel')).to.equal('noopener noreferrer')
  })

  it('displays read-only and review notices for readOnly and review collaborators', async function () {
    fetchMock.get(TOKENS_URL, { status: 200, body: { tokens: [] } })

    const { unmount } = renderWithEditorContext(
      <GitBridgeIntegration />,
      'readOnly'
    )
    fireEvent.click(screen.getByRole('button', { name: /Git/ }))
    let dialog = await screen.findByRole('dialog')
    within(dialog).getByText(/You have read-only access to this project\./)
    unmount()

    renderWithEditorContext(<GitBridgeIntegration />, 'review')
    fireEvent.click(screen.getByRole('button', { name: /Git/ }))
    dialog = await screen.findByRole('dialog')
    within(dialog).getByText(/You have review access to this project\./)
  })

  it('renders has_tokens state and supports inline token generation with secret wipe on close', async function () {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    })
    const execCommandStub = sinon.stub().returns(true)
    document.execCommand = execCommandStub

    fetchMock.get(TOKENS_URL, {
      status: 200,
      body: {
        tokens: [
          {
            id: 'tok-existing',
            accessTokenPartial: 'olp_existing',
            createdAt: '2026-01-01T00:00:00.000Z',
            expiresAt: null,
            lastUsedAt: null,
          },
        ],
      },
    })
    fetchMock.post(TOKENS_URL, {
      status: 201,
      body: {
        token: {
          id: 'tok-modal-new',
          accessToken: 'olp_modal_secret_value_999',
          accessTokenPartial: 'olp_modal_se',
          createdAt: '2026-02-01T00:00:00.000Z',
          expiresAt: null,
          lastUsedAt: null,
        },
      },
    })

    renderWithEditorContext(<GitBridgeIntegration />, 'readAndWrite')
    fireEvent.click(screen.getByRole('button', { name: /Git/ }))

    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText(
      /you can use a previously generated Git authentication token/
    )
    const settingsLink = within(dialog).getByRole('link', {
      name: 'Account settings',
    })
    expect(settingsLink.getAttribute('href')).to.equal('/user/settings')

    // Click inline Generate token
    fireEvent.click(within(dialog).getByRole('button', { name: 'Generate token' }))

    await within(dialog).findByText('olp_modal_secret_value_999')
    const postCall = fetchMock.callHistory.lastCall(TOKENS_URL, {
      method: 'post',
    })
    expect(postCall).to.exist
    const postHeaders = postCall?.options.headers as Record<string, string>
    expect(
      postHeaders?.['x-csrf-token'] ?? postHeaders?.['X-Csrf-Token']
    ).to.equal('editor-csrf-token')

    // Copy via HTTP fallback
    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }))
    await waitFor(() => {
      expect(execCommandStub).to.have.been.calledOnceWith('copy')
    })

    // Close modal -> plaintext token wiped
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => {
      expect(screen.queryByText('olp_modal_secret_value_999')).to.not.exist
    })

    // Reopen modal -> plaintext still gone, fresh GET triggers
    fireEvent.click(screen.getByRole('button', { name: /Git/ }))
    const reopenedDialog = await screen.findByRole('dialog')
    await within(reopenedDialog).findByText(
      /you can use a previously generated Git authentication token/
    )
    expect(within(reopenedDialog).queryByText('olp_modal_secret_value_999')).to
      .not.exist
  })

  it('disables token generation when user has reached the 10-token limit', async function () {
    const tenTokens = Array.from({ length: 10 }, (_, idx) => ({
      id: `tok-${idx}`,
      accessTokenPartial: `olp_tok0000${idx}`,
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: null,
      lastUsedAt: null,
    }))
    fetchMock.get(TOKENS_URL, { status: 200, body: { tokens: tenTokens } })

    renderWithEditorContext(<GitBridgeIntegration />, 'owner')
    fireEvent.click(screen.getByRole('button', { name: /Git/ }))

    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText(
      'You’ve reached the 10 token limit. To generate a new authentication token, please delete an existing one.'
    )
    const generateBtn = within(dialog).getByRole('button', {
      name: 'Generate token',
    }) as HTMLButtonElement
    expect(generateBtn.disabled).to.equal(true)
    expect(
      within(dialog)
        .getByRole('link', { name: 'Account settings' })
        .getAttribute('href')
    ).to.equal('/user/settings')
  })

  it('shows error state and allows retry while keeping clone command usable', async function () {
    fetchMock.get(TOKENS_URL, { status: 500, body: {} }, { repeat: 1 })
    fetchMock.get(TOKENS_URL, { status: 200, body: { tokens: [] } })

    renderWithEditorContext(<GitBridgeIntegration />, 'owner')
    fireEvent.click(screen.getByRole('button', { name: /Git/ }))

    const dialog = await screen.findByRole('dialog')
    within(dialog).getByTestId('git-clone-command')

    const retryBtn = await within(dialog).findByRole('button', {
      name: 'Please try again',
    })
    fireEvent.click(retryBtn)

    await within(dialog).findByRole('button', { name: 'Generate token' })
  })
})
