/**
 * Isolated /api/bot flow: Bot-only login, issue lookup, single and batch
 * raise/update/close/delete, and share-activity (WhatsApp skipped).
 * Admin JWTs must be refused. Never prints tokens or passwords.
 * Run: npm run test:smoke:bot
 */
import 'dotenv/config'
import { createApp } from '../src/app.js'
import { closeDb, query } from '../src/db/pool.js'
import { signAccessToken } from '../src/lib/auth.js'
import { BOT_ACCOUNT } from '../src/lib/bot-account.js'
import { todayIst } from '../src/lib/eod-report.js'

const app = createApp()
const server = app.listen(0)
const port = (server.address() as { port: number }).port
const base = `http://127.0.0.1:${port}`

type Auth = Record<string, string>

async function call(path: string, init: RequestInit = {}) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
  })
  const body = await res.json().catch(() => ({}))
  return { status: res.status, body, headers: res.headers }
}

function post(path: string, auth: Auth | undefined, payload: unknown) {
  return call(path, { method: 'POST', headers: auth, body: JSON.stringify(payload) })
}

function assert(cond: unknown, msg: string) {
  if (!cond) throw new Error(msg)
}

function brief(res: { status: number; body: unknown }) {
  return `${res.status} ${JSON.stringify(res.body).slice(0, 280)}`
}

async function mintAdminAuth(): Promise<Auth> {
  const admin = await query<{ id: string; pv: number }>(
    `SELECT u.id, COALESCE(u.password_version, 0) AS pv
     FROM users u JOIN roles r ON r.id = u.role_id
     WHERE r.name = 'Admin' AND u.status = 'Active'
     ORDER BY u.created_at LIMIT 1`,
  )
  assert(admin.rowCount, 'need an Active Admin to mint a token')
  const { token } = signAccessToken(admin.rows[0].id, undefined, admin.rows[0].pv)
  return { Authorization: `Bearer ${token}` }
}

async function botLogin(): Promise<Auth> {
  const login = await call('/api/bot/login', {
    method: 'POST',
    body: JSON.stringify({ identifier: BOT_ACCOUNT.mobile, password: BOT_ACCOUNT.password }),
  })
  assert(
    login.status === 200 && login.body.data?.token,
    `bot login failed (run npm run db:ensure-bot): ${brief(login)}`,
  )
  assert(login.body.data.user?.role === 'Bot', 'bot login must return role Bot')
  assert(login.body.data.expiresIn === '24h', `bot token TTL must be 24h, got ${login.body.data.expiresIn}`)
  const payload = JSON.parse(
    Buffer.from(String(login.body.data.token).split('.')[1], 'base64url').toString('utf8'),
  ) as { exp: number; iat?: number; aud?: string | string[]; alg?: string }
  const ttlSec = payload.exp - (payload.iat || Math.floor(Date.now() / 1000))
  assert(ttlSec >= 23 * 3600 && ttlSec <= 25 * 3600, `bot JWT exp must be ~24h, got ${ttlSec}s`)
  const aud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud
  assert(aud === 'bot-api', `bot JWT aud must be bot-api, got ${String(aud)}`)
  return { Authorization: `Bearer ${login.body.data.token as string}` }
}

