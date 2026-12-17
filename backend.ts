// =============================================================================
// memory-tables — Backend (Bun worker)
//
// Per-chat structured memory tables, similar in spirit to st-memory-enhancement.
//   * After every N chat messages, ONE model call rewrites the tables.
//   * An interceptor injects the tables into every prompt (incl. Dry Runs).
//   * Frontend messages (get/save/update/clear) are ready for a UI tab.
//
// Every API call below was copied from the Prompt Viewer source EXCEPT the ones
// marked "UNVERIFIED". Those are the first places to look if something fails.
// =============================================================================

declare const spindle: import('lumiverse-spindle-types').SpindleAPI

// ---------------------------------------------------------------------------
// Types and defaults
// ---------------------------------------------------------------------------
interface TableDef {
  name: string
  columns: string[]
  hint?: string
}

interface Settings {
  enabled: boolean
  autoUpdate: boolean
  updateEveryN: number        // update after this many new messages
  maxContextMessages: number  // how many recent messages the update call sees
  maxRowsPerTable: number
  tables: TableDef[]
}

const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  autoUpdate: true,
  updateEveryN: 4,
  maxContextMessages: 12,
  maxRowsPerTable: 40,
  tables: [
    {
      name: 'Characters',
      columns: ['Name', 'Current state', 'Location', 'Relationships / notes'],
      hint: 'One row per named character who matters to the story.',
    },
    {
      name: 'Events',
      columns: ['When', 'What happened', 'Consequence'],
      hint: 'Key plot events only. Merge minor ones.',
    },
    {
      name: 'Items',
      columns: ['Item', 'Holder', 'Notes'],
      hint: 'Important objects only.',
    },
  ],
}

type Tables = Record<string, string[][]>

