// =============================================================================
// memory-tables — Frontend
//
// One drawer tab: view/edit the current chat's memory tables, trigger an update,
// and edit settings (including the table definitions). Mobile-first: each row is
// a small card with labelled fields instead of a wide grid.
//
// Every ctx.* call below is copied from the Prompt Viewer frontend.
// =============================================================================

import type { SpindleFrontendContext } from 'lumiverse-spindle-types'

interface TableDef {
  name: string
  columns: string[]
  hint?: string
}

interface Settings {
  enabled: boolean
  autoUpdate: boolean
  updateEveryN: number
  maxContextMessages: number
  maxRowsPerTable: number
  connectionId: string
  modelOverride: string
  mode: 'inline' | 'separate'
  stripEditBlock: boolean
  tables: TableDef[]
}

type Tables = Record<string, string[][]>

interface MemoryState {
  tables: Tables
  lastCount: number
  updatedAt: number
}

// Mirrors the backend defaults; the backend sends the real ones on load.
const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  autoUpdate: true,
  updateEveryN: 4,
  maxContextMessages: 12,
  maxRowsPerTable: 40,
  connectionId: '',
  modelOverride: '',
  mode: 'inline',
  stripEditBlock: true,
  tables: [
    { name: 'Characters', columns: ['Name', 'Current state', 'Location', 'Relationships / notes'] },
    { name: 'Events', columns: ['When', 'What happened', 'Consequence'] },
    { name: 'Items', columns: ['Item', 'Holder', 'Notes'] },
  ],
}

const GATED_PERMISSIONS = ['interceptor', 'generation', 'chats', 'chat_mutation']

const FAIL_REASONS: Record<string, string> = {
  busy: 'An update is already running.',
  disabled: 'Memory Tables is turned off in settings.',
  not_due: 'Not due yet.',
  empty_chat: 'This chat has no messages yet.',
  bad_output: 'The model reply had no usable table edits. Old tables kept.',
  paused: 'Auto-update paused after repeated failures. Press Update now to retry.',
  error: 'Update failed. Check the extension log.',
}

// Colours come from the host theme via currentColor, so it works in any theme.
const CSS = `
.mt-root { padding: 10px; display: flex; flex-direction: column; gap: 10px; font-size: 14px; }
.mt-toolbar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.mt-toolbar button, .mt-btn {
  padding: 6px 10px; border-radius: 8px; cursor: pointer; font: inherit; color: inherit;
  background: color-mix(in srgb, currentColor 8%, transparent);
  border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
}
.mt-toolbar button:disabled { opacity: .5; cursor: default; }
.mt-status { font-size: 12px; opacity: .7; flex: 1 1 100%; min-height: 1em; }
.mt-section { border: 1px solid color-mix(in srgb, currentColor 18%, transparent); border-radius: 10px; overflow: hidden; }
.mt-section-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 8px 10px; font-weight: 600;
  background: color-mix(in srgb, currentColor 7%, transparent);
}
.mt-count { font-weight: 400; opacity: .6; font-size: 12px; margin-left: 6px; }
.mt-rows { display: flex; flex-direction: column; gap: 8px; padding: 8px; }
.mt-row {
  display: flex; flex-direction: column; gap: 6px; padding: 8px; border-radius: 8px;
  border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
}
.mt-field label { display: block; font-size: 11px; opacity: .65; margin-bottom: 2px; }
.mt-field textarea, .mt-set textarea, .mt-set input[type=number], .mt-set input[type=text], .mt-set select {
  width: 100%; box-sizing: border-box; font: inherit; color: inherit; padding: 6px 8px; border-radius: 6px;
  background: color-mix(in srgb, currentColor 5%, transparent);
  border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
}
.mt-field textarea { resize: vertical; min-height: 2.2em; }
.mt-row-actions { display: flex; justify-content: flex-end; }
.mt-empty { padding: 14px; text-align: center; opacity: .6; white-space: pre-line; }
.mt-settings { display: none; flex-direction: column; gap: 10px; padding: 10px; border-radius: 10px;
  border: 1px solid color-mix(in srgb, currentColor 18%, transparent); }
.mt-settings.mt-open { display: flex; }
.mt-set { display: flex; flex-direction: column; gap: 3px; }
.mt-set .mt-hint { font-size: 11px; opacity: .6; }
.mt-set-inline { flex-direction: row; align-items: center; gap: 8px; }
.mt-set-inline input { width: auto; }
`

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString([], { hour: '2-digit', minute: '2-digit', month: 'short', day: 'numeric' })
}

