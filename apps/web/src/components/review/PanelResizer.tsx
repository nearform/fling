/**
 * The comments panel's handle. Beside the frame it sits on the panel's leading edge: dragging it
 * sets the panel's width, arrow keys move it by 16px, Home and End go to the narrowest and the
 * widest, a double-click goes back to the default. As a sheet it sits on the top edge: dragging
 * it and letting go snaps the sheet to a peek, half or nearly all of the height, and the arrow
 * keys step between them. Either way it is a `separator` the keyboard can focus.
 */
import { type PointerEvent as ReactPointerEvent, useRef } from 'react'
import { nearestSnap, SHEET_SNAPS, type SheetSnap, stepSnap } from '../../lib/review'

const STEP = 16

export function PanelResizer({
  sheet,
  width,
  bounds,
  defaultWidth,
  onWidth,
  snap,
  onSnap,
  container,
  controls,
}: {
  sheet: boolean
  width: number
  bounds: { min: number; max: number }
  defaultWidth: number
  onWidth: (w: number) => void
  snap: SheetSnap
  onSnap: (s: SheetSnap) => void
  /** the review body, whose edges the drag is measured from */
  container: () => HTMLElement | null
  /** the panel's id */
  controls: string
}) {
  const dragging = useRef(false)
  const clamp = (w: number) => Math.round(Math.min(bounds.max, Math.max(bounds.min, w)))

  const at = (e: ReactPointerEvent) => {
    const box = container()?.getBoundingClientRect()
    if (!box) return null
    return sheet
      ? (box.bottom - e.clientY) / box.height
      : document.dir === 'rtl'
        ? e.clientX - box.left
        : box.right - e.clientX
  }

  return (
    <div
      role="separator"
      tabIndex={0}
      className="review-resizer"
      aria-orientation={sheet ? 'horizontal' : 'vertical'}
      aria-controls={controls}
      aria-label={sheet ? 'Comments height' : 'Comments width'}
      aria-valuemin={sheet ? Math.round(SHEET_SNAPS.peek * 100) : bounds.min}
      aria-valuemax={sheet ? Math.round(SHEET_SNAPS.full * 100) : bounds.max}
      aria-valuenow={sheet ? Math.round(SHEET_SNAPS[snap] * 100) : width}
      aria-valuetext={
        sheet
          ? `${snap === 'full' ? 'Full' : snap === 'half' ? 'Half' : 'Peek'} height`
          : `${width} pixels`
      }
      title={sheet ? 'Drag to resize' : 'Drag to resize, double-click to reset'}
      onPointerDown={e => {
        if (e.button !== 0) return
        e.preventDefault()
        dragging.current = true
        e.currentTarget.setPointerCapture(e.pointerId)
        e.currentTarget.dataset.dragging = ''
      }}
      onPointerMove={e => {
        if (!dragging.current) return
        const v = at(e)
        if (v === null) return
        if (sheet) {
          const el = document.getElementById(controls)
          el?.style.setProperty(
            '--review-sheet-drag',
            `${Math.max(0.15, Math.min(0.95, v)) * 100}%`
          )
        } else onWidth(clamp(v))
      }}
      onPointerUp={e => {
        if (!dragging.current) return
        dragging.current = false
        delete e.currentTarget.dataset.dragging
        if (sheet) {
          document.getElementById(controls)?.style.removeProperty('--review-sheet-drag')
          const v = at(e)
          if (v !== null) onSnap(nearestSnap(v))
        }
      }}
      onPointerCancel={e => {
        dragging.current = false
        delete e.currentTarget.dataset.dragging
        document.getElementById(controls)?.style.removeProperty('--review-sheet-drag')
      }}
      onDoubleClick={() => {
        if (!sheet) onWidth(clamp(defaultWidth))
      }}
      onKeyDown={e => {
        const rtl = document.dir === 'rtl'
        if (sheet) {
          const dir =
            e.key === 'ArrowUp'
              ? 1
              : e.key === 'ArrowDown'
                ? -1
                : e.key === 'End'
                  ? 2
                  : e.key === 'Home'
                    ? -2
                    : 0
          if (!dir) return
          e.preventDefault()
          onSnap(Math.abs(dir) === 2 ? (dir > 0 ? 'full' : 'peek') : stepSnap(snap, dir as 1 | -1))
          return
        }
        // The handle is on the panel's leading edge: moving it towards the frame widens the panel.
        const wider = rtl ? 'ArrowRight' : 'ArrowLeft'
        const narrower = rtl ? 'ArrowLeft' : 'ArrowRight'
        const next =
          e.key === wider
            ? width + STEP
            : e.key === narrower
              ? width - STEP
              : e.key === 'Home'
                ? bounds.min
                : e.key === 'End'
                  ? bounds.max
                  : null
        if (next === null) return
        e.preventDefault()
        onWidth(clamp(next))
      }}
    />
  )
}
