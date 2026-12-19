import * as Array from "effect/Array"
import * as Console from "effect/Console"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { CatalogEntry, listRecipes, resolveReviewRecipe, selectRecipeFrom, type ValidRecipeEntry } from "../config/recipe-catalog.ts"
import { loadSettings, resolveRunsRoot } from "../config/settings.ts"
import { loadGoverningStandardsBlock } from "../config/standards-manifest.ts"
import { finderWorkspacePolicy, loadLensWording } from "../content/finder-prompt.ts"
import { loadFinderLenses } from "../content/lens.ts"
import { STANDARDS_LENS_NAME } from "../domain/finder-selection.ts"
import { resolveLensNames } from "../domain/lens-selection.ts"
import { finderSeat, type Recipe, stageSeat } from "../domain/recipe.ts"
import {
  candidateCapForLens,
  FrozenLens,
  ReviewPlan,
} from "../domain/review-plan.ts"
import type { ReviewSpecification } from "../domain/review-specification.ts"
import { ReviewTarget } from "../domain/review-target.ts"
import { resolveCommitsTarget } from "../target/commits.ts"
import { TargetUnresolvable } from "../target/git.ts"
import { InvocationDirectory } from "../target/invocation-directory.ts"
import { resolvePullRequestTarget } from "../target/pull-request.ts"
import { resolveWorkingTreeTarget } from "../target/working-tree.ts"
import { writeArtifactBytes, writeArtifactJson } from "./artifact.ts"
import { captureWorkspaceOverlay } from "./review-working-directory.ts"
import {
  createRunDirectory,
  // oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- generates a RunId value, not a service constructor
  makeRunId,
  type LoadedRun,
} from "./run-record.ts"

// Resolve shared inputs once, then persist one independent Run per Recipe.

// Assembly refusals — the request parsed but no Run can be assembled from it.
export class SubmissionError extends Schema.TaggedError<
  SubmissionError,
  { readonly brand: unique symbol }
>()("SubmissionError", {
  reason: Schema.String,
  // No settings exist to take Default Lenses from.
  unconfigured: Schema.optionalKey(Schema.Boolean),
}) {}

const progress = Effect.fn("gauntlet.submission.progress")((text: string) =>
  Console.error(`gauntlet: ${text}`),
)

// The tagged request makes only the valid aims representable (ADR 0005): a
// base range extends only a working-tree aim.
export type SubmissionTargetRequest = Data.TaggedEnum<{
  PullRequest: { readonly number: number }
  Commits: { readonly range: string }
  // A present base means the committed range extended to the working tree as
  // submitted; absent means the uncommitted changes against HEAD alone.
  WorkingTree: { readonly base: string | undefined }
}>

export const SubmissionTargetRequest = Data.taggedEnum<SubmissionTargetRequest>()

export interface SubmissionRequest {
  readonly target: SubmissionTargetRequest
  readonly recipeName: Option.Option<string>
  // undefined selects the configured Default Lenses; an array is the caller's
  // exact selection — settings are never consulted, repeated names collapse.
  readonly selectedLensNames: ReadonlyArray<string> | undefined
  readonly addendum: ReviewSpecification | undefined
  // Finders also see the touched files whole and their related unchanged
  // files.
  readonly relatedFiles?: boolean
}

type Verb = "review" | "compare"

// A commit target that does not resolve but names a Recipe is most likely a
// recipe written where the target goes. The catalog is read only then, and a
// catalog that cannot be read leaves the failure as it was.
const hintRecipe = (written: string, verb: Verb) => (failure: TargetUnresolvable) =>
  listRecipes().pipe(
    Effect.map((entries) =>
      Array.some(entries, (entry) =>
        CatalogEntry.$is("ValidRecipe")(entry) && entry.name === written)
    ),
    Effect.orElseSucceed(() => false),
    Effect.flatMap((named) =>
      Effect.fail(
        named
          ? TargetUnresolvable.make({
            reason: verb === "compare"
              ? `${failure.reason} — did you mean --recipes ${written},<other>?`
              : `${failure.reason}; did you mean --recipe ${written}?`,
            cause: failure.cause,
          })
          : failure,
      )
    ),
  )

