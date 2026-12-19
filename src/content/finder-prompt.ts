import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { pipe } from "effect/Function"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Predicate from "effect/Predicate"
import {
  DEFAULT_CANDIDATE_CAP,
  type FrozenLens,
  type LensName,
} from "../domain/review-plan.ts"
import type { ReviewSpecification } from "../domain/review-specification.ts"
import type { ReviewTarget } from "../domain/review-target.ts"
import { ContentDirectory, ContentLoadError } from "./lens.ts"
import {
  fenceMarkdownBlock,
  PromptAssemblyError,
  renderPromptTemplate,
  renderWorkspaceTools,
} from "./prompt-template.ts"
import { renderSpecificationSection } from "./specification-section.ts"
import type { RelatedFiles } from "../workspace/related-files.ts"
import { inlinedDiff, omittedLockfilesNote } from "../workspace/bulk-files.ts"
import type { Seat } from "../domain/recipe.ts"
import {
  CODEMODE_READ_ONLY,
  READ_ONLY_TOOLS,
  readOnlyWorkspacePolicy,
} from "../harness/harness-session.ts"
import { EmitFindings } from "../harness/output-contract.ts"

// What every Stage with tools is told about them by default.
export const WORKSPACE_PROMPT = "workspace.md"

export const workspacePromptForReadOnly = (seat: Seat): string =>
  readOnlyWorkspacePolicy(seat).workspacePrompt

// The repo root as a Finder's prompt names it: the session's working
// directory is the snapshot, and a path in the prefix would differ per Run.
export const RELATIVE_REPO_ROOT = "your working directory (give tools paths relative to it)"

export { PromptAssemblyError }

// The change's diff as a prompt section, with lockfiles left out and named.
export const diffSection = (heading: string, diff: string): string => {
  const inlined = inlinedDiff(diff)

  return `## ${heading}\n\n${fenceMarkdownBlock("diff", inlined.diff)}${omittedLockfilesNote(inlined.omitted)}`
}

export const FINDER_TOOLS = READ_ONLY_TOOLS

// Go Flash can take hundreds of sequential steps on a single lens.
// Reminders ask it to wrap up without taking away any inspection tools.
const flashReminders = {
  12: "You have completed several inspection batches. Review the evidence for your assigned lens now. " +
    `If your pass is complete, call ${EmitFindings.toolName} now with the supported findings, including an empty list if appropriate. ` +
    "Otherwise batch the remaining checks needed to finish the lens. Avoid repeating searches or chasing speculative leads.",
  24: "Finish your assigned pass now. Resolve only specific remaining gaps in evidence, grouping any independent lookups together. " +
    `Then call ${EmitFindings.toolName} exactly once. Do not expand the scope or search for more issues just to fill the list.`,
}

// `lensWording` names a prompts/ directory of softer wordings for some shipped
// Lenses, which Submission freezes in place of the Lens text.
export const finderWorkspacePolicy = (seat: Seat) =>
  seat === "opencode-go/deepseek-v4.1-flash:high" || seat === "opencode-go/deepseek-v4.1-flash:low"
    ? {
        ...CODEMODE_READ_ONLY,
        guidance: "finder-deepseek.md",
        stepReminders: flashReminders,
        lensWording: "finder-deepseek-lenses",
      }
    : { ...readOnlyWorkspacePolicy(seat), guidance: undefined, stepReminders: undefined, lensWording: undefined }

export const finderToolsFor = (seat: Seat) => finderWorkspacePolicy(seat).tools

export interface FinderPromptTemplates {
  readonly systemPrompt: string
  readonly sharedPromptTemplate: string
  readonly workspaceTools: string
}

export type ResolvedFinderContext =
  | {
      readonly key: "specific"
      readonly specification?: undefined
    }
  | {
      readonly key: "interpretive-with-review-specification"
      readonly specification: ReviewSpecification
    }

// One decision owns both cache partition identity and rendered context. A new
// context variant cannot affect one without being represented in the other.
export const resolveFinderContext = (
  lens: FrozenLens,
  specification: ReviewSpecification | undefined,
): ResolvedFinderContext =>
  lens.finderClass === "interpretive" && specification !== undefined
    ? {
        key: "interpretive-with-review-specification",
        specification,
      }
    : { key: "specific" }

const promptReader = Effect.fn("FinderPrompt.promptReader")(
  function* () {
    const root = yield* ContentDirectory
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return (name: string) => {
      const promptPath = path.join(root, "prompts", name)

      return fs.readFileString(promptPath).pipe(
        Effect.mapError((cause) =>
          ContentLoadError.make({
            path: promptPath,
            reason: "could not read prompt",
            cause,
          })),
      )
    }
  },
)

// A shipped Lens's text in a policy's `lensWording` directory, or none when
// that Lens keeps its own text.
export const loadLensWording = Effect.fn("FinderPrompt.loadLensWording")(
  function* (directory: string, lens: LensName) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* ContentDirectory
    const wordingPath = path.join(root, "prompts", directory, `${lens}.md`)

    return yield* fs.readFileString(wordingPath).pipe(
      Effect.flatMap((text) => {
        const wording = text.trim()

        return wording === ""
          ? Effect.fail(ContentLoadError.make({ path: wordingPath, reason: "lens wording is empty" }))
          : Effect.succeedSome(wording)
      }),
      Effect.catchTag("PlatformError", (failure) =>
        Predicate.isTagged("NotFound")(failure.reason)
          ? Effect.succeed(Option.none<string>())
          : Effect.fail(ContentLoadError.make({ path: wordingPath, reason: "could not read lens wording", cause: failure }))),
    )
  },
)

