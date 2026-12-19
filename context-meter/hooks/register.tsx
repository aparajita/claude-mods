import { atom, read, update } from 'claude-code'
import type {
  EngineInterface,
  Register,
  SessionContextUsage,
  SessionRateLimit,
  ThemeKey,
} from 'claude-code'

import type { MeterColor, RateLimit, Reset, Usage } from '../types'

type Limits = { greenMax: number; yellowMax: number }
type Card = { reset: string; elapsed: string }
type Segment = { label: string; text: string; color: MeterColor | null; card: Card | null }
type ColorOf = (percent: number, resetsAt: number | null, now: number) => MeterColor | null
type LimitSpec = { kind: string; periodMinutes: number; colorOf: ColorOf }

const CONTEXT_LIMITS: Limits = { greenMax: 40, yellowMax: 50 }
const RATE_LIMITS: Limits = { greenMax: 60, yellowMax: 80 }
const WEEKLY_PACE_LIMITS: Limits = { greenMax: 94, yellowMax: 100 }
const SECONDARY_COLOR: ThemeKey = 'subtle'
const SEGMENT_GAP_COLUMNS = 3
const CARD_COLUMNS = 36
const MS_PER_SECOND = 1000
const MS_PER_MINUTE = 60 * MS_PER_SECOND
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
const MINUTES_PER_DAY = HOURS_PER_DAY * MINUTES_PER_HOUR
const FIVE_HOUR_MINUTES = 5 * MINUTES_PER_HOUR
const WEEKLY_PACE_START_HOURS = 12
const WEEKLY_PACE_START_MS = WEEKLY_PACE_START_HOURS * MINUTES_PER_HOUR * MS_PER_MINUTE
const WEEK_MINUTES = 7 * MINUTES_PER_DAY
const WEEK_MS = WEEK_MINUTES * MS_PER_MINUTE
const FULL_PERCENT = 100
const CACHE_GREEN_MIN_MINUTES = 10
const CACHE_YELLOW_MIN_MINUTES = 2

const EMPTY_USAGE: Usage = {
  context: null,
  fiveHour: null,
  weekly: null,
  cacheMinutesLeft: null,
}

const usage = atom({ plugin: 'context-meter', key: 'usage' } as const, EMPTY_USAGE, { shape: 'reset-times' })

function colorFor(value: number, limits: Limits): MeterColor {
  if (value <= limits.greenMax) {
    return 'success'
  }

  return value <= limits.yellowMax ? 'warning' : 'error'
}

/**
 * The week's color comes from its pace: the use so far, projected to the end
 * of the week at the same rate. Null before the week is far enough along for
 * its pace to mean anything. With no reset time, it comes from the plain
 * percentage instead.
 */
function weeklyColorFor(percent: number, resetsAt: number | null, now: number): MeterColor | null {
  if (resetsAt === null) {
    return colorFor(percent, RATE_LIMITS)
  }

  const elapsed = now - (resetsAt - WEEK_MS)

  if (elapsed < WEEKLY_PACE_START_MS) {
    return null
  }

  return colorFor(Math.round((percent * WEEK_MS) / elapsed), WEEKLY_PACE_LIMITS)
}

const FIVE_HOUR: LimitSpec = {
  kind: 'five_hour',
  periodMinutes: FIVE_HOUR_MINUTES,
  colorOf: percent => colorFor(percent, RATE_LIMITS),
}
const WEEKLY: LimitSpec = { kind: 'seven_day', periodMinutes: WEEK_MINUTES, colorOf: weeklyColorFor }

// Rounding up shows 1m, not 0m, for the last partial minute, and keeps
// "more than N minutes" and "N+1 or more" the same test.
function minutesUntil(time: number, now: number): number {
  return Math.max(0, Math.ceil((time - now) / MS_PER_MINUTE))
}

function resetAt(resetsAt: number, now: number, periodMinutes: number): Reset {
  const minutes = minutesUntil(resetsAt, now)

  return { minutes, elapsedPercent: Math.round(((periodMinutes - minutes) * FULL_PERCENT) / periodMinutes) }
}

function rateLimitAt(percent: number, resetsAt: number | null, now: number, spec: LimitSpec): RateLimit {
  return {
    percent,
    resetsAt,
    reset: resetsAt === null ? null : resetAt(resetsAt, now, spec.periodMinutes),
    color: spec.colorOf(percent, resetsAt, now),
  }
}

function measuredLimit(rateLimits: SessionRateLimit[], spec: LimitSpec, now: number): RateLimit | null {
  const limit = rateLimits.find(each => each.kind === spec.kind)

  if (limit === undefined) {
    return null
  }

  const resetsAt = limit.resetsAt === undefined ? null : Date.parse(limit.resetsAt)

  return rateLimitAt(Math.round(limit.percentUsed), resetsAt, now, spec)
}

/** The same object when nothing that depends on the time differs. */
function agedLimit(limit: RateLimit | null, spec: LimitSpec, now: number): RateLimit | null {
  if (limit === null) {
    return null
  }

  const aged = rateLimitAt(limit.percent, limit.resetsAt, now, spec)

  // The elapsed percent comes from the minutes, so comparing the minutes covers it.
  return aged.reset?.minutes === limit.reset?.minutes && aged.color === limit.color ? limit : aged
}

