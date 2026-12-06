import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useId, useRef } from 'preact/hooks'
import { Icon } from './visuals.tsx'

export function Dialog({ title, onClose, children, className = '', modal = true }: {
  title: string
  onClose: () => void
  children: ComponentChildren
  className?: string
  modal?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  useLayoutEffect(() => {
    const dialog = ref.current
    const previous = document.activeElement
    return () => {
      dialog?.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])

  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const focused = document.activeElement
    if (dialog.open) dialog.close()
    if (modal) dialog.showModal()
    else dialog.show()
    if (focused instanceof HTMLElement && dialog.contains(focused) && focused.getClientRects().length) focused.focus()
  }, [modal])

  return <dialog ref={ref} aria-labelledby={titleId} class={`chat-dialog ${className}`.trim()}
    onCancel={(event) => { event.preventDefault(); onClose() }}>
    <header class="dialog-head">
      <h2 id={titleId}>{title}</h2>
      <button class="icon-button" type="button" aria-label="Fermer" onClick={onClose}><Icon name="x" /></button>
    </header>
    {children}
  </dialog>
}
