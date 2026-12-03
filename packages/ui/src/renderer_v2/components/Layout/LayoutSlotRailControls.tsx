import React from 'react'
import clsx from 'clsx'
import { observer } from 'mobx-react-lite'
import { Plus, Trash2 } from 'lucide-react'
import type { AppStore } from '../../stores/AppStore'
import { ConfirmDialog } from '../Common/ConfirmDialog'
import { FloatingContextMenu } from '../Common/FloatingContextMenu'

interface LayoutSlotRailControlsProps {
  store: AppStore
}

interface SlotMenuState {
  slotId: string
  slotNumber: number
  x: number
  y: number
}

type PendingLayoutSlotAction =
  | { type: 'save' }
  | { type: 'delete'; slotId: string }

export const LayoutSlotRailControls: React.FC<LayoutSlotRailControlsProps> = observer(({ store }) => {
  const t = store.i18n.t
  const [slotMenu, setSlotMenu] = React.useState<SlotMenuState | null>(null)
  const [pendingAction, setPendingAction] = React.useState<PendingLayoutSlotAction | null>(null)
  const [busy, setBusy] = React.useState(false)

  const closeSlotMenu = React.useCallback(() => setSlotMenu(null), [])

  const runBusyAction = React.useCallback(
    async (action: () => Promise<unknown>) => {
      if (busy) return
      setBusy(true)
      try {
        await action()
      } finally {
        setBusy(false)
      }
    },
    [busy]
  )

  const pendingActionSlot =
    pendingAction && pendingAction.type !== 'save'
      ? store.layout.savedLayoutSlots.find((slot) => slot.id === pendingAction.slotId) || null
      : null

  const pendingDialog = (() => {
    if (!pendingAction) {
      return null
    }

    if (pendingAction.type === 'save') {
      return {
        title: t.layout.saveCurrentLayoutTitle,
        message: t.layout.saveCurrentLayoutMessage,
        confirmText: t.common.save,
        danger: false,
        onConfirm: () => {
          void runBusyAction(async () => {
            await store.layout.saveCurrentLayoutSlot()
            setPendingAction(null)
          })
        }
      }
    }

    if (!pendingActionSlot) {
      return null
    }

    return {
      title: t.layout.deleteSavedLayoutTitle,
      message: t.layout.deleteSavedLayoutMessage(pendingActionSlot.slotNumber),
      confirmText: t.common.delete,
      danger: true,
      onConfirm: () => {
        void runBusyAction(async () => {
          await store.layout.deleteSavedLayoutSlot(pendingActionSlot.id)
          setPendingAction(null)
        })
      }
    }
  })()

  React.useEffect(() => {
    if (pendingAction && pendingAction.type !== 'save' && !pendingActionSlot) {
      setPendingAction(null)
    }
  }, [pendingAction, pendingActionSlot])

  const openPendingSaveDialog = React.useCallback(() => {
    if (busy || !store.layout.canSaveCurrentLayoutSlot) {
      return
    }
    setPendingAction({ type: 'save' })
  }, [busy, store.layout])

  const closePendingDialog = React.useCallback(() => {
    setPendingAction(null)
  }, [])

  if (!store.layout.canUseSavedLayoutSlots) {
    return null
  }

  return (
    <div className="gyshell-layout-slot-rail">
      {store.layout.savedLayoutSlots.map((slot) => (
        <button
          key={slot.id}
          className={clsx('gyshell-layout-slot-btn', {
            'is-active': store.layout.activeSavedLayoutId === slot.id
          })}
          type="button"
          title={t.layout.savedLayoutSlot(slot.slotNumber)}
          aria-label={t.layout.savedLayoutSlot(slot.slotNumber)}
          disabled={busy}
          onClick={() => {
            void runBusyAction(() => store.layout.applySavedLayoutSlot(slot.id))
          }}
          onContextMenu={(event) => {
            event.preventDefault()
            if (busy) return
            setSlotMenu({
              slotId: slot.id,
              slotNumber: slot.slotNumber,
              x: event.clientX,
              y: event.clientY
            })
          }}
        >
          <span className="gyshell-layout-slot-number">{slot.slotNumber}</span>
        </button>
      ))}

      {store.layout.canSaveCurrentLayoutSlot ? (
        <button
          className="gyshell-layout-slot-btn is-save"
          type="button"
          title={t.layout.saveCurrentLayout}
          aria-label={t.layout.saveCurrentLayout}
          disabled={busy}
          onClick={openPendingSaveDialog}
        >
          <Plus size={15} strokeWidth={2.4} />
        </button>
      ) : null}

      {slotMenu ? (
        <FloatingContextMenu
          anchor={{ x: slotMenu.x, y: slotMenu.y }}
          ariaLabel={t.layout.savedLayoutSlot(slotMenu.slotNumber)}
          items={[
            {
              kind: 'action',
              id: 'delete',
              label: t.common.delete,
              icon: Trash2,
              danger: true,
              onSelect: () => setPendingAction({ type: 'delete', slotId: slotMenu.slotId })
            }
          ]}
          onClose={closeSlotMenu}
        />
      ) : null}

      {pendingDialog ? (
        <ConfirmDialog
          open
          title={pendingDialog.title}
          message={pendingDialog.message}
          confirmText={pendingDialog.confirmText}
          cancelText={t.common.cancel}
          danger={pendingDialog.danger}
          loading={busy}
          onCancel={closePendingDialog}
          onConfirm={pendingDialog.onConfirm}
        />
      ) : null}
    </div>
  )
})