const resolveTarget = Effect.fn("gauntlet.submission.resolve_target")(
  function* (request: SubmissionTargetRequest, verb: Verb) {
    const directory = yield* InvocationDirectory

    if (SubmissionTargetRequest.$is("PullRequest")(request)) {
      yield* progress(`resolving PR #${String(request.number)} review target`)

      return yield* resolvePullRequestTarget(directory, request.number)
    }

    if (SubmissionTargetRequest.$is("Commits")(request)) {
      yield* progress(`resolving ${request.range} review target`)

      return yield* resolveCommitsTarget(directory, request.range).pipe(
        Effect.catchTag("TargetUnresolvable", hintRecipe(request.range, verb)),
      )
    }

    if (request.base !== undefined) {
      yield* progress(
        `resolving ${request.base} plus working-tree review target`,
      )

      return yield* resolveWorkingTreeTarget(directory, request.base).pipe(
        Effect.catchTag("TargetUnresolvable", hintRecipe(request.base, verb)),
      )
    }

    yield* progress("resolving working-tree review target")

    return yield* resolveWorkingTreeTarget(directory, undefined)
  },
)

type SharedRequest = Omit<SubmissionRequest, "recipeName">

const prepare = Effect.fn("Submission.prepare")(function* (
  request: SharedRequest,
  verb: Verb,
  recipes: ReadonlyArray<Recipe>,
) {
  let defaultLensNames: ReadonlyArray<string> = []

  if (request.selectedLensNames === undefined) {
    const settings = yield* loadSettings()

    if (Option.isNone(settings)) {
      return yield* SubmissionError.make({
        reason:
          "no Default Lenses are configured and the review names no Lenses",
        unconfigured: true,
      })
    }

    defaultLensNames = settings.value["default-lenses"]
  }

  const target = yield* resolveTarget(request.target, verb)

  // Scope degradation is never silent (spec #16): each warning is narrated
  // as it is discovered, in addition to landing on the plan and report.
  for (const warning of target.warnings) {
    yield* progress(`warning — ${warning}`)
  }

  // Uncommitted state is the one input Git cannot reconstruct from the frozen
  // head commit, so it is captured while the resolved target is still current
  // — before Lenses load, before any other paid work.
  const overlay = ReviewTarget.guards.WorkingTree(target)
    ? yield* Effect.scoped(captureWorkspaceOverlay(target))
    : undefined

  const resolvedLensNames = resolveLensNames(
    request.selectedLensNames,
    defaultLensNames,
  )

  const listedLenses = Array.join(resolvedLensNames, ", ")
  const lensList = listedLenses === "" ? "(none)" : listedLenses
  yield* progress(
    request.selectedLensNames === undefined
      ? `loading Default Lenses ${lensList}`
      : `loading exact caller Lenses ${lensList}`,
  )

  const lenses = yield* loadFinderLenses({
    repoRoot: target.repoRoot,
    names: resolvedLensNames,
  })

  // The standards lens reads its Standards Manifest here so the assembled
  // Governing standards block lands in the already-frozen prompt text — the
  // freeze point is the assembly point (#110). No manifest means no block;
  // selection then skips the lens.
  const standardsBlock = Array.some(lenses, (lens) => lens.name === STANDARDS_LENS_NAME)
    ? yield* loadGoverningStandardsBlock(target.repoRoot).pipe(
        Effect.mapError((failure) =>
          SubmissionError.make({
            reason: `${failure.reason} (${failure.path})`,
          })),
      )
    : undefined

  // A shipped Lens's wording for a Finder Seat is read here, for every Recipe,
  // so a comparison refuses before any of its Runs is persisted.
  const lensWordings = new Map<string, Option.Option<string>>()

  for (const lens of Array.filter(lenses, (lens) => lens.shipped)) {
    for (const recipe of recipes) {
      const directory = finderWorkspacePolicy(finderSeat(recipe, lens.finderClass)).lensWording

      if (directory === undefined || lensWordings.has(`${directory}/${lens.name}`)) continue
      const wording = yield* loadLensWording(directory, lens.name)
      lensWordings.set(`${directory}/${lens.name}`, wording)
    }
  }

  const runsRoot = yield* resolveRunsRoot()

  return { request, target, overlay, lenses, lensWordings, standardsBlock, runsRoot }
})

