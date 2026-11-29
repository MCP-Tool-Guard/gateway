'use strict'
const $ = (selector) => document.querySelector(selector)
const transport =
  new URLSearchParams(window.location.search).get('transport') === 'nlip' ? 'nlip' : 'mcp'
const protocolLabel = transport.toUpperCase()
let controller = null
let modelReady = false
let sessionId = null
const calls = new Map()
function syncTransportButtons(disabled = false) {
  for (const button of document.querySelectorAll('.transport-switch button')) {
    const active = button.dataset.transport === transport
    button.setAttribute('aria-pressed', active ? 'true' : 'false')
    button.classList.toggle('active', active)
    button.disabled = disabled
  }
}
function switchTransport(next) {
  if (next === transport || controller) return
  const url = new URL(window.location.href)
  url.searchParams.set('transport', next)
  window.location.assign(url.toString())
}
function error(message = '') {
  $('#error').textContent = message
  $('#error').hidden = !message
}
function busy(state, message) {
  const running = state === 'running'
  const labels = {
    idle: 'Ready',
    running: 'Working',
    complete: 'Complete',
    needs_input: 'Needs input',
    blocked: 'Blocked',
    limit_reached: 'Limit reached',
    canceled: 'Canceled',
    error: 'Error',
  }
  if (message || $('#state').dataset.state !== state) {
    $('#state').textContent =
      state === 'complete'
        ? labels.complete
        : state === 'running' && message
          ? message
          : message
            ? `${labels[state] || state} · ${message}`
            : labels[state] || state
  }
  $('#state').dataset.state = state
  $('#send').disabled = running || !modelReady
  $('#stop').hidden = !running
  syncTransportButtons(running)
}
function jsonDetail(value) {
  const pre = document.createElement('pre')
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      pre.textContent = value
      return pre
    }
  }
  const text = JSON.stringify(value, null, 2) ?? 'null'
  const tokens =
    /("(?:\\.|[^"\\])*"\s*:)|("(?:\\.|[^"\\])*")|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(\b(?:true|false|null)\b)/g
  let offset = 0
  for (const match of text.matchAll(tokens)) {
    pre.append(document.createTextNode(text.slice(offset, match.index)))
    const span = document.createElement('span')
    span.className = match[1]
      ? 'json-key'
      : match[2]
        ? 'json-string'
        : match[3]
          ? 'json-number'
          : 'json-literal'
    span.textContent = match[0]
    pre.append(span)
    offset = match.index + match[0].length
  }
  pre.append(document.createTextNode(text.slice(offset)))
  return pre
}
function bubble(role, text, html) {
  const el = document.createElement('article')
  el.className = `message ${role}`
  const label = document.createElement('h2')
  label.textContent = role === 'user' ? 'You' : 'Assistant'
  const body = document.createElement('div')
  body.className = 'body'
  // Only the server's HTML-disabled Markdown renderer produces this field.
  if (role === 'assistant' && typeof html === 'string') {
    body.innerHTML = html
    body.querySelectorAll('table').forEach((table) => {
      const wrapper = document.createElement('div')
      wrapper.className = 'table-scroll'
      table.replaceWith(wrapper)
      wrapper.append(table)
    })
  } else body.textContent = text
  el.append(label, body)
  $('#messages').append(el)
  return el
}
function render(event) {
  if (event.type === 'user' || event.type === 'assistant')
    bubble(event.type, event.text, event.html)
  if (event.type === 'status') busy(event.state, event.message)
  if (event.type === 'error') error(event.message)
  if (event.type === 'done') busy(event.state)
  if (event.type === 'tool_start') {
    const el = document.createElement('details')
    el.className = 'tool'
    const summary = document.createElement('summary')
    summary.textContent = `${event.name} · Running`
    const argsLabel = document.createElement('h3')
    argsLabel.textContent = 'Arguments'
    const resultLabel = document.createElement('h3')
    resultLabel.textContent = 'Result'
    const args = jsonDetail(event.arguments)
    const result = document.createElement('div')
    el.append(summary, argsLabel, args, resultLabel, result)
    $('#messages').append(el)
    calls.set(event.call_id, { el, summary, result, name: event.name })
  }
  if (event.type === 'tool_result') {
    const call = calls.get(event.call_id)
    if (call) {
      call.el.dataset.outcome = event.outcome
      call.summary.textContent = `${call.name} · ${event.outcome}${event.execution ? ' · ' + event.execution : ''}`
      call.result.replaceChildren(jsonDetail(event.result))
    }
  }
}
async function api(path, body, signal) {
  const response = await fetch(
    path,
    body === undefined
      ? { signal, headers: sessionId ? { 'X-Chat-Session': sessionId } : {} }
      : {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Chat-Request': '1',
            ...(sessionId ? { 'X-Chat-Session': sessionId } : {}),
          },
          body: JSON.stringify(body),
          signal,
        },
  )
  if (!response.ok) {
    const data = await response.json()
    throw new Error(
      typeof data.detail === 'string'
        ? data.detail
        : 'Request rejected. Check the message and try again.',
    )
  }
  return response
}
async function load() {
  const data = await (await api('/api/conversation', { transport })).json()
  sessionId = data.session_id
  modelReady = data.model_ready
  $('#model').textContent = data.model
  $('#model').title = data.mode
  $('#messages').replaceChildren()
  calls.clear()
  error()
  data.events.forEach(render)
  busy(data.state)
  if (!modelReady) error('Set OPENAI_API_KEY in the server environment and restart chat.')
}
async function connection(refresh = false) {
  $('#mcp').textContent = `Checking ${protocolLabel}…`
  $('#retry').disabled = true
  try {
    const query = `transport=${encodeURIComponent(transport)}${refresh ? '&refresh=1' : ''}`
    const data = await (await api(`/api/connection?${query}`)).json()
    $('#mcp').textContent = `${protocolLabel} connected · ${data.tools} tools`
  } catch (err) {
    $('#mcp').textContent = `${protocolLabel} unavailable`
    error(err.message)
  } finally {
    $('#retry').disabled = false
  }
}
async function send(event) {
  event.preventDefault()
  const text = $('#prompt').value.trim()
  if (!text || controller || !sessionId || !modelReady) return
  error()
  controller = new AbortController()
  busy('running')
  let ended = false
  try {
    const response = await api('/api/chat', { text }, controller.signal)
    bubble('user', text)
    $('#prompt').value = ''
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const follow =
        window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 160
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines)
        if (line) {
          const record = JSON.parse(line)
          render(record)
          if (record.type === 'done') ended = true
        }
      if (follow) window.scrollTo(0, document.documentElement.scrollHeight)
    }
    if (!ended)
      throw new Error(
        'Connection ended before the turn finished. Tool side effects may already have occurred.',
      )
  } catch (err) {
    error(
      err.name === 'AbortError'
        ? 'Stopped. Tool side effects may already have occurred.'
        : err.message,
    )
    busy(err.name === 'AbortError' ? 'canceled' : 'error')
    for (const call of calls.values())
      if (!call.el.dataset.outcome) {
        call.el.dataset.outcome = 'canceled'
        call.summary.textContent = `${call.name} · execution unknown`
        call.result.textContent = 'The connection ended. This does not undo tool calls.'
      }
  } finally {
    controller = null
    syncTransportButtons(false)
  }
}
for (const button of document.querySelectorAll('.transport-switch button')) {
  button.addEventListener('click', () => switchTransport(button.dataset.transport))
}
$('#composer').addEventListener('submit', send)
$('#prompt').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    $('#composer').requestSubmit()
  }
})
$('#stop').onclick = () => controller?.abort()
$('#retry').onclick = () => connection(true)
window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload()
})
syncTransportButtons(false)
load().catch((err) => error(err.message))
connection()
