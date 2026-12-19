import type * as Config from "effect/Config"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import type * as PlatformError from "effect/PlatformError"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import {
  type RecipeCatalogError,
  type RecipeSelectionError,
  renderAvailable,
} from "../config/recipe-catalog.ts"
import { resolveRunsRoot, type SettingsError } from "../config/settings.ts"
import type { ContentLoadError } from "../content/lens.ts"
import type { PromptAssemblyError } from "../content/prompt-template.ts"
import { renderDigest } from "../render/digest.ts"
import type { CoverageGap } from "../domain/dossier.ts"
import { deliverCompletedRun, DeliveryError } from "../delivery/delivery.ts"
import type {
  AdapterContractViolation,
  InvocationSetupError,
} from "../harness/harness-session.ts"
import {
  loadCallerAddendum,
  type SpecificationLoadError,
} from "../specification/caller-addendum.ts"
import type { TargetUnresolvable } from "../target/git.ts"
import { InvocationDirectory } from "../target/invocation-directory.ts"
import {
  type ArtifactWriteError,
  describeArtifactWrite,
  describePlatformError,
} from "./artifact.ts"
import { ProgressPrefix } from "./progress-text.ts"
import { executeReviewPlan } from "./review-executor.ts"
import { loadRun, type RunError, type RunPaths } from "./run-record.ts"
import {
  submit,
  submitComparison,
  type SubmissionError,
  type SubmissionRequest,
} from "./submission.ts"

// Review, comparison and delivery each answer as data. Nothing here
// prints a result or names a command; the CLI words what comes back (#159).

// What a review asks for, as the review syntax types it.
export interface ReviewRequest extends Omit<SubmissionRequest, "addendum"> {
  // The checkout the review runs in.
  readonly directory: string
  // The Caller Addendum's Markdown file, already resolved.
  readonly specPath: string | undefined
}

// A review that produced its Dossier: zero findings included, coverage gaps
// included.
export interface Reviewed {
  readonly runId: string
  readonly paths: RunPaths
  readonly digest: string
  readonly coverageGaps: ReadonlyArray<CoverageGap>
}

// Why a review could not run, or a Run could not be posted, as one line every
// Host shows as it stands.
export class RunRefusal extends Schema.TaggedError<
  RunRefusal,
  { readonly brand: unique symbol }
>()("RunRefusal", {
  reason: Schema.String,
  // A failed post may still have landed (gh can fail after posting, and a
  // posted comment's receipt can fail to save), so a blind retry could post
  // twice: the Run whose pull request to check before delivering it again.
  unconfirmedPost: Schema.optionalKey(Schema.String),
  // Gauntlet has no configuration to choose a Recipe or Lenses from: the Host
  // says how its person sets it up.
  unconfigured: Schema.optionalKey(Schema.Boolean),
}) {}

// Everything that stops a review or a delivery before it can answer.
export type RunFailure =
  | AdapterContractViolation
  | ArtifactWriteError
  | Config.ConfigError
  | ContentLoadError
  | DeliveryError
  | InvocationSetupError
  | PlatformError.PlatformError
  | PromptAssemblyError
  | RecipeCatalogError
  | RecipeSelectionError
  | RunError
  | SettingsError
  | SpecificationLoadError
  | SubmissionError
  | TargetUnresolvable

// Configuration failures stand alone: their reasons already name the file or
// recipe at fault.
const configurationRefusal = (failure: { readonly reason: string; readonly path: string }) =>
  RunRefusal.make({ reason: `${failure.reason} (${failure.path})` })

const contentRefusal = (failure: { readonly reason: string; readonly path: string }) =>
  RunRefusal.make({ reason: `could not review — ${failure.reason} (${failure.path})` })

const reviewRefusal = (failure: { readonly reason: string }) =>
  RunRefusal.make({ reason: `could not review — ${failure.reason}` })

