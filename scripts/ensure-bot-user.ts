/**
 * Upsert the Bot role (from DEFAULT_ROLE_PERMS) and the WhatsApp Bot user.
 * Safe to run on a live database. Run: npm run db:ensure-bot
 *
 * This script never reads, updates, or deletes tickets, devices, or events.
 * Do not confuse it with `npm run db:seed` / `db:setup`, which TRUNCATE tickets.
 */
import 'dotenv/config'
import { closeDb, query } from '../src/db/pool.js'
import { hashPassword } from '../src/lib/auth.js'
import { BOT_ACCOUNT, BOT_ROLE_NAME } from '../src/lib/bot-account.js'
import { DEFAULT_ROLE_PERMS, SCREENS, codeToFlags } from '../src/lib/permissions.js'

async function ensureBotRole() {
  const def = DEFAULT_ROLE_PERMS[BOT_ROLE_NAME]
  if (!def) throw new Error('Bot role is missing from DEFAULT_ROLE_PERMS')

  const existing = await query<{ id: string }>(`SELECT id FROM roles WHERE name = $1`, [BOT_ROLE_NAME])
  let roleId: string
  if (existing.rowCount) {
    roleId = existing.rows[0].id
    await query(`UPDATE roles SET scope = $2, note = $3 WHERE id = $1`, [roleId, def.scope, def.note])
  } else {
    const inserted = await query<{ id: string }>(
      `INSERT INTO roles (name, scope, note) VALUES ($1, $2, $3) RETURNING id`,
      [BOT_ROLE_NAME, def.scope, def.note],
    )
    roleId = inserted.rows[0].id
  }

  for (const screen of SCREENS) {
    const flags = codeToFlags(def.p[screen] || '......')
    await query(
      `INSERT INTO role_permissions
         (role_id, screen, can_view, can_create, can_edit, can_assign, can_close, can_delete)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (role_id, screen) DO UPDATE SET
         can_view = EXCLUDED.can_view,
         can_create = EXCLUDED.can_create,
         can_edit = EXCLUDED.can_edit,
         can_assign = EXCLUDED.can_assign,
         can_close = EXCLUDED.can_close,
         can_delete = EXCLUDED.can_delete`,
      [
        roleId,
        screen,
        flags.can_view,
        flags.can_create,
        flags.can_edit,
        flags.can_assign,
        flags.can_close,
        flags.can_delete,
      ],
    )
  }
  return roleId
}

async function ensureBotUser(roleId: string) {
  const passwordHash = await hashPassword(BOT_ACCOUNT.password)
  const existing = await query<{ id: string }>(
    `SELECT id FROM users WHERE mobile = $1 OR LOWER(email) = LOWER($2)`,
    [BOT_ACCOUNT.mobile, BOT_ACCOUNT.email],
  )
  if (existing.rowCount) {
    await query(
      `UPDATE users SET
         full_name = $2, mobile = $3, email = $4, password_hash = $5, role_id = $6, status = 'Active'
       WHERE id = $1`,
      [
        existing.rows[0].id,
        BOT_ACCOUNT.fullName,
        BOT_ACCOUNT.mobile,
        BOT_ACCOUNT.email,
        passwordHash,
        roleId,
      ],
    )
    return existing.rows[0].id
  }
  const inserted = await query<{ id: string }>(
    `INSERT INTO users (full_name, mobile, email, password_hash, role_id, status, last_active_at)
     VALUES ($1,$2,$3,$4,$5,'Active', NOW()) RETURNING id`,
    [BOT_ACCOUNT.fullName, BOT_ACCOUNT.mobile, BOT_ACCOUNT.email, passwordHash, roleId],
  )
  return inserted.rows[0].id
}

async function main() {
  const before = await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM tickets')
  const roleId = await ensureBotRole()
  const userId = await ensureBotUser(roleId)
  const after = await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM tickets')
  if (before.rows[0].n !== after.rows[0].n) {
    throw new Error('Ticket count changed; aborting (ensure-bot must not touch tickets)')
  }
  console.log(`Bot role and user ready (${userId}). Tickets unchanged (${after.rows[0].n}).`)
  await closeDb()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
