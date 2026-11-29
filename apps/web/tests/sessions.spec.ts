import { expect, test } from '@playwright/test'

const publicId = 'b'.repeat(32)
const summary = {
  id: publicId,
  extension: 'resources',
  upstream: 'training',
  tool: 'start_training',
  state: 'awaiting_user',
  reasons: ['Supply research context'],
  createdAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
}
const extension = {
  transport: 'nlip',
  endpoint: 'http://127.0.0.1:8791/nlip',
  hooks: ['tool.beforeCall'],
}
const state = {
  tools: [],
  sessions: [summary],
  reports: [],
  events: [],
  security: { extensions: { resources: extension }, llmConfigured: false },
  engine: 'security-extensions',
}
const historyPath = `/api/negotiations/${publicId}/history`
const history = {
  revision: 4,
  dropped: 2,
  entries: ['atg', 'se', 'user', 'system'].map((role, index) => ({
    sequence: index + 1,
    at: summary.createdAt,
    evaluationId: 'evaluation',
    extension: 'resources',
    hook: 'tool.beforeCall',
    requestId: 'request',
    role,
    kind: role === 'user' ? 'context-submitted' : role === 'se' ? 'decision' : 'check-sent',
    stage: 'check',
    text:
      role === 'user'
        ? '<script>not executable</script> Research context'
        : `${role} conversation text`,
  })),
}

test('one click opens read-only chat after reload without credentials or mutations', async ({
  page,
}) => {
  const requests: { path: string; method: string }[] = []
  let reads = 0
  await page.route('**/api/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    requests.push({ path, method: request.method() })
    if (path === '/api/summary') await route.fulfill({ json: state })
    else if (path === historyPath) {
      reads++
      await route.fulfill({
        json: { ...summary, state: reads > 1 ? 'attempted' : 'awaiting_user', history },
      })
    } else throw new Error(`Unexpected API operation ${path}`)
  })
  await page.goto('/dashboard?view=sessions')
  const card = page.getByRole('article', { name: `Session ${publicId}` })
  await expect(card).toBeVisible()
  expect(requests.map((request) => request.path)).toEqual(['/api/summary'])
  await expect(page.getByRole('textbox')).toHaveCount(0)
  await expect(
    page.getByRole('button', {
      name: /Open session|Send context|Copy invocation|Close session|Load details/,
    }),
  ).toHaveCount(0)
  await card.getByRole('button', { name: 'View chat' }).click()
  const dialog = page.getByRole('dialog', { name: 'Negotiation history' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Awaiting context')
  for (const role of ['You', 'SE'])
    await expect(dialog.getByText(role, { exact: true })).toBeVisible()
  await expect(dialog.getByText('System', { exact: true })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Show technical events' }).click()
  for (const role of ['ATG', 'System'])
    await expect(dialog.getByText(role, { exact: true })).toBeVisible()
  await expect(dialog).toContainText('<script>not executable</script> Research context')
  await expect(dialog.locator('script')).toHaveCount(0)
  await expect(dialog).toContainText('History truncated. 2 earlier events')
  await expect(dialog.locator('time')).toHaveCount(6)
  await dialog.getByRole('button', { name: 'Refresh history' }).click()
  await expect(dialog).toContainText('Invocation attempted')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await page.reload()
  await expect(card).toBeVisible()
  const view = card.getByRole('button', { name: 'View chat' })
  await view.focus()
  await page.keyboard.press('Enter')
  await expect(dialog).toContainText('Invocation attempted')
  expect(
    await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } })),
  ).toEqual({ local: {}, session: {} })
  expect(requests.every((request) => request.method === 'GET')).toBe(true)
  expect(requests.every((request) => ['/api/summary', historyPath].includes(request.path))).toBe(
    true,
  )
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(dialog).toBeVisible()
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
})

test('history handles loading, not found, errors and empty retained history', async ({ page }) => {
  let release!: () => void
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  let reads = 0
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/summary') return route.fulfill({ json: state })
    if (path !== historyPath) throw new Error(`Unexpected API operation ${path}`)
    reads++
    if (reads === 1) {
      await waiting
      return route.fulfill({ status: 404, json: { error: 'Session history not found.' } })
    }
    if (reads === 2) return route.fulfill({ status: 500, json: { error: 'History unavailable.' } })
    return route.fulfill({
      json: { ...summary, state: 'expired', history: { revision: 0, entries: [], dropped: 0 } },
    })
  })
  await page.goto('/dashboard?view=sessions')
  await page.getByRole('button', { name: 'View chat' }).click()
  const dialog = page.getByRole('dialog', { name: 'Negotiation history' })
  await expect(dialog.getByRole('status')).toHaveText('Loading history…')
  release()
  await expect(dialog.getByRole('alert')).toHaveText('Session history not found.')
  await dialog.getByRole('button', { name: 'Refresh history' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('History unavailable.')
  await dialog.getByRole('button', { name: 'Refresh history' }).click()
  await expect(dialog).toContainText('No negotiation history retained.')
  await expect(dialog).toContainText('Expired')
})

test('closing a loading history panel cannot replace a later selection', async ({ page }) => {
  const otherId = 'c'.repeat(32)
  let release!: () => void
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/summary')
      return route.fulfill({
        json: { ...state, sessions: [summary, { ...summary, id: otherId, tool: 'other_tool' }] },
      })
    if (path === historyPath) {
      await waiting
      return route.fulfill({ json: { ...summary, history } })
    }
    if (path === `/api/negotiations/${otherId}/history`)
      return route.fulfill({
        json: { ...summary, id: otherId, tool: 'other_tool', history: { ...history, entries: [] } },
      })
    throw new Error(`Unexpected API operation ${path}`)
  })
  await page.goto('/dashboard?view=sessions')
  await page
    .getByRole('article', { name: `Session ${publicId}` })
    .getByRole('button', { name: 'View chat' })
    .click()
  const dialog = page.getByRole('dialog', { name: 'Negotiation history' })
  await expect(dialog).toContainText('Loading history')
  await page.keyboard.press('Escape')
  await page
    .getByRole('article', { name: `Session ${otherId}` })
    .getByRole('button', { name: 'View chat' })
    .click()
  await expect(dialog).toContainText('other_tool')
  release()
  await expect(dialog).not.toContainText('start_training')
  await expect(dialog).toContainText('No negotiation history retained.')
})

test('NLIP registration does not require a saved provider', async ({ page }) => {
  let saved: unknown
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/summary')
      await route.fulfill({
        json: { ...state, security: { extensions: {}, llmConfigured: false } },
      })
    else if (path === '/api/config')
      await route.fulfill({
        json: { version: 2, port: 8787, upstreams: {}, security: { extensions: {} } },
      })
    else if (path === '/api/extensions') {
      saved = route.request().postDataJSON()
      await route.fulfill({ json: { warning: 'Restart ATG to apply changes.' } })
    } else throw new Error(`Unexpected API operation ${path}`)
  })
  await page.goto('/dashboard?view=extensions')
  await expect(
    page.getByText('Gateway checks and NLIP registration do not require or use it.', {
      exact: false,
    }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Add extension', exact: true }).click()
  await page.getByLabel('Extension name').fill('resources')
  await page.getByLabel('Transport', { exact: true }).selectOption('nlip')
  await page.getByLabel('Endpoint', { exact: true }).fill('http://127.0.0.1:8791/nlip')
  await expect(page.getByRole('button', { name: 'Save extension' })).toBeEnabled()
  await page.getByRole('button', { name: 'Save extension' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Restart ATG' })).toBeVisible()
  expect(saved).toEqual({ action: 'add', name: 'resources', extension })
})
