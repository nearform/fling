/**
 * A small menu for the comments panel: a button that opens a popover below it. It closes on a
 * click or tap outside (the frame included: focus moving into it blurs this window), on Escape
 * (which goes no further, so the thread stays selected) and when an item asks.
 */
import { type ReactNode, useEffect, useId, useRef, useState } from 'react'

export function Menu({
  label,
  button,
  className = '',
  buttonClassName = 'btn btn-ghost btn-xs',
  align = 'end',
  children,
}: {
  /** the button's accessible name */
  label: string
  button: ReactNode
  className?: string
  buttonClassName?: string
  align?: 'start' | 'end'
  children: (close: () => void) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()

  useEffect(() => {
    if (!open) return
    const close = (e: Event) => {
      if (e.type === 'pointerdown' && box.current?.contains(e.target as Node | null)) return
      setOpen(false)
    }
    window.addEventListener('blur', close)
    document.addEventListener('pointerdown', close)
    return () => {
      window.removeEventListener('blur', close)
      document.removeEventListener('pointerdown', close)
    }
  }, [open])

  const close = () => {
    setOpen(false)
    trigger.current?.focus()
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape from the button or an item closes it
    <div
      ref={box}
      className={`review-menu ${className}`}
      onKeyDown={e => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation()
          close()
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={buttonClassName}
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(o => !o)}
      >
        {button}
      </button>
      <div id={id} className="review-menu-panel popover-surface" data-align={align} hidden={!open}>
        {open && children(close)}
      </div>
    </div>
  )
}

/** One action in a Menu. */
export function MenuItem({
  icon,
  children,
  onClick,
  danger = false,
}: {
  icon?: ReactNode
  children: ReactNode
  onClick: () => void
  danger?: boolean
}) {
  return (
    <button
      type="button"
      className={`review-menu-item nav-item ${danger ? 'text-error' : ''}`}
      onClick={onClick}
    >
      {icon}
      {children}
    </button>
  )
}
