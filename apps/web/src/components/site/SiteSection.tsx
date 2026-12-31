import type { ReactNode } from 'react'

/** One titled panel of the site page. */
export function SiteSection({
  title,
  description,
  tone,
  actions,
  children,
}: {
  title: string
  description?: ReactNode
  /** `danger`: an error-coloured border, for actions that take the site away */
  tone?: 'danger'
  /** controls beside the title, such as an Add button; below it, to the right, on a phone */
  actions?: ReactNode
  children: ReactNode
}) {
  const id = `site-section-${title.toLowerCase().replace(/\W+/g, '-')}`
  return (
    <section
      aria-labelledby={id}
      className={`surface-panel space-y-3 ${tone === 'danger' ? 'border-error/40' : ''}`}
    >
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2.5">
        <div className="min-w-[min(100%,20rem)] flex-1">
          <h2 id={id} className="text-base font-medium">
            {title}
          </h2>
          {description && <p className="mt-0.5 text-sm text-secondary">{description}</p>}
        </div>
        {actions && <div className="ms-auto flex shrink-0 gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  )
}
