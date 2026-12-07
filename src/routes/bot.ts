import { Router, type NextFunction, type Response } from 'express'
import jwt from 'jsonwebtoken'
import { z } from 'zod'
import { ApiError, handleApiError, isUniqueViolation } from '../lib/api-error.js'
import { ok } from '../lib/respond.js'
import { query } from '../db/pool.js'
import {
  isEmailIdentifier,
  normalizeEmail,
  normalizeMobile,
  BOT_TOKEN_EXPIRES_IN,
  signAccessToken,
  verifyPassword,
} from '../lib/auth.js'
import {
  authorize,
  loadAuthUser,
  requireAuth,
  type AuthUser,
  type AuthedRequest,
} from '../middleware/auth.js'
import { BOT_ROLE_NAME } from '../lib/bot-account.js'
import { buildShareActivityReport } from '../lib/bot-activity-report.js'
import {
  botCloseSchema,
  botCloseTicket,
  botDeleteSchema,
  botDeleteTicket,
  botRaiseSchema,
  botRaiseTicket,
  botUpdateSchema,
  botUpdateTicket,
} from '../lib/bot-tickets.js'
import { reportRangeQuerySchema } from '../lib/report-range.js'

const router = Router()
const MAX_BATCH = 50

function toClientUser(u: AuthUser) {
  return {
    id: u.id,
    name: u.fullName,
    email: u.email,
    mobile: u.mobile,
    role: u.roleName,
    initials: u.initials,
    scope: u.scope,
    roads: u.roadNames,
    permissions: u.permissions,
  }
}

const loginSchema = z.object({
  identifier: z.string().trim().min(3).max(254),
  password: z.string().min(1, 'Password is required'),
})

function resolveLoginIdentifier(raw: string) {
  if (isEmailIdentifier(raw)) {
    const email = normalizeEmail(raw)
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new ApiError(400, 'Identifier must be a valid email or 10-digit mobile', 'VALIDATION_ERROR')
    }
    return email
  }
  const mobile = normalizeMobile(raw)
  if (!/^\d{10}$/.test(mobile)) {
    throw new ApiError(400, 'Identifier must be a valid email or 10-digit mobile', 'VALIDATION_ERROR')
  }
  return mobile
}

function requireBot(req: AuthedRequest, res: Response, next: NextFunction) {
  try {
    if (!req.user) throw new ApiError(401, 'Unauthorized', 'UNAUTHORIZED')
    if (req.user.roleName !== BOT_ROLE_NAME) {
      throw new ApiError(403, 'Only the Bot account can use this API', 'BOT_ONLY')
    }
    next()
  } catch (error) {
    return handleApiError(res, error)
  }
}

function itemError(error: unknown) {
  if (error instanceof z.ZodError) {
    return {
      code: 'VALIDATION_ERROR',
      message: 'Validation failed',
      details: error.issues.map((err) => ({ field: err.path.join('.'), message: err.message })),
    }
  }
  if (error instanceof ApiError) {
    return { code: error.code || 'ERROR', message: error.message, details: error.details }
  }
  if (isUniqueViolation(error)) {
    return { code: 'DUPLICATE_ERROR', message: 'Resource already exists' }
  }
  console.error('Unexpected bot item error:', error)
  return { code: 'INTERNAL_ERROR', message: 'Internal server error' }
}

function parseBatchItems(body: unknown): unknown[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'Request body must be an object', 'VALIDATION_ERROR')
  }
  const rec = body as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(rec, 'tickets')) {
    if (!Array.isArray(rec.tickets)) {
      throw new ApiError(400, 'tickets must be an array', 'VALIDATION_ERROR')
    }
    if (!rec.tickets.length) {
      throw new ApiError(400, 'tickets cannot be empty', 'VALIDATION_ERROR')
    }
    if (rec.tickets.length > MAX_BATCH) {
      throw new ApiError(400, `At most ${MAX_BATCH} tickets per request`, 'VALIDATION_ERROR')
    }
    return rec.tickets
  }
  return [body]
}

type BatchResult =
  | { index: number; success: true; data: unknown }
  | { index: number; success: false; error: ReturnType<typeof itemError> }

function sendBatch(res: Response, results: BatchResult[]) {
  const succeeded = results.filter((r) => r.success).length
  const failed = results.length - succeeded
  const status = failed === 0 ? 200 : succeeded === 0 ? 400 : 207
  return res.status(status).json({
    success: failed === 0,
    data: {
      summary: { total: results.length, succeeded, failed },
      results,
    },
  })
}

