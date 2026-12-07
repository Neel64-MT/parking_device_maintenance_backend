import type { NextFunction, Request, Response } from 'express'
import { sendError } from '../lib/api-error.js'

type Bucket = { count: number; resetAt: number }

const buckets = new Map<string, Bucket>()

setInterval(() => {
  const now = Date.now()
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key)
  }
}, 60_000).unref()

function clientIp(req: Request) {
  return req.ip || req.socket.remoteAddress || 'unknown'
}

export function clientKey(req: Request) {
  const auth = req.headers.authorization
  const tokenHint = auth?.startsWith('Bearer ') ? auth.slice(7, 19) : ''
  return `${clientIp(req)}:${tokenHint}`
}

export function rateLimit(opts: {
  windowMs: number
  max: number
  name: string
  key?: (req: Request) => string
}) {
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now()
    const id = `${opts.name}:${(opts.key || clientKey)(req)}`
    let bucket = buckets.get(id)
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + opts.windowMs }
      buckets.set(id, bucket)
    }
    bucket.count += 1
    const remaining = Math.max(0, opts.max - bucket.count)
    res.setHeader('X-RateLimit-Limit', String(opts.max))
    res.setHeader('X-RateLimit-Remaining', String(remaining))
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)))
    if (bucket.count > opts.max) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)))
      return sendError(res, 429, 'Too many requests', 'RATE_LIMIT')
    }
    next()
  }
}

export const botLoginRateLimit = rateLimit({
  name: 'bot-login',
  windowMs: 15 * 60 * 1000,
  max: 20,
  key: (req) => clientIp(req),
})

export const botApiRateLimit = rateLimit({
  name: 'bot-api',
  windowMs: 60 * 1000,
  max: 180,
})
