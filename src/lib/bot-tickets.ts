import { z } from 'zod'
import { ApiError, isUniqueViolation } from './api-error.js'
import { query, withTransaction } from '../db/pool.js'
import { assertRoadAccessUnlessFieldWork, hasPermission, type AuthUser } from '../middleware/auth.js'
import { nextPublicId } from './ids.js'
import { deviceDisplayId, deviceLookupWhere } from './device-ref.js'
import { insertEventParts, resolvePartsCost, visitEventCost } from './parts-cost.js'
import {
  appendTicketIssues,
  assertNoOpenIssueConflicts,
  countOpenTicketIssues,
  loadTicketIssues,
  mapIssueApi,
  replaceTicketIssues,
  resolveIssueSelection,
  resolveOpenTicketIssues,
} from './ticket-issues.js'
import { createNewTicketNotifications } from './notifications.js'
import {
  issueRefSchema,
  mapResolveIssues,
  refsFromLegacyBody,
  resolveIssueRefSchema,
  resolveIssueRefs,
} from './bot-issue-refs.js'
import { paginationMeta, sqlOffset } from './pagination.js'
import { escapeIlike, normalizePhotoRefs, stripUnsafeText } from './sanitize.js'

const photosField = z.array(z.string().min(1).max(180)).max(20).default([]).transform(normalizePhotoRefs)
const textField = (max: number) => z.string().max(max).transform((v) => stripUnsafeText(v, max))

const whatsappAtSchema = z
  .string()
  .refine((v) => !Number.isNaN(Date.parse(v)), 'Reported time must be a valid date and time')
  .refine((v) => Date.parse(v) <= Date.now() + 5 * 60_000, 'Reported time cannot be in the future')
  .nullish()

const RESOLVED_UPDATE_TYPE = 'Site visit — resolved'

function isResolvedUpdate(updateType: string) {
  return updateType === RESOLVED_UPDATE_TYPE
}

function updateEventType(updateType: string) {
  if (isResolvedUpdate(updateType)) return 'visit_resolved'
  if (updateType === 'Waiting for spare') return 'waiting_spare'
  return 'visit_open'
}

export const botRaiseSchema = z
  .object({
    deviceId: z.string().trim().min(1).max(64),
    issues: z.array(issueRefSchema).min(1).optional(),
    categoryId: z.string().uuid().optional(),
    subCategoryId: z.string().uuid().optional(),
    category: z.string().trim().min(1).optional(),
    sub: z.string().trim().min(1).optional(),
    description: textField(2000).optional(),
    reporterType: textField(80).default('Site attendant'),
    priority: textField(40).optional(),
    photos: photosField,
    whatsappAt: whatsappAtSchema,
  })
  .superRefine((data, ctx) => {
    if (!refsFromLegacyBody(data).length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one issue is required (issues[] or category + sub / categoryId + subCategoryId)',
        path: ['issues'],
      })
    }
  })

export const botUpdateSchema = z.object({
  ticketId: z.string().trim().min(1).max(40),
  updateType: z.enum([
    'Site visit — not resolved',
    'Site visit — resolved',
    'Remote check',
    'Waiting for spare',
    'Waiting for traffic police / AMC',
  ]),
  issues: z.array(issueRefSchema).min(1).optional(),
  categoryId: z.string().uuid().optional(),
  subCategoryId: z.string().uuid().optional(),
  category: z.string().trim().min(1).optional(),
  sub: z.string().trim().min(1).optional(),
  workDone: textField(4000).optional(),
  notFixedReason: textField(1000).optional(),
  nextVisitAt: z.string().max(40).optional(),
  cost: z.coerce.number().nonnegative().max(10_000_000).default(0),
  parts: z.array(z.string().uuid()).max(50).default([]),
  photos: photosField,
  closeTicket: z.boolean().default(false),
  resolveIssueIds: z
    .array(z.string().uuid())
    .default([])
    .transform((ids) => [...new Set(ids)]),
  resolveCategoryIds: z
    .array(z.string().uuid())
    .default([])
    .transform((ids) => [...new Set(ids)]),
  /** Resolve some (not all) reported issues. Ticket stays open unless closeTicket is true. */
  resolveIssues: z.array(resolveIssueRefSchema).default([]),
  addIssues: z.array(issueRefSchema).default([]),
  whatsappAt: whatsappAtSchema,
})

