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
import LinkingSection from '@/features/settings/components/linking-section'
import { UserProvider } from '@/shared/context/user-context'
import { SSOProvider } from '@/features/settings/context/sso-context'
import { SplitTestProvider } from '@/shared/context/split-test-context'
import GitBridgeTokensWidget from '../../frontend/js/components/git-bridge-tokens-widget'

const TOKENS_URL = '/user/settings/oauth2/git-bridge/tokens'

function renderLinkingSection() {
  return render(<LinkingSection />, {
    wrapper: ({ children }) => (
      <SplitTestProvider>
        <UserProvider>
          <SSOProvider>{children}</SSOProvider>
        </UserProvider>
      </SplitTestProvider>
    ),
  })
}

describe('<GitBridgeTokensWidget />', function () {
  let originalClipboard: Clipboard | undefined
  let originalExecCommand: Document['execCommand'] | undefined

  beforeEach(function () {
    window.metaAttributesCache.set('ol-user', {})
    window.metaAttributesCache.set('ol-csrfToken', 'test-csrf-token')
    window.metaAttributesCache.set('ol-gitBridgeEnabled', true)
    window.metaAttributesCache.set('ol-personalAccessTokens', [])
    window.metaAttributesCache.set('ol-hideLinkingWidgets', true)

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

    const { container } = render(<GitBridgeTokensWidget />)
    expect(container.innerHTML).to.equal('')
  })

  it('renders inside LinkingSection when git bridge is enabled', function () {
    renderLinkingSection()

    screen.getByText('Project synchronisation')
    screen.getByRole('heading', { name: 'Git integration' })
    screen.getByRole('button', { name: 'Generate token' })
  })

  it('renders empty state instructions and external help link when user has no tokens', function () {
    render(<GitBridgeTokensWidget />)

    screen.getByRole('heading', { name: 'Git integration' })
    screen.getByRole('heading', { name: 'Your Git authentication tokens' })
    screen.getByText('You can have up to 10 tokens.')
    const helpLink = screen.getByRole('link', {
      name: 'read our Git Integration help page',
    })
    expect(helpLink.getAttribute('href')).to.equal(
      'https://www.overleaf.com/learn/how-to/Git_integration'
    )
    expect(helpLink.getAttribute('target')).to.equal('_blank')
    expect(helpLink.getAttribute('rel')).to.equal('noopener noreferrer')
    screen.getByRole('button', { name: 'Generate token' })
  })

  it('renders existing tokens with permanent, expiring soon, and long-lived expiry states', function () {
    const soonDate = new Date(
      Date.now() + 10 * 24 * 60 * 60 * 1000
    ).toISOString()
    const laterDate = new Date(
      Date.now() + 180 * 24 * 60 * 60 * 1000
    ).toISOString()

    window.metaAttributesCache.set('ol-personalAccessTokens', [
      {
        _id: 'tok-perm',
        accessTokenPartial: 'olp_perm1234',
        createdAt: '2026-01-10T12:00:00.000Z',
        accessTokenExpiresAt: null,
        lastUsedAt: null,
      },
      {
        _id: 'tok-soon',
        accessTokenPartial: 'olp_soon5678',
        createdAt: '2026-01-11T12:00:00.000Z',
        accessTokenExpiresAt: soonDate,
        lastUsedAt: '2026-01-15T12:00:00.000Z',
      },
      {
        _id: 'tok-later',
        accessTokenPartial: 'olp_later999',
        createdAt: '2026-01-12T12:00:00.000Z',
        accessTokenExpiresAt: laterDate,
        lastUsedAt: null,
      },
    ])

    render(<GitBridgeTokensWidget />)

    const permRow = screen.getByTestId('git-token-row-tok-perm')
    within(permRow).getByText('olp_perm1234...')
    within(permRow).getByText('Never')
    within(permRow).getByText('-')
    expect(within(permRow).queryByText('Expiring soon')).to.not.exist

    const soonRow = screen.getByTestId('git-token-row-tok-soon')
    within(soonRow).getByText('olp_soon5678...')
    within(soonRow).getByText('Expiring soon')

    const laterRow = screen.getByTestId('git-token-row-tok-later')
    within(laterRow).getByText('olp_later999...')
    expect(within(laterRow).queryByText('Expiring soon')).to.not.exist

    screen.getByRole('button', { name: 'Add another token' })
  })

  it('creates a permanent token with CSRF header, reveals plaintext once, copies via clipboard, and clears secret on close', async function () {
    const writeTextStub = sinon.stub().resolves()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextStub },
    })

    fetchMock.post(TOKENS_URL, {
      status: 201,
      body: {
        token: {
          id: 'tok-new-1',
          accessToken: 'olp_newsecretvalue_1234567890',
          accessTokenPartial: 'olp_newsecre',
          scope: 'git_bridge',
          createdAt: '2026-02-01T10:00:00.000Z',
          expiresAt: null,
          lastUsedAt: null,
        },
      },
    })

    render(<GitBridgeTokensWidget />)

    fireEvent.click(screen.getByRole('button', { name: 'Generate token' }))

    const dialog = await screen.findByRole('dialog')
    within(dialog).getByText('olp_newsecretvalue_1234567890')

    const postCall = fetchMock.callHistory.lastCall(TOKENS_URL)
    expect(postCall).to.exist
    expect(postCall?.options.method?.toUpperCase()).to.equal('POST')
    const postHeaders = postCall?.options.headers as Record<string, string>
    expect(
      postHeaders?.['x-csrf-token'] ?? postHeaders?.['X-Csrf-Token']
    ).to.equal('test-csrf-token')
    expect(postCall?.options.body).to.equal('{}')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }))
    await waitFor(() => {
      expect(writeTextStub).to.have.been.calledOnceWith(
        'olp_newsecretvalue_1234567890'
      )
    })

    // Table updated immediately with masked token
    const row = screen.getByTestId('git-token-row-tok-new-1')
    within(row).getByText('olp_newsecre...')
    within(row).getByText('Never')

    // Closing reveal modal wipes plaintext secret from DOM
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => {
      expect(screen.queryByText('olp_newsecretvalue_1234567890')).to.not.exist
    })
    screen.getByTestId('git-token-row-tok-new-1')
  })

  it('falls back to document.execCommand copy when navigator.clipboard is unavailable', async function () {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    })
    const execCommandStub = sinon.stub().returns(true)
    document.execCommand = execCommandStub

    fetchMock.post(TOKENS_URL, {
      status: 201,
      body: {
        token: {
          id: 'tok-fallback',
          accessToken: 'olp_http_fallback_secret',
          accessTokenPartial: 'olp_http_fal',
          createdAt: '2026-02-01T10:00:00.000Z',
          expiresAt: null,
          lastUsedAt: null,
        },
      },
    })

    render(<GitBridgeTokensWidget />)
    fireEvent.click(screen.getByRole('button', { name: 'Generate token' }))

    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }))

    await waitFor(() => {
      expect(execCommandStub).to.have.been.calledOnceWith('copy')
    })
  })

  it('confirms before revoking a token and supports cancelling without deleting', async function () {
    window.metaAttributesCache.set('ol-personalAccessTokens', [
      {
        _id: 'tok-del',
        accessTokenPartial: 'olp_delete12',
        createdAt: '2026-01-10T12:00:00.000Z',
        accessTokenExpiresAt: null,
        lastUsedAt: null,
      },
    ])

    fetchMock.delete(`${TOKENS_URL}/tok-del`, { status: 204 })

    render(<GitBridgeTokensWidget />)

    // Open delete modal and cancel
    fireEvent.click(
      screen.getByRole('button', { name: 'Delete token olp_delete12...' })
    )
    let dialog = await screen.findByRole('dialog')
    within(dialog).getByText('Delete Authentication token')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).to.not.exist
    })
    expect(fetchMock.callHistory.calls()).to.have.lengthOf(0)
    screen.getByTestId('git-token-row-tok-del')

    // Reopen and confirm deletion
    fireEvent.click(
      screen.getByRole('button', { name: 'Delete token olp_delete12...' })
    )
    dialog = await screen.findByRole('dialog')
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Delete token' })
    )

    await waitFor(() => {
      expect(screen.queryByTestId('git-token-row-tok-del')).to.not.exist
    })
    const deleteCall = fetchMock.callHistory.lastCall(`${TOKENS_URL}/tok-del`)
    expect(deleteCall).to.exist
    expect(deleteCall?.options.method?.toUpperCase()).to.equal('DELETE')
    const deleteHeaders = deleteCall?.options.headers as Record<string, string>
    expect(
      deleteHeaders?.['x-csrf-token'] ?? deleteHeaders?.['X-Csrf-Token']
    ).to.equal('test-csrf-token')
  })

  it('disables token generation and displays warning when 10 tokens exist', function () {
    const tenTokens = Array.from({ length: 10 }, (_, idx) => ({
      _id: `tok-${idx}`,
      accessTokenPartial: `olp_tok0000${idx}`,
      createdAt: '2026-01-10T12:00:00.000Z',
      accessTokenExpiresAt: null,
      lastUsedAt: null,
    }))
    window.metaAttributesCache.set('ol-personalAccessTokens', tenTokens)

    render(<GitBridgeTokensWidget />)

    screen.getByText(
      'You’ve reached the 10 token limit. To generate a new authentication token, please delete an existing one.'
    )
    const button = screen.getByRole('button', {
      name: 'Add another token',
    }) as HTMLButtonElement
    expect(button.disabled).to.equal(true)
  })

  it('handles 409 limit conflict and 429 rate-limit errors gracefully without losing existing tokens', async function () {
    window.metaAttributesCache.set('ol-personalAccessTokens', [
      {
        _id: 'tok-keep',
        accessTokenPartial: 'olp_keep0001',
        createdAt: '2026-01-10T12:00:00.000Z',
        accessTokenExpiresAt: null,
        lastUsedAt: null,
      },
    ])

    fetchMock.post(
      TOKENS_URL,
      { status: 429, body: { error: 'rate_limit' } },
      { repeat: 1 }
    )
    fetchMock.post(TOKENS_URL, {
      status: 409,
      body: { error: 'token_limit_exceeded' },
    })

    render(<GitBridgeTokensWidget />)

    // First attempt hits 429
    fireEvent.click(screen.getByRole('button', { name: 'Add another token' }))
    await screen.findByText(
      'Too many token requests. Please wait a moment and try again.'
    )
    screen.getByTestId('git-token-row-tok-keep')

    // Second attempt hits 409 -> switches to limit reached state
    fireEvent.click(screen.getByRole('button', { name: 'Add another token' }))
    await screen.findByText(
      'You’ve reached the 10 token limit. To generate a new authentication token, please delete an existing one.'
    )
    const button = screen.getByRole('button', {
      name: 'Add another token',
    }) as HTMLButtonElement
    expect(button.disabled).to.equal(true)
    screen.getByTestId('git-token-row-tok-keep')
  })
})