interface MemoryState {
  tables: Tables
  lastCount: number   // chat message count at the last update
  updatedAt: number
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const updating = new Set<string>() // chatIds with an update in flight

function sendToUser(userId: string, payload: unknown, frontendSessionId?: string): void {
  // Same call Prompt Viewer uses (published types only declare the 2-arg form).
  ;(spindle as any).sendToFrontend(payload, userId, frontendSessionId ? { frontendSessionId } : undefined)
}

async function loadSettings(userId: string): Promise<Settings> {
  try {
    const saved = await spindle.userStorage.getJson<Partial<Settings>>('settings.json', { fallback: {}, userId })
    return { ...DEFAULT_SETTINGS, ...saved }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

async function saveSettings(settings: Settings, userId: string): Promise<void> {
  await spindle.userStorage.setJson('settings.json', settings, { indent: 2, userId })
}

// Flat file names on purpose (no subfolders) to stay on the safe side.
const memoryPath = (chatId: string) => `memory_${chatId}.json`

function emptyMemory(): MemoryState {
  return { tables: {}, lastCount: 0, updatedAt: 0 }
}

async function loadMemory(chatId: string, userId: string): Promise<MemoryState> {
  try {
    return await spindle.userStorage.getJson<MemoryState>(memoryPath(chatId), { fallback: emptyMemory(), userId })
  } catch {
    return emptyMemory()
  }
}

async function saveMemory(chatId: string, mem: MemoryState, userId: string): Promise<void> {
  await spindle.userStorage.setJson(memoryPath(chatId), mem, { indent: 2, userId })
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((p: any) => (p && p.type === 'text' ? p.text ?? '' : '')).filter(Boolean).join('\n')
  }
  return ''
}

// UNVERIFIED: field that marks who wrote a chat message. Prompt Viewer only
// reads id / swipe_id / swipes / content from spindle.chat.getMessages().
function roleOf(m: any): 'user' | 'assistant' {
  if (m?.role === 'user' || m?.role === 'assistant') return m.role
  if (typeof m?.is_user === 'boolean') return m.is_user ? 'user' : 'assistant'
  return 'assistant'
}

// ---------------------------------------------------------------------------
// Rendering tables into prompt text
// ---------------------------------------------------------------------------
function renderTables(tables: Tables, defs: TableDef[]): string {
  const parts: string[] = []
  for (const def of defs) {
    const rows = tables[def.name]
    if (!rows || rows.length === 0) continue
    const esc = (s: string) => String(s ?? '').replace(/\|/g, '/').replace(/\n/g, ' ')
    parts.push(`## ${def.name}`)
    parts.push(`| ${def.columns.join(' | ')} |`)
    parts.push(`| ${def.columns.map(() => '---').join(' | ')} |`)
    for (const row of rows) parts.push(`| ${row.map(esc).join(' | ')} |`)
    parts.push('')
  }
  if (parts.length === 0) return ''
  return `[Story memory — tracked facts about this roleplay. Treat as accurate and stay consistent with it.]\n\n${parts.join('\n').trim()}`
}

// ---------------------------------------------------------------------------
// Model call (the single UNVERIFIED integration point)
// ---------------------------------------------------------------------------
// UNVERIFIED: Hone's wiki says generation goes through `spindle.generate.raw`
// with an array of { role, content }. The exact request shape (connection
// selection, parameters, return value) is a guess — fix it ONLY here.
async function callModel(messages: { role: string; content: string }[], userId: string): Promise<string> {
  const res: any = await (spindle as any).generate.raw(
    { messages, parameters: { temperature: 0.2, max_tokens: 2500 } },
    userId,
  )
  if (typeof res === 'string') return res
  return contentText(res?.content) || res?.text || res?.message?.content || ''
}

// ---------------------------------------------------------------------------
// Update logic
// ---------------------------------------------------------------------------
function buildUpdateMessages(
  settings: Settings,
  current: Tables,
  recent: { role: string; content: string }[],
): { role: string; content: string }[] {
  const defs = settings.tables
    .map((t) => `- "${t.name}": columns [${t.columns.map((c) => `"${c}"`).join(', ')}]${t.hint ? ` — ${t.hint}` : ''}`)
    .join('\n')

  const system = [
    'You maintain structured memory tables for an ongoing roleplay.',
    'You receive the current tables and the newest messages. Return the UPDATED tables.',
    '',
    'Tables:',
    defs,
    '',
    'Rules:',
    '- Output ONLY one JSON object, no prose, no code fences.',
    '- Shape: { "<table name>": [ ["cell", "cell", ...], ... ], ... } with exactly one cell per column.',
    '- Keep existing rows unless the new messages change them. Edit changed rows, add new ones, remove only rows that are clearly obsolete.',
    '- Be concise. Do not invent facts that are not in the messages or current tables.',
    `- At most ${settings.maxRowsPerTable} rows per table. Merge or drop the least important rows if needed.`,
  ].join('\n')

  const user = [
    'CURRENT TABLES:',
    JSON.stringify(current),
    '',
    'NEW MESSAGES:',
    recent.map((m) => `${m.role === 'user' ? 'USER' : 'CHARACTER'}: ${m.content}`).join('\n\n'),
  ].join('\n')

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]
}

function parseTables(raw: string, settings: Settings): Tables | null {
  let text = raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  text = text.slice(start, end + 1)

  let obj: any
  try {
    obj = JSON.parse(text)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') return null

  const out: Tables = {}
  for (const def of settings.tables) {
    const rows = obj[def.name]
    if (!Array.isArray(rows)) continue
    const clean: string[][] = []
    for (const row of rows) {
      if (!Array.isArray(row)) continue
      const cells = def.columns.map((_, i) => String(row[i] ?? ''))
      if (cells.every((c) => c.trim() === '')) continue
      clean.push(cells)
      if (clean.length >= settings.maxRowsPerTable) break
    }
    out[def.name] = clean
  }
  return out
}

async function runUpdate(chatId: string, userId: string, force: boolean): Promise<{ ok: boolean; reason?: string }> {
  if (updating.has(chatId)) return { ok: false, reason: 'busy' }
  const settings = await loadSettings(userId)
  if (!settings.enabled) return { ok: false, reason: 'disabled' }

  updating.add(chatId)
  try {
    const msgs = await spindle.chat.getMessages(chatId)
    const mem = await loadMemory(chatId, userId)

    if (msgs.length < mem.lastCount) mem.lastCount = msgs.length // messages were deleted
    const sinceLast = msgs.length - mem.lastCount
    if (!force && (!settings.autoUpdate || sinceLast < settings.updateEveryN)) return { ok: false, reason: 'not_due' }
    if (msgs.length === 0) return { ok: false, reason: 'empty_chat' }

    const take = Math.min(settings.maxContextMessages, Math.max(sinceLast, 2))
    const recent = msgs.slice(-take).map((m: any) => ({ role: roleOf(m), content: contentText(m.content) }))

    const raw = await callModel(buildUpdateMessages(settings, mem.tables, recent), userId)
    const tables = parseTables(raw, settings)
    if (!tables) {
      spindle.log.warn('Memory Tables: model output was not valid JSON; keeping old tables.')
      return { ok: false, reason: 'bad_output' }
    }

    // Keep old data for tables the model omitted.
    mem.tables = { ...mem.tables, ...tables }
    mem.lastCount = msgs.length
    mem.updatedAt = Date.now()
    await saveMemory(chatId, mem, userId)
    sendToUser(userId, { type: 'memory_updated', chatId, memory: mem })
    return { ok: true }
  } catch (err) {
    spindle.log.error(`Memory Tables update failed: ${err instanceof Error ? err.message : String(err)}`)
    return { ok: false, reason: 'error' }
  } finally {
    updating.delete(chatId)
  }
}

// ---------------------------------------------------------------------------
// Interceptor: inject the tables into the prompt
// ---------------------------------------------------------------------------
let interceptorDisposer: (() => void) | null = null
let eventUnsubscribes: (() => void)[] = []

function tryRegisterInterceptor(): void {
  if (interceptorDisposer || !spindle.permissions.has('interceptor')) return

  interceptorDisposer = spindle.registerInterceptor(async (messages: any[], context: any) => {
    try {
      const userId = typeof context?.userId === 'string' ? context.userId : undefined
      const chatId = typeof context?.chatId === 'string' ? context.chatId : undefined
      if (!userId || !chatId || context?.signal?.aborted) return messages

      const settings = await loadSettings(userId)
      if (!settings.enabled) return messages

      const mem = await loadMemory(chatId, userId)
      const text = renderTables(mem.tables, settings.tables)
      if (!text) return messages

      // Insert before the first real chat-history message; else before the last one.
      // (`__isChatHistory` is the marker Prompt Viewer saw on real chat turns.)
      let idx = messages.findIndex((m) => m && m.__isChatHistory === true)
      if (idx === -1) idx = Math.max(messages.length - 1, 0)

      const out = messages.slice()
      out.splice(idx, 0, { role: 'system', content: text })
      return out
    } catch (err) {
      spindle.log.error(`Memory Tables inject failed: ${err instanceof Error ? err.message : String(err)}`)
      return messages
    }
  }, 50) // priority: Prompt Viewer uses 999 for "late"; 50 runs earlier so PV can show our block.

  spindle.log.info('Memory Tables interceptor registered.')
}

function tryRegisterEvents(): void {
  if (eventUnsubscribes.length) return

  // Auto-update after a generation finishes. Needs the `generation` permission
  // for the model call; the event itself is the same one Prompt Viewer uses.
  eventUnsubscribes.push(
    spindle.on('GENERATION_ENDED', (value: unknown, userId?: string) => {
      const payload = value as { chatId?: string }
      if (!userId || !payload?.chatId || !spindle.permissions.has('generation')) return
      void runUpdate(payload.chatId, userId, false)
    }),
  )
}

tryRegisterInterceptor()
tryRegisterEvents()

spindle.permissions.onChanged(({ permission, granted }) => {
  if (granted) {
    if (permission === 'interceptor') tryRegisterInterceptor()
    return
  }
  if (permission === 'interceptor') {
    interceptorDisposer?.()
    interceptorDisposer = null
  }
})

// ---------------------------------------------------------------------------
// Frontend messages (for a UI tab to be written next)
// ---------------------------------------------------------------------------
type FrontendRequest =
  | { type: 'get_memory'; chatId: string | null }
  | { type: 'save_memory'; chatId: string; tables: Tables }
  | { type: 'update_now'; chatId: string }
  | { type: 'clear_memory'; chatId: string }
  | { type: 'get_settings' }
  | { type: 'save_settings'; settings: Settings }

spindle.onFrontendMessage(async (value: unknown, userId: string, frontendSessionId?: string) => {
  const payload = value as FrontendRequest
  switch (payload.type) {
    case 'get_memory': {
      const chatId = payload.chatId
      const memory = chatId ? await loadMemory(chatId, userId) : emptyMemory()
      sendToUser(userId, { type: 'memory_loaded', chatId, memory }, frontendSessionId)
      break
    }
    case 'save_memory': {
      const mem = await loadMemory(payload.chatId, userId)
      mem.tables = payload.tables
      mem.updatedAt = Date.now()
      await saveMemory(payload.chatId, mem, userId)
      sendToUser(userId, { type: 'memory_updated', chatId: payload.chatId, memory: mem })
      break
    }
    case 'update_now': {
      const res = await runUpdate(payload.chatId, userId, true)
      if (!res.ok) sendToUser(userId, { type: 'update_failed', chatId: payload.chatId, reason: res.reason }, frontendSessionId)
      break
    }
    case 'clear_memory': {
      const mem = emptyMemory()
      await saveMemory(payload.chatId, mem, userId)
      sendToUser(userId, { type: 'memory_updated', chatId: payload.chatId, memory: mem })
      break
    }
    case 'get_settings': {
      sendToUser(userId, { type: 'settings_loaded', settings: await loadSettings(userId) }, frontendSessionId)
      break
    }
    case 'save_settings': {
      try {
        await saveSettings(payload.settings, userId)
      } catch (err) {
        spindle.toast.error(`Failed to save settings: ${err instanceof Error ? err.message : String(err)}`)
      }
      break
    }
  }
})

spindle.log.info('Memory Tables backend loaded.')
