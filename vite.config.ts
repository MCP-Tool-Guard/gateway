import { defineConfig } from 'vite-plus'

export default defineConfig({
  lint: {
    ignorePatterns: [
      '**/dist/**',
      'test-results/**',
      'playwright-report/**',
      'apps/chat/.venv/**',
      'apps/chat/tests/browser_check.js',
    ],
  },
  test: {
    include: ['packages/**/*.test.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
  },
})
