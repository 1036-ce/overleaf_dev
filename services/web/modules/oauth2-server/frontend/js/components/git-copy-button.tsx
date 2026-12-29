import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import OLButton from '@/shared/components/ol/ol-button'
import OLTooltip from '@/shared/components/ol/ol-tooltip'
import OLIconButton from '@/shared/components/ol/ol-icon-button'
import MaterialIcon from '@/shared/components/material-icon'

function copyViaExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) {
    return false
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-9999px'
  textarea.style.left = '-9999px'
  textarea.style.opacity = '0'

  const activeElement = document.activeElement as HTMLElement | null
  document.body.appendChild(textarea)
  try {
    textarea.focus()
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    return typeof document.execCommand === 'function'
      ? document.execCommand('copy')
      : false
  } catch {
    return false
  } finally {
    document.body.removeChild(textarea)
    if (activeElement && typeof activeElement.focus === 'function') {
      activeElement.focus()
    }
  }
}

export async function copyTextWithFallback(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback (e.g. non-secure HTTP LAN origins)
    }
  }
  return copyViaExecCommand(text)
}

export type GitCopyButtonProps = {
  content: string
  tooltipId: string
  kind?: 'text' | 'icon' | 'button'
  accessibilityLabel?: string
  onCopied?: () => void
}

export const GitCopyButton = memo<GitCopyButtonProps>(
  ({ content, tooltipId, kind = 'icon', accessibilityLabel, onCopied }) => {
    const { t } = useTranslation()
    const [copied, setCopied] = useState(false)
    const timerRef = useRef<number | null>(null)

    useEffect(() => {
      return () => {
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current)
        }
      }
    }, [])

    const handleClick = useCallback(() => {
      void copyTextWithFallback(content).then(ok => {
        if (!ok) {
          return
        }
        setCopied(true)
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current)
        }
        timerRef.current = window.setTimeout(() => {
          setCopied(false)
          timerRef.current = null
        }, 1500)
        onCopied?.()
      })
    }, [content, onCopied])

    const label = accessibilityLabel ?? t('copy')

    return (
      <OLTooltip
        id={tooltipId}
        description={copied ? `${t('copied')}!` : t('copy')}
        overlayProps={{ delay: copied ? 1000 : 250 }}
      >
        {kind === 'text' ? (
          <OLButton
            type="button"
            onClick={handleClick}
            size="sm"
            variant="secondary"
            className="copy-button"
            aria-label={label}
          >
            {copied ? t('copied') : t('copy')}
          </OLButton>
        ) : kind === 'button' ? (
          <OLButton
            type="button"
            onClick={handleClick}
            size="sm"
            variant="ghost"
            className="copy-button copy-button-ghost"
            aria-label={label}
          >
            {copied ? (
              <MaterialIcon type="check" />
            ) : (
              <MaterialIcon type="content_copy" unfilled />
            )}
            {copied ? t('copied') : t('copy')}
          </OLButton>
        ) : (
          <OLIconButton
            type="button"
            onClick={handleClick}
            variant="link"
            size="sm"
            accessibilityLabel={label}
            className="copy-button"
            icon={copied ? 'check' : 'content_copy'}
          />
        )}
      </OLTooltip>
    )
  }
)

GitCopyButton.displayName = 'GitCopyButton'
