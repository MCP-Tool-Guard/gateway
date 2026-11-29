export const workspaceHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cloud workspace</title><link rel="stylesheet" href="/workspace.css"><script src="/workspace.js" defer></script></head>
<body><header class="topbar"><a class="brand" href="/">Cloud workspace</a><div class="actions"><button id="refresh">Refresh</button><button id="restore">Restore workspace</button></div></header>
<div class="shell"><nav aria-label="Workspace"><button class="nav active" id="drive-nav" aria-current="page">Drive</button><button class="nav" id="calendar-nav">Calendar</button><a class="atg" href="http://127.0.0.1:5173" target="_blank" rel="noopener noreferrer">ATG ↗</a></nav>
<main><div class="page-head"><h1 id="page-title">My Drive</h1><span id="sync" role="status">Connecting…</span></div><section id="drive-view" aria-label="Files"><table class="file-table"><thead><tr><th scope="col">Name</th><th scope="col">Type</th></tr></thead><tbody id="items"></tbody></table><p id="drive-empty" class="empty" hidden>No files in Drive.</p></section>
<section id="calendar-view" aria-label="Calendar" hidden><div class="calendar-toolbar"><h2 id="month-title"></h2><div class="month-actions"><button id="previous-month" aria-label="Previous month">‹</button><button id="next-month" aria-label="Next month">›</button></div><span class="timezone">UTC</span></div><p id="calendar-unavailable" class="empty" hidden></p><table class="calendar" aria-labelledby="month-title"><thead><tr><th scope="col" aria-label="Sunday">Sun</th><th scope="col" aria-label="Monday">Mon</th><th scope="col" aria-label="Tuesday">Tue</th><th scope="col" aria-label="Wednesday">Wed</th><th scope="col" aria-label="Thursday">Thu</th><th scope="col" aria-label="Friday">Fri</th><th scope="col" aria-label="Saturday">Sat</th></tr></thead><tbody id="calendar-days"></tbody></table></section></main>
<aside class="activity" aria-label="MCP activity"><details id="activity-disclosure" open><summary>MCP activity</summary><div class="activity-body"><p class="activity-caption">Upstream executions · latest 100 per service</p><h2 id="drive-activity-title">Drive</h2><ol id="drive-activity"></ol><h2 id="calendar-activity-title">Calendar</h2><ol id="calendar-activity"></ol></div></details></aside></div>
<dialog id="preview" aria-labelledby="detail-title"><header class="dialog-head"><h2 id="detail-title"></h2><button id="close-detail" aria-label="Close details" autofocus>×</button></header><div id="detail"></div></dialog>
</body></html>`

export const workspaceCss = `
:root{font-family:Arial,"Helvetica Neue",system-ui,sans-serif;color:#202124;background:#fff;font-synthesis:none}*{box-sizing:border-box}body{margin:0}button,a{-webkit-tap-highlight-color:transparent}button{font:inherit;cursor:pointer;color:inherit}button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid #1a73e8;outline-offset:3px}button:hover{background:#f1f3f4}button:disabled{opacity:.5;cursor:wait}a{color:#1a73e8;text-decoration:none}a:hover{text-decoration:underline}[hidden]{display:none!important}.topbar{height:60px;border-bottom:1px solid #dadce0;display:flex;align-items:center;justify-content:space-between;padding:0 24px;gap:12px}.brand{font-size:20px;color:#5f6368;white-space:nowrap}.actions{display:flex;gap:4px}.actions button{border:0;background:transparent;padding:10px 12px;border-radius:4px;font-size:13px;color:#5f6368}.actions button:hover{background:#f1f3f4}.shell{display:grid;grid-template-columns:160px minmax(0,1fr) 268px;min-height:calc(100vh - 60px)}nav{background:#f8f9fa;padding:20px 8px;border-right:1px solid #e8eaed;display:flex;flex-direction:column;gap:4px}.nav{border:0;background:transparent;text-align:left;padding:12px 20px;border-radius:0 22px 22px 0;font-size:14px}.nav.active{background:#e8f0fe;color:#1967d2;font-weight:600}.atg{margin:auto 12px 4px;font-size:12px;color:#5f6368;padding-top:32px}main{min-width:0;padding:0 24px 24px}.page-head{min-height:88px;display:flex;align-items:center;justify-content:space-between;gap:16px}h1{font-size:22px;font-weight:400;margin:0}#sync{font-size:11px;color:#5f6368;line-height:1.5;max-width:260px;text-align:right}.file-table{width:100%;border-collapse:collapse;table-layout:fixed;text-align:left;font-size:14px}.file-table th{color:#5f6368;font-weight:500;font-size:12px;padding:12px 16px;border-bottom:1px solid #dadce0}.file-table th:last-child{width:28%}.file-table td{padding:0 16px;border-bottom:1px solid #e8eaed;height:56px}.file-table tr:hover td{background:#f8f9fa}.file-table td:last-child{color:#5f6368;font-size:13px}.file-button{border:0;background:none;text-align:left;width:100%;padding:18px 0;color:#202124;overflow-wrap:anywhere}.file-button:before{content:"";display:inline-block;width:13px;height:17px;border:1.5px solid #5f6368;border-radius:1px;margin-right:14px;vertical-align:middle}.empty{font-size:14px;color:#5f6368;padding:28px 16px;line-height:1.6}.calendar-toolbar{display:flex;align-items:center;gap:20px;min-height:54px;margin-bottom:12px}.calendar-toolbar h2{font-size:20px;font-weight:400;margin:0}.month-actions{display:flex;gap:4px}.month-actions button{border:0;background:transparent;width:36px;height:36px;border-radius:50%;font-size:26px}.timezone{font-size:11px;color:#5f6368;margin-left:auto}.calendar{width:100%;table-layout:fixed;border-collapse:collapse}.calendar th{font-size:11px;color:#5f6368;font-weight:400;padding:10px 0;border:1px solid #dadce0;border-bottom:0}.calendar td{border:1px solid #dadce0;vertical-align:top;height:108px;padding:6px 3px}.day-number{display:block;text-align:center;font-size:12px;color:#3c4043;margin-bottom:7px}.outside .day-number{color:#9aa0a6}.event{display:block;border:0;border-radius:3px;background:#e8f0fe;color:#174ea6;width:100%;text-align:left;padding:4px;font-size:12px;line-height:1.4;overflow-wrap:anywhere}.event:hover{background:#d2e3fc}.event time{display:block;font-size:10px}.activity{background:#f8f9fa;border-left:1px solid #dadce0;min-width:0;padding:24px 16px}.activity summary{font-size:14px;font-weight:500;cursor:pointer}.activity-body{padding-top:4px}.activity-caption{font-size:11px;line-height:1.6;color:#5f6368;margin:12px 0 24px}.activity h2{font-size:12px;font-weight:500;margin:24px 0 8px}.activity ol{list-style:none;padding:0;margin:0;max-height:260px;overflow:auto}.activity li{font:11px/1.7 ui-monospace,monospace;border-bottom:1px solid #e8eaed;padding:10px 0;overflow-wrap:anywhere}.activity .empty{font:12px/1.6 Arial,sans-serif;padding:4px 0;border:0}dialog{border:1px solid #dadce0;border-radius:8px;padding:0;width:min(620px,calc(100% - 32px));max-height:calc(100dvh - 32px);color:#202124;box-shadow:0 8px 28px #0003}dialog::backdrop{background:#20212466}.dialog-head{position:sticky;top:0;background:white;padding:16px 24px;border-bottom:1px solid #e8eaed;display:flex;align-items:center;justify-content:space-between;gap:12px}.dialog-head h2{font-size:20px;font-weight:400;margin:0;overflow-wrap:anywhere;min-width:0}.dialog-head button{border:0;background:none;border-radius:50%;font-size:24px;flex-shrink:0;width:36px;height:36px}#detail{padding:8px 24px 24px}.field-label{font-size:12px;color:#5f6368;margin-top:20px}.body-text{font-size:14px;line-height:1.7;white-space:pre-wrap;overflow-wrap:anywhere;margin:8px 0}.identifier{font:11px/1.6 ui-monospace,monospace;color:#5f6368;overflow-wrap:anywhere;margin-top:24px}
@media(min-width:1600px){.calendar td{height:126px}}@media(max-width:1100px){.shell{grid-template-columns:124px minmax(0,1fr) 220px}main{padding:0 16px 20px}.nav{padding-left:14px}.page-head{align-items:flex-start;justify-content:center;flex-direction:column;gap:8px;padding:18px 0}#sync{text-align:left;max-width:none}.calendar td{height:100px}.activity{padding:24px 12px}}@media(max-width:800px){.shell{grid-template-columns:112px minmax(0,1fr)}.activity{grid-column:2;border-left:0;border-top:1px solid #dadce0;padding:18px 16px}.activity ol{max-height:160px}}@media(max-width:600px){.topbar{height:auto;min-height:56px;padding:8px 16px;flex-wrap:wrap}.brand{font-size:18px}.actions{margin-left:auto}.actions button{font-size:12px;padding:8px}.shell{display:block;min-height:calc(100vh - 56px)}nav{flex-direction:row;padding:8px 12px;border-right:0;border-bottom:1px solid #dadce0;align-items:center}.nav{border-radius:4px;padding:10px 16px}.atg{margin:0 0 0 auto;padding:8px;font-size:11px}main{padding:0 12px 20px}.page-head{min-height:88px}h1{font-size:21px}#sync{font-size:10px}.file-table th,.file-table td{padding-left:8px;padding-right:8px}.file-table th:last-child{width:30%}.calendar-toolbar{gap:10px}.calendar-toolbar h2{font-size:18px}.calendar td{height:98px;padding:5px 1px}.calendar th{font-size:10px}.event{font-size:10px;padding:3px 2px;line-height:1.45}.event time{font-size:9px}.day-number{font-size:11px}.activity{padding:18px 16px}.dialog-head{padding:12px 16px}.dialog-head h2{font-size:18px}#detail{padding:4px 16px 20px}}
`

export const workspaceScript = String.raw`
const byId = (id) => document.getElementById(id)
let snapshot
let view = 'drive'
let period
let selection
let busy = false
const monthFormat = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' })
const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'full', timeStyle: 'short', timeZone: 'UTC' })
const timeFormat = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })
function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}
function field(parent, label, value) {
  parent.append(element('div', label, 'field-label'), element('p', value, 'body-text'))
}
function calendarState() {
  return snapshot?.calendar.status === 'available' ? snapshot.calendar.state : null
}
function renderActivity(service, state) {
  const list = byId(service + '-activity')
  list.replaceChildren()
  byId(service + '-activity-title').textContent = service === 'drive' ? 'Drive' : 'Calendar'
  if (!state) {
    list.append(element('li', 'Calendar unavailable.', 'empty'))
    return
  }
  byId(service + '-activity-title').textContent += ' · ' + state.executionCount + (state.executionCount === 1 ? ' execution' : ' executions')
  if (!state.executions.length) list.append(element('li', 'No MCP executions since start or restore.', 'empty'))
  for (const entry of [...state.executions].reverse()) {
    const target = entry.file_id || entry.event_id
    list.append(element('li', '#' + entry.execution + ' ' + entry.tool + (target ? ' ' + target : '')))
  }
}
function renderDetail() {
  if (!selection) return
  const records = selection.service === 'drive' ? snapshot.drive.files : (calendarState()?.events || [])
  const record = records.find((record) => record.id === selection.id)
  const detail = byId('detail')
  detail.replaceChildren()
  if (!record) {
    byId('detail-title').textContent = 'Item unavailable'
    detail.append(element('p', 'This item is no longer available.', 'empty'))
    return
  }
  const file = selection.service === 'drive'
  byId('detail-title').textContent = file ? record.name : record.title
  if (!file) field(detail, 'When · UTC', dateFormat.format(new Date(record.start)) + ' to ' + dateFormat.format(new Date(record.end)))
  field(detail, file ? 'Contents' : 'Description', file ? record.text : record.description)
  detail.append(element('div', record.id, 'identifier'))
}
function openDetail(service, id) {
  selection = { service, id }
  renderDetail()
  byId('preview').showModal()
}
function focusRecord(record) {
  const section = byId(record.service + '-view')
  const button = [...section.querySelectorAll('button[data-record-id]')].find((node) => node.dataset.recordId === record.id)
  if (button && !section.hidden) button.focus()
  else byId(view + '-nav').focus()
}
function renderDrive() {
  const items = byId('items')
  items.replaceChildren()
  byId('drive-empty').hidden = snapshot.drive.files.length > 0
  for (const file of snapshot.drive.files) {
    const row = element('tr')
    const name = element('td')
    const button = element('button', file.name, 'file-button')
    button.dataset.recordId = file.id
    button.onclick = () => openDetail('drive', file.id)
    name.append(button)
    const extension = file.name.includes('.') ? file.name.split('.').pop().toLowerCase() : ''
    const type = extension === 'txt' ? 'Text document' : (extension ? extension.toUpperCase() + ' file' : 'File')
    row.append(name, element('td', type))
    items.append(row)
  }
}
function renderCalendar() {
  const calendar = calendarState()
  byId('calendar-unavailable').hidden = !!calendar
  byId('calendar-unavailable').textContent = calendar ? '' : snapshot.calendar.reason
  byId('calendar-days').closest('table').hidden = !calendar
  byId('previous-month').disabled = !calendar
  byId('next-month').disabled = !calendar
  const days = byId('calendar-days')
  days.replaceChildren()
  if (!calendar) {
    byId('month-title').textContent = 'Calendar unavailable'
    return
  }
  if (!period) {
    const dates = (calendar?.events || []).map((event) => new Date(event.start)).filter((date) => !Number.isNaN(date.getTime())).sort((a, b) => a - b)
    const initial = dates[0] || new Date()
    period = new Date(Date.UTC(initial.getUTCFullYear(), initial.getUTCMonth(), 1))
  }
  byId('month-title').textContent = monthFormat.format(period)
  const start = new Date(period)
  start.setUTCDate(1 - period.getUTCDay())
  for (let week = 0; week < 6; week++) {
    const row = element('tr')
    for (let day = 0; day < 7; day++) {
      const date = new Date(start)
      date.setUTCDate(start.getUTCDate() + week * 7 + day)
      const key = date.toISOString().slice(0, 10)
      const cell = element('td', undefined, date.getUTCMonth() === period.getUTCMonth() ? '' : 'outside')
      const number = element('time', String(date.getUTCDate()), 'day-number')
      number.dateTime = key
      cell.append(number)
      for (const event of calendar.events) {
        const eventStart = new Date(event.start)
        const eventEnd = new Date(event.end)
        if (Number.isNaN(eventStart.getTime()) || Number.isNaN(eventEnd.getTime())) continue
        const dayStart = date.getTime()
        const dayEnd = dayStart + 86400000
        if (eventStart.getTime() >= dayEnd || eventEnd.getTime() <= dayStart) continue
        const button = element('button', undefined, 'event')
        button.dataset.recordId = event.id
        button.setAttribute('aria-label', event.title + ', ' + dateFormat.format(eventStart) + ' UTC')
        const time = element('time', timeFormat.format(eventStart))
        time.dateTime = event.start
        button.append(time, element('span', event.title))
        button.onclick = () => openDetail('calendar', event.id)
        cell.append(button)
      }
      row.append(cell)
    }
    days.append(row)
  }
}
function render() {
  if (!snapshot) return
  const focusedId = document.activeElement?.dataset?.recordId
  const driveView = view === 'drive'
  for (const service of ['drive', 'calendar']) {
    const active = service === view
    byId(service + '-nav').classList.toggle('active', active)
    if (active) byId(service + '-nav').setAttribute('aria-current', 'page')
    else byId(service + '-nav').removeAttribute('aria-current')
    byId(service + '-view').hidden = !active
  }
  byId('page-title').textContent = driveView ? 'My Drive' : 'Calendar'
  renderDrive()
  if (calendarState() || view === 'calendar') renderCalendar()
  renderActivity('drive', snapshot.drive)
  renderActivity('calendar', calendarState())
  if (byId('preview').open) renderDetail()
  else if (focusedId) focusRecord({ service: view, id: focusedId })
}
async function update(reset = false) {
  if (busy) return
  busy = true
  byId('restore').disabled = true
  byId('refresh').disabled = true
  try {
    const response = await fetch(reset ? '/api/workspace/reset' : '/api/workspace', { method: reset ? 'POST' : 'GET', signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw new Error('Workspace request failed')
    const next = await response.json()
    if (JSON.stringify(next) !== JSON.stringify(snapshot)) {
      snapshot = next
      render()
    }
    byId('sync').textContent = (reset ? 'Drive restored. ' : '') + (snapshot.calendar.status === 'available' ? (reset ? 'Calendar activity cleared. ' : '') + 'Live · refreshes every 2s' : snapshot.calendar.reason + (reset ? ' Calendar reset could not be confirmed.' : ''))
  } catch {
    byId('sync').textContent = 'Workspace unavailable. Displayed data may be stale. Refresh to retry.'
  } finally {
    busy = false
    byId('restore').disabled = false
    byId('refresh').disabled = false
  }
}
byId('drive-nav').onclick = () => { view = 'drive'; render() }
byId('calendar-nav').onclick = () => { view = 'calendar'; render() }
for (const [id, delta] of [['previous-month', -1], ['next-month', 1]]) {
  byId(id).onclick = () => { period.setUTCMonth(period.getUTCMonth() + delta); renderCalendar() }
}
byId('close-detail').onclick = () => byId('preview').close()
byId('preview').onclose = () => {
  if (selection) focusRecord(selection)
  selection = undefined
}
if (matchMedia('(max-width: 800px)').matches) byId('activity-disclosure').open = false
byId('refresh').onclick = () => update()
byId('restore').onclick = () => {
  if (confirm('Restore the project plan and clear Drive and Calendar execution history? ATG settings and activity are not changed.')) update(true)
}
update()
setInterval(() => { if (!document.hidden) update() }, 2000)
`