/** The same object when neither limit differs. */
function agedUsage(current: Usage, now: number): Usage {
  const fiveHour = agedLimit(current.fiveHour, FIVE_HOUR, now)
  const weekly = agedLimit(current.weekly, WEEKLY, now)

  return fiveHour === current.fiveHour && weekly === current.weekly ? current : { ...current, fiveHour, weekly }
}

function resetText(minutes: number): string {
  const hours = Math.floor(minutes / MINUTES_PER_HOUR)
  const minutesPart = `${minutes % MINUTES_PER_HOUR}m`

  if (minutes >= MINUTES_PER_DAY) {
    return `Resets in ${Math.floor(hours / HOURS_PER_DAY)}d ${hours % HOURS_PER_DAY}h`
  }

  return hours === 0 ? `Resets in ${minutesPart}` : `Resets in ${hours}h ${minutesPart}`
}

function percentSegment(label: string, value: number, color: MeterColor): Segment {
  return { label, text: `${value}%`, color, card: null }
}

function rateLimitText(limit: RateLimit): string {
  return limit.color === null ? `${limit.percent}% (< ${WEEKLY_PACE_START_HOURS}h elapsed)` : `${limit.percent}%`
}

function rateLimitSegment(label: string, limit: RateLimit | null): Segment | null {
  if (limit === null) {
    return null
  }

  const { reset } = limit
  const card = reset === null ? null : { reset: resetText(reset.minutes), elapsed: `(${reset.elapsedPercent}% elapsed)` }

  return { label, text: rateLimitText(limit), color: limit.color, card }
}

function cacheColorFor(minutesLeft: number): MeterColor {
  if (minutesLeft > CACHE_GREEN_MIN_MINUTES) {
    return 'success'
  }

  return minutesLeft > CACHE_YELLOW_MIN_MINUTES ? 'warning' : 'error'
}

function cacheSegment(minutesLeft: number | null): Segment | null {
  if (minutesLeft === null) {
    return null
  }

  const text = minutesLeft === 0 ? 'expired' : `${minutesLeft}m`

  return { label: 'Cache', text, color: cacheColorFor(minutesLeft), card: null }
}

let cacheExpiresAt: number | undefined

async function writeLimits($: EngineInterface, context: SessionContextUsage, rateLimits: SessionRateLimit[]) {
  const now = await $.clock.now()

  await update($, usage, current => ({
    ...current,
    context: context.percent ?? null,
    fiveHour: measuredLimit(rateLimits, FIVE_HOUR, now),
    weekly: measuredLimit(rateLimits, WEEKLY, now),
  }))
}

async function writeAgedLimits($: EngineInterface) {
  const now = await $.clock.now()
  const current = await read($, usage)

  if (agedUsage(current, now) !== current) {
    await update($, usage, latest => agedUsage(latest, now))
  }
}

/** Keeps the values that change with time alone current between measurements. */
async function tick($: EngineInterface) {
  await writeCache($)
  await writeAgedLimits($)
}

async function writeCache($: EngineInterface) {
  const minutesLeft =
    cacheExpiresAt === undefined ? null : minutesUntil(cacheExpiresAt, await $.clock.now())

  if ((await read($, usage)).cacheMinutesLeft !== minutesLeft) {
    await update($, usage, current => ({ ...current, cacheMinutesLeft: minutesLeft }))
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const { context, rateLimits, promptCache } = await $.session.usage()
    cacheExpiresAt = promptCache?.expiresAt
    await writeLimits($, context, rateLimits)
    await writeCache($)
    $.clock.every(MS_PER_SECOND, () => tick($))

    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('context') || e.changed.includes('rateLimits')) {
      await writeLimits($, e.context, e.rateLimits)
    }

    if (e.changed.includes('promptCache')) {
      cacheExpiresAt = e.promptCache?.expiresAt
      await writeCache($)
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface !== 'desktop' || e.props.hasSurvey) {
      return next(e)
    }

    const { context, cacheMinutesLeft, fiveHour, weekly } = await read($, usage)
    const contextPercent = context ?? 0
    const segments = [
      percentSegment('Context', contextPercent, colorFor(contextPercent, CONTEXT_LIMITS)),
      cacheSegment(cacheMinutesLeft),
      rateLimitSegment('5h', fiveHour),
      rateLimitSegment('Week', weekly),
    ].filter(segment => segment !== null)
    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box paddingX="md" flexDirection="row" columnGap={SEGMENT_GAP_COLUMNS}>
        {segments.map(segment => (
          // The key makes this Box the hover zone of its own card.
          <Box key={segment.label} position="relative">
            <Text>
              <Text color={SECONDARY_COLOR}>{`${segment.label}: `}</Text>
              <Text color={segment.color ?? undefined}>{segment.text}</Text>
            </Text>
            {segment.card === null ? null : (
              // No fixed colors: the desktop app draws the card in its own theme.
              <Box
                position="absolute"
                bottom={1}
                left={0}
                width={CARD_COLUMNS}
                paddingX={1}
                borderStyle="round"
                display="none"
                hover={{ display: 'flex' }}
              >
                <Text>
                  {`${segment.card.reset} `}
                  <Text color={SECONDARY_COLOR}>{segment.card.elapsed}</Text>
                </Text>
              </Box>
            )}
          </Box>
        ))}
      </Box>
    )
  })
}