export const loadFinderPromptTemplates = Effect.fn(
  "gauntlet.finder_prompt.load_templates",
)(function* (workspacePrompt: string = WORKSPACE_PROMPT, guidance?: string) {
  const readPrompt = yield* promptReader()

  const [systemTemplate, sharedPromptTemplate, workspaceTools] = yield* Effect.all(
    [
      readPrompt("finder-system.md"),
      readPrompt("finder-shared-block.md"),
      readPrompt(workspacePrompt),
    ],
    { concurrency: 3 },
  )

  const systemPrompt = yield* renderPromptTemplate(
    "finder system",
    systemTemplate,
    [["EMIT_TOOL", EmitFindings.toolName]],
  )

  return {
    // Rendering trims the template's end. Restoring the final newline keeps
    // the system prompt the file's own text with only the slot filled.
    systemPrompt: `${systemPrompt}\n`,
    sharedPromptTemplate,
    workspaceTools: guidance === undefined
      ? workspaceTools
      : `${workspaceTools.trimEnd()}\n${yield* readPrompt(guidance)}`,
  } satisfies FinderPromptTemplates
})

// The shared block follows the finder system prompt inside the system prompt
// (provider `instructions`); the user message carries only the lens tail. An
// Interpretive Finder's ReviewSpecification follows the shared block —
// identical for every interpretive lens, so it is still shared prefix, not
// tail — and only the lens tail diverges, so multiple finder invocations can
// share a provider cache prefix without lens labels, run ids, or timestamps
// leaking ahead of it. A Specific Finder never receives specification
// material (issue #73).
export const assembleFinderContext = (
  templates: Omit<FinderPromptTemplates, "systemPrompt">,
  target: ReviewTarget,
  reviewRoot: string,
  context: ResolvedFinderContext,
): Effect.Effect<string, PromptAssemblyError> =>
  Effect.gen(function* () {
    const shared = yield* renderPromptTemplate(
      "finder shared-block",
      templates.sharedPromptTemplate,
      [
        ["REPO_ROOT", reviewRoot],
        [
          "WORKSPACE_TOOLS",
          yield* renderWorkspaceTools(templates.workspaceTools, reviewRoot),
        ],
        [
          "CHANGED_FILES",
          pipe(target.changedFiles, Array.map((file) => `- ${file}`), Array.join("\n")),
        ],
        [
          "DIFF_SECTION",
          diffSection("Diff", target.diff),
        ],
        ["MAX_PER_LENS", String(DEFAULT_CANDIDATE_CAP)],
      ],
    )

    const sections = [shared]

    if (context.specification !== undefined) {
      sections.push(renderSpecificationSection(context.specification))
    }

    return Array.join(sections, "\n\n")
  })

// Read only for a ReviewPlan that froze the related-file context.
export const loadRelatedFilesTemplate = Effect.fn(
  "FinderPrompt.loadRelatedFilesTemplate",
)(function* () {
  return yield* (yield* promptReader())("finder-related-files.md")
})

const wholeFiles = (files: RelatedFiles["touched"]): string =>
  files.length === 0
    ? "(none)"
    : pipe(
      files,
      Array.map(({ file, text }) =>
        `### ${file}\n\n${fenceMarkdownBlock("", text)}`),
      Array.join("\n\n"),
    )

const omittedTouchedFiles = (omitted: RelatedFiles["omitted"]): string =>
  omitted.length === 0
    ? ""
    : `\n\nThese touched files are not shown above, as bulk; \`read\` them if the review needs them:\n\n${
      Array.join(Array.map(omitted, ({ file, reason }) => `- ${file} (${reason})`), "\n")
    }`

// Appended to the shared block, so every Finder in a partition still shares
// one byte-identical system prompt.
export const renderRelatedFiles = (
  template: string,
  relatedFiles: RelatedFiles,
): Effect.Effect<string, PromptAssemblyError> =>
  renderPromptTemplate("finder related-files", template, [
    ["TOUCHED_FILES", `${wholeFiles(relatedFiles.touched)}${omittedTouchedFiles(relatedFiles.omitted)}`],
    ["RELATED_FILES", wholeFiles(relatedFiles.related)],
  ])

export const assembleFinderAssignment = (lens: FrozenLens): string => {
  const sections = ["## Your lens", lens.promptText]

    if (lens.candidateCap !== DEFAULT_CANDIDATE_CAP) {
      sections.push(
        `## Lens candidate cap\n\nThis lens may report at most ${String(lens.candidateCap)} findings. This overrides the shared limit of ${String(DEFAULT_CANDIDATE_CAP)}.`,
      )
    }

  return Array.join(sections, "\n\n")
}

export const assembleFinderPrompt = (
  templates: Omit<FinderPromptTemplates, "systemPrompt">,
  target: ReviewTarget,
  reviewRoot: string,
  lens: FrozenLens,
  specification: ReviewSpecification | undefined,
): Effect.Effect<string, PromptAssemblyError> =>
  assembleFinderContext(
    templates,
    target,
    reviewRoot,
    resolveFinderContext(lens, specification),
  ).pipe(
    Effect.map((context) =>
      `${context}\n\n${assembleFinderAssignment(lens)}`
    ),
  )
