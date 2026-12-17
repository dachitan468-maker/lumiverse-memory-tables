// =============================================================================
// memory-tables — Backend (Bun worker)
//
// Per-chat structured memory tables, similar in spirit to st-memory-enhancement.
//   * Two ways to fill the tables (Settings -> "Fill tables"):
//       - inline (default, like ST's "fill while chatting"): the tables and
//         the edit instructions are injected into the roleplay prompt, the MAIN
//         model appends a <tableEdit> block to its reply, and after the
//         generation ends we parse it, update the tables and (optionally) strip
//         the block from the saved message. No extra model call.
//       - separate: after every N chat messages ONE extra cheap model call
//         edits the tables.
//     Edits are small row commands (insertRow / updateRow / deleteRow). A full
//     JSON reply is still accepted in separate mode (the old "rebuild" style).
//   * An interceptor injects the tables into every prompt (incl. Dry Runs).
//   * Frontend messages (get/save/update/clear) are unchanged from v0.1, so the
//     existing frontend.ts keeps working as-is.
//
// Most API calls below were copied from the Prompt Viewer source; the model
// call was checked against the published lumiverse-spindle-types. Anything
// still marked "UNVERIFIED" is the first place to look if something fails.
// =============================================================================

declare const spindle: import('lumiverse-spindle-types').SpindleAPI

// ---------------------------------------------------------------------------
// Types and defaults
// ---------------------------------------------------------------------------
interface TableDef {
  name: string
  columns: string[]
  // Free-text notes AND rules for the model: what the table is for, when to
  // add / change / delete rows. (Avoid the "|" character: the settings box in
  // the UI uses it as a separator.)
  hint?: string
}

interface Settings {
  enabled: boolean
  autoUpdate: boolean
  updateEveryN: number        // update after this many new messages
  maxContextMessages: number  // how many recent messages the update call sees
  maxRowsPerTable: number
  connectionId: string        // separate mode: '' = use the default connection profile
  modelOverride: string       // separate mode: '' = use the connection's own model
  mode: 'inline' | 'separate' // see header comment
  stripEditBlock: boolean     // inline mode: remove <tableEdit> from the saved message
  tables: TableDef[]
}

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
  // Same six tables as the ST plugin's default template (translated).
  // Edit them any time in the Settings panel of the Memory tab.
  tables: [
    {
      name: 'Thời gian & địa điểm',
      columns: ['Ngày', 'Giờ', 'Địa điểm', 'Nhân vật có mặt'],
      hint: 'Chỉ giữ ĐÚNG 1 dòng cho cảnh hiện tại. Sửa dòng này khi thời gian, địa điểm hoặc người có mặt thay đổi; nếu có hơn 1 dòng thì xóa các dòng thừa.',
    },
    {
      name: 'Nhân vật',
      columns: ['Tên', 'Ngoại hình', 'Tính cách', 'Nghề nghiệp', 'Sở thích', 'Nơi ở', 'Thông tin quan trọng khác'],
      hint: 'Đặc điểm ổn định của từng nhân vật có tên. Thêm dòng khi có nhân vật mới xuất hiện. Sửa khi có thay đổi lâu dài (sẹo, nghề mới, chuyển nhà...). Cột Tên không được để trống.',
    },
    {
      name: 'Quan hệ với người dùng',
      columns: ['Tên', 'Quan hệ', 'Thái độ', 'Độ thiện cảm'],
      hint: 'Mỗi nhân vật quan trọng một dòng. Sửa khi quan hệ hoặc thái độ của họ với người dùng thay đổi.',
    },
    {
      name: 'Nhiệm vụ & hẹn ước',
      columns: ['Ai', 'Nội dung', 'Địa điểm', 'Thời hạn'],
      hint: 'Thêm khi có nhiệm vụ, mệnh lệnh hoặc lời hẹn mới. Xóa khi đã hoàn thành, đã đến buổi hẹn hoặc bị hủy.',
    },
    {
      name: 'Sự kiện quan trọng',
      columns: ['Nhân vật', 'Tóm tắt sự kiện', 'Ngày', 'Địa điểm', 'Cảm xúc'],
      hint: 'Chỉ ghi sự kiện để lại ấn tượng mạnh (tỏ tình, chia tay, xung đột lớn...). Gộp các sự kiện nhỏ lại.',
    },
    {
      name: 'Vật phẩm quan trọng',
      columns: ['Người giữ', 'Tên vật phẩm', 'Mô tả', 'Lý do quan trọng'],
      hint: 'Chỉ ghi đồ vật có giá trị đặc biệt hoặc ý nghĩa với ai đó.',
    },
  ],
}

