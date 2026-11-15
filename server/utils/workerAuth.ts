import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'
import type { H3Event } from 'h3'

/**
 * Require `Authorization: Bearer <expectedToken>`. An empty expected token means the
 * credential is not configured: fail closed with 503 `${name} is not configured`.
 * Only the Authorization header authenticates; query, cookie and body values never do.
 */
export function requireBearerAuthorization(event: H3Event, expectedToken: string, name: string) {
  if (!expectedToken) {
    throw createError({
      statusCode: 503,
      statusMessage: `${name} is not configured`,
    })
  }

  const credentials = getHeader(event, 'authorization')?.match(/^Bearer ([^\s]+)$/i)
  const supplied = Buffer.from(credentials?.[1] ?? '')
  const expected = Buffer.from(expectedToken)

  // Constant-time compare: an early exit on the first differing byte would leak a byte-by-byte timing oracle for the token.
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    setResponseHeader(event, 'WWW-Authenticate', 'Bearer')
    throw createError({
      statusCode: 401,
      statusMessage: 'Unauthorized',
    })
  }
}

export function requireWorkerAuthorization(event: H3Event) {
  requireBearerAuthorization(event, useRuntimeConfig(event).workerToken, 'Worker access')
}
