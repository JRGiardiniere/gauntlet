import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import * as TestConsole from "effect/testing/TestConsole"
import { ReviewPlan } from "../domain/review-plan.ts"
import { gitHubLayer, unusedGitHubContract } from "../github/github.ts"
import { makeScripted, ScriptedEnding } from "../harness/scripted.ts"
import {
  emittingSession,
  FINDER_OUTPUT,
  JUDGMENT_OUTPUT,
  makeDirtyRepo,
  makePrReviewFixture,
  provideReviewFixture,
  prView,
  VERIFIER_OUTPUT,
  writeRecipe,
} from "../test-support/review.fixture.ts"
import { runGauntlet } from "./main.ts"

const stdout = Effect.map(TestConsole.logLines, (lines) => Array.join(Array.map(lines, String), "\n"))

const stderr = Effect.map(TestConsole.errorLines, (lines) => Array.join(Array.map(lines, String), "\n"))

describe("gauntlet compare", () => {
  it.effect("runs the defaults concurrently on one frozen working tree and compares both dossiers", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* writeRecipe(fixture, "high", { default: "fixture/first:high" })
      yield* writeRecipe(fixture, "deepseek-high", { default: "fixture/second:high" })
      yield* fs.writeFileString(path.join(fixture.repo, "untracked.txt"), "overlay bytes\n")
      const spec = path.join(fixture.home, "spec.md")
      yield* fs.writeFileString(spec, "Handle empty input.\n")

      const scripted = makeScripted({
        sessions: [
          emittingSession(FINDER_OUTPUT, "-finders"),
          emittingSession({
            findings: [
              { file: "alpha.txt", line: 2, summary: "second account of line two", failure_scenario: "throws" },
              { file: "alpha.txt", line: 1, summary: "unique observation" },
            ],
          }, "-finders"),
          emittingSession(VERIFIER_OUTPUT, "-verification"),
          emittingSession(VERIFIER_OUTPUT, "-verification"),
          emittingSession(JUDGMENT_OUTPUT, "-judgment"),
          emittingSession(JUDGMENT_OUTPUT, "-judgment"),
        ],
      })

      // Neither Finder can complete until both worktrees have live sessions.
      const code = yield* runGauntlet(["compare", "--spec", spec]).pipe(
        provideReviewFixture(fixture, {
          ...scripted,
          factory: { open: (agent) => scripted.factory.open(agent).pipe(Effect.tap(() => scripted.opened(2))) },
        }),
      )

      expect(code).toBe(0)
      const ids = yield* fs.readDirectory(fixture.runsRoot)
      expect(ids).toHaveLength(2)

      const saved = yield* Effect.forEach(ids, (id) => Effect.gen(function* () {
        const read = (file: string) => fs.readFileString(path.join(fixture.runsRoot, id, file))

        const plan = yield* read("plan.json").pipe(
          Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(ReviewPlan))),
        )

        const overlay = yield* read("workspace-overlay.patch")
        const report = yield* read("dossier.md")
        expect(report).toContain(id)

        return { plan, overlay }
      }))

      expect(saved[0]?.plan.target).toEqual(saved[1]?.plan.target)
      expect(saved[0]?.plan.specification).toEqual(saved[1]?.plan.specification)
      expect(saved[0]?.plan.specification?.text).toContain("Handle empty input.")
      expect(saved[0]?.overlay).toContain("overlay bytes")
      expect(saved[0]?.overlay).toEqual(saved[1]?.overlay)
      expect(Array.dedupe(Array.map(scripted.specs, (agent) => agent.workspace))).toHaveLength(2)
      expect(Array.dedupe(Array.map(scripted.specs, (agent) => agent.seat)).sort())
        .toEqual(["fixture/first:high", "fixture/second:high"])

      const logs = yield* TestConsole.logLines
      expect(logs).toHaveLength(1)
      const output = yield* stdout
      expect(output).toContain("Review complete")
      expect(output.split("alpha.txt:2")).toHaveLength(2)
      expect(output).toContain("- alpha.txt:2\n  - [confirmed · ")
      expect(output).toContain("[confirmed · high]")
      expect(output).toContain("[confirmed · deepseek-high]")
      expect(output).toContain("second account of line two")
      expect(output).not.toContain("Finder first requests")
      expect(output).not.toContain("dossier.md")
      const file = output.split("comparison.md: ")[1] ?? ""
      const report = yield* fs.readFileString(file)
      expect(report).toContain("## Shared locations\n\n### alpha.txt:2")
      expect(report).toContain("## Locations reported by one recipe\n\n### alpha.txt:1")
      expect(report).toContain("## Without a line number")
      expect(report).toContain("no eligible followers")
      expect(report).toContain("untracked file(s) not included in the diff: untracked.txt")
      expect(output.split("untracked.txt")).toHaveLength(2)
      expect(report).toContain("empty input reaches the added line and throws")

      for (const id of ids) expect(report).toContain(`../${id}/dossier.md`)

      const progress = yield* stderr
      expect(progress).toContain("[high] invoking finder")
      expect(progress).toContain("[deepseek-high] invoking finder")
      expect(progress.split("resolving working-tree").length).toBe(2)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("prints once after the last recipe finishes and leaves low priorities in the report", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      yield* writeRecipe(fixture, "second", { default: "fixture/second:low" })
      const release = yield* Deferred.make<void>()

      const minor = emittingSession({
        decisions: Array.map(JUDGMENT_OUTPUT.decisions, (decision) => ({ ...decision, review_priority: "P3" })),
      }, "-judgment")

      const scripted = makeScripted({
        sessions: [
          emittingSession(FINDER_OUTPUT, "-finders"),
          emittingSession(FINDER_OUTPUT, "-finders"),
          emittingSession(VERIFIER_OUTPUT, "-verification"),
          emittingSession(VERIFIER_OUTPUT, "-verification"),
          minor,
          minor,
        ],
      })

      const command = runGauntlet(["compare", "--recipes", "second,fixture-recipe"]).pipe(
        provideReviewFixture(fixture, {
          ...scripted,
          factory: {
            open: (agent) => scripted.factory.open(agent).pipe(
              Effect.tap(() => agent.seat === "fixture/second:low" ? Deferred.await(release) : Effect.void),
            ),
          },
        }),
      )

      const fiber = yield* Effect.forkChild(command)
      yield* scripted.opened(4)
      const pending = yield* TestConsole.logLines
      expect(pending).toEqual([])
      yield* Deferred.succeed(release, undefined)
      const code = yield* Fiber.join(fiber)
      expect(code).toBe(0)
      const logs = yield* TestConsole.logLines
      expect(logs).toHaveLength(1)
      const output = yield* stdout
      expect(output).toContain("[confirmed · second, fixture-recipe]")
      expect(output).toContain("P3 (2)")
      expect(output).not.toContain("the name hides")
      const fs = yield* FileSystem.FileSystem
      const report = yield* fs.readFileString(output.split("comparison.md: ")[1] ?? "")
      expect(report).toContain("the name hides")
      expect(report).toContain("**[P3]**")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("rejects a missing, repeated or unknown recipe before submitting any run", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      const fs = yield* FileSystem.FileSystem
      const scripted = makeScripted({ sessions: [] })

      for (const names of ["fixture-recipe", "fixture-recipe,", "fixture-recipe,fixture-recipe", "fixture-recipe,missing"]) {
        const code = yield* runGauntlet(["compare", "--recipes", names]).pipe(
          provideReviewFixture(fixture, scripted),
        )

        expect(code).toBe(1)
      }

      const exists = yield* fs.exists(fixture.runsRoot)
      expect(exists).toBe(false)
      expect(scripted.specs).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("prints one incomplete result even when no recipe produces a dossier", () =>
    Effect.gen(function* () {
      const fixture = yield* makeDirtyRepo
      yield* writeRecipe(fixture, "second", { default: "fixture/second:low" })

      const scripted = makeScripted({
        sessions: [
          { failOpen: "first unavailable", turns: [] },
          { failOpen: "second unavailable", turns: [] },
        ],
      })

      const code = yield* runGauntlet(["compare", "--recipes", "fixture-recipe,second"]).pipe(
        provideReviewFixture(fixture, scripted),
      )

      expect(code).toBe(1)
      const logs = yield* TestConsole.logLines
      expect(logs).toHaveLength(1)
      const output = yield* stdout
      expect(output).toContain("Incomplete comparison")
      expect(output).toContain("fixture-recipe failed")
      expect(output).toContain("second failed")
      expect(output).not.toContain("No findings")
      expect(output).not.toContain("comparison.md")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))

  it.effect("resolves a PR once and keeps completed runs when another recipe fails", () =>
    Effect.gen(function* () {
      const { baseCommit, fixture, headCommit } = yield* makePrReviewFixture
      yield* writeRecipe(fixture, "second", { default: "fixture/second:low" })
      yield* writeRecipe(fixture, "third", { default: "fixture/third:low" })
      let resolutions = 0

      const github = gitHubLayer({
        ...unusedGitHubContract,
        viewPullRequest: () => Effect.sync(() => {
          resolutions += 1

          return prView(7, headCommit, baseCommit)
        }),
      })

      const scripted = makeScripted({
        sessions: [
          { failOpen: "missing login", turns: [] },
          emittingSession({ findings: [] }),
          { turns: [{ ending: ScriptedEnding.ProviderFailed({ reason: "no quota" }) }] },
        ],
      })

      const code = yield* runGauntlet(["compare", "7", "--recipes", "second,fixture-recipe,third"]).pipe(
        provideReviewFixture(fixture, scripted, github),
      )

      expect(code).toBe(1)
      expect(resolutions).toBe(1)
      const output = yield* stdout
      const fs = yield* FileSystem.FileSystem
      const report = yield* fs.readFileString(output.split("comparison.md: ")[1] ?? "")
      expect(report.split("/dossier.md").length).toBe(3)
      expect(output).toContain("Incomplete comparison")
      expect(output).toContain("coverage gaps: 1")
      expect(output).toContain("No findings reported by completed checks.")
      const errors = yield* stderr
      expect(errors).toContain("missing login")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
})