function tablesToText(defs: TableDef[]): string {
  return defs.map((d) => [d.name, d.columns.join(', '), d.hint ?? ''].join(' | ').replace(/( \| )+$/, '')).join('\n')
}

// Line format:  Name | col1, col2, col3 | optional hint
function textToTables(text: string): TableDef[] {
  const out: TableDef[] = []
  for (const line of text.split('\n')) {
    const parts = line.split('|').map((p) => p.trim())
    const name = parts[0]
    const columns = (parts[1] ?? '').split(',').map((c) => c.trim()).filter(Boolean)
    if (!name || columns.length === 0) continue
    out.push({ name, columns, hint: parts[2] || undefined })
  }
  return out
}

export function setup(ctx: SpindleFrontendContext) {
  const cleanups: (() => void)[] = []
  let active = true

  cleanups.push(ctx.dom.addStyle(CSS))

  // ---- State ----
  let currentChatId: string | null = null
  let settings: Settings = { ...DEFAULT_SETTINGS }
  let memory: MemoryState = { tables: {}, lastCount: 0, updatedAt: 0 }
  let connections: { id: string; name: string; model: string; is_default: boolean }[] = []
  let dirty = false
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let updateTimer: ReturnType<typeof setTimeout> | null = null

  try {
    currentChatId = ctx.getActiveChat?.()?.chatId ?? null
  } catch {
    currentChatId = null
  }

  // ---- Drawer tab ----
  const tab = ctx.ui.registerDrawerTab({
    id: 'memory-tables',
    title: 'Memory Tables',
    shortName: 'Memory',
    description: 'Structured memory tables for this chat',
    keywords: ['memory', 'tables', 'lore', 'tracker', 'summary'],
    headerTitle: 'Memory Tables',
    iconSvg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" width="20" height="20">
      <path d="M3 4a1 1 0 011-1h12a1 1 0 011 1v12a1 1 0 01-1 1H4a1 1 0 01-1-1V4zm2 1v3h4V5H5zm6 0v3h4V5h-4zM5 10v3h4v-3H5zm6 0v3h4v-3h-4z"/>
    </svg>`,
  })
  cleanups.push(() => tab.destroy())
  cleanups.push(tab.onActivate(() => requestMemory()))

  const root = document.createElement('div')
  root.className = 'mt-root'
  tab.root.appendChild(root)

  // ---- Toolbar ----
  const toolbar = document.createElement('div')
  toolbar.className = 'mt-toolbar'
  const updateBtn = document.createElement('button')
  updateBtn.textContent = '⟳ Update now'
  const refreshBtn = document.createElement('button')
  refreshBtn.textContent = 'Reload'
  const clearBtn = document.createElement('button')
  clearBtn.textContent = '✕ Clear'
  const settingsBtn = document.createElement('button')
  settingsBtn.textContent = '⚙ Settings'
  const status = document.createElement('div')
  status.className = 'mt-status'
  toolbar.append(updateBtn, refreshBtn, clearBtn, settingsBtn, status)

  const settingsPanel = document.createElement('div')
  settingsPanel.className = 'mt-settings'
  const body = document.createElement('div')
  body.className = 'mt-root'
  body.style.padding = '0'

  root.append(toolbar, settingsPanel, body)

  // ---- Backend helpers ----
  function requestMemory(): void {
    if (!active) return
    ctx.sendToBackend({ type: 'get_memory', chatId: currentChatId })
  }

  function flushSave(): void {
    if (saveTimer !== null) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    if (!dirty || !currentChatId) return
    dirty = false
    ctx.sendToBackend({ type: 'save_memory', chatId: currentChatId, tables: memory.tables })
  }

  function scheduleSave(): void {
    dirty = true
    if (saveTimer !== null) clearTimeout(saveTimer)
    saveTimer = setTimeout(flushSave, 700)
  }

  function setStatus(text: string): void {
    status.textContent = text
  }

  function idleStatus(): void {
    setStatus(memory.updatedAt ? `Last updated ${formatTime(memory.updatedAt)}` : 'No memory yet. Chat a bit, or press Update now.')
  }

  // ---- Rendering the tables ----
  function render(): void {
    body.textContent = ''
    if (!currentChatId) {
      const empty = document.createElement('div')
      empty.className = 'mt-empty'
      empty.textContent = 'Open a chat to see its memory tables.'
      body.appendChild(empty)
      return
    }

    for (const def of settings.tables) {
      const rows = (memory.tables[def.name] ??= [])

      const section = document.createElement('div')
      section.className = 'mt-section'

      const head = document.createElement('div')
      head.className = 'mt-section-head'
      const title = document.createElement('span')
      title.textContent = def.name
      const count = document.createElement('span')
      count.className = 'mt-count'
      count.textContent = `${rows.length} rows`
      title.appendChild(count)
      const addBtn = document.createElement('button')
      addBtn.className = 'mt-btn'
      addBtn.textContent = '+ Row'
      addBtn.addEventListener('click', () => {
        rows.push(def.columns.map(() => ''))
        scheduleSave()
        render()
      })
      head.append(title, addBtn)
      section.appendChild(head)

      const list = document.createElement('div')
      list.className = 'mt-rows'
      if (rows.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'mt-empty'
        empty.textContent = 'Empty'
        list.appendChild(empty)
      }

      rows.forEach((row, ri) => {
        const card = document.createElement('div')
        card.className = 'mt-row'
        def.columns.forEach((col, ci) => {
          const field = document.createElement('div')
          field.className = 'mt-field'
          const label = document.createElement('label')
          label.textContent = col
          const input = document.createElement('textarea')
          input.rows = 1
          input.value = row[ci] ?? ''
          input.addEventListener('input', () => {
            while (row.length < def.columns.length) row.push('')
            row[ci] = input.value
            scheduleSave()
          })
          field.append(label, input)
          card.appendChild(field)
        })
        const actions = document.createElement('div')
        actions.className = 'mt-row-actions'
        const del = document.createElement('button')
        del.className = 'mt-btn'
        del.textContent = 'Delete row'
        del.addEventListener('click', () => {
          rows.splice(ri, 1)
          scheduleSave()
          render()
        })
        actions.appendChild(del)
        card.appendChild(actions)
        list.appendChild(card)
      })

      section.appendChild(list)
      body.appendChild(section)
    }
  }

  // ---- Settings panel ----
  function buildSettings(): void {
    settingsPanel.textContent = ''

    function commit(patch: Partial<Settings>): void {
      settings = { ...settings, ...patch }
      ctx.sendToBackend({ type: 'save_settings', settings })
      render()
    }

    function checkbox(label: string, value: boolean, onValue: (v: boolean) => void): void {
      const wrap = document.createElement('label')
      wrap.className = 'mt-set mt-set-inline'
      const input = document.createElement('input')
      input.type = 'checkbox'
      input.checked = value
      input.addEventListener('change', () => onValue(input.checked))
      const text = document.createElement('span')
      text.textContent = label
      wrap.append(input, text)
      settingsPanel.appendChild(wrap)
    }

    function number(label: string, hint: string, value: number, min: number, max: number, onValue: (v: number) => void): void {
      const wrap = document.createElement('div')
      wrap.className = 'mt-set'
      const l = document.createElement('span')
      l.textContent = label
      const input = document.createElement('input')
      input.type = 'number'
      input.min = String(min)
      input.max = String(max)
      input.value = String(value)
      input.addEventListener('change', () => {
        const n = Math.min(max, Math.max(min, parseInt(input.value, 10) || value))
        input.value = String(n)
        onValue(n)
      })
      const h = document.createElement('div')
      h.className = 'mt-hint'
      h.textContent = hint
      wrap.append(l, input, h)
      settingsPanel.appendChild(wrap)
    }

    const modeWrap = document.createElement('div')
    modeWrap.className = 'mt-set'
    const modeLabel = document.createElement('span')
    modeLabel.textContent = 'Fill tables'
    const modeSelect = document.createElement('select')
    const modeOptions: [string, string][] = [
      ['inline', 'While chatting (main model writes the edits in its reply)'],
      ['separate', 'Separate model call (every N messages)'],
    ]
    for (const [value, text] of modeOptions) {
      const o = document.createElement('option')
      o.value = value
      o.textContent = text
      modeSelect.appendChild(o)
    }
    modeSelect.value = settings.mode
    modeSelect.addEventListener('change', () => commit({ mode: modeSelect.value as Settings['mode'] }))
    const modeHint = document.createElement('div')
    modeHint.className = 'mt-hint'
    modeHint.textContent = 'While chatting = like SillyTavern: no extra model call, but the main model must follow the table instructions. Update now always uses a separate call.'
    modeWrap.append(modeLabel, modeSelect, modeHint)
    settingsPanel.appendChild(modeWrap)

    checkbox('Enabled (inject tables into the prompt)', settings.enabled, (v) => commit({ enabled: v }))
    checkbox('Remove the <tableEdit> block from chat messages (while-chatting mode)', settings.stripEditBlock, (v) => commit({ stripEditBlock: v }))
    checkbox('Auto-update (separate calls and safety net)', settings.autoUpdate, (v) => commit({ autoUpdate: v }))
    number('Update every N messages', 'Separate mode: one model call every N messages. While-chatting mode: if the main model skips the table block N replies in a row, one separate call fills the tables. Higher = cheaper.', settings.updateEveryN, 1, 50, (v) => commit({ updateEveryN: v }))
    number('Messages the update call can see', 'Recent messages sent to the model when updating.', settings.maxContextMessages, 2, 60, (v) => commit({ maxContextMessages: v }))
    number('Max rows per table', 'Keeps the injected memory from growing forever.', settings.maxRowsPerTable, 5, 200, (v) => commit({ maxRowsPerTable: v }))

    const connWrap = document.createElement('div')
    connWrap.className = 'mt-set'
    const connLabel = document.createElement('span')
    connLabel.textContent = 'Model connection for separate updates / Update now'
    const connSelect = document.createElement('select')
    const optDefault = document.createElement('option')
    optDefault.value = ''
    optDefault.textContent = 'Default connection'
    connSelect.appendChild(optDefault)
    for (const c of connections) {
      const o = document.createElement('option')
      o.value = c.id
      o.textContent = `${c.name} (${c.model})`
      connSelect.appendChild(o)
    }
    connSelect.value = settings.connectionId
    connSelect.addEventListener('change', () => commit({ connectionId: connSelect.value }))
    const connHint = document.createElement('div')
    connHint.className = 'mt-hint'
    connHint.textContent = 'Pick a cheap, fast model here. It only does the table updates, not your roleplay.'
    connWrap.append(connLabel, connSelect, connHint)
    settingsPanel.appendChild(connWrap)

    const modelWrap = document.createElement('div')
    modelWrap.className = 'mt-set'
    const modelLabel = document.createElement('span')
    modelLabel.textContent = 'Model name override (optional)'
    const modelInput = document.createElement('input')
    modelInput.type = 'text'
    modelInput.placeholder = 'e.g. a cheaper model of the same provider'
    modelInput.value = settings.modelOverride
    modelInput.addEventListener('change', () => commit({ modelOverride: modelInput.value.trim() }))
    const modelHint = document.createElement('div')
    modelHint.className = 'mt-hint'
    modelHint.textContent = 'Leave empty to use the connection\'s own model. Only used for separate updates and Update now.'
    modelWrap.append(modelLabel, modelInput, modelHint)
    settingsPanel.appendChild(modelWrap)

    const defsWrap = document.createElement('div')
    defsWrap.className = 'mt-set'
    const defsLabel = document.createElement('span')
    defsLabel.textContent = 'Tables (one per line)'
    const defsInput = document.createElement('textarea')
    defsInput.rows = 5
    defsInput.value = tablesToText(settings.tables)
    defsInput.addEventListener('change', () => {
      const defs = textToTables(defsInput.value)
      if (defs.length === 0) {
        defsInput.value = tablesToText(settings.tables)
        return
      }
      commit({ tables: defs })
    })
    const defsHint = document.createElement('div')
    defsHint.className = 'mt-hint'
    defsHint.textContent = 'Format: Name | column 1, column 2, column 3 | optional hint for the model'
    defsWrap.append(defsLabel, defsInput, defsHint)
    settingsPanel.appendChild(defsWrap)
  }

  // ---- Toolbar events ----
  updateBtn.addEventListener('click', () => {
    if (!currentChatId) return
    flushSave()
    setStatus('Updating…')
    if (updateTimer !== null) clearTimeout(updateTimer)
    updateTimer = setTimeout(idleStatus, 120_000)
    ctx.sendToBackend({ type: 'update_now', chatId: currentChatId })
  })

  refreshBtn.addEventListener('click', () => {
    flushSave()
    requestMemory()
  })

  settingsBtn.addEventListener('click', () => {
    settingsPanel.classList.toggle('mt-open')
  })

  clearBtn.addEventListener('click', async () => {
    const chatId = currentChatId
    if (!active || !chatId) return
    try {
      const { confirmed } = await ctx.ui.showConfirm({
        title: 'Clear Memory Tables',
        message: 'Delete all memory rows for this chat? This cannot be undone.',
        variant: 'danger',
        confirmLabel: 'Clear',
      })
      if (!active || !confirmed) return
      dirty = false
      ctx.sendToBackend({ type: 'clear_memory', chatId })
    } catch (error) {
      if (active) console.warn('Memory Tables could not confirm clearing:', error)
    }
  })

  // ---- Backend messages ----
  cleanups.push(
    ctx.onBackendMessage((payload: any) => {
      if (!active || !payload) return

      if (payload.type === 'settings_loaded') {
        settings = { ...DEFAULT_SETTINGS, ...payload.settings }
        connections = Array.isArray(payload.connections) ? payload.connections : []
        buildSettings()
        render()
        return
      }

      // Everything else is per chat.
      if (currentChatId === null || payload.chatId !== currentChatId) return

      switch (payload.type) {
        case 'memory_loaded':
        case 'memory_updated': {
          if (dirty) break // never clobber what the user is typing
          const incoming = payload.memory as MemoryState
          if (!incoming) break
          const same = JSON.stringify(incoming.tables) === JSON.stringify(memory.tables)
          memory = { tables: incoming.tables ?? {}, lastCount: incoming.lastCount ?? 0, updatedAt: incoming.updatedAt ?? 0 }
          if (updateTimer !== null) {
            clearTimeout(updateTimer)
            updateTimer = null
          }
          idleStatus()
          if (!same) render()
          break
        }
        case 'update_failed': {
          if (updateTimer !== null) {
            clearTimeout(updateTimer)
            updateTimer = null
          }
          setStatus(FAIL_REASONS[payload.reason] ?? 'Update failed.')
          break
        }
      }
    }),
  )

  // ---- Chat navigation ----
  function handleActiveChat(value: { chatId: string | null }): void {
    if (!active || value.chatId === currentChatId) return
    flushSave() // save edits to the chat we are leaving
    currentChatId = value.chatId
    memory = { tables: {}, lastCount: 0, updatedAt: 0 }
    render()
    idleStatus()
    requestMemory()
  }
  if (ctx.state) {
    cleanups.push(ctx.state.subscribe<{ chatId: string | null }>('chat.active', handleActiveChat))
    handleActiveChat(ctx.state.get<{ chatId: string | null }>('chat.active'))
  }

  // ---- Permissions (same flow as Prompt Viewer) ----
  async function requestMissingPermissions(): Promise<void> {
    try {
      const granted = await ctx.permissions.getGranted()
      if (!active) return
      const missing = GATED_PERMISSIONS.filter((p) => !granted.includes(p))
      if (missing.length === 0) return
      const { confirmed } = await ctx.ui.showConfirm({
        title: 'Permissions Required',
        message: `Memory Tables needs these permissions to work: ${missing.join(', ')}.`,
        variant: 'info',
        confirmLabel: 'Grant Permissions',
        cancelLabel: 'Not Now',
      })
      if (!active || !confirmed) return
      await ctx.permissions.request(missing)
      if (active) requestMemory()
    } catch (error) {
      if (active) console.warn('Memory Tables permission request was not completed:', error)
    }
  }

  // ---- Initial load ----
  buildSettings()
  render()
  idleStatus()
  ctx.sendToBackend({ type: 'get_settings' })
  requestMemory()
  void requestMissingPermissions()

  // ---- Cleanup ----
  return () => {
    active = false
    flushSave()
    if (updateTimer !== null) clearTimeout(updateTimer)
    for (const fn of cleanups) {
      try { fn() } catch {}
    }
    ctx.dom.cleanup()
  }
}
