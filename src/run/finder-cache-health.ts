import * as Array from "effect/Array"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { ReviewPlan } from "../domain/review-plan.ts"
import type { FinderResult } from "../assembly/finders.ts"
import { UsageRow } from "../harness/harness-session.ts"
import { finderPartitionsInPlan } from "./finder-partitions.ts"
import { counted } from "./progress-text.ts"

export interface FinderCacheHealth {
  readonly reuse: number
  readonly eligibleFollowerCount: number
  readonly healthyFollowerCount: number
}

interface EligibleUsage {
  readonly promptTokens: number
  readonly cacheRead: number
}

const firstEligibleUsage = (
  outcome: FinderResult["outcome"] | undefined,
): EligibleUsage | undefined => {
  const raw = outcome?.usage.rawRows[0]

  if (raw === undefined) return undefined
  const decoded = Schema.decodeUnknownOption(UsageRow)(raw)

  if (Option.isNone(decoded)) return undefined
  // `input` excludes cached tokens; a cache write is prompt the cache missed.
  const promptTokens = decoded.value.input + decoded.value.cacheRead + decoded.value.cacheWrite

  return promptTokens === 0
    ? undefined
    : { promptTokens, cacheRead: decoded.value.cacheRead }
}

// Reconstruct scheduler partitions only to remove their cache-warming starters,
// then measure the eligible followers as one run-wide operational signal.
export const measureFinderCacheHealth = (
  plan: ReviewPlan,
  results: ReadonlyArray<FinderResult>,
): FinderCacheHealth | undefined => {
  const outcomeByLens = new Map(
    Array.map(results, ({ lens, outcome }) => [lens.name, outcome] as const),
  )

  const eligible = Array.flatMap(finderPartitionsInPlan(plan), (partition) =>
    Array.flatMap(partition.slice(1), ({ lens }) => {
      const usage = firstEligibleUsage(outcomeByLens.get(lens.name))

      return usage === undefined ? [] : [usage]
    }))

  if (eligible.length === 0) return undefined
  const totalPromptTokens = Array.reduce(eligible, 0, (total, usage) => total + usage.promptTokens)
  const totalCacheRead = Array.reduce(eligible, 0, (total, usage) => total + usage.cacheRead)
  const reuse = totalCacheRead / totalPromptTokens

  return {
    reuse,
    eligibleFollowerCount: eligible.length,
    healthyFollowerCount: Array.filter(
      eligible,
      ({ cacheRead, promptTokens }) => cacheRead / promptTokens >= 0.8,
    ).length,
  }
}

export const lowFinderCacheHealth = (health: FinderCacheHealth | undefined) =>
  health !== undefined && health.eligibleFollowerCount >= 2 && health.reuse < 0.5
    ? health
    : undefined

const percentage = (reuse: number): string =>
  `${(reuse * 100).toFixed(1).replace(/\.0$/, "")}%`

export const describeFinderCacheHealth = (
  health: FinderCacheHealth,
): string =>
  `${percentage(health.reuse)} reuse across ${counted(health.eligibleFollowerCount, "eligible follower")}; ${String(health.healthyFollowerCount)}/${String(health.eligibleFollowerCount)} at or above 80%`

export const describeFinderFirstRequests = (
  plan: ReviewPlan,
  health: FinderCacheHealth | undefined,
): string => {
  const followers = Array.reduce(finderPartitionsInPlan(plan), 0, (sum, group) => sum + group.length - 1)

  if (followers === 0) return "no eligible followers"

  const missing = followers - (health?.eligibleFollowerCount ?? 0)
  const unavailable = `${counted(missing, "follower")} without first-request usage`

  if (health === undefined) return unavailable

  const measured = describeFinderCacheHealth(health)

  return missing === 0 ? measured : `${measured} · ${unavailable}`
}