router.post('/login', async (req, res) => {
  try {
    const { identifier: raw, password } = loginSchema.parse(req.body)
    const identifier = resolveLoginIdentifier(raw)

    const userResult = await query<{
      id: string
      status: string
      password_hash: string
      password_version: number
    }>(
      `SELECT id, status, password_hash, COALESCE(password_version, 0) AS password_version FROM users
       WHERE mobile = $1 OR LOWER(email) = LOWER($1)`,
      [identifier],
    )
    if (!userResult.rowCount) {
      throw new ApiError(401, 'Invalid credentials', 'INVALID_CREDENTIALS')
    }

    const user = userResult.rows[0]
    const passwordOk = await verifyPassword(password, user.password_hash)
    if (!passwordOk) {
      throw new ApiError(401, 'Invalid credentials', 'INVALID_CREDENTIALS')
    }
    if (user.status === 'Pending') {
      throw new ApiError(403, 'Please ask the admin to approve your request.', 'PENDING_APPROVAL')
    }
    if (user.status !== 'Active') {
      throw new ApiError(403, 'Account is inactive', 'INACTIVE')
    }

    const { token, jti } = signAccessToken(
      user.id,
      undefined,
      user.password_version,
      BOT_TOKEN_EXPIRES_IN,
    )
    const decoded = jwt.decode(token) as { exp: number }
    const authUser = await loadAuthUser(user.id, jti, decoded.exp, user.password_version)
    if (authUser.roleName !== BOT_ROLE_NAME) {
      throw new ApiError(403, 'Only the Bot account can use this API', 'BOT_ONLY')
    }

    return ok(
      res,
      {
        token,
        expiresIn: BOT_TOKEN_EXPIRES_IN,
        expiresAt: new Date(decoded.exp * 1000).toISOString(),
        user: toClientUser(authUser),
      },
      'Logged in',
    )
  } catch (error) {
    return handleApiError(res, error)
  }
})

router.use(requireAuth, requireBot)

router.get('/issues', authorize('Issue master', 'v'), async (_req, res) => {
  try {
    const cats = await query(
      `SELECT id, name FROM issue_categories WHERE active = TRUE ORDER BY sort_order, name`,
    )
    const subs = await query(
      `SELECT id, category_id, name, severity FROM issue_subcategories WHERE active = TRUE ORDER BY name`,
    )
    return ok(
      res,
      cats.rows.map((c) => ({
        id: c.id,
        name: c.name,
        subs: subs.rows
          .filter((s) => s.category_id === c.id)
          .map((s) => ({ id: s.id, name: s.name, severity: s.severity })),
      })),
    )
  } catch (error) {
    return handleApiError(res, error)
  }
})

router.post('/tickets', authorize('Raise ticket', 'c'), async (req: AuthedRequest, res) => {
  try {
    const items = parseBatchItems(req.body)
    const results: BatchResult[] = []
    for (let i = 0; i < items.length; i++) {
      try {
        const body = botRaiseSchema.parse(items[i])
        const data = await botRaiseTicket(req.user!, body)
        results.push({ index: i, success: true, data })
      } catch (error) {
        results.push({ index: i, success: false, error: itemError(error) })
      }
    }
    return sendBatch(res, results)
  } catch (error) {
    return handleApiError(res, error)
  }
})

router.post('/tickets/updates', authorize('Update ticket', 'e'), async (req: AuthedRequest, res) => {
  try {
    const items = parseBatchItems(req.body)
    const results: BatchResult[] = []
    for (let i = 0; i < items.length; i++) {
      try {
        const body = botUpdateSchema.parse(items[i])
        const data = await botUpdateTicket(req.user!, body)
        results.push({ index: i, success: true, data })
      } catch (error) {
        results.push({ index: i, success: false, error: itemError(error) })
      }
    }
    return sendBatch(res, results)
  } catch (error) {
    return handleApiError(res, error)
  }
})

router.post('/tickets/close', authorize('Update ticket', 'x'), async (req: AuthedRequest, res) => {
  try {
    const items = parseBatchItems(req.body)
    const results: BatchResult[] = []
    for (let i = 0; i < items.length; i++) {
      try {
        const body = botCloseSchema.parse(items[i])
        const data = await botCloseTicket(req.user!, body)
        results.push({ index: i, success: true, data })
      } catch (error) {
        results.push({ index: i, success: false, error: itemError(error) })
      }
    }
    return sendBatch(res, results)
  } catch (error) {
    return handleApiError(res, error)
  }
})

router.post('/tickets/delete', authorize('All tickets', 'd'), async (req: AuthedRequest, res) => {
  try {
    const items = parseBatchItems(req.body)
    const results: BatchResult[] = []
    for (let i = 0; i < items.length; i++) {
      try {
        const body = botDeleteSchema.parse(items[i])
        const data = await botDeleteTicket(body.ticketId)
        results.push({ index: i, success: true, data })
      } catch (error) {
        results.push({ index: i, success: false, error: itemError(error) })
      }
    }
    return sendBatch(res, results)
  } catch (error) {
    return handleApiError(res, error)
  }
})

const shareSchema = z
  .object({
    date: z.string().optional(),
    from: z.string().optional(),
    to: z.string().optional(),
    groupName: z.string().trim().min(1).optional(),
    groupNumber: z.string().trim().min(1).optional(),
  })
  .refine((b) => Boolean(b.groupName || b.groupNumber), {
    message: 'Provide groupName or groupNumber',
    path: ['groupName'],
  })

router.post('/reports/share-activity', authorize('Dashboard', 'v'), async (req: AuthedRequest, res) => {
  try {
    const body = shareSchema.parse(req.body ?? {})
    const { from, to } = reportRangeQuerySchema.parse({
      date: body.date,
      from: body.from,
      to: body.to,
    })
    const report = await buildShareActivityReport(from, to)
    return ok(res, {
      delivery: {
        channel: 'whatsapp',
        status: 'skipped',
        reason: 'WhatsApp delivery is not enabled yet',
        groupName: body.groupName || null,
        groupNumber: body.groupNumber || null,
      },
      ...report,
    })
  } catch (error) {
    return handleApiError(res, error)
  }
})

export default router
