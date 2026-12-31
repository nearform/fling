import { useEffect } from 'react'
import { tellEmbedder } from '../lib/embed'

/** In another app's frame with no sign-in: that app is told, and Fling itself is a link away. */
export function EmbedSignedOut() {
  useEffect(() => tellEmbedder('signed_out'), [])
  return (
    <div className="min-h-screen grid place-items-center app-canvas p-4">
      <p className="surface-panel max-w-md text-center">
        This view is signed out. Reload it, or open the site in{' '}
        <a href="/" target="_blank" rel="noreferrer" className="link">
          Fling
        </a>{' '}
        itself.
      </p>
    </div>
  )
}