type Tables = Record<string, string[][]>

interface MemoryState {
  tables: Tables
  lastCount: number   // chat message count at the last update
  updatedAt: number
  // Inline mode: tables as they were BEFORE the edit made by this message, so a
  // swipe / regenerate of the same message starts from the right state.
  lastEdit?: { messageId: string; before: Tables }
}

// What the frontend gets (it does not need the undo snapshot).
function toClient(mem: MemoryState): MemoryState {
  const { lastEdit: _ignored, ...rest } = mem
  return rest
}

const MAX_MSG_CHARS = 6000   // per message sent to the update call
const MAX_CELL_CHARS = 500
const MAX_FAIL_STREAK = 3    // auto-update pauses after this many failures in a row
const INLINE_DEPTH = 2       // inline mode: instructions go before the last N prompt messages

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const updating = new Set<string>()        // chatIds with an update in flight
const failStreak = new Map<string, number>() // chatId -> consecutive failed updates
const noBlockStreak = new Map<string, number>() // chatId -> replies in a row without a <tableEdit> block (inline mode)

function sendToUser(userId: string, payload: unknown, frontendSessionId?: string): void {
  // Same call Prompt Viewer uses (published types only declare the 2-arg form).
  ;(spindle as any).sendToFrontend(payload, userId, frontendSessionId ? { frontendSessionId } : undefined)
}

