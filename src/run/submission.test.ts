import { describe, expect, it } from "@effect/vitest"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Array from "effect/Array"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Predicate from "effect/Predicate"
import * as Record from "effect/Record"
import * as Schema from "effect/Schema"
import { standardsManifestPath } from "../config/standards-manifest.ts"
import { ContentDirectory } from "../content/lens.ts"
import { GOVERNING_STANDARDS_HEADING } from "../domain/finder-selection.ts"
import { ReviewPlan } from "../domain/review-plan.ts"
import { ReviewSpecification } from "../domain/review-specification.ts"
import { ReviewTarget } from "../domain/review-target.ts"
import { unusedGitHubLayer } from "../github/github.ts"
import { makeScripted, scriptedLayer } from "../harness/scripted.ts"
import { InvocationDirectory } from "../target/invocation-directory.ts"
import {
  FIXTURE_SEAT,
  githubForPr,
  makeCommitRangeFixture,
  makeDirtyRepo,
  makePrReviewFixture,
  prView,
  writeRecipe,
  writeSettings,
  type Fixture,
} from "../test-support/review.fixture.ts"
import {
  submit,
  submitComparison,
  SubmissionError,
  SubmissionTargetRequest,
  type SubmissionRequest,
} from "./submission.ts"

// The Submission suite asserts external behavior at the Submission interface
// — the returned plan and the run-directory artifacts, never resolution
// internals (issue #105).

const exactLenses = (
  target: SubmissionTargetRequest,
  names: ReadonlyArray<string> = ["fixture-review"],
): SubmissionRequest => ({
  target,
  recipeName: Option.none(),
  selectedLensNames: names,
  addendum: undefined,
})

const submitWith = (
  fixture: Fixture,
  request: SubmissionRequest,
  github = unusedGitHubLayer,
) =>
  submit(request).pipe(
    Effect.provideService(InvocationDirectory, fixture.repo),
    Effect.provideService(ContentDirectory, fixture.content),
    Effect.provide([
      NodeServices.layer,
      ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: fixture.home })),
      github,
      scriptedLayer(makeScripted({ sessions: [] })),
    ]),
  )

const compareWith = (
  fixture: Fixture,
  request: Omit<SubmissionRequest, "recipeName">,
  names: ReadonlyArray<string>,
) =>
  submitComparison(request, names).pipe(
    Effect.provideService(InvocationDirectory, fixture.repo),
    Effect.provideService(ContentDirectory, fixture.content),
    Effect.provide([
      NodeServices.layer,
      ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: fixture.home })),
      unusedGitHubLayer,
      scriptedLayer(makeScripted({ sessions: [] })),
    ]),
  )

// Shipped fixture Lenses, a Go Flash wording for two of them, and a
// project-local Lens whose name also has a wording file.
const writeFlashWordings = (fixture: Fixture) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const wordings = path.join(fixture.content, "prompts", "finder-deepseek-lenses")
    const projectLenses = path.join(fixture.repo, ".gauntlet", "lenses")
    yield* fs.makeDirectory(wordings, { recursive: true })
    yield* fs.makeDirectory(projectLenses, { recursive: true })
    yield* fs.writeFileString(
      path.join(fixture.content, "lenses", "fixture-interpretive.md"),
      "---\nfinder-class: interpretive\n---\nfixture interpretive tail\n",
    )
    yield* fs.writeFileString(path.join(fixture.content, "lenses", "fixture-plain.md"), "fixture plain tail\n")
    yield* fs.writeFileString(path.join(projectLenses, "fixture-local.md"), "fixture local tail\n")
    yield* fs.writeFileString(path.join(wordings, "fixture-review.md"), "flash review tail\n")
    yield* fs.writeFileString(path.join(wordings, "fixture-interpretive.md"), "flash interpretive tail\n")
    yield* fs.writeFileString(path.join(wordings, "fixture-local.md"), "never frozen\n")
  })

