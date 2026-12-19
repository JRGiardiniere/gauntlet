import type { Seat } from "../domain/recipe.ts"

// Corrective turns share the original invocation's deadline.
export const reviewInvocationDeadlineMillis = (seat: Seat): number =>
  seat === "opencode-go/deepseek-v4.1-flash:high" ? 1_200_000 : 600_000

// How long Finder followers wait for the starter's first token before
// starting anyway, so a stalled starter cannot hold its partition until the
// overall deadline.
export const FINDER_FOLLOWER_WAIT_MILLIS = 120_000
