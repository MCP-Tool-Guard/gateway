import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  testMatch: '*.spec.ts',
  workers: 1,
  use: { baseURL: 'http://127.0.0.1:18879', browserName: 'chromium' },
  webServer: {
    command: 'pnpm exec vp build && pnpm exec vp preview --host 127.0.0.1 --port 18879',
    cwd: import.meta.dirname,
    url: 'http://127.0.0.1:18879',
    reuseExistingServer: false,
    timeout: 30000,
  },
})
