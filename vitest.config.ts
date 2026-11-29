import path from 'node:path'
import stylex from '@stylexjs/unplugin/vite'
import { defineConfig } from 'vitest/config'
import { WxtVitest } from 'wxt/testing/vitest-plugin'

export default defineConfig({
  plugins: [
    {
      ...stylex({
        unstable_moduleResolution: { type: 'commonJS', rootDir: process.cwd() },
        aliases: { '@/*': [path.join(process.cwd(), 'src', '*')] },
      }),
      configureServer: undefined,
    },
    WxtVitest(),
  ],
  test: {
    environment: 'happy-dom',
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      // The coverage gate measures the business logic — the pure reducers,
      // adapters, and ports under `src/core/**` plus the `src/lib/**` helpers,
      // which are fully unit-testable and held at 100%. Presentational UI
      // (`src/components/**`, vendored shadcn + icons) and the MV3 entrypoint
      // glue (`src/entrypoints/**`: the background service-worker lifecycle,
      // content scripts, offscreen document, and Preact views) are exercised by
      // the real extension, not unit tests, and are out of the gate by design.
      // The Convex backend has its own gate in `backend/` (also 100%).
      include: ['src/core/**/*.{ts,tsx}', 'src/lib/**/*.{ts,tsx}', 'src/packages/**/*.{ts,tsx}'],
      exclude: ['**/*.{test,spec}.{ts,tsx}', '**/*.d.ts'],
      thresholds: { statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
})