export const botCloseSchema = z
  .object({
    ticketId: z.string().trim().min(1).max(40),
    issues: z.array(issueRefSchema).min(1).optional(),
    categoryId: z.string().uuid().optional(),
    subCategoryId: z.string().uuid().optional(),
    category: z.string().trim().min(1).optional(),
    sub: z.string().trim().min(1).optional(),
    workDone: textField(4000).pipe(z.string().min(1)),
    parts: z.array(z.string().uuid()).max(50).default([]),
    photos: photosField,
    cost: z.coerce.number().nonnegative().default(0),
    deviceTested: textField(200).pipe(z.string().min(1)),
    whatsappAt: whatsappAtSchema,
  })
  .superRefine((data, ctx) => {
    if (!refsFromLegacyBody(data).length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one issue is required (issues[] or category + sub / categoryId + subCategoryId)',
        path: ['issues'],
      })
    }
  })

export type BotRaiseBody = z.infer<typeof botRaiseSchema>
export type BotUpdateBody = z.infer<typeof botUpdateSchema>
export type BotCloseBody = z.infer<typeof botCloseSchema>

export async function botRaiseTicket(user: AuthUser, body: BotRaiseBody) {
  const resolvedIssues = await resolveIssueRefs(refsFromLegacyBody(body))
  const primary = resolvedIssues[0]

  const deviceId = body.deviceId.trim()
  const device = await query(
    `SELECT d.*, r.name AS road_name FROM devices d JOIN roads r ON r.id = d.road_id
     WHERE ${deviceLookupWhere('d', 1)} AND d.deleted_at IS NULL`,
    [deviceId],
  )
  if (!device.rowCount) throw new ApiError(404, 'Device not found', 'NOT_FOUND')
  assertRoadAccessUnlessFieldWork(user, device.rows[0].road_id)
  const subIds = resolvedIssues.map((i) => i.subcategoryId)
  await assertNoOpenIssueConflicts({ query }, device.rows[0].id, subIds)
  const publicId = await nextPublicId('TK', 4)
  const status = 'Open'
  let ticketUuid: string
  let raisedEventId: string
  try {
    const createdTicket = await withTransaction(async (client) => {
      const ticket = await client.query(
        `INSERT INTO tickets (
          public_id, device_id, status, priority, reporter_type, description,
          reported_category_id, reported_subcategory_id,
          raised_by_user_id, whatsapp_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [
          publicId,
          device.rows[0].id,
          status,
          body.priority || null,
          body.reporterType,
          body.description || null,
          primary.categoryId,
          primary.subcategoryId,
          user.id,
          body.whatsappAt || null,
        ],
      )
      const id = ticket.rows[0].id as string
      await replaceTicketIssues(client, id, 'reported', resolvedIssues)
      const raisedEvent = await client.query(
        `INSERT INTO ticket_events (ticket_id, event_type, title, body, status_label, actor_user_id, category_id, subcategory_id, photos, whatsapp_at)
         VALUES ($1,'raised','Ticket raised',$2,$3,$4,$5,$6,$7,$8)
         RETURNING id`,
        [
          id,
          body.description || 'Ticket raised',
          status,
          user.id,
          primary.categoryId,
          primary.subcategoryId,
          JSON.stringify(body.photos),
          body.whatsappAt || null,
        ],
      )
      return { id, eventId: raisedEvent.rows[0].id as string }
    })
    ticketUuid = createdTicket.id
    raisedEventId = createdTicket.eventId
  } catch (err) {
    if (isUniqueViolation(err)) {
      await assertNoOpenIssueConflicts({ query }, device.rows[0].id, subIds)
    }
    throw err
  }

  try {
    await createNewTicketNotifications(ticketUuid, raisedEventId)
  } catch (notificationError) {
    console.error(`[notifications] failed after ticket ${publicId} was raised:`, notificationError)
  }

  return {
    id: publicId,
    uuid: ticketUuid,
    eventId: raisedEventId,
    status,
    issuesReported: mapIssueApi(resolvedIssues),
    message: 'Ticket raised',
  }
}

export async function botUpdateTicket(user: AuthUser, body: BotUpdateBody) {
  const ticketId = body.ticketId.trim()
  const ticket = await query(
    `SELECT t.*, d.road_id FROM tickets t JOIN devices d ON d.id = t.device_id
     WHERE (t.public_id = $1 OR t.id::text = $1) AND t.deleted_at IS NULL`,
    [ticketId],
  )
  if (!ticket.rowCount) {
    throw new ApiError(404, 'No tickets available', 'NO_TICKETS_AVAILABLE')
  }
  const t = ticket.rows[0]
  if (t.status === 'Closed') throw new ApiError(409, 'Ticket is closed', 'CLOSED')
  if (body.closeTicket && !hasPermission(user, 'Update ticket', 'x')) {
    throw new ApiError(403, 'Forbidden', 'FORBIDDEN')
  }

  const foundInputs = refsFromLegacyBody(body)
  const foundIssues = foundInputs.length ? await resolveIssueRefs(foundInputs) : null
  const primaryFound = foundIssues?.[0] ?? null
  const newIssues = body.addIssues.length ? await resolveIssueRefs(body.addIssues) : []
  const mappedResolve = await mapResolveIssues(t.id, body.resolveIssues)
  const resolveIssueIds = [...new Set([...body.resolveIssueIds, ...mappedResolve.issueIds])]
  const resolveCategoryIds = [...new Set([...body.resolveCategoryIds, ...mappedResolve.categoryIds])]

  const { partsCost, snapshots } = await resolvePartsCost(body.parts)
  const eventCost = visitEventCost(body.cost, partsCost)

  const isResolved = isResolvedUpdate(body.updateType)
  const eventType = updateEventType(body.updateType)
  const newStatus = body.closeTicket
    ? 'Closed'
    : body.updateType === 'Waiting for spare'
      ? 'Waiting for spare'
      : 'Under repair'

  const runUpdate = () =>
    withTransaction(async (client) => {
      const locked = await client.query<{ status: string }>(
        `SELECT status FROM tickets WHERE id = $1 FOR UPDATE`,
        [t.id],
      )
      const current = locked.rows[0]
      if (!current || current.status === 'Closed') {
        throw new ApiError(409, 'Ticket is closed', 'CLOSED')
      }

      const added = await appendTicketIssues(client, t, newIssues)

      if (foundIssues && primaryFound) {
        await client.query(
          `UPDATE tickets SET found_category_id = $2, found_subcategory_id = $3, updated_at = NOW() WHERE id = $1`,
          [t.id, primaryFound.categoryId, primaryFound.subcategoryId],
        )
        await replaceTicketIssues(client, t.id, 'found', foundIssues)
      }

      const inserted = await client.query(
        `INSERT INTO ticket_events (
           ticket_id, event_type, title, body, status_label, actor_user_id,
           category_id, subcategory_id, cost, next_visit_at, not_fixed_reason, work_done, photos, parts, meta,
           whatsapp_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         RETURNING id`,
        [
          t.id,
          eventType,
          body.updateType,
          body.workDone || body.updateType,
          body.closeTicket ? 'Closed' : 'Still open',
          user.id,
          primaryFound?.categoryId || body.categoryId || null,
          primaryFound?.subcategoryId || body.subCategoryId || null,
          eventCost,
          body.nextVisitAt || null,
          body.notFixedReason || null,
          body.workDone || null,
          JSON.stringify(body.photos),
          JSON.stringify(snapshots),
          JSON.stringify(body.closeTicket ? { closedTicket: true } : {}),
          body.whatsappAt || null,
        ],
      )
      const id = inserted.rows[0].id as string
      await insertEventParts(client, id, snapshots)

      const resolveCtx = { eventId: id, userId: user.id }
      const resolved = await resolveIssueSelection(
        client,
        t.id,
        { issueIds: resolveIssueIds, categoryIds: resolveCategoryIds },
        resolveCtx,
      )
      if (body.closeTicket) {
        resolved.push(...(await resolveOpenTicketIssues(client, t.id, resolveCtx)))
      }

      await client.query(
        `UPDATE tickets SET
           status = $2,
           total_cost = total_cost + $3,
           closed_at = CASE WHEN $2 = 'Closed' THEN NOW() ELSE closed_at END,
           updated_at = NOW()
         WHERE id = $1`,
        [t.id, newStatus, eventCost],
      )

      return {
        eventId: id,
        addedIssues: added,
        resolvedIssues: resolved,
        openIssueCount: await countOpenTicketIssues(client, t.id),
      }
    })

  let saved: Awaited<ReturnType<typeof runUpdate>>
  try {
    saved = await runUpdate()
  } catch (err) {
    if (isUniqueViolation(err) && newIssues.length) {
      await assertNoOpenIssueConflicts(
        { query },
        t.device_id,
        newIssues.map((i) => i.subcategoryId),
        t.id,
      )
    }
    throw err
  }

  return {
    id: t.public_id,
    eventId: saved.eventId,
    status: newStatus,
    cost: eventCost,
    partsCost,
    labourCost: body.cost,
    parts: snapshots,
    resolvedReady: isResolved,
    closed: body.closeTicket,
    addedIssues: mapIssueApi(saved.addedIssues),
    resolvedIssues: mapIssueApi(saved.resolvedIssues),
    openIssueCount: saved.openIssueCount,
    message: body.closeTicket ? 'Update saved and ticket closed' : 'Update saved',
  }
}

export async function botCloseTicket(user: AuthUser, body: BotCloseBody) {
  if (body.deviceTested.toLowerCase().includes('not tested')) {
    throw new ApiError(400, 'Device must be tested before closing', 'NOT_TESTED')
  }

  const closeIssues = await resolveIssueRefs(refsFromLegacyBody(body))
  const primaryClose = closeIssues[0]

  const ticket = await query(
    `SELECT t.*, d.road_id FROM tickets t JOIN devices d ON d.id = t.device_id
     WHERE (t.public_id = $1 OR t.id::text = $1) AND t.deleted_at IS NULL`,
    [body.ticketId.trim()],
  )
  if (!ticket.rowCount) throw new ApiError(404, 'Ticket not found', 'NOT_FOUND')
  const t = ticket.rows[0]
  if (t.status === 'Closed') throw new ApiError(409, 'Already closed', 'CLOSED')

  const { partsCost, snapshots } = await resolvePartsCost(body.parts)
  const eventCost = visitEventCost(body.cost, partsCost)

  await withTransaction(async (client) => {
    const inserted = await client.query(
      `INSERT INTO ticket_events (
         ticket_id, event_type, title, body, status_label, actor_user_id,
         category_id, subcategory_id, cost, work_done, photos, parts, meta, whatsapp_at
       ) VALUES ($1,'closed','Ticket closed',$2,'Closed',$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING id`,
      [
        t.id,
        body.workDone,
        user.id,
        primaryClose.categoryId,
        primaryClose.subcategoryId,
        eventCost,
        body.workDone,
        JSON.stringify(body.photos),
        JSON.stringify(snapshots),
        JSON.stringify({ deviceTested: body.deviceTested }),
        body.whatsappAt || null,
      ],
    )
    const eventId = inserted.rows[0].id as string
    await insertEventParts(client, eventId, snapshots)
    await resolveOpenTicketIssues(client, t.id, { eventId, userId: user.id })

    await client.query(
      `UPDATE tickets SET
         status = 'Closed',
         found_category_id = $2,
         found_subcategory_id = $3,
         closed_at = NOW(),
         total_cost = total_cost + $4,
         updated_at = NOW()
       WHERE id = $1`,
      [t.id, primaryClose.categoryId, primaryClose.subcategoryId, eventCost],
    )
    await replaceTicketIssues(client, t.id, 'found', closeIssues)
  })

  return {
    id: t.public_id,
    status: 'Closed',
    cost: eventCost,
    partsCost,
    labourCost: body.cost,
    parts: snapshots,
    issuesFound: mapIssueApi(closeIssues),
    message: 'Ticket closed',
  }
}

function displayStatus(status: string) {
  return status === 'New' ? 'Open' : status
}

function listStatus(status: string, assigneeId: string | null) {
  const s = displayStatus(status)
  if (assigneeId && s === 'Open') return 'Under repair'
  return s
}

function tabForStatus(status: string, assigneeId: string | null) {
  if (status === 'Closed') return 'cls'
  if ((status === 'Open' || status === 'New') && !assigneeId) return 'open'
  return 'urp'
}

export async function botGetTicket(ticketIdRaw: string) {
  const result = await query(
    `SELECT t.*, d.public_id AS device_public_id, d.slot_id, d.slot_number, d.road_id,
            r.name AS road_name, ru.full_name AS raised_by_name,
            rc.name AS reported_cat, rs.name AS reported_sub,
            fc.name AS found_cat, fs.name AS found_sub
     FROM tickets t
     JOIN devices d ON d.id = t.device_id
     JOIN roads r ON r.id = d.road_id
     LEFT JOIN users ru ON ru.id = t.raised_by_user_id
     LEFT JOIN issue_categories rc ON rc.id = t.reported_category_id
     LEFT JOIN issue_subcategories rs ON rs.id = t.reported_subcategory_id
     LEFT JOIN issue_categories fc ON fc.id = t.found_category_id
     LEFT JOIN issue_subcategories fs ON fs.id = t.found_subcategory_id
     WHERE (t.public_id = $1 OR t.id::text = $1) AND t.deleted_at IS NULL`,
    [ticketIdRaw.trim()],
  )
  if (!result.rowCount) throw new ApiError(404, 'Ticket not found', 'NOT_FOUND')
  const t = result.rows[0]
  const ticketIssueLists = await loadTicketIssues(t.id)
  const events = await query(
    `SELECT e.*, u.full_name AS actor_name, c.name AS cat_name, s.name AS sub_name
     FROM ticket_events e
     LEFT JOIN users u ON u.id = e.actor_user_id
     LEFT JOIN issue_categories c ON c.id = e.category_id
     LEFT JOIN issue_subcategories s ON s.id = e.subcategory_id
     WHERE e.ticket_id = $1
     ORDER BY e.created_at DESC`,
    [t.id],
  )
  const daysOpen = Math.floor(
    ((t.closed_at ? new Date(t.closed_at).getTime() : Date.now()) - new Date(t.raised_at).getTime()) /
      86400000,
  )
  const resolvedByEvent = new Map<string, ReturnType<typeof mapIssueApi>>()
  for (const issue of ticketIssueLists.reported) {
    if (!issue.resolvedEventId) continue
    const list = resolvedByEvent.get(issue.resolvedEventId) || []
    list.push(...mapIssueApi([issue]))
    resolvedByEvent.set(issue.resolvedEventId, list)
  }
  return {
    header: {
      id: t.public_id,
      uuid: t.id,
      deviceId: deviceDisplayId({ slot_id: t.slot_id, public_id: t.device_public_id }),
      slotId: t.slot_id != null && t.slot_id !== '' ? Number(t.slot_id) : null,
      road: t.road_name,
      slot: t.slot_number,
      status: displayStatus(t.status),
      whatsappAt: t.whatsapp_at ?? null,
      createdAt: t.created_at,
      raisedAt: t.raised_at,
      closedAt: t.closed_at,
      raisedBy: t.raised_by_name,
      daysOpen,
    },
    issuesReported: mapIssueApi(ticketIssueLists.reported),
    issuesFound: mapIssueApi(ticketIssueLists.found),
    openIssueCount: ticketIssueLists.reported.filter((i) => i.status === 'Open').length,
    workHistory: events.rows.map((e) => ({
      eventId: e.id,
      when: e.created_at,
      whatsappAt: e.whatsapp_at ?? null,
      actor: e.actor_name,
      title: e.title,
      status: e.status_label,
      eventType: e.event_type,
      workDone: e.work_done || null,
      photos: e.photos,
      resolvedIssues: resolvedByEvent.get(e.id) || [],
    })),
  }
}

/** Same card rules as GET /api/tickets tiles. Total = Open, not attended + Under repair. */
const NOT_ATTENDED_SQL = `t.status IN ('Open', 'New') AND t.assignee_id IS NULL`
const UNDER_REPAIR_STATUS_SQL = `(t.status = 'Under repair' OR (t.assignee_id IS NOT NULL AND t.status IN ('Open', 'New')))`
const OVER_3_DAYS_SQL = `t.raised_at < NOW() - INTERVAL '3 days'`

export async function botListTickets(filters: {
  tab?: 'open' | 'urp' | 'cls'
  q?: string
  device?: string
  page: number
  limit: number
}) {
  const params: unknown[] = []
  const baseWhere = [`t.deleted_at IS NULL`]
  if (filters.q) {
    params.push(`%${escapeIlike(filters.q)}%`)
    baseWhere.push(
      `(t.public_id ILIKE $${params.length} ESCAPE '!' OR d.slot_number ILIKE $${params.length} ESCAPE '!' OR r.name ILIKE $${params.length} ESCAPE '!')`,
    )
  }
  if (filters.device) {
    params.push(filters.device)
    baseWhere.push(`(${deviceLookupWhere('d', params.length)})`)
  }
  const pageWhere = [...baseWhere]
  if (filters.tab === 'open') {
    pageWhere.push(`t.status IN ('Open', 'New') AND t.assignee_id IS NULL`)
    pageWhere.push(
      `NOT EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id = t.id AND e.event_type IN ('visit_open','visit_resolved','waiting_spare','reclassified'))`,
    )
  } else if (filters.tab === 'urp') {
    pageWhere.push(`t.status <> 'Closed'`)
    pageWhere.push(
      `(t.assignee_id IS NOT NULL OR t.status IN ('Under repair', 'Waiting for spare')
        OR EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id = t.id AND e.event_type IN ('visit_open','visit_resolved','waiting_spare','reclassified')))`,
    )
  } else if (filters.tab === 'cls') {
    pageWhere.push(`t.status = 'Closed'`)
  }
  const baseWhereSql = `WHERE ${baseWhere.join(' AND ')}`
  const whereSql = `WHERE ${pageWhere.join(' AND ')}`
  const fromSql = `FROM tickets t
     JOIN devices d ON d.id = t.device_id
     JOIN roads r ON r.id = d.road_id
     LEFT JOIN users ru ON ru.id = t.raised_by_user_id`
  const agg = await query<{
    open_not_attended: number
    under_repair: number
    waiting_spare: number
    open_over_3: number
    tab_cls: number
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE ${NOT_ATTENDED_SQL})::int AS open_not_attended,
       COUNT(*) FILTER (WHERE ${UNDER_REPAIR_STATUS_SQL})::int AS under_repair,
       COUNT(*) FILTER (WHERE t.status = 'Waiting for spare')::int AS waiting_spare,
       COUNT(*) FILTER (WHERE t.status <> 'Closed' AND ${OVER_3_DAYS_SQL})::int AS open_over_3,
       COUNT(*) FILTER (WHERE t.status = 'Closed')::int AS tab_cls
     ${fromSql}
     ${baseWhereSql}`,
    params,
  )
  const a = agg.rows[0]
  const count = await query<{ n: number }>(`SELECT COUNT(*)::int AS n ${fromSql} ${whereSql}`, params)
  const total = count.rows[0]?.n ?? 0
  params.push(filters.limit, sqlOffset(filters.page, filters.limit))
  const result = await query(
    `SELECT t.public_id, t.id, t.status, t.assignee_id, t.raised_at, t.closed_at, t.whatsapp_at, t.created_at,
            d.public_id AS device_public_id, d.slot_id, d.slot_number, r.name AS road_name, ru.full_name AS raised_by_name
     ${fromSql} ${whereSql}
     ORDER BY t.raised_at DESC, t.public_id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  )
  const rows = result.rows.map((t) => {
    const daysOpen = Math.floor(
      ((t.closed_at ? new Date(t.closed_at).getTime() : Date.now()) - new Date(t.raised_at).getTime()) /
        86400000,
    )
    const status = listStatus(t.status, t.assignee_id)
    return {
      id: t.public_id,
      uuid: t.id,
      deviceId: deviceDisplayId({ slot_id: t.slot_id, public_id: t.device_public_id }),
      slotLabel: t.slot_number,
      road: t.road_name,
      status,
      tab: tabForStatus(t.status, t.assignee_id),
      raisedBy: t.raised_by_name,
      raisedAt: t.raised_at,
      whatsappAt: t.whatsapp_at,
      createdAt: t.created_at,
      closedAt: t.status === 'Closed' ? t.closed_at : null,
      daysOpen,
    }
  })
  return {
    rows,
    pagination: paginationMeta(filters.page, filters.limit, total),
    tiles: [
      {
        value: String((a?.open_not_attended ?? 0) + (a?.under_repair ?? 0)),
        label: 'Total',
      },
      { value: String(a?.open_not_attended ?? 0), label: 'Open, not attended', tone: 'bad' },
      { value: String(a?.under_repair ?? 0), label: 'Under repair', tone: 'warn' },
      { value: String(a?.waiting_spare ?? 0), label: 'Waiting for spare', tone: 'warn' },
      { value: String(a?.open_over_3 ?? 0), label: 'Open over 3 days', tone: 'bad' },
      { value: String(a?.tab_cls ?? 0), label: 'Closed', tone: 'ok' },
    ],
  }
}

export async function botClosePreview(ticketIdRaw: string) {
  const ticket = await query(
    `SELECT t.id FROM tickets t
     WHERE (t.public_id = $1 OR t.id::text = $1) AND t.deleted_at IS NULL`,
    [ticketIdRaw.trim()],
  )
  if (!ticket.rowCount) throw new ApiError(404, 'Ticket not found', 'NOT_FOUND')
  const events = await query(
    `SELECT created_at, work_done, title, cost FROM ticket_events
     WHERE ticket_id = $1 AND cost IS NOT NULL
     ORDER BY created_at`,
    [ticket.rows[0].id],
  )
  const rows = events.rows.map((e) => ({
    date: e.created_at,
    work: e.work_done || e.title,
    cost: Number(e.cost || 0),
  }))
  return { rows, total: rows.reduce((s, r) => s + r.cost, 0) }
}

export async function botAttachEventPhotos(
  ticketIdRaw: string,
  eventId: string,
  photos: string[],
  kind: 'raised' | 'update',
  userId: string,
) {
  const ticket = await query(
    `SELECT t.* FROM tickets t
     WHERE (t.public_id = $1 OR t.id::text = $1) AND t.deleted_at IS NULL`,
    [ticketIdRaw.trim()],
  )
  if (!ticket.rowCount) throw new ApiError(404, 'Ticket not found', 'NOT_FOUND')
  const t = ticket.rows[0]
  const event = await query(
    `SELECT id, photos, event_type, status_label, actor_user_id FROM ticket_events
     WHERE id = $1 AND ticket_id = $2`,
    [eventId, t.id],
  )
  if (!event.rowCount) throw new ApiError(404, 'Event not found', 'NOT_FOUND')
  const ev = event.rows[0]
  if (kind === 'raised' && ev.event_type !== 'raised') {
    throw new ApiError(400, 'Event is not a raised event', 'VALIDATION_ERROR')
  }
  if (ev.actor_user_id && ev.actor_user_id !== userId) {
    throw new ApiError(403, 'Only the user who added this entry can attach photos to it', 'FORBIDDEN')
  }
  const isOwnClosing = ev.status_label === 'Closed' && ev.actor_user_id === userId
  if (t.status === 'Closed' && !isOwnClosing && kind === 'update') {
    throw new ApiError(409, 'Ticket is closed', 'CLOSED')
  }
  if (t.status === 'Closed' && kind === 'raised') {
    throw new ApiError(409, 'Ticket is closed', 'CLOSED')
  }
  const existing = Array.isArray(ev.photos) ? ev.photos : []
  const next = [...existing, ...normalizePhotoRefs(photos)]
  await query(`UPDATE ticket_events SET photos = $2::jsonb WHERE id = $1`, [eventId, JSON.stringify(next)])
  return { eventId, photos: next }
}
