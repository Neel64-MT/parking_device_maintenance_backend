import type { EodTicketRow } from './eod-report.js'
import type { UserActivity } from './user-activity.js'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const FENCE = '```'
const RULE_TAIL_MAX = 18

function formatReportDate(ymd: string) {
  const [y, m, d] = String(ymd || '').split('-').map(Number)
  if (!y || !m || !d) return String(ymd || '')
  return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]} ${y}`
}

function formatIstStamp(iso: string) {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  )
  return `${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute} ${String(parts.dayPeriod).toUpperCase()} IST`
}

function table(headers: string[], rows: Array<Array<string | number>>, align: Array<'right' | null> = []) {
  const widths = headers.map((h, i) =>
    i === headers.length - 1 ? 0 : Math.max(h.length, ...rows.map((r) => String(r[i]).length)),
  )
  const cell = (v: string | number, i: number) => {
    if (i === headers.length - 1) return String(v)
    return align[i] === 'right' ? String(v).padStart(widths[i]) : String(v).padEnd(widths[i])
  }
  const line = (cells: Array<string | number>) => cells.map(cell).join(' | ').trimEnd()
  const head = line(headers)
  const last = headers.length - 1
  const fixed = widths.slice(0, last).reduce((n, w) => n + w + 3, 0)
  const lastWidth = Math.min(
    RULE_TAIL_MAX,
    Math.max(headers[last].length, ...rows.map((r) => String(r[last]).length)),
  )
  const rule = '-'.repeat(fixed + lastWidth)
  return [FENCE, head, rule, ...rows.map(line), FENCE].join('\n')
}

export type ActivityDetails = {
  raised: EodTicketRow[]
  updated: EodTicketRow[]
  closed: EodTicketRow[]
}

export function buildUserActivityReportText(
  activity: UserActivity,
  details: ActivityDetails | null,
): string {
  const singleDay = activity.from === activity.to
  const date = singleDay
    ? formatReportDate(activity.from)
    : `${formatReportDate(activity.from)} to ${formatReportDate(activity.to)}`
  const when = singleDay ? `on ${date}` : `from ${date}`
  const { summary } = activity
  const out = [
    'PARKING DEVICE MANAGEMENT',
    'USER-WISE TICKET ACTIVITY',
    singleDay ? `Date: ${date}` : `Period: ${date}`,
    `Generated: ${formatIstStamp(activity.generatedAt)}`,
    '',
    singleDay ? 'DAILY SUMMARY' : 'SUMMARY',
    [
      FENCE,
      `Tickets raised  : ${summary.ticketsRaised}`,
      `Tickets updated : ${summary.ticketsUpdated}`,
      `Tickets closed  : ${summary.ticketsClosed}`,
      `Active users    : ${summary.activeUsers}`,
      FENCE,
    ].join('\n'),
    '',
    'USER-WISE ACTIVITY',
    activity.users.length
      ? table(
          ['User Name', 'Raised', 'Updated', 'Closed'],
          activity.users.map((u) => [u.userName, u.raised, u.updated, u.closed]),
          [null, 'right', 'right', 'right'],
        )
      : `No ticket activity ${when}`,
  ]

  if (details) {
    out.push(
      '',
      'TICKETS RAISED',
      details.raised.length
        ? table(
            ['Ticket', 'Slot Label', 'Raised by'],
            details.raised.map((t) => [t.ticketId, t.slotLabel || '-', t.userName]),
          )
        : `No tickets raised ${when}`,
      '',
      'TICKETS UPDATED',
      details.updated.length
        ? table(
            ['Ticket', 'Slot Label', 'Updated by'],
            details.updated.map((t) => [t.ticketId, t.slotLabel || '-', t.userName]),
          )
        : `No tickets updated ${when}`,
      '',
      'TICKETS CLOSED',
      details.closed.length
        ? table(
            ['Ticket', 'Slot Label', 'Closed by'],
            details.closed.map((t) => [t.ticketId, t.slotLabel || '-', t.userName]),
          )
        : `No tickets closed ${when}`,
    )
  }

  out.push(
    '',
    'Updated = different tickets the user added an update to. Closed = tickets the user closed. Totals count each ticket once.',
  )
  return out.join('\n')
}
