import * as Array from "effect/Array"
import * as Console from "effect/Console"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import { type AgentUsage, Termination } from "../domain/agent-outcome.ts"

export const ProgressPrefix = Context.Reference<string>("gauntlet/ProgressPrefix", {
  defaultValue: () => "",
})

export const narrate = Effect.fn("Progress.narrate")(function* (text: string) {
  const prefix = yield* ProgressPrefix
  yield* Console.error(`gauntlet: ${prefix}${text}`)
})

// A progress line of a Run's stages: on stderr, and in the Run's run.log,
// since a Run's own logs go only to that file. `logged` follows the line in
// run.log alone: the cache share, which the live output leaves out (#138).
export const runProgress = Effect.fn("Progress.report")(function* (
  text: string,
  logged?: string,
) {
  yield* narrate(text)
  yield* Effect.log(logged === undefined ? text : `${text} · ${logged}`)
})

// An invocation's diagnostics (a refusal, a provider's error body) go to the
// Run's run.log only: the progress line and coverage gap keep their short
// reason, and a Finder's diagnostics are already in finder-stage.json.
export const logDiagnostics = Effect.fn("Progress.logDiagnostics")(function* (
  invocation: string,
  diagnostics: ReadonlyArray<string>,
) {
  for (const diagnostic of diagnostics) {
    yield* Effect.logWarning(`${invocation} diagnostic: ${diagnostic}`)
  }
})

export const counted =(count: number, singular: string): string =>
  `${String(count)} ${count === 1 ? singular : `${singular}s`}`

// The percentage of prompt tokens read from the provider's cache, over one or
// many invocations; undefined when nothing was prompted.
export const cacheHitPercent = (
  usages: ReadonlyArray<Pick<AgentUsage, "input" | "cacheRead" | "cacheWrite">>,
): number | undefined => {
  const read = Array.reduce(usages, 0, (total, usage) => total + usage.cacheRead)
  const prompted = Array.reduce(usages, 0, (total, usage) => total + usage.input + usage.cacheRead + usage.cacheWrite)

  return prompted === 0 ? undefined : Math.round((read / prompted) * 100)
}

export const cacheShare = (
  usages: ReadonlyArray<Pick<AgentUsage, "input" | "cacheRead" | "cacheWrite">>,
): string | undefined => {
  const percent = cacheHitPercent(usages)

  return percent === undefined ? undefined : `cache ${String(percent)}%`
}

export const invocationTrail = (outcome: {
  readonly durationMillis: number
  readonly usage: AgentUsage
  readonly termination: Termination
}): string =>
  Array.join([
    `${String(Math.round(outcome.durationMillis / 1000))}s`,
    ...(Termination.guards.Completed(outcome.termination)
      ? []
      : [outcome.termination._tag]),
  ], " · ")

export const coverageGapLine = (gap: {
  readonly reason: string
  readonly lens?: string
}): string =>
  gap.lens === undefined
    ? `coverage gap — ${gap.reason}`
    : `coverage gap (${gap.lens}) — ${gap.reason}`

export const wallSeconds = Effect.fn("gauntlet.progress_text.wall_seconds")(
  function* (startedAt: DateTime.Utc) {
    const endedAt = yield* DateTime.now

    return Math.max(
      0,
      Math.round(Duration.toSeconds(DateTime.distance(startedAt, endedAt))),
    )
  },
)
