import { ApiError } from './api-error.js'

const MAX_TEXT = 4000

/** Strip HTML/JS and control characters from user-supplied text before storage. */
export function stripUnsafeText(input: string, max = MAX_TEXT): string {
  return input
    .replace(/\u0000/g, '')
    .replace(/[\u202E\u200B-\u200F\u2066-\u2069]/g, '')
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/javascript:/gi, '')
    .replace(/vbscript:/gi, '')
    .replace(/data:/gi, '')
    .replace(/on\w+\s*=/gi, '')
    .trim()
    .slice(0, max)
}

/** Escape `%`, `_`, and `!` so ILIKE search cannot match every row. */
export function escapeIlike(value: string, max = 100): string {
  return stripUnsafeText(value, max).replace(/[!%_]/g, '!$&')
}

const PHOTO_NAME = /^[0-9A-Za-z._-]+\.(jpe?g|png|webp|gif)$/i

/** Stored photo refs must be upload filenames, never paths. */
export function normalizePhotoRef(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/')
  if (!trimmed || trimmed.includes('..')) {
    throw new ApiError(400, 'Invalid photo reference', 'VALIDATION_ERROR')
  }
  const name = trimmed.replace(/^\/?uploads\//, '')
  if (name.includes('/') || !PHOTO_NAME.test(name)) {
    throw new ApiError(400, 'Invalid photo reference', 'VALIDATION_ERROR')
  }
  return name
}

export function normalizePhotoRefs(photos: string[]): string[] {
  return photos.map(normalizePhotoRef)
}
