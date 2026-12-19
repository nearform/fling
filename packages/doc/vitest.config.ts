import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'
import { sharedTest } from '../../vitest.shared.ts'

// Two projects: the file side in Node, and the in-page editor in headless Chromium, where real
// keyboard input and contenteditable behave as they do for a person. Chromium comes from
// `pnpm --filter @fling/doc browsers`.
export default defineConfig({
  test: {
    projects: [
      { test: { ...sharedTest, name: 'node', include: ['tests/*.test.ts'] } },
      {
        test: {
          ...sharedTest,
          name: 'browser',
          environment: undefined,
          include: ['tests/browser/**/*.test.ts'],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
            screenshotFailures: false,
          },
        },
      },
    ],
  },
})
