/** The theme colors a meter value is drawn in. */
export type MeterColor = 'success' | 'warning' | 'error'

export type Reset = {
  minutes: number
  /** The rounded share of the limit's period that is elapsed. */
  elapsedPercent: number
}

export type RateLimit = {
  percent: number
  resetsAt: number | null
  /** Null when the limit has no reset time. */
  reset: Reset | null
  color: MeterColor
}

export type Usage = {
  context: number | null
  fiveHour: RateLimit | null
  weekly: RateLimit | null
  cacheMinutesLeft: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'context-meter': { usage: Shaped<Usage> }
  }
}
