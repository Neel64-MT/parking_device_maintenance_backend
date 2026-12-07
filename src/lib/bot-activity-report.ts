import { query } from '../db/pool.js'
import {
  EOD_TIMEZONE,
  UNRECORDED_CLOSER,
  UNKNOWN_RAISER,
  istDayRange,
  loadEodReport,
  type EodTicketRow,
} from './eod-report.js'
import { reportDayCount } from './report-range.js'
import { UPDATE_EVENT_TYPES, loadUserActivity } from './user-activity.js'
import { buildUserActivityReportText, type ActivityDetails } from './user-activity-text.js'

function toUpdatedRow(r: {
  ticket_id: string
  slot_id: string | number | null
  slot_label: string | null
  road: string
  user_id: string | null
  user_name: string | null
  at: string | Date
}): EodTicketRow {
  return {
    ticketId: r.ticket_id,
    slotId: r.slot_id != null && r.slot_id !== '' ? Number(r.slot_id) : null,
    slotLabel: r.slot_label || '',
    road: r.road,
    userId: r.user_id,
    userName: r.user_id ? r.user_name || UNKNOWN_RAISER : UNRECORDED_CLOSER,
    at: new Date(r.at).toISOString(),
  }
}

async function loadUpdatedTickets(fromDate: string, toDate: string): Promise<EodTicketRow[]> {
  const from = istDayRange(fromDate).from
  const to = istDayRange(toDate).to
  const result = await query<{
    ticket_id: string
    slot_id: string | number | null
    slot_label: string | null
    road: string
    user_id: string | null
    user_name: string | null
    at: string | Date
  }>(
    `SELECT t.public_id AS ticket_id, d.slot_id, d.slot_number AS slot_label, r.name AS road,
            e.actor_user_id AS user_id, u.full_name AS user_name, e.created_at AS at
     FROM ticket_events e
     JOIN tickets t ON t.id = e.ticket_id
     JOIN devices d ON d.id = t.device_id
     JOIN roads r ON r.id = d.road_id
     LEFT JOIN users u ON u.id = e.actor_user_id
     WHERE t.deleted_at IS NULL
       AND e.event_type = ANY($3::text[])
       AND e.created_at >= $1 AND e.created_at < $2
     ORDER BY u.full_name NULLS LAST, e.created_at`,
    [from.toISOString(), to.toISOString(), UPDATE_EVENT_TYPES],
  )
  return result.rows.map(toUpdatedRow)
}

export async function buildShareActivityReport(from: string, to: string) {
  const days = reportDayCount(from, to)
  const activity = await loadUserActivity(from, to)
  let details: ActivityDetails | null = null
  if (days > 1) {
    const eod = await loadEodReport(from, to)
    details = {
      raised: eod.raised,
      updated: await loadUpdatedTickets(from, to),
      closed: eod.closed,
    }
  }
  return {
    period: { from, to, days, timezone: EOD_TIMEZONE },
    summary: activity.summary,
    users: activity.users,
    details,
    text: buildUserActivityReportText(activity, details),
    generatedAt: activity.generatedAt,
  }
}