const persist = Effect.fn("Submission.persist")(function* (
  { request, target, overlay, lenses, lensWordings, standardsBlock, runsRoot }: Effect.Success<ReturnType<typeof prepare>>,
  selected: ValidRecipeEntry,
) {
  // Each lens freezes its final recipe-resolved seat: the recipe maps the
  // lens's finder class to a seat.
  // optionalKey admits an absent key, never a present undefined one, so the
  // specific-by-omission convention holds in the persisted plan too.
  const frozenLenses = Array.map(lenses, (lens) => {
    const seat = finderSeat(selected.recipe, lens.finderClass)
    const directory = finderWorkspacePolicy(seat).lensWording

    const wording = directory === undefined ? undefined : lensWordings.get(`${directory}/${lens.name}`)
    const lensText = Option.getOrElse(wording ?? Option.none(), () => lens.promptText)

    const promptText =
      lens.name === STANDARDS_LENS_NAME && standardsBlock !== undefined
        ? `${lensText.trimEnd()}\n\n${standardsBlock}`
        : lensText

    const frozen = {
      name: lens.name,
      promptText,
      seat,
      candidateCap: candidateCapForLens(lens.name),
    }

    return lens.finderClass === "interpretive"
      ? FrozenLens.make({ ...frozen, finderClass: lens.finderClass })
      : FrozenLens.make(frozen)
  })

  // The run directory exists only once every resolution has succeeded: a
  // refused submission leaves nothing behind.
  const runId = yield* makeRunId()
  const paths = yield* createRunDirectory(runsRoot, runId)

  const planFields = {
    runId,
    target,
    recipeName: selected.name,
    // Finder seats live on each frozen lens (a mixed specific/interpretive run
    // has no single Finder seat); only the downstream stages are stage state.
    seats: {
      pool: stageSeat(selected.recipe, "pool"),
      verification: stageSeat(selected.recipe, "verification"),
      judgment: stageSeat(selected.recipe, "judgment"),
    },
    lenses: frozenLenses,
  }

  const specified = request.addendum === undefined
    ? ReviewPlan.make(planFields)
    : ReviewPlan.make({ ...planFields, specification: request.addendum })

  const plan = request.relatedFiles === true
    ? ReviewPlan.make({ ...specified, relatedFiles: true })
    : specified

  yield* progress(`freezing review plan for ${selected.name}`)

  if (overlay !== undefined) {
    yield* writeArtifactBytes(paths.workspaceOverlay, overlay)
  }

  yield* writeArtifactJson(paths.plan, ReviewPlan, plan)

  return { paths, plan } satisfies LoadedRun
})

export const submit = Effect.fn("gauntlet.submission.submit")(function* (
  request: SubmissionRequest,
) {
  // Recipe selection fails before any Run exists (issue #24): the named
  // recipe, otherwise the configured Default Recipe — nothing else.
  const selected = yield* resolveReviewRecipe(request.recipeName)
  yield* progress(`using recipe ${selected.name}`)

  const shared = yield* prepare(request, "review", [selected.recipe])

  return yield* persist(shared, selected)
})

export const submitComparison = Effect.fn("Submission.compare")(function* (
  request: SharedRequest,
  names: ReadonlyArray<string>,
) {
  if (names.length < 2 || names.includes("") || Array.dedupe(names).length !== names.length) {
    return yield* SubmissionError.make({
      reason: "--recipes needs at least two distinct recipe names, e.g. high,deepseek-high",
    })
  }

  const catalog = yield* listRecipes()
  const selected = yield* Effect.forEach(names, (name) => selectRecipeFrom(catalog, name))
  yield* progress(`comparing ${Array.join(names, ", ")} — one digest after all reviews finish`)
  const shared = yield* prepare(request, "compare", Array.map(selected, (entry) => entry.recipe))

  return yield* Effect.forEach(selected, (entry) =>
    persist(shared, entry).pipe(Effect.map((loaded) => ({ ...loaded, name: entry.name }))))
})
