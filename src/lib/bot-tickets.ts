import { z } from 'zod'
import { ApiError, isUniqueViolation } from './api-error.js'
import { query, withTransaction } from '../db/pool.js'
import { assertRoadAccessUnlessFieldWork, hasPermission, type AuthUser } from '../middleware/auth.js'
import { nextPublicId } from './ids.js'
import { deviceLookupWhere } from './device-ref.js'
import { insertEventParts, resolvePartsCost, visitEventCost } from './parts-cost.js'
import {
  appendTicketIssues,
  assertNoOpenIssueConflicts,
  countOpenTicketIssues,
  issuePairSchema,
  mapIssueApi,
  normalizeIssueList,
  replaceTicketIssues,
  resolveIssuePairs,
  resolveIssueSelection,
  resolveOpenTicketIssues,
} from './ticket-issues.js'
import { createNewTicketNotifications } from './notifications.js'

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
    deviceId: z.string().min(1),
    issues: z.array(issuePairSchema).min(1).optional(),
    categoryId: z.string().uuid().optional(),
    subCategoryId: z.string().uuid().optional(),
    description: z.string().optional(),
    reporterType: z.string().default('Site attendant'),
    priority: z.string().optional(),
    photos: z.array(z.string()).default([]),
    whatsappAt: whatsappAtSchema,
  })
  .superRefine((data, ctx) => {
    if (!normalizeIssueList(data).length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one issue is required (issues[] or categoryId + subCategoryId)',
        path: ['issues'],
      })
    }
  })

export const botUpdateSchema = z.object({
  ticketId: z.string().min(1),
  updateType: z.enum([
    'Site visit — not resolved',
    'Site visit — resolved',
    'Remote check',
    'Waiting for spare',
    'Waiting for traffic police / AMC',
  ]),
  issues: z.array(issuePairSchema).min(1).optional(),
  categoryId: z.string().uuid().optional(),
  subCategoryId: z.string().uuid().optional(),
  workDone: z.string().optional(),
  notFixedReason: z.string().optional(),
  nextVisitAt: z.string().optional(),
  cost: z.coerce.number().nonnegative().default(0),
  parts: z.array(z.string().uuid()).default([]),
  photos: z.array(z.string()).default([]),
  closeTicket: z.boolean().default(false),
  resolveIssueIds: z
    .array(z.string().uuid())
    .default([])
    .transform((ids) => [...new Set(ids)]),
  resolveCategoryIds: z
    .array(z.string().uuid())
    .default([])
    .transform((ids) => [...new Set(ids)]),
  addIssues: z.array(issuePairSchema).default([]),
  whatsappAt: whatsappAtSchema,
})

export const botCloseSchema = z
  .object({
    ticketId: z.string().min(1),
    issues: z.array(issuePairSchema).min(1).optional(),
    categoryId: z.string().uuid().optional(),
    subCategoryId: z.string().uuid().optional(),
    workDone: z.string().min(1),
    parts: z.array(z.string().uuid()).default([]),
    photos: z.array(z.string()).default([]),
    cost: z.coerce.number().nonnegative().default(0),
    deviceTested: z.string().min(1),
    whatsappAt: whatsappAtSchema,
  })
  .superRefine((data, ctx) => {
    if (!normalizeIssueList(data).length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one issue is required (issues[] or categoryId + subCategoryId)',
        path: ['issues'],
      })
    }
  })

export const botDeleteSchema = z.object({
  ticketId: z.string().min(1),
})

export type BotRaiseBody = z.infer<typeof botRaiseSchema>
export type BotUpdateBody = z.infer<typeof botUpdateSchema>
export type BotCloseBody = z.infer<typeof botCloseSchema>
export type BotDeleteBody = z.infer<typeof botDeleteSchema>

export async function botRaiseTicket(user: AuthUser, body: BotRaiseBody) {
  const issueInputs = normalizeIssueList(body)
  const resolvedIssues = await resolveIssuePairs(issueInputs)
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

  const foundInputs = normalizeIssueList(body)
  const foundIssues = foundInputs.length ? await resolveIssuePairs(foundInputs) : null
  const primaryFound = foundIssues?.[0] ?? null
  const addInputs = normalizeIssueList({ issues: body.addIssues })
  const newIssues = addInputs.length ? await resolveIssuePairs(addInputs) : []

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
        { issueIds: body.resolveIssueIds, categoryIds: body.resolveCategoryIds },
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

  const closeIssues = await resolveIssuePairs(normalizeIssueList(body))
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

export async function botDeleteTicket(ticketIdRaw: string) {
  const ticketId = ticketIdRaw.trim()
  const existing = await query<{ id: string; public_id: string }>(
    `SELECT id, public_id FROM tickets
     WHERE (public_id = $1 OR id::text = $1) AND deleted_at IS NULL`,
    [ticketId],
  )
  if (!existing.rowCount) throw new ApiError(404, 'Ticket not found', 'NOT_FOUND')
  const t = existing.rows[0]

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE tickets SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [t.id],
    )
    await client.query(`UPDATE ticket_issues SET deleted_at = NOW() WHERE ticket_id = $1`, [t.id])
    await client.query(
      `DELETE FROM notifications WHERE related_entity_type = 'ticket' AND related_entity_id = $1`,
      [t.id],
    )
  })

  return { id: t.public_id, message: 'Ticket deleted' }
}
