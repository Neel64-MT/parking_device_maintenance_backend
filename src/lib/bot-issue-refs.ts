import { z } from 'zod'
import { ApiError } from './api-error.js'
import { query } from '../db/pool.js'
import { loadTicketIssues, resolveIssuePairs, type ResolvedIssue } from './ticket-issues.js'

/** Master-catalog issue: UUIDs or category / sub names (case-insensitive). */
export const issueRefSchema = z
  .object({
    categoryId: z.string().uuid().optional(),
    subCategoryId: z.string().uuid().optional(),
    category: z.string().trim().min(1).max(120).optional(),
    sub: z.string().trim().min(1).max(120).optional(),
  })
  .superRefine((data, ctx) => {
    const hasIds = Boolean(data.categoryId && data.subCategoryId)
    const hasNames = Boolean(data.category && data.sub)
    if (!hasIds && !hasNames) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide categoryId + subCategoryId, or category + sub names',
      })
    }
  })

export type IssueRef = z.infer<typeof issueRefSchema>

/** On-ticket issue to resolve: ticket_issues.id, catalog UUIDs, or names. */
export const resolveIssueRefSchema = z
  .object({
    id: z.string().uuid().optional(),
    categoryId: z.string().uuid().optional(),
    subCategoryId: z.string().uuid().optional(),
    category: z.string().trim().min(1).max(120).optional(),
    sub: z.string().trim().min(1).max(120).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.id) return
    const hasIds = Boolean(data.categoryId && data.subCategoryId)
    const hasNames = Boolean(data.category && data.sub)
    const hasCategoryOnly = Boolean(data.category || data.categoryId)
    if (!hasIds && !hasNames && !hasCategoryOnly) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide id, category+sub, categoryId+subCategoryId, or a main category to resolve',
      })
    }
  })

export type ResolveIssueRef = z.infer<typeof resolveIssueRefSchema>

export async function resolveIssueRefs(refs: IssueRef[]): Promise<ResolvedIssue[]> {
  if (!refs.length) {
    throw new ApiError(400, 'At least one issue is required', 'VALIDATION_ERROR')
  }
  const pairs: { categoryId: string; subCategoryId: string }[] = []
  for (const ref of refs) {
    if (ref.categoryId && ref.subCategoryId) {
      pairs.push({ categoryId: ref.categoryId, subCategoryId: ref.subCategoryId })
      continue
    }
    const row = await query<{ category_id: string; id: string }>(
      `SELECT s.category_id, s.id
       FROM issue_subcategories s
       JOIN issue_categories c ON c.id = s.category_id
       WHERE LOWER(c.name) = LOWER($1) AND LOWER(s.name) = LOWER($2)
         AND c.active = TRUE AND s.active = TRUE
       LIMIT 1`,
      [ref.category, ref.sub],
    )
    if (!row.rowCount) {
      throw new ApiError(400, `Unknown issue: ${ref.category} › ${ref.sub}`, 'INVALID_ISSUES')
    }
    pairs.push({ categoryId: row.rows[0].category_id, subCategoryId: row.rows[0].id })
  }
  const seen = new Set<string>()
  const unique = pairs.filter((p) => {
    if (seen.has(p.subCategoryId)) return false
    seen.add(p.subCategoryId)
    return true
  })
  return resolveIssuePairs(unique)
}

export async function mapResolveIssues(
  ticketUuid: string,
  refs: ResolveIssueRef[],
): Promise<{ issueIds: string[]; categoryIds: string[] }> {
  if (!refs.length) return { issueIds: [], categoryIds: [] }
  const { reported } = await loadTicketIssues(ticketUuid)
  const issueIds: string[] = []
  const categoryIds: string[] = []

  for (const ref of refs) {
    if (ref.id) {
      issueIds.push(ref.id)
      continue
    }
    if (ref.sub || ref.subCategoryId) {
      const match = reported.find((i) => {
        if (ref.subCategoryId) return i.subcategoryId === ref.subCategoryId
        return (
          i.sub.toLowerCase() === String(ref.sub).toLowerCase() &&
          (!ref.category || i.category.toLowerCase() === ref.category.toLowerCase())
        )
      })
      if (!match?.id) {
        throw new ApiError(
          400,
          `Issue is not on this ticket: ${ref.category || ''} › ${ref.sub || ref.subCategoryId}`,
          'INVALID_ISSUES',
        )
      }
      issueIds.push(match.id)
      continue
    }
    if (ref.categoryId) {
      categoryIds.push(ref.categoryId)
      continue
    }
    if (ref.category) {
      const match = reported.find((i) => i.category.toLowerCase() === ref.category!.toLowerCase())
      if (!match) {
        throw new ApiError(400, `Issue is not on this ticket: ${ref.category}`, 'INVALID_ISSUES')
      }
      categoryIds.push(match.categoryId)
    }
  }

  return {
    issueIds: [...new Set(issueIds)],
    categoryIds: [...new Set(categoryIds)],
  }
}

export function refsFromLegacyBody(body: {
  issues?: IssueRef[]
  categoryId?: string
  subCategoryId?: string
  category?: string
  sub?: string
}): IssueRef[] {
  if (body.issues && body.issues.length) return body.issues
  if (body.categoryId && body.subCategoryId) {
    return [{ categoryId: body.categoryId, subCategoryId: body.subCategoryId }]
  }
  if (body.category && body.sub) {
    return [{ category: body.category, sub: body.sub }]
  }
  return []
}
