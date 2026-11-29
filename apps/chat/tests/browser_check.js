async function verifyChat(page) {
  const assert = (condition, message) => {
    if (!condition) throw new Error(message)
  }
  const external = []
  page.on('request', (request) => {
    if (!request.url().startsWith('http://127.0.0.1:8032/')) external.push(request.url())
  })
  await page.goto('http://127.0.0.1:8032/')
  await page.getByRole('textbox', { name: 'Message' }).waitFor()
  await page.getByRole('button', { name: 'Send', exact: true }).waitFor()
  await page.waitForFunction(() => !document.querySelector('#send').disabled)
  assert(
    (await page.getByRole('button', { name: 'New chat' }).count()) === 0,
    'Reset must not be exposed',
  )
  const prompt = page.getByRole('textbox', { name: 'Message' })
  await prompt.fill('markdown')
  await prompt.press('Enter')
  await page.waitForFunction(() => document.querySelector('#state').dataset.state === 'complete')
  assert((await page.locator('.body table').count()) > 0, 'Markdown table must render')
  assert(
    (await page.locator('.body pre code').last().textContent()) === 'print("<safe>")\n',
    'Code must remain literal',
  )
  assert(
    (await page.locator('.body img,.body svg,.body script,.body [onerror]').count()) === 0,
    'Markdown must be inert',
  )
  const oldSession = await page.evaluate(() => sessionId)
  await page.reload()
  await page.waitForFunction(() => !document.querySelector('#send').disabled)
  assert((await page.locator('#messages').innerHTML()) === '', 'Reload must start empty')
  assert((await page.evaluate(() => sessionId)) !== oldSession, 'Reload must allocate a session')
  await prompt.fill('remember')
  await prompt.press('Enter')
  await page.waitForFunction(() => document.querySelector('#state').dataset.state === 'complete')
  assert(
    (await page.locator('.assistant').innerText()).includes(
      'I remember 1 user turns. First message: remember',
    ),
    'Reload must clear actual model history',
  )
  const other = await page.context().newPage()
  await other.goto('http://127.0.0.1:8032/')
  await other.waitForFunction(() => !document.querySelector('#send').disabled)
  await prompt.fill('remember again')
  await prompt.press('Enter')
  await page.waitForFunction(() => document.querySelector('#state').dataset.state === 'complete')
  assert(
    (await page.locator('.assistant').last().innerText()).includes('I remember 2 user turns'),
    'Another tab must not redirect this page history through its cookie',
  )
  assert((await other.locator('#messages').innerHTML()) === '', 'Other tab must stay empty')
  await other.close()
  await prompt.fill('multi')
  await prompt.press('Enter')
  await page.waitForFunction(
    () =>
      document.querySelector('#state').dataset.state === 'complete' &&
      document.querySelectorAll('.tool').length >= 2,
  )
  const tool = page.locator('.tool').last()
  assert(!(await tool.getAttribute('open')), 'Tool details must start collapsed')
  await tool.locator('summary').click()
  const result = await tool.locator('pre').last().textContent()
  assert(
    result.includes('\n  "structuredContent": {\n    "sum": 8,'),
    'Actual MCP JSON must be indented',
  )
  assert((await tool.locator('.json-key').count()) > 0, 'JSON tokens must have grayscale styles')
  const jsonSafe = await page.evaluate(() => {
    const value = { text: '</pre><img src=x onerror=alert(1)>', nested: [null, true, 2] }
    const pre = jsonDetail(JSON.stringify(value))
    return (
      pre.textContent === JSON.stringify(value, null, 2) &&
      !pre.querySelector('img,svg,script,[onerror]')
    )
  })
  assert(jsonSafe, 'Tool JSON must use text nodes and preserve its value')
  await prompt.fill('hello')
  await prompt.press('Shift+Enter')
  assert((await prompt.inputValue()) === 'hello\n', 'Shift+Enter must insert a newline')
  await prompt.fill('slow')
  await prompt.press('Enter')
  await page.waitForFunction(() =>
    document.querySelector('#state').textContent.includes('Thinking'),
  )
  await page.reload()
  await page.waitForFunction(() => !document.querySelector('#send').disabled)
  assert(
    (await page.locator('#messages').innerHTML()) === '',
    'Active-turn reload must start empty',
  )
  await prompt.fill('remember after slow reload')
  await prompt.press('Enter')
  await page.waitForFunction(() => document.querySelector('#state').dataset.state === 'complete')
  assert(
    (await page.locator('.assistant').innerText()).includes('I remember 1 user turns'),
    'An interrupted old turn must not populate new model history',
  )
  await page.goto('http://127.0.0.1:8032/')
  await page.waitForFunction(() => !document.querySelector('#send').disabled)
  assert((await page.locator('#messages').innerHTML()) === '', 'Navigation must start empty')
  await prompt.fill('slow')
  await prompt.press('Enter')
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('#state').dataset.state === 'canceled')
  assert(
    await page.getByRole('button', { name: 'Send', exact: true }).isEnabled(),
    'Stop must restore sending',
  )
  await page.setViewportSize({ width: 390, height: 844 })
  assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    'Mobile must not overflow horizontally',
  )
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert(
    (await page
      .locator('.message')
      .last()
      .evaluate((el) => getComputedStyle(el).animationName)) === 'none',
    'Reduced motion must disable reveal',
  )
  assert(
    (await page
      .getByRole('button', { name: 'Send', exact: true })
      .evaluate((el) => getComputedStyle(el).transitionDuration)) === '0s',
    'Reduced motion must disable control transitions',
  )
  await page.route('**/api/conversation', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ detail: 'All chat sessions are busy. Try again later.' }),
    }),
  )
  await page.reload()
  await page.waitForFunction(() => !document.querySelector('#error').hidden)
  assert(await page.locator('#send').isDisabled(), 'Failed initialization must not allow sending')
  assert(
    (await page.locator('#messages').innerHTML()) === '',
    'Failure must not restore old history',
  )
  await page.unroute('**/api/conversation')
  assert(external.length === 0, 'Rendering must not make external requests')
  console.log(
    'Markdown, fresh reload and navigation, model history, tab isolation, active-turn reload, initialization failure, real MCP JSON, XSS, keyboard, Stop, mobile, reduced motion, and local-only requests passed.',
  )
}