export const refusalOf = (failure: RunFailure): RunRefusal =>
  Match.valueTags(failure, {
    SettingsError: configurationRefusal,
    RecipeCatalogError: configurationRefusal,
    RecipeSelectionError: (selection) =>
      RunRefusal.make({
        reason: `could not review — ${selection.reason}${renderAvailable(selection.available)}`,
        unconfigured: selection.available.length === 0,
      }),
    DeliveryError: (delivery) =>
      delivery.operation === "post" && delivery.runId !== undefined
        ? RunRefusal.make({
          reason: `could not deliver — ${delivery.reason}`,
          unconfirmedPost: delivery.runId,
        })
        : RunRefusal.make({ reason: `could not deliver — ${delivery.reason}` }),
    ArtifactWriteError: (write) =>
      RunRefusal.make({ reason: `could not review — ${describeArtifactWrite(write)}` }),
    ContentLoadError: contentRefusal,
    SpecificationLoadError: contentRefusal,
    InvocationSetupError: (setup) =>
      RunRefusal.make({ reason: `could not review — invocation could not start: ${setup.reason}` }),
    PlatformError: (platform) =>
      RunRefusal.make({ reason: `could not review — ${describePlatformError(platform)}` }),
    ConfigError: (config) => RunRefusal.make({ reason: `could not review — ${config.message}` }),
    SubmissionError: (submission) =>
      RunRefusal.make({
        reason: `could not review — ${submission.reason}`,
        unconfigured: submission.unconfigured === true,
      }),
    AdapterContractViolation: reviewRefusal,
    PromptAssemblyError: reviewRefusal,
    RunError: reviewRefusal,
    TargetUnresolvable: reviewRefusal,
  })

// Reviews the request to its Dossier: Submission, the Stages and the run
// record. Posting the Dossier is `deliver`'s alone, which a Host calls once it
// has shown the digest.
export const review = Effect.fn("Run.review")(
  function* (request: ReviewRequest) {
    const startedAt = yield* DateTime.now

    // An explicitly named unusable addendum fails here, before any Run
    // exists (issue #73): the caller selected the file, so absence is never
    // quiet.
    const addendum = request.specPath === undefined
      ? undefined
      : yield* loadCallerAddendum(request.specPath)

    const loaded = yield* submit({ ...request, addendum })

    const { dossier, accounting } = yield* executeReviewPlan({
      ...loaded,
      startedAt,
    })

    return {
      runId: loaded.plan.runId,
      paths: loaded.paths,
      digest: renderDigest(loaded.plan, dossier, accounting, loaded.paths.dossierMarkdown),
      coverageGaps: dossier.coverageGaps,
    } satisfies Reviewed
  },
  (effect, request) =>
    effect.pipe(
      Effect.mapError(refusalOf),
      Effect.provideService(InvocationDirectory, request.directory),
    ),
)

export interface CompareRequest extends Omit<ReviewRequest, "recipeName"> {
  readonly recipeNames: ReadonlyArray<string>
}

export const compare = Effect.fn("Run.compare")(
  function* (request: CompareRequest) {
    const startedAt = yield* DateTime.now

    const addendum = request.specPath === undefined
      ? undefined
      : yield* loadCallerAddendum(request.specPath)

    const runs = yield* submitComparison({ ...request, addendum }, request.recipeNames)

    // Git can read another worktree's metadata mid-add or mid-remove.
    // Serialize only those commands within this comparison.
    const worktrees = yield* Semaphore.make(1)
    const withWorktreeLock = worktrees.withPermits(1)

    // A refused invocation in one Run must leave the other Runs free to finish.
    return yield* Effect.forEach(runs, ({ name, plan, paths }) =>
      executeReviewPlan({ plan, paths, startedAt, withWorktreeLock }).pipe(
        Effect.provideService(ProgressPrefix, `[${name}] `),
        Effect.mapError(refusalOf),
        Effect.result,
        Effect.map((result) => ({ name, plan, paths, result })),
      ), { concurrency: "unbounded" })
  },
  (effect, request) =>
    effect.pipe(
      Effect.mapError(refusalOf),
      Effect.provideService(InvocationDirectory, request.directory),
    ),
)

export type Comparison = Effect.Success<ReturnType<typeof compare>>

// Posts a completed pull-request Run's Dossier, answering its receipt; a Run
// already posted answers the receipt it has.
export const deliver = Effect.fn("Run.deliver")(
  function* (runId: string) {
    const runsRoot = yield* resolveRunsRoot()

    const loaded = yield* loadRun(runsRoot, runId).pipe(
      Effect.mapError((cause) =>
        DeliveryError.make({
          operation: "load",
          reason: cause.reason,
          runId,
          cause,
        })),
    )

    return yield* deliverCompletedRun(loaded)
  },
  Effect.mapError(refusalOf),
)
