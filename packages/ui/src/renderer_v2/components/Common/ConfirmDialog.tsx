import React from 'react'
import { createPortal } from 'react-dom'
import { Loader2, X } from 'lucide-react'
import './confirmDialog.scss'

interface ConfirmDialogProps {
  open: boolean
  title: string
  message: string
  confirmText: string
  cancelText: string
  danger?: boolean
  loading?: boolean
  secondaryText?: string
  secondaryDanger?: boolean
  /**
   * Where the keyboard goes when the dialog opens: `safe` (default) focuses Cancel for a destructive confirm and the
   * confirm otherwise; `cancel` focuses Cancel (a confirm that discards something without looking destructive);
   * `none` leaves it where it is, for dialogs that open by themselves (an update notice) while the user may be typing
   * elsewhere. Over another dialog in use it focuses Cancel: the next Enter is meant for the other one.
   */
  initialFocus?: 'safe' | 'cancel' | 'none'
  /** Escape, where it is not the answer Cancel: it can be meant for what the user is typing in. */
  onEscape?: () => void
  onConfirm: () => void
  onSecondary?: () => void
  onCancel: () => void
}

export function ConfirmDialog(props: ConfirmDialogProps): React.ReactElement | null {
  return props.open ? <OpenConfirmDialog {...props} /> : null
}

// open dialogs, newest last; the keyboard is answered by one of them (keyOwner)
const openDialogs: Array<{ overlay: () => HTMLElement | null }> = []

/** The dialog that answers a key: the one holding the focus, else (focus nowhere) the newest. */
const keyOwner = (): (typeof openDialogs)[number] | undefined => {
  const active = document.activeElement
  if (!active || active === document.body) return openDialogs[openDialogs.length - 1]
  for (let index = openDialogs.length - 1; index >= 0; index -= 1) {
    if (openDialogs[index].overlay()?.contains(active)) return openDialogs[index]
  }
  return undefined
}

/**
 * The open dialog takes the keyboard (unless `initialFocus` is `none`): its safe choice is focused, Tab moves between
 * its buttons, Escape cancels, and focus goes back to what had it (a menu's opener, a button) when it closes. Keys
 * are answered by the dialog holding the focus, or, with the focus nowhere, by the newest dialog.
 */
function OpenConfirmDialog(props: ConfirmDialogProps): React.ReactElement {
  const overlayRef = React.useRef<HTMLDivElement | null>(null)
  const cardRef = React.useRef<HTMLDivElement | null>(null)
  const cancelRef = React.useRef<HTMLButtonElement | null>(null)
  const confirmRef = React.useRef<HTMLButtonElement | null>(null)
  const latest = React.useRef(props)
  latest.current = props

  React.useEffect(() => {
    const token = { overlay: () => overlayRef.current }
    openDialogs.push(token)
    // read once mounted: a menu that opened the dialog has closed and given focus back to its own opener by now
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    // a dialog opening over one the user is in takes the keyboard anyway: the one on top is the one keys act on
    const overAnotherInUse = openDialogs.some(
      (other) => other !== token && !!other.overlay()?.contains(document.activeElement)
    )
    const takesFocus = props.initialFocus !== 'none' || overAnotherInUse
    const focusSafeChoice = () =>
      (props.danger || (props.initialFocus ?? 'safe') !== 'safe' ? cancelRef.current : confirmRef.current)?.focus({
        preventScroll: true
      })
    if (takesFocus) focusSafeChoice()
    const escape = () => (latest.current.onEscape ?? latest.current.onCancel)()
    const onKeyDown = (event: KeyboardEvent) => {
      const owner = keyOwner()
      // focus behind every dialog (a dialog opened by itself while the user typed elsewhere): the newest one still
      // answers Escape (it closes) and Tab (it takes the keyboard); other keys go where they were typed
      if (!owner) {
        if (openDialogs[openDialogs.length - 1] !== token) return
        if (event.key === 'Tab' || (event.key === 'Escape' && !latest.current.loading)) {
          event.preventDefault()
          event.stopImmediatePropagation()
          // Tab can be meant for what the user is typing in, and so would be the Enter after it: no button gets it then
          if (event.key === 'Tab' && props.initialFocus === 'none') cardRef.current?.focus({ preventScroll: true })
          else if (event.key === 'Tab') focusSafeChoice()
          else escape()
        }
        return
      }
      // a dialog that did not take the keyboard (opened by itself) leaves it to the one the user is in
      if (owner !== token) return
      // the dialog is modal: its keys reach no other handler (the panel it is rendered from would act on them: paste,
      // find); its buttons still act on Enter and Space, which are their default actions
      event.stopPropagation()
      // Tab stays in the dialog: it moves between its buttons
      if (event.key === 'Tab') {
        const buttons = Array.from(cardRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
        event.preventDefault()
        event.stopImmediatePropagation()
        // while it works (every button disabled), the card itself holds the focus
        if (buttons.length === 0) {
          cardRef.current?.focus({ preventScroll: true })
          return
        }
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
        const step = event.shiftKey ? -1 : 1
        const next = current < 0 ? (step > 0 ? 0 : buttons.length - 1) : (current + step + buttons.length) % buttons.length
        buttons[next].focus()
        return
      }
      if (event.key !== 'Escape' || latest.current.loading) return
      event.preventDefault()
      event.stopImmediatePropagation()
      escape()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      const index = openDialogs.indexOf(token)
      if (index >= 0) openDialogs.splice(index, 1)
      // focus goes back only if the dialog had it
      const active = document.activeElement
      const hadFocus = !active || active === document.body || !!overlayRef.current?.contains(active)
      if (takesFocus && hadFocus && opener?.isConnected) opener.focus({ preventScroll: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opening
  }, [])

  // a disabled button loses the focus: while the dialog works, the card keeps it
  React.useEffect(() => {
    const card = cardRef.current
    const active = document.activeElement
    const focusHere = !active || active === document.body || !!overlayRef.current?.contains(active)
    if (props.loading && card && focusHere && !card.contains(active)) card.focus({ preventScroll: true })
  }, [props.loading])

  return createPortal(
    <div className="gy-confirm-overlay" role="dialog" aria-modal="true" aria-label={props.title} ref={overlayRef}>
      <div className="gy-confirm-card" ref={cardRef} tabIndex={-1}>
        <div className="gy-confirm-header">
          <div className="gy-confirm-title">{props.title}</div>
          <button className="icon-btn-sm" onClick={props.onCancel} title={props.cancelText} disabled={!!props.loading}>
            <X size={18} />
          </button>
        </div>

        <div className="gy-confirm-body">
          <div className="gy-confirm-message">{props.message}</div>
        </div>

        <div className="gy-confirm-footer">
          <button
            ref={cancelRef}
            className="gy-btn gy-btn-secondary"
            onClick={props.onCancel}
            disabled={!!props.loading}
          >
            {props.cancelText}
          </button>
          {props.secondaryText && props.onSecondary ? (
            <button
              className={props.secondaryDanger ? 'gy-btn gy-btn-danger' : 'gy-btn gy-btn-secondary'}
              onClick={props.onSecondary}
              disabled={!!props.loading}
            >
              {props.secondaryText}
            </button>
          ) : null}
          <button
            ref={confirmRef}
            className={props.danger ? 'gy-btn gy-btn-danger' : 'gy-btn gy-btn-primary'}
            onClick={props.onConfirm}
            disabled={!!props.loading}
          >
            {props.loading ? (
              <span className="gy-confirm-loading">
                <Loader2 size={14} />
                <span>{props.confirmText}</span>
              </span>
            ) : (
              props.confirmText
            )}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
