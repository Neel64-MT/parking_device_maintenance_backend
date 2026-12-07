import type { NextFunction, Request, Response } from 'express'
import { sendError } from '../lib/api-error.js'
import { env } from '../config/env.js'

const BOT_JSON_MAX_BYTES = 256 * 1024

export function securityHeaders(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-DNS-Prefetch-Control', 'off')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  res.setHeader('X-XSS-Protection', '0')
  if (env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains')
  }
  next()
}

export function botNoStore(_req: Request, res: Response, next: NextFunction) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private')
  res.setHeader('Pragma', 'no-cache')
  next()
}

/** Reject oversized JSON bodies on /api/bot before they are parsed (uploads excluded). */
export function botPayloadGuard(req: Request, res: Response, next: NextFunction) {
  if (!req.path.startsWith('/api/bot')) return next()
  if (req.path === '/api/bot/uploads' || req.path.startsWith('/api/bot/uploads')) return next()
  const len = Number(req.headers['content-length'] || 0)
  if (Number.isFinite(len) && len > BOT_JSON_MAX_BYTES) {
    return sendError(res, 413, 'Payload too large', 'PAYLOAD_TOO_LARGE')
  }
  next()
}