async function loadSettings(userId: string): Promise<Settings> {
  try {
    const saved = await spindle.userStorage.getJson<Partial<Settings>>('settings.json', { fallback: {}, userId })
    // v0.1 shipped three English tables. If the user never customised them,
    // drop them so the new default tables take over.
    const names = (saved.tables ?? []).map((t) => t.name).join(',')
    if (names === 'Characters,Events,Items') delete saved.tables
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

// Remove reasoning blocks and old edit blocks from message text before the
// update call sees it (the ST plugin does the same).
function cleanMessage(text: string): string {
  return text
    .replace(/<(tableEdit|think|thinking)>[\s\S]*?<\/\1>/gi, '')
    .trim()
    .slice(0, MAX_MSG_CHARS)
}

function cleanCell(v: unknown): string {
  return String(v ?? '')
    .replace(/\s*[\r\n]+\s*/g, ' ')
    .trim()
    .slice(0, MAX_CELL_CHARS)
}

// ---------------------------------------------------------------------------
// Rendering tables
// ---------------------------------------------------------------------------

// (1) For the roleplay prompt: compact markdown tables.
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

// (2) For the update call: every table and row gets a number, so the model can
// say updateRow(1, 2, ...) precisely (same idea as the ST plugin's rowIndex).
function renderForUpdate(tables: Tables, defs: TableDef[], maxRows: number): string {
  const esc = (s: string) => cleanCell(s).replace(/\|/g, '/')
  return defs
    .map((def, ti) => {
      const rows = tables[def.name] ?? []
      const full = rows.length >= maxRows
      const lines: string[] = []
      lines.push(`* Table ${ti}: ${def.name}  (${rows.length}/${maxRows} rows${full ? ' - FULL: delete or merge rows before inserting' : ''})`)
      if (def.hint) lines.push(`Notes and rules: ${def.hint}`)
      lines.push(`Columns: ${def.columns.map((c, i) => `${i}=${c}`).join(' ; ')}`)
      if (rows.length === 0) {
        lines.push('(empty)')
      } else {
        rows.forEach((row, ri) => {
          lines.push(`row ${ri}: ${def.columns.map((_, ci) => esc(row[ci] ?? '')).join(' | ')}`)
        })
      }
      return lines.join('\n')
    })
    .join('\n\n')
}

// ---------------------------------------------------------------------------
// Model call
// ---------------------------------------------------------------------------
// Verified against lumiverse-spindle-types and the errors seen on a real server:
//  * generate.raw takes ONE argument; `type` is required.
//  * For operator-scoped extensions `userId` must be INSIDE that argument.
//  * `connection_id` alone is not enough: the host answered "Unknown provider"
//    without it, and the provider rejected the call with "model name is empty"
//    when only the id was sent. The doc examples pass `provider` and `model`
//    explicitly, so we copy both from the chosen connection profile.
// The return type is `unknown`, so the reply text is extracted defensively.
async function pickConnection(settings: Settings, userId: string) {
  const list = await spindle.connections.list(userId)
  const chosen =
    list.find((c) => settings.connectionId !== '' && c.id === settings.connectionId) ??
    list.find((c) => c.is_default) ??
    list[0]
  if (!chosen) throw new Error('No connection profile found. Add one in Lumiverse first.')
  return chosen
}

async function callModel(
  messages: { role: string; content: string }[],
  settings: Settings,
  userId: string,
): Promise<string> {
  const conn = await pickConnection(settings, userId)
  const model = settings.modelOverride.trim() || conn.model
  if (!model) {
    throw new Error(
      `Connection "${conn.name}" has no model set. Set one in the connection profile, or type a model name in Memory Tables settings.`,
    )
  }

  // `provider` / `model` are accepted by the host (see the doc examples) but are
  // not in the published request type, hence the cast.
  const input: any = {
    type: 'raw',
    messages,
    parameters: { temperature: 0.2, max_tokens: 2500 },
    reasoning: { source: 'off' }, // cheap call: no extended thinking
    connection_id: conn.id,
    provider: conn.provider,
    model,
    userId,
  }
  const res: any = await spindle.generate.raw(input)

  let text = ''
  if (typeof res === 'string') text = res
  else {
    text =
      contentText(res?.content) ||
      res?.text ||
      contentText(res?.message?.content) ||
      contentText(res?.choices?.[0]?.message?.content) ||
      ''
  }
  if (!text) {
    const shape = res && typeof res === 'object' ? `keys: ${Object.keys(res).join(', ')}` : `type: ${typeof res}`
    spindle.log.warn(`Memory Tables: the model call returned no text (${shape}).`)
  }
  return text
}

// ---------------------------------------------------------------------------
// Inline mode: instructions + tables injected into the roleplay prompt
// ---------------------------------------------------------------------------
function buildInlinePrompt(settings: Settings, tables: Tables): string {
  return [
    '# Story memory tables',
    'These tables are the long-term memory of this roleplay. Treat them as accurate and stay consistent with them when you write.',
    'Tables, columns and rows are numbered; the edit commands below use those numbers.',
    '',
    renderForUpdate(tables, settings.tables, settings.maxRowsPerTable),
    '',
    '# Keeping the tables up to date',
    'Write your normal reply to the story first. Then check each table against its own notes and rules. ONLY if something needs to change, finish your reply with exactly ONE block of edit commands:',
    '<tableEdit>',
    '<!--',
    'insertRow(0, {"0": "...", "1": "..."})',
    'updateRow(1, 0, {"3": "..."})',
    'deleteRow(2, 1)',
    '-->',
    '</tableEdit>',
    '',
    'Commands:',
    '- insertRow(tableIndex, {"colIndex": "text", ...}) adds a row to the end of a table.',
    '- updateRow(tableIndex, rowIndex, {"colIndex": "text", ...}) changes only the listed columns of one row.',
    '- deleteRow(tableIndex, rowIndex) removes one row.',
    '- The numbers are the ones shown above. rowIndex always refers to the tables exactly as shown above, even if the same block also deletes other rows.',
    '',
    'Rules:',
    '- The block must be the very last thing in your reply. Never mention the tables or the commands inside the story text itself.',
    '- If nothing needs to change, do not write the block at all.',
    '- If the user asks you to change a table, that request has the highest priority.',
    '- Only record what the story has actually established. Never invent facts; leave unknown cells empty. A table that is still empty should be filled from what the story has already established.',
    '- When inserting, fill every column you know. Prefer updateRow over deleteRow + insertRow when the same thing just changed.',
    '- Keep cells short. Separate several facts inside one cell with " / ". Write cell text in the same language as the story. No double quotes inside values and no line breaks.',
    `- Never let a table exceed ${settings.maxRowsPerTable} rows: merge or delete the least important rows first.`,
  ].join('\n')
}

// Remove <tableEdit> blocks (closed ones, and an unclosed one cut off at the end).
function stripEditBlocks(text: string): string {
  return text
    .replace(/<tableEdit>[\s\S]*?<\/tableEdit>/gi, '')
    .replace(/<tableEdit>[\s\S]*$/i, '')
    .trimEnd()
}

// ---------------------------------------------------------------------------
// Prompt for the update call
// ---------------------------------------------------------------------------
function buildUpdateMessages(
  settings: Settings,
  current: Tables,
  recent: { role: string; content: string }[],
): { role: string; content: string }[] {
  const system = [
    'You are a careful bookkeeper for an ongoing roleplay.',
    'Your only job is to keep a set of memory tables accurate, by replying with edit commands.',
    'You never continue the story, never comment, never explain.',
  ].join(' ')

  const user = [
    'Compare the <recent_messages> with the <current_tables> and output the edits the tables need.',
    '',
    '<current_tables>',
    renderForUpdate(current, settings.tables, settings.maxRowsPerTable),
    '</current_tables>',
    '',
    '<recent_messages>',
    recent.map((m) => `${m.role === 'user' ? 'USER' : 'CHARACTER'}: ${m.content}`).join('\n\n'),
    '</recent_messages>',
    '',
    '# Commands',
    'Write the edits as function calls inside a <tableEdit> block:',
    '  insertRow(tableIndex, {"0": "...", "1": "..."})     add a new row to the end of a table',
    '  updateRow(tableIndex, rowIndex, {"2": "..."})        change only the listed columns of one row',
    '  deleteRow(tableIndex, rowIndex)                      remove one row',
    '- tableIndex and rowIndex are the numbers shown in <current_tables>.',
    '- The keys of the {...} object are COLUMN NUMBERS written as strings.',
    '- rowIndex always refers to the tables exactly as shown above, even when you also delete other rows in the same reply.',
    '',
    '# Principles',
    '- Only record what the messages or the current tables actually say. Never invent facts and never fill in guesses; leave unknown cells empty.',
    '- When inserting a row, fill every column you know.',
    '- Prefer updateRow over deleteRow + insertRow when the same thing just changed.',
    '- Keep every cell short. Separate several facts inside one cell with " / ".',
    '- Write cell text in the same language as the chat. Do NOT use double quotes inside a value, and no line breaks.',
    `- Never let a table exceed ${settings.maxRowsPerTable} rows: merge or delete the least important rows first.`,
    '- Follow each table\'s own notes and rules.',
    '- If nothing needs to change, reply with an empty block: <tableEdit></tableEdit>',
    '',
    '# Output format (reply with ONLY this block)',
    '<tableEdit>',
    '<!--',
    'insertRow(0, {"0": "...", "1": "..."})',
    'updateRow(1, 0, {"3": "..."})',
    'deleteRow(2, 1)',
    '-->',
    '</tableEdit>',
  ].join('\n')

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]
}

// ---------------------------------------------------------------------------
// Parsing the model's reply
// ---------------------------------------------------------------------------
type Op =
  | { kind: 'insert'; table: number; data: Record<number, string> }
  | { kind: 'update'; table: number; row: number; data: Record<number, string> }
  | { kind: 'delete'; table: number; row: number }

// Index of the ")" that closes a call whose "(" is just before `from`.
function findClosingParen(s: string, from: number): number {
  let depth = 1
  let quote: string | null = null
  for (let i = from; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'") quote = c
    else if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

// Accepts {"0":"a","1":"b"} and also the looser {0: "a", 1: "b"}.
function parseCellObject(text: string): Record<number, string> | null {
  const end = text.lastIndexOf('}')
  if (end === -1) return null
  const t = text.slice(0, end + 1).trim()

  let obj: any
  try {
    obj = JSON.parse(t)
  } catch {
    try {
      obj = JSON.parse(t.replace(/([{,]\s*)(\d+)\s*:/g, '$1"$2":'))
    } catch {
      return null
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null

  const out: Record<number, string> = {}
  for (const [k, v] of Object.entries(obj)) {
    const i = Number(k)
    if (Number.isInteger(i) && i >= 0) out[i] = cleanCell(v)
  }
  return out
}

function buildOp(name: string, args: string): Op | null {
  const brace = args.indexOf('{')
  const head = (brace === -1 ? args : args.slice(0, brace))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number)
  if (head.some((n) => !Number.isInteger(n) || n < 0)) return null

  if (name === 'deleteRow') return head.length >= 2 ? { kind: 'delete', table: head[0], row: head[1] } : null

  if (brace === -1) return null
  const data = parseCellObject(args.slice(brace))
  if (!data) return null
  if (name === 'insertRow') return head.length >= 1 ? { kind: 'insert', table: head[0], data } : null
  return head.length >= 2 ? { kind: 'update', table: head[0], row: head[1], data } : null
}

// `found` = the reply contained a <tableEdit> block (even an empty one).
function parseOps(raw: string): { ops: Op[]; found: boolean } {
  const blocks = [...raw.matchAll(/<tableEdit>([\s\S]*?)<\/tableEdit>/gi)].map((m) => m[1])
  const found = blocks.length > 0
  const text = (found ? blocks.join('\n') : raw).replace(/<!--/g, '').replace(/-->/g, '')

  const ops: Op[] = []
  const re = /\b(insertRow|updateRow|deleteRow)\s*\(/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const start = re.lastIndex
    const end = findClosingParen(text, start)
    if (end === -1) break
    re.lastIndex = end + 1
    const op = buildOp(m[1], text.slice(start, end))
    if (op) ops.push(op)
  }
  return { ops, found }
}

// Fallback: the model returned a full JSON object { "<table name>": [[...], ...] }.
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
  let any = false
  for (const def of settings.tables) {
    const rows = obj[def.name]
    if (!Array.isArray(rows)) continue
    any = true
    const clean: string[][] = []
    for (const row of rows) {
      if (!Array.isArray(row)) continue
      const cells = def.columns.map((_, i) => cleanCell(row[i]))
      if (cells.every((c) => c === '')) continue
      clean.push(cells)
      if (clean.length >= settings.maxRowsPerTable) break
    }
    out[def.name] = clean
  }
  return any ? out : null
}

// ---------------------------------------------------------------------------
// Applying the edit commands
// ---------------------------------------------------------------------------
// Order: updates (by original row numbers) -> deletes (by original row
// numbers) -> inserts. So the numbers the model saw are always the right ones.
function applyOps(
  current: Tables,
  ops: Op[],
  settings: Settings,
): { tables: Tables; applied: number; skipped: number } {
  const defs = settings.tables
  const tables: Tables = { ...current }
  for (const d of defs) {
    tables[d.name] = (current[d.name] ?? []).map((r) => d.columns.map((_, i) => String(r[i] ?? '')))
  }

  const deletes = new Map<string, Set<number>>()
  const inserts = new Map<string, string[][]>()
  let applied = 0
  let skipped = 0

  for (const op of ops) {
    const def = defs[op.table]
    if (!def) {
      skipped++
      continue
    }
    const rows = tables[def.name]

    if (op.kind === 'insert') {
      const row = def.columns.map((_, i) => op.data[i] ?? '')
      if (row.every((c) => c === '')) {
        skipped++
        continue
      }
      const list = inserts.get(def.name) ?? []
      list.push(row)
      inserts.set(def.name, list)
      applied++
    } else if (op.kind === 'update') {
      if (op.row >= rows.length) {
        skipped++
        continue
      }
      for (const [k, v] of Object.entries(op.data)) {
        const ci = Number(k)
        if (ci < def.columns.length) rows[op.row][ci] = v
      }
      applied++
    } else {
      if (op.row >= rows.length) {
        skipped++
        continue
      }
      const set = deletes.get(def.name) ?? new Set<number>()
      set.add(op.row)
      deletes.set(def.name, set)
      applied++
    }
  }

  for (const def of defs) {
    let rows = tables[def.name]
    const del = deletes.get(def.name)
    if (del) rows = rows.filter((_, i) => !del.has(i))

    const seen = new Set(rows.map((r) => JSON.stringify(r)))
    for (const row of inserts.get(def.name) ?? []) {
      const key = JSON.stringify(row)
      if (seen.has(key)) continue // skip exact duplicates (the ST plugin does too)
      if (rows.length >= settings.maxRowsPerTable) {
        skipped++
        spindle.log.warn(`Memory Tables: "${def.name}" is full (${settings.maxRowsPerTable} rows); an insert was dropped.`)
        continue
      }
      rows.push(row)
      seen.add(key)
    }
    tables[def.name] = rows
  }

  return { tables, applied, skipped }
}

// ---------------------------------------------------------------------------
// Update logic
// ---------------------------------------------------------------------------
async function runUpdate(chatId: string, userId: string, force: boolean): Promise<{ ok: boolean; reason?: string }> {
  if (updating.has(chatId)) return { ok: false, reason: 'busy' }
  const settings = await loadSettings(userId)
  if (!settings.enabled) return { ok: false, reason: 'disabled' }
  if (!force && (failStreak.get(chatId) ?? 0) >= MAX_FAIL_STREAK) return { ok: false, reason: 'paused' }

  updating.add(chatId)
  try {
    const msgs = await spindle.chat.getMessages(chatId)
    const mem = await loadMemory(chatId, userId)

    if (msgs.length < mem.lastCount) mem.lastCount = msgs.length // messages were deleted
    const sinceLast = msgs.length - mem.lastCount
    if (!force && (!settings.autoUpdate || sinceLast < settings.updateEveryN)) return { ok: false, reason: 'not_due' }
    if (msgs.length === 0) return { ok: false, reason: 'empty_chat' }

    const take = Math.min(settings.maxContextMessages, Math.max(sinceLast, 2))
    const recent = msgs
      .slice(-take)
      .map((m: any) => ({ role: roleOf(m), content: cleanMessage(contentText(m.content)) }))
      .filter((m) => m.content !== '')
    if (recent.length === 0) return { ok: false, reason: 'empty_chat' }

    const raw = await callModel(buildUpdateMessages(settings, mem.tables, recent), settings, userId)

    let next: Tables | null = null
    const { ops, found } = parseOps(raw)
    if (ops.length > 0 || found) {
      const res = applyOps(mem.tables, ops, settings)
      if (ops.length > 0 && res.applied === 0) {
        spindle.log.warn(`Memory Tables: none of the ${ops.length} edit commands matched a table or row; keeping old tables.`)
      } else {
        next = res.tables
        if (res.skipped > 0) spindle.log.warn(`Memory Tables: ${res.skipped} edit command(s) were skipped (bad table/row number or empty).`)
      }
    } else {
      const rebuilt = parseTables(raw, settings) // fallback: full JSON reply
      if (rebuilt) next = { ...mem.tables, ...rebuilt }
    }

    if (!next) {
      const snippet = raw.replace(/\s+/g, ' ').slice(0, 200)
      spindle.log.warn(`Memory Tables: model output had no usable edits; keeping old tables. Reply started with: "${snippet}"`)
      failStreak.set(chatId, (failStreak.get(chatId) ?? 0) + 1)
      return { ok: false, reason: 'bad_output' }
    }

    mem.tables = next
    mem.lastCount = msgs.length
    mem.updatedAt = Date.now()
    await saveMemory(chatId, mem, userId)
    failStreak.delete(chatId)
    sendToUser(userId, { type: 'memory_updated', chatId, memory: toClient(mem) })
    return { ok: true }
  } catch (err) {
    failStreak.set(chatId, (failStreak.get(chatId) ?? 0) + 1)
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

      if (settings.mode === 'inline') {
        // Instructions + numbered tables, a couple of messages before the end,
        // so the main model sees them right before it writes (ST uses depth 2).
        const out = messages.slice()
        out.splice(Math.max(out.length - INLINE_DEPTH, 0), 0, { role: 'system', content: buildInlinePrompt(settings, mem.tables) })
        return out
      }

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

// Inline mode: read the <tableEdit> block the main model just wrote.
async function applyInlineEdit(
  chatId: string,
  messageId: string,
  content: string,
  generationType: string | undefined,
  settings: Settings,
  userId: string,
): Promise<boolean> {
  const { ops, found } = parseOps(content)
  const mem = await loadMemory(chatId, userId)

  // Swipe / regenerate of the message we already edited from: go back first.
  const revert = (generationType === 'swipe' || generationType === 'regenerate') && mem.lastEdit?.messageId === messageId
  const base = revert && mem.lastEdit ? mem.lastEdit.before : mem.tables

  if (!found && ops.length === 0) {
    if (revert && mem.lastEdit) {
      mem.tables = mem.lastEdit.before
      mem.lastEdit = undefined
      mem.updatedAt = Date.now()
      await saveMemory(chatId, mem, userId)
      sendToUser(userId, { type: 'memory_updated', chatId, memory: toClient(mem) })
    }
    return false // the model wrote no block
  }

  const res = applyOps(base, ops, settings)
  if (ops.length > 0 && res.applied === 0) {
    spindle.log.warn(`Memory Tables: none of the ${ops.length} edit commands in the reply matched a table or row.`)
  } else {
    if (res.skipped > 0) spindle.log.warn(`Memory Tables: ${res.skipped} edit command(s) were skipped (bad table/row number or empty).`)
    mem.lastEdit = { messageId, before: base }
    mem.tables = res.tables
    mem.updatedAt = Date.now()
    await saveMemory(chatId, mem, userId)
    sendToUser(userId, { type: 'memory_updated', chatId, memory: toClient(mem) })
  }

  // Keep the chat clean: drop the block from the saved message.
  if (settings.stripEditBlock && spindle.permissions.has('chat_mutation')) {
    const stripped = stripEditBlocks(content)
    if (stripped !== '' && stripped !== content) {
      try {
        await spindle.chat.updateMessage(chatId, messageId, { content: stripped })
      } catch (err) {
        spindle.log.warn(`Memory Tables: could not remove the edit block from the message: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  return true
}

interface GenerationEnded {
  chatId?: string
  messageId?: string
  content?: string
  error?: string
  generationType?: string
}

async function handleGenerationEnded(p: GenerationEnded, userId: string): Promise<void> {
  if (!p.chatId) return
  const settings = await loadSettings(userId)
  if (!settings.enabled) return

  if (settings.mode === 'separate') {
    await runUpdate(p.chatId, userId, false)
    return
  }
  if (p.error || !p.messageId || !p.content || p.generationType === 'impersonate') return

  const sawBlock = await applyInlineEdit(p.chatId, p.messageId, p.content, p.generationType, settings, userId)
  if (sawBlock) {
    noBlockStreak.delete(p.chatId)
    return
  }

  // The main model did not write a table block. That is normal when nothing
  // changed, but if it keeps happening it may be ignoring the instructions, so
  // after N replies in a row do ONE separate update (cheap model) as a safety net.
  const streak = (noBlockStreak.get(p.chatId) ?? 0) + 1
  const canFallback = settings.autoUpdate && (failStreak.get(p.chatId) ?? 0) < MAX_FAIL_STREAK
  if (canFallback && streak >= settings.updateEveryN) {
    noBlockStreak.delete(p.chatId)
    spindle.log.info(`Memory Tables: no table block in ${streak} replies in a row; running one separate update.`)
    await runUpdate(p.chatId, userId, true)
  } else {
    noBlockStreak.set(p.chatId, streak)
    spindle.log.info(`Memory Tables: reply had no <tableEdit> block (${streak} in a row).`)
  }
}

function tryRegisterEvents(): void {
  if (eventUnsubscribes.length) return

  // Needs the `generation` permission; the event is the same one Prompt Viewer uses.
  eventUnsubscribes.push(
    spindle.on('GENERATION_ENDED', (value: unknown, userId?: string) => {
      if (!userId || !spindle.permissions.has('generation')) return
      handleGenerationEnded(value as GenerationEnded, userId).catch((err) =>
        spindle.log.error(`Memory Tables: ${err instanceof Error ? err.message : String(err)}`),
      )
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
// Frontend messages (unchanged protocol)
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
      sendToUser(userId, { type: 'memory_loaded', chatId, memory: toClient(memory) }, frontendSessionId)
      break
    }
    case 'save_memory': {
      const mem = await loadMemory(payload.chatId, userId)
      mem.tables = payload.tables
      mem.lastEdit = undefined // manual edits replace the undo snapshot
      mem.updatedAt = Date.now()
      await saveMemory(payload.chatId, mem, userId)
      sendToUser(userId, { type: 'memory_updated', chatId: payload.chatId, memory: toClient(mem) })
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
      failStreak.delete(payload.chatId)
      sendToUser(userId, { type: 'memory_updated', chatId: payload.chatId, memory: toClient(mem) })
      break
    }
    case 'get_settings': {
      let connections: { id: string; name: string; model: string; is_default: boolean }[] = []
      try {
        connections = (await spindle.connections.list(userId)).map((c) => ({
          id: c.id,
          name: c.name,
          model: c.model,
          is_default: c.is_default,
        }))
      } catch {
        // needs the `generation` permission; the UI just shows "Default" then
      }
      sendToUser(userId, { type: 'settings_loaded', settings: await loadSettings(userId), connections }, frontendSessionId)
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