const FLASH_LENSES = ["fixture-review", "fixture-interpretive", "fixture-plain", "fixture-local"]

const textByLens = (plan: ReviewPlan) =>
  Record.fromEntries(Array.map(plan.lenses, (lens) => [lens.name, lens.promptText]))

const persistedPlan = (fixture: Fixture, runId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const raw = yield* fs.readFileString(
      path.join(fixture.runsRoot, runId, "plan.json"),
    )

    const plan = yield* Schema.decodeEffect(Schema.fromJsonString(ReviewPlan))(
      raw,
    )

    return { plan, raw }
  })

describe("submission", () => {
  it.effect("persists a working-tree Run's plan and overlay, absent keys omitted", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(
        path.join(fixture.repo, "untracked.txt"),
        "not in the diff\n",
      )

      const loaded = yield* submitWith(
        fixture,
        exactLenses(SubmissionTargetRequest.WorkingTree({ base: undefined })),
      )

      // Submission ends when the Run is persisted: the run directory holds
      // exactly the frozen plan and its overlay, nothing execution-shaped.
      const entries = yield* fs.readDirectory(loaded.paths.root)
      expect([...entries].sort()).toEqual([
        "plan.json",
        "workspace-overlay.patch",
      ])

      const { plan, raw } = yield* persistedPlan(fixture, loaded.plan.runId)
      expect(plan).toEqual(loaded.plan)
      expect(loaded.plan.recipeName).toBe("fixture-recipe")
      expect(Array.map(loaded.plan.lenses, ({ name, seat }) => ({ name, seat })))
        .toEqual([{ name: "fixture-review", seat: FIXTURE_SEAT }])

      expect(ReviewTarget.guards.WorkingTree(loaded.plan.target)).toBe(true)

      if (!ReviewTarget.guards.WorkingTree(loaded.plan.target)) return
      expect(loaded.plan.target.changedFiles).toEqual(["alpha.txt"])
      expect(loaded.plan.target.diff).toContain("+needle-added-line")
      expect(loaded.plan.target.untrackedFiles).toEqual(["untracked.txt"])
      expect(loaded.plan.target.warnings[0]).toContain("untracked.txt")

      const overlay = yield* fs.readFileString(loaded.paths.workspaceOverlay)
      expect(overlay).toContain("needle-added-line")
      expect(overlay).toContain("not in the diff")

      // optionalKey encoding: absent means the key is not present at all —
      // never a present-undefined one (specific-by-omission convention).
      const decoded = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Json),
      )(raw)

      const encoded = Predicate.isObject(decoded) ? decoded : {}
      expect(Record.keys(encoded)).not.toContain("specification")
      expect(Record.keys(encoded)).not.toContain("specificationSourceDiagnostic")

      const encodedTarget = Predicate.isObject(encoded["target"])
        ? encoded["target"]
        : {}

      expect(Record.keys(encodedTarget)).not.toContain("baseCommit")

      const encodedLenses = Array.isArray(encoded["lenses"])
        ? encoded["lenses"]
        : []

      expect(
        Array.some(encodedLenses, (lens) =>
          Predicate.isObject(lens) && "finderClass" in lens),
      ).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("freezes a commit range from its resolved SHA pair with no overlay, related files when asked", () =>
    Effect.gen(function* () {
      const { fixture, headCommit, mergeBase, trunk } =
        yield* makeCommitRangeFixture

      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(
        path.join(fixture.repo, "alpha.txt"),
        "first line\nneedle-added-line\nuncommitted-line\n",
      )

      const loaded = yield* submitWith(fixture, {
        ...exactLenses(SubmissionTargetRequest.Commits({ range: trunk })),
        relatedFiles: true,
      })

      expect(loaded.plan.relatedFiles).toBe(true)
      expect(ReviewTarget.guards.Commits(loaded.plan.target)).toBe(true)

      if (!ReviewTarget.guards.Commits(loaded.plan.target)) return
      expect(loaded.plan.target.baseCommit).toBe(mergeBase)
      expect(loaded.plan.target.headCommit).toBe(headCommit)
      expect(loaded.plan.target.diff).toContain("+needle-added-line")
      expect(loaded.plan.target.diff).not.toContain("uncommitted-line")
      expect(loaded.plan.target.warnings).toEqual([
        "1 uncommitted file(s) not part of this review",
      ])

      // A commit range has no uncommitted state to persist.
      const rootEntries = yield* fs.readDirectory(loaded.paths.root)
      expect(rootEntries).toEqual(["plan.json"])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("extends a commit range to the working tree as one target", () =>
    Effect.gen(function* () {
      const { fixture, headCommit, mergeBase, trunk } =
        yield* makeCommitRangeFixture

      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(
        path.join(fixture.repo, "alpha.txt"),
        "first line\nneedle-added-line\nuncommitted-line\n",
      )
      yield* fs.writeFileString(
        path.join(fixture.repo, "stray.txt"),
        "original-untracked\n",
      )

      const loaded = yield* submitWith(
        fixture,
        exactLenses(SubmissionTargetRequest.WorkingTree({ base: trunk })),
      )

      expect(ReviewTarget.guards.WorkingTree(loaded.plan.target)).toBe(true)

      if (!ReviewTarget.guards.WorkingTree(loaded.plan.target)) return
      // The review diff runs merge-base → working tree; the overlay stays
      // relative to the saved HEAD.
      expect(loaded.plan.target.baseCommit).toBe(mergeBase)
      expect(loaded.plan.target.headCommit).toBe(headCommit)
      expect(loaded.plan.target.diff).toContain("+needle-added-line")
      expect(loaded.plan.target.diff).toContain("+uncommitted-line")
      expect(loaded.plan.target.untrackedFiles).toEqual(["stray.txt"])
      const overlay = yield* fs.readFileString(loaded.paths.workspaceOverlay)
      expect(overlay).toContain("uncommitted-line")
      expect(overlay).not.toContain("+needle-added-line")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("resolves a pull-request target through the GitHub view", () =>
    Effect.gen(function* () {
      const { baseCommit, fixture, headCommit } = yield* makePrReviewFixture

      const loaded = yield* submitWith(
        fixture,
        exactLenses(
          SubmissionTargetRequest.PullRequest({ number: 7 }),
        ),
        githubForPr(prView(7, headCommit, baseCommit)),
      )

      expect(ReviewTarget.guards.PullRequest(loaded.plan.target)).toBe(true)

      if (!ReviewTarget.guards.PullRequest(loaded.plan.target)) return
      expect(loaded.plan.target.number).toBe(7)
      expect(loaded.plan.target.baseCommit).toBe(baseCommit)
      expect(loaded.plan.target.headCommit).toBe(headCommit)
      expect(loaded.plan.target.diff).toContain("+needle-added-line")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("loads Default Lenses from settings and freezes class-resolved seats", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const projectLenses = path.join(fixture.repo, ".gauntlet", "lenses")
      yield* fs.makeDirectory(projectLenses, { recursive: true })
      yield* fs.writeFileString(
        path.join(projectLenses, "fixture-local.md"),
        "---\nfinder-class: interpretive\n---\nfixture local tail\n",
      )
      yield* writeRecipe(fixture, "fixture-recipe", {
        default: FIXTURE_SEAT,
        "interpretive-finders": "fixture/local-model:medium",
      })
      yield* writeSettings(fixture, {
        "default-recipe": "fixture-recipe",
        "default-lenses": ["fixture-review", "fixture-local"],
        favorites: [],
      })

      const loaded = yield* submitWith(fixture, {
        target: SubmissionTargetRequest.WorkingTree({ base: undefined }),
        recipeName: Option.none(),
        selectedLensNames: undefined,
        addendum: undefined,
      })

      expect(Array.map(loaded.plan.lenses, (lens) => lens.name)).toEqual([
        "fixture-review",
        "fixture-local",
      ])

      const seatByLens = new Map(
        Array.map(loaded.plan.lenses, (lens) => [lens.name, lens.seat]),
      )

      expect(seatByLens.get("fixture-review")).toBe(FIXTURE_SEAT)
      expect(seatByLens.get("fixture-local")).toBe("fixture/local-model:medium")

      const classByLens = new Map(
        Array.map(loaded.plan.lenses, (lens) => [lens.name, lens.finderClass]),
      )

      expect(classByLens.get("fixture-review")).toBeUndefined()
      expect(classByLens.get("fixture-local")).toBe("interpretive")
      expect(loaded.plan.lenses[1]?.promptText).toBe("fixture local tail")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("uses exactly the caller's Lenses without consulting settings", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      yield* fs.remove(fixture.settingsFile)

      const loaded = yield* submitWith(
        fixture,
        {
          target: SubmissionTargetRequest.WorkingTree({ base: undefined }),
          recipeName: Option.some("fixture-recipe"),
          selectedLensNames: ["fixture-review"],
          addendum: undefined,
        },
      )

      expect(Array.map(loaded.plan.lenses, ({ name }) => name)).toEqual([
        "fixture-review",
      ])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses to select Default Lenses when none are configured, creating no Run", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      yield* fs.remove(fixture.settingsFile)

      const refusal = yield* Effect.flip(submitWith(fixture, {
        target: SubmissionTargetRequest.WorkingTree({ base: undefined }),
        recipeName: Option.some("fixture-recipe"),
        selectedLensNames: undefined,
        addendum: undefined,
      }))

      expect(refusal).toBeInstanceOf(SubmissionError)

      if (!Predicate.isTagged(refusal, "SubmissionError")) return
      expect(refusal.reason).toContain("no Default Lenses are configured")
      const runsRootExists = yield* fs.exists(fixture.runsRoot)
      expect(runsRootExists).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("freezes per-stage seats from the named Recipe for every stage and both finder classes", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(
        path.join(fixture.content, "lenses", "fixture-interpretive.md"),
        "---\nfinder-class: interpretive\n---\nfixture interpretive tail\n",
      )
      // fixture-recipe stays the configured default; naming fixture-full
      // must win (selection precedence, ADR 0005).
      yield* writeRecipe(fixture, "fixture-full", {
        default: "fixture/default-model:low",
        finders: "fixture/finder-model:low",
        "interpretive-finders": "fixture/interpretive-model:high",
        pool: "fixture/pool-model:low",
        verification: "fixture/verify-model:low",
        judgment: "fixture/judge-model:low",
      })

      const loaded = yield* submitWith(fixture, {
        target: SubmissionTargetRequest.WorkingTree({ base: undefined }),
        recipeName: Option.some("fixture-full"),
        selectedLensNames: ["fixture-review", "fixture-interpretive"],
        addendum: undefined,
      })

      expect(loaded.plan.recipeName).toBe("fixture-full")
      expect(loaded.plan.seats).toEqual({
        pool: "fixture/pool-model:low",
        verification: "fixture/verify-model:low",
        judgment: "fixture/judge-model:low",
      })

      const seatByLens = new Map(
        Array.map(loaded.plan.lenses, (lens) => [lens.name, lens.seat]),
      )

      expect(seatByLens.get("fixture-review")).toBe("fixture/finder-model:low")
      expect(seatByLens.get("fixture-interpretive")).toBe(
        "fixture/interpretive-model:high",
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("freezes Go Flash wording only for shipped Lenses whose own Seat is Go Flash", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      yield* writeFlashWordings(fixture)
      yield* writeRecipe(fixture, "fixture-mixed", {
        default: FIXTURE_SEAT,
        finders: "opencode-go/deepseek-v4.1-flash:low",
        "interpretive-finders": "fixture/interpretive-model:high",
      })

      const loaded = yield* submitWith(fixture, {
        ...exactLenses(SubmissionTargetRequest.WorkingTree({ base: undefined }), FLASH_LENSES),
        recipeName: Option.some("fixture-mixed"),
      })

      expect(textByLens(loaded.plan)).toEqual({
        "fixture-review": "flash review tail",
        "fixture-interpretive": "fixture interpretive tail",
        "fixture-plain": "fixture plain tail\n",
        "fixture-local": "fixture local tail\n",
      })

      const { plan } = yield* persistedPlan(fixture, loaded.plan.runId)
      expect(plan.lenses).toEqual(loaded.plan.lenses)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("freezes each compared Recipe's wording by its own resolved Seats", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      yield* writeFlashWordings(fixture)
      yield* writeRecipe(fixture, "fixture-flash", { default: "opencode-go/deepseek-v4.1-flash:high" })
      yield* writeRecipe(fixture, "fixture-fast", { default: "opencode-go/deepseek-v4.1-flash:high+fast" })

      const loaded = yield* compareWith(
        fixture,
        exactLenses(SubmissionTargetRequest.WorkingTree({ base: undefined }), FLASH_LENSES),
        ["fixture-recipe", "fixture-flash", "fixture-fast"],
      )

      const unchanged = {
        "fixture-review": "fixture lens tail",
        "fixture-interpretive": "fixture interpretive tail",
        "fixture-plain": "fixture plain tail\n",
        "fixture-local": "fixture local tail\n",
      }

      expect(Array.map(loaded, ({ name, plan }) => [name, textByLens(plan)])).toEqual([
        ["fixture-recipe", unchanged],
        ["fixture-flash", {
          ...unchanged,
          "fixture-review": "flash review tail",
          "fixture-interpretive": "flash interpretive tail",
        }],
        ["fixture-fast", unchanged],
      ])
      expect(loaded[0]?.plan.target).toEqual(loaded[1]?.plan.target)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a blank Go Flash wording before persisting any compared Run", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* writeFlashWordings(fixture)
      const file = path.join(fixture.content, "prompts", "finder-deepseek-lenses", "fixture-review.md")
      yield* fs.writeFileString(file, " \n\t")
      yield* writeRecipe(fixture, "fixture-flash", { default: "opencode-go/deepseek-v4.1-flash:high" })

      const refusal = yield* Effect.flip(compareWith(
        fixture,
        exactLenses(SubmissionTargetRequest.WorkingTree({ base: undefined })),
        ["fixture-recipe", "fixture-flash"],
      ))

      expect(refusal._tag).toBe("ContentLoadError")
      expect(refusal).toMatchObject({ path: file, reason: "lens wording is empty" })
      const runsRootExists = yield* fs.exists(fixture.runsRoot)
      expect(runsRootExists).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses an unreadable Go Flash wording before persisting any compared Run", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(path.join(fixture.content, "prompts", "finder-deepseek-lenses", "fixture-review.md"), {
        recursive: true,
      })
      yield* writeRecipe(fixture, "fixture-flash", { default: "opencode-go/deepseek-v4.1-flash:low" })

      const refusal = yield* Effect.flip(compareWith(
        fixture,
        exactLenses(SubmissionTargetRequest.WorkingTree({ base: undefined })),
        ["fixture-recipe", "fixture-flash"],
      ))

      expect(refusal._tag).toBe("ContentLoadError")
      const runsRootExists = yield* fs.exists(fixture.runsRoot)
      expect(runsRootExists).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("freezes the caller addendum into plan.json", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo

      const specification = ReviewSpecification.make({
        provenance: "/tmp/addendum.md",
        text: "ADDENDUM-REQUIREMENT: keep the caller note\n",
      })

      const loaded = yield* submitWith(fixture, {
        ...exactLenses(SubmissionTargetRequest.WorkingTree({ base: undefined })),
        addendum: specification,
      })

      const { plan } = yield* persistedPlan(fixture, loaded.plan.runId)
      expect(plan.specification).toEqual(specification)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("bakes the Standards Manifest documents into the frozen standards prompt", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(
        path.join(fixture.content, "lenses", "standards.md"),
        "standards fixture tail\n",
      )
      yield* fs.writeFileString(
        path.join(fixture.repo, "STANDARDS.md"),
        "REPO-RULE: no bare throws\n",
      )
      const sharedDocument = path.join(fixture.home, "shared-standards.md")
      yield* fs.writeFileString(sharedDocument, "SHARED-RULE: cite the line\n")
      yield* writeStandardsManifest(fixture, ["STANDARDS.md", sharedDocument])

      const loaded = yield* submitWith(
        fixture,
        exactLenses(SubmissionTargetRequest.WorkingTree({ base: undefined }), [
          "fixture-review",
          "standards",
        ]),
      )

      const promptByLens = new Map(
        Array.map(loaded.plan.lenses, (lens) => [lens.name, lens.promptText]),
      )

      const standardsPrompt = promptByLens.get("standards") ?? ""
      expect(standardsPrompt).toContain("standards fixture tail")
      expect(standardsPrompt).toContain(GOVERNING_STANDARDS_HEADING)
      expect(standardsPrompt).toContain("### STANDARDS.md")
      expect(standardsPrompt).toContain("REPO-RULE: no bare throws")
      expect(standardsPrompt).toContain(`### ${sharedDocument}`)
      expect(standardsPrompt).toContain("SHARED-RULE: cite the line")
      // The tail precedes the appended block; other lenses stay untouched.
      expect(standardsPrompt.indexOf("standards fixture tail")).toBeLessThan(
        standardsPrompt.indexOf(GOVERNING_STANDARDS_HEADING),
      )
      expect(promptByLens.get("fixture-review")).toBe("fixture lens tail")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("freezes an unfed standards prompt when no Standards Manifest exists", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(
        path.join(fixture.content, "lenses", "standards.md"),
        "standards fixture tail\n",
      )

      const loaded = yield* submitWith(
        fixture,
        exactLenses(SubmissionTargetRequest.WorkingTree({ base: undefined }), [
          "standards",
        ]),
      )

      // Frozen without the Governing standards block — selection then skips
      // it (finder-selection.test.ts owns that contract).
      expect(loaded.plan.lenses[0]?.promptText).toBe("standards fixture tail\n")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("refuses a manifest that lists a missing document, creating no Run", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.writeFileString(
        path.join(fixture.content, "lenses", "standards.md"),
        "standards fixture tail\n",
      )
      yield* writeStandardsManifest(fixture, ["missing-standards.md"])

      const refusal = yield* Effect.flip(submitWith(
        fixture,
        exactLenses(SubmissionTargetRequest.WorkingTree({ base: undefined }), [
          "standards",
        ]),
      ))

      expect(refusal).toBeInstanceOf(SubmissionError)

      if (!Predicate.isTagged(refusal, "SubmissionError")) return
      expect(refusal.reason).toContain("Standards Manifest")
      expect(refusal.reason).toContain("missing-standards.md")
      const runsRootExists = yield* fs.exists(fixture.runsRoot)
      expect(runsRootExists).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})

// The manifest lands at the exact path the module derives (and `gauntlet
// config` prints), so the test exercises the same location a user configures.
const writeStandardsManifest = (
  fixture: Fixture,
  entries: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const manifest = yield* standardsManifestPath(fixture.repo)
    yield* fs.makeDirectory(path.dirname(manifest), { recursive: true })
    yield* fs.writeFileString(manifest, `${Array.join(entries, "\n")}\n`)
  }).pipe(
    Effect.provide([
      NodeServices.layer,
      ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: fixture.home })),
    ]),
  )
