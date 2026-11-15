import { Buffer } from 'node:buffer'
import { db } from '~~/server/database/db'
import { jobs, locations, jobsToLocations } from '~~/server/database/schema'
import { requireBearerAuthorization } from '~~/server/utils/workerAuth'
import { eq, and, sql, inArray, asc, gt } from 'drizzle-orm'

// Read-only, credential-protected incremental feed of ingested jobs for partner consumers.

interface PartnerJob {
  id: string
  title: string
  description: string
  link: string
  provider: string | null
  postedAt: string | null
  createdAt: string
  salary: string | null
  company: { name: string, slug: string }
  locations: { name: string, slug: string }[]
  tags: string[]
  role: string | null
  experienceLevel: string | null
  duration: string | null
}

// Hosts of the provider sites whose job pages are stored as `jobs.link`; external apply links map to null.
const providerHosts: Record<string, string> = {
  'devremote.io': 'devremote',
  '4dayweek.io': 'fourdayweek',
  'himalayas.app': 'himalayas',
  'remoteok.com': 'remoteok',
  'remoteok.io': 'remoteok',
  'remotive.com': 'remotive',
  'remotive.io': 'remotive',
  'trulyremote.co': 'trulyremote',
  'workingnomads.com': 'workingnomads',
}

// Placeholder written by the ingestion adapters when a provider has no salary.
const unknownSalary = 'unknown salary'

const isoDateTime = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/i
const cursorPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?Z\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

function isCalendarDateTime(parts: (string | undefined)[]) {
  const [year, month, day, hour, minute, second] = parts.map(part => Number(part ?? 0)) as [number, number, number, number, number, number]
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && hour < 24 && minute < 60 && second < 60
}

function parseSince(input: unknown) {
  if (input === undefined) return undefined
  const value = String(input)
  const match = value.match(isoDateTime)
  const offset = match?.[8]?.toUpperCase() === 'Z' ? null : match?.[8]?.replace(':', '')
  const date = new Date(value)
  if (!match || !isCalendarDateTime(match.slice(1, 7)) || Number.isNaN(date.getTime())
    || (offset && (Number(offset.slice(1, 3)) > 23 || Number(offset.slice(3)) > 59))) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid since: expected an ISO 8601 datetime with a timezone, e.g. 2026-01-01T00:00:00Z' })
  }
  return date
}

// Cursors carry the microsecond-precision `created_at` so keyset paging never repeats or skips rows.
function parseCursor(input: unknown) {
  if (input === undefined) return undefined
  const match = Buffer.from(String(input), 'base64url').toString('utf8').match(cursorPattern)
  if (!match || !isCalendarDateTime(match.slice(1, 7))) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid cursor' })
  }
  const [, year, month, day, hour, minute, second, fraction = '', id] = match
  return { createdAt: `${year}-${month}-${day}T${hour}:${minute}:${second}${fraction}`, id: id!.toLowerCase() }
}

function providerFromLink(link: string) {
  let hostname: string
  try {
    hostname = new URL(link).hostname.toLowerCase()
  }
  catch {
    return null
  }
  for (const [host, provider] of Object.entries(providerHosts)) {
    if (hostname === host || hostname.endsWith(`.${host}`)) return provider
  }
  return null
}

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'no-store')
  requireBearerAuthorization(event, useRuntimeConfig(event).partnerApiToken, 'Partner API access')

  const query = getQuery(event)

  const limit = Math.max(1, Math.min(100, parseInt(String(query.limit)) || 50))
  const since = parseSince(query.since)
  const cursor = parseCursor(query.cursor)

  const locationSlugs = query.locations ? String(query.locations).split(',').filter(Boolean) : []

  const whereConditions = []

  if (since) {
    whereConditions.push(gt(jobs.createdAt, since))
  }

  if (cursor) {
    whereConditions.push(sql`(${jobs.createdAt}, ${jobs.id}) > (${cursor.createdAt}::timestamp, ${cursor.id}::uuid)`)
  }

  if (locationSlugs.length) {
    whereConditions.push(
      inArray(
        jobs.id,
        db
          .select({ jobId: jobsToLocations.jobId })
          .from(jobsToLocations)
          .innerJoin(locations, eq(jobsToLocations.locationId, locations.id))
          .where(inArray(locations.slug, locationSlugs)),
      ),
    )
  }

  // One extra row tells us whether another page exists without a count query.
  const fetched = await db.query.jobs.findMany({
    where: and(...whereConditions),
    limit: limit + 1,
    orderBy: [asc(jobs.createdAt), asc(jobs.id)],
    extras: {
      cursorCreatedAt: sql<string>`to_char(${jobs.createdAt}, 'YYYY-MM-DD"T"HH24:MI:SS.US')`.as('cursor_created_at'),
    },
    with: {
      company: true,
      role: true,
      experienceLevel: true,
      duration: true,
      locations: {
        with: {
          location: true,
        },
      },
      tags: {
        with: {
          tag: true,
        },
      },
    },
  })

  const rows = fetched.slice(0, limit)
  const data: PartnerJob[] = rows.map(job => ({
    id: job.id,
    title: job.title,
    description: job.description,
    link: job.link,
    provider: providerFromLink(job.link),
    postedAt: job.postedAt ? job.postedAt.toISOString() : null,
    createdAt: job.createdAt.toISOString(),
    salary: job.salary && job.salary !== unknownSalary ? job.salary : null,
    company: { name: job.company.name, slug: job.company.slug },
    locations: job.locations.map(({ location }) => ({ name: location.name, slug: location.slug })),
    tags: job.tags.map(({ tag }) => tag.name),
    role: job.role?.name ?? null,
    experienceLevel: job.experienceLevel?.name ?? null,
    duration: job.duration?.name ?? null,
  }))

  const last = rows.at(-1)

  return {
    data,
    meta: {
      limit,
      // Always resumable: the last returned row, or the caller's own (validated) cursor when nothing is new.
      nextCursor: last
        ? Buffer.from(`${last.cursorCreatedAt}Z|${last.id}`, 'utf8').toString('base64url')
        : cursor ? String(query.cursor) : null,
      hasMore: fetched.length > limit,
    },
  }
})