async function main() {
  const admin = await mintAdminAuth()
  const bot = await botLogin()

  const adminMe = await call('/api/auth/me', { headers: admin })
  const adminIdentifier = (adminMe.body.data?.mobile || adminMe.body.data?.email) as string
  if (adminIdentifier) {
    const adminBotLogin = await call('/api/bot/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: adminIdentifier, password: 'not-the-password' }),
    })
    assert(
      adminBotLogin.status === 401 || adminBotLogin.body.code === 'BOT_ONLY',
      `non-bot login on /api/bot/login must fail, got ${brief(adminBotLogin)}`,
    )
  }
  console.log('OK /api/bot/login accepts the Bot account')

  const adminOnBot = await post('/api/bot/tickets', admin, {
    deviceId: 'nope',
    issues: [{ categoryId: '00000000-0000-0000-0000-000000000001', subCategoryId: '00000000-0000-0000-0000-000000000002' }],
  })
  assert(adminOnBot.status === 403 && adminOnBot.body.code === 'BOT_ONLY', `admin JWT on /api/bot/tickets must be BOT_ONLY, got ${brief(adminOnBot)}`)
  console.log('OK admin JWT cannot call /api/bot/tickets')

  const usersForbidden = await call('/api/users', { headers: bot })
  assert(usersForbidden.status === 401 || usersForbidden.status === 403, `bot must not list users, got ${brief(usersForbidden)}`)
  const webTickets = await call('/api/tickets', { headers: bot })
  assert(webTickets.status === 401, `bot JWT must not work on /api/tickets, got ${brief(webTickets)}`)
  console.log('OK bot cannot hit Users or web ticket APIs')

  const issues = await call('/api/bot/issues', { headers: bot })
  assert(issues.headers.get('x-content-type-options') === 'nosniff', 'nosniff header missing')
  assert(String(issues.headers.get('cache-control') || '').includes('no-store'), 'no-store header missing')
  assert(issues.headers.get('x-frame-options') === 'DENY', 'frame deny header missing')
  const catalog = issues.body.data
  const categories = Array.isArray(catalog) ? catalog : catalog?.categories
  assert(issues.status === 200 && categories?.[0]?.subs?.length, `bot issues failed: ${brief(issues)}`)
  assert(Array.isArray(catalog.issues) && catalog.issues.length, 'bot issues must include flat issues[]')
  const issue = {
    categoryId: categories[0].id as string,
    subCategoryId: categories[0].subs[0].id as string,
  }
  const issueB = {
    categoryId: categories[0].id as string,
    subCategoryId: (categories[0].subs[1]?.id || categories[1]?.subs[0]?.id) as string,
  }
  assert(issueB.subCategoryId, 'need a second issue sub-category')
  const namedA = { category: categories[0].name as string, sub: categories[0].subs[0].name as string }
  const namedB = {
    category: (categories[0].subs[1] ? categories[0].name : categories[1].name) as string,
    sub: (categories[0].subs[1]?.name || categories[1].subs[0].name) as string,
  }

  const roads = await call('/api/roads', { headers: admin })
  const roadId = roads.body.data[0].id as string
  let seq = 0
  async function newDevice() {
    seq += 1
    const res = await post('/api/devices', admin, {
      roadId,
      slotNumber: `BOT-${Date.now()}-${seq}`,
      installedOn: '2026-09-01',
    })
    assert(res.status === 201, `device create failed: ${brief(res)}`)
    return res.body.data.publicId as string
  }

  const d1 = await newDevice()
  const single = await post('/api/bot/tickets', bot, {
    deviceId: d1,
    issues: [issue],
    description: 'Bot single raise',
  })
  assert(single.status === 200 && single.body.data?.summary?.succeeded === 1, `single raise failed: ${brief(single)}`)
  const ticket1 = single.body.data.results[0].data.id as string
  console.log('OK single raise')

  const d2 = await newDevice()
  const d3 = await newDevice()
  const batchRaise = await post('/api/bot/tickets', bot, {
    tickets: [
      { deviceId: d2, issues: [issueB], description: 'Bot batch A' },
      { deviceId: 'PD-DOES-NOT-EXIST', issues: [issue] },
      { deviceId: d3, issues: [issue], description: 'Bot batch B' },
    ],
  })
  assert(batchRaise.status === 207, `mixed raise must be 207, got ${brief(batchRaise)}`)
  assert(batchRaise.body.data.summary.succeeded === 2 && batchRaise.body.data.summary.failed === 1, `mixed raise summary: ${brief(batchRaise)}`)
  assert(batchRaise.body.data.results[1].success === false, 'bad device must fail')
  const ticket2 = batchRaise.body.data.results[0].data.id as string
  const ticket3 = batchRaise.body.data.results[2].data.id as string
  console.log('OK batch raise with partial failure')

  const d4 = await newDevice()
  const two = await post('/api/bot/tickets', bot, {
    deviceId: d4,
    issues: [namedA, namedB],
    description: 'Bot two issues',
  })
  assert(two.status === 200 && two.body.data.results[0].data.issuesReported?.length === 2, `two-issue raise: ${brief(two)}`)
  const ticket4 = two.body.data.results[0].data.id as string
  const detail = await call(`/api/bot/tickets/${ticket4}`, { headers: bot })
  assert(detail.status === 200 && detail.body.data.openIssueCount === 2, `GET ticket: ${brief(detail)}`)
  const listed = await call('/api/bot/tickets?tab=open&limit=10', { headers: bot })
  assert(listed.status === 200 && Array.isArray(listed.body.data.rows), `GET tickets: ${brief(listed)}`)
  const tiles = listed.body.data.tiles as Array<{ value: string; label: string }> | undefined
  assert(Array.isArray(tiles) && tiles[0]?.label === 'Total', `GET tickets tiles Total: ${brief(listed)}`)
  const openN = Number(tiles.find((t) => t.label === 'Open, not attended')?.value)
  const urN = Number(tiles.find((t) => t.label === 'Under repair')?.value)
  assert(Number(tiles[0].value) === openN + urN, `Total tile must equal Open, not attended + Under repair: ${brief(listed)}`)
  const parts = await call('/api/bot/parts', { headers: bot })
  assert(parts.status === 200 && Array.isArray(parts.body.data), `GET parts: ${brief(parts)}`)
  console.log('OK GET issues, ticket, list, parts')

  const partial = await post('/api/bot/tickets/updates', bot, {
    ticketId: ticket4,
    updateType: 'Site visit — resolved',
    resolveIssues: [namedA],
    workDone: '<script>alert(1)</script><img src=x onerror=alert(1)>Resolved one of two issues',
  })
  const partialData = partial.body.data.results[0].data
  assert(partial.status === 200 && partialData.openIssueCount === 1, `partial resolve: ${brief(partial)}`)
  assert(partialData.status !== 'Closed', 'partial resolve must leave ticket open')
  const after = await call(`/api/bot/tickets/${ticket4}`, { headers: bot })
  assert(after.body.data.openIssueCount === 1, `openIssueCount after partial: ${brief(after)}`)
  const stillOpen = (after.body.data.issuesReported || []).filter((i: { status?: string }) => i.status === 'Open')
  assert(stillOpen.length === 1, 'one reported issue must remain Open')
  const historyText = JSON.stringify(after.body.data.workHistory || [])
  assert(!historyText.toLowerCase().includes('<script') && !historyText.toLowerCase().includes('onerror'), 'stored update must not keep HTML/JS')
  assert(historyText.includes('Resolved one of two issues'), 'sanitized workDone must keep the plain text')
  const sqli = await call(`/api/bot/tickets?q=${encodeURIComponent(`'; DROP TABLE tickets;--`)}`, { headers: bot })
  assert(sqli.status === 200, `search must not fail on special characters: ${brief(sqli)}`)
  console.log('OK resolve one of two issues without closing')

  const upd = await post('/api/bot/tickets/updates', bot, {
    ticketId: ticket1,
    updateType: 'Remote check',
    workDone: 'Checked remotely',
  })
  assert(upd.status === 200 && upd.body.data.results[0].data.status === 'Under repair', `single update failed: ${brief(upd)}`)

  const batchUpd = await post('/api/bot/tickets/updates', bot, {
    tickets: [
      { ticketId: ticket2, updateType: 'Site visit — not resolved', workDone: 'Opened housing' },
      { ticketId: 'TK-MISSING', updateType: 'Remote check' },
    ],
  })
  assert(batchUpd.status === 207 && batchUpd.body.data.summary.succeeded === 1, `batch update: ${brief(batchUpd)}`)
  console.log('OK single and batch update')

  const closeOne = await post('/api/bot/tickets/close', bot, {
    ticketId: ticket1,
    issues: [issue],
    workDone: 'Replaced board',
    deviceTested: 'Yes, tested',
  })
  assert(closeOne.status === 200 && closeOne.body.data.results[0].data.status === 'Closed', `close failed: ${brief(closeOne)}`)

  const batchClose = await post('/api/bot/tickets/close', bot, {
    tickets: [
      { ticketId: ticket2, issues: [issueB], workDone: 'Fixed', deviceTested: 'Yes, tested' },
      { ticketId: ticket1, issues: [issue], workDone: 'Again', deviceTested: 'Yes, tested' },
    ],
  })
  assert(batchClose.status === 207, `close mixed must be 207, got ${brief(batchClose)}`)
  assert(batchClose.body.data.results[1].error?.code === 'CLOSED', `second close should be CLOSED, got ${brief(batchClose)}`)
  console.log('OK single and batch close')

  const del = await post('/api/bot/tickets/delete', bot, { ticketId: ticket3 })
  assert(
    del.status === 403 && del.body.code === 'DELETE_NOT_ALLOWED',
    `bot must not delete tickets, got ${brief(del)}`,
  )
  const delMethod = await call(`/api/bot/tickets/${ticket3}`, { method: 'DELETE', headers: bot })
  assert(
    delMethod.status === 403 && delMethod.body.code === 'DELETE_NOT_ALLOWED',
    `bot DELETE method must be refused, got ${brief(delMethod)}`,
  )
  console.log('OK bot cannot delete')

  const noGroup = await post('/api/bot/reports/share-activity', bot, { date: todayIst() })
  assert(noGroup.status === 400, `share without group must 400, got ${brief(noGroup)}`)

  const oneDay = await post('/api/bot/reports/share-activity', bot, {
    date: todayIst(),
    groupName: 'Ops Group',
  })
  assert(oneDay.status === 200, `one-day share failed: ${brief(oneDay)}`)
  assert(oneDay.body.data.delivery.status === 'skipped', 'WhatsApp must be skipped')
  assert(oneDay.body.data.details === null, 'one-day share must omit details')
  assert(typeof oneDay.body.data.text === 'string' && oneDay.body.data.text.includes('USER-WISE TICKET ACTIVITY'), 'text missing')
  console.log('OK one-day share is summary only and skips WhatsApp')

  const yesterday = (() => {
    const d = new Date(`${todayIst()}T00:00:00Z`)
    d.setUTCDate(d.getUTCDate() - 1)
    return d.toISOString().slice(0, 10)
  })()
  await query(`UPDATE tickets SET raised_at = $2, created_at = $2 WHERE public_id = $1`, [
    ticket2,
    `${yesterday}T10:00:00+05:30`,
  ])
  const multi = await post('/api/bot/reports/share-activity', bot, {
    from: yesterday,
    to: todayIst(),
    groupNumber: '919999999999',
  })
  assert(multi.status === 200 && multi.body.data.period.days >= 2, `multi-day share failed: ${brief(multi)}`)
  assert(multi.body.data.details && Array.isArray(multi.body.data.details.raised), 'multi-day must include details')
  assert(String(multi.body.data.text).includes('TICKETS RAISED'), 'multi-day text must list tickets')
  console.log('OK multi-day share includes detailed ticket lists')

  const logout = await post('/api/bot/logout', bot, {})
  assert(logout.status === 200, `logout failed: ${brief(logout)}`)
  const afterLogout = await call('/api/bot/issues', { headers: bot })
  assert(afterLogout.status === 401, `revoked bot token must fail, got ${brief(afterLogout)}`)
  console.log('OK bot logout revokes the token')

  console.log('\nBot API verification passed')
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(async () => {
    server.close()
    await closeDb()
  })
