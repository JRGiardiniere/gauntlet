import * as Array from "effect/Array"
import * as Record from "effect/Record"
import * as Result from "effect/Result"
import { describeFinderFirstRequests } from "../run/finder-cache-health.ts"
import { describeTokens, totalTokens } from "../run/run-accounting.ts"
import type { Comparison } from "../run/run.ts"
import { boundedLine, candidateLocation, reviewNotes, skippedLenses } from "./digest.ts"
import { findingText } from "./dossier-markdown.ts"
import { type DossierEntryView, viewDossier } from "./dossier-view.ts"
import { describeTargetIdentity, describeTargetShort } from "./target-text.ts"

interface ReportedEntry {
  readonly name: string
  readonly entry: DossierEntryView
}

// A line can carry several bugs. Group them for reading, but merge only
// identical summaries with the same priority and disposition.
const digestLocation = (group: Array.NonEmptyArray<ReportedEntry>) => {
  const location = candidateLocation(group[0].entry.candidate)

  const matching = Record.values(Array.groupBy(group, ({ entry }) =>
    `${entry.tag}\0${entry.candidate.summary}`))

  const summaries = Array.map(matching, (reports) => {
    const { candidate, tag } = reports[0].entry
    const names = Array.dedupe(Array.map(reports, ({ name }) => name))

    return `[${tag} · ${Array.join(names, ", ")}] ${boundedLine(candidate.summary)}`
  })

  return summaries.length === 1
    ? [`- ${location} — ${summaries[0]}`]
    : [`- ${location}`, ...Array.map(summaries, (summary) => `  - ${summary}`)]
}

const digestEntries = (entries: ReadonlyArray<ReportedEntry>) => {
  const lines: Array<string> = []

  for (const priority of ["P1", "P2", "P3", undefined] as const) {
    const group = Array.filter(entries, ({ entry }) => entry.reviewPriority === priority)

    if (group.length === 0) continue

    if (priority === "P3" || priority === undefined) {
      lines.push("", `${priority ?? "No priority"} (${group.length})`)
      continue
    }

    const locations = Record.values(Array.groupBy(group, ({ entry: { candidate } }) =>
      `${candidate.file}\0${candidate.line}`))

    lines.push("", priority, ...Array.flatMap(locations, digestLocation))
  }

  return lines.length === 0 ? ["", "No findings reported by completed checks."] : lines
}

const detail = ({ name, entry }: ReportedEntry) =>
  `- **${name}** ${findingText(entry)}`

const locations = (entries: ReadonlyArray<ReportedEntry>, complete: boolean) => {
  const located = Array.filter(entries, ({ entry }) => entry.candidate.line !== undefined)

  const groups = Record.values(Array.groupBy(located, ({ entry: { candidate } }) =>
    `${candidate.file}:${candidate.line}`))

  const shared: Array<string> = []
  const single: Array<string> = []

  for (const group of groups) {
    const names = Array.dedupe(Array.map(group, ({ name }) => name))
    const lines = names.length > 1 ? shared : single
    lines.push("", `### ${candidateLocation(group[0].entry.candidate)}`, "", ...Array.map(group, detail))
  }

  const unlocated = Array.filter(entries, ({ entry }) => entry.candidate.line === undefined)

  return [
    ...(shared.length === 0 ? [] : ["", "## Shared locations", ...shared]),
    ...(single.length === 0 ? [] : ["", complete ? "## Locations reported by one recipe" : "## Other reported locations", ...single]),
    ...(unlocated.length === 0 ? [] : ["", "## Without a line number", "", ...Array.map(unlocated, detail)]),
  ]
}

export const renderComparison = (runs: Comparison) => {
  const rows: Array<string> = []
  const usage: Array<string> = []
  const notes: Array<string> = []
  const entries: Array<ReportedEntry> = []
  const failed: Array<string> = []
  let complete = true
  let first: { readonly root: string; readonly short: string; readonly target: string } | undefined

  for (const { name, plan, paths, result } of runs) {
    if (Result.isFailure(result)) {
      complete = false
      notes.push(`${name} failed — run ${plan.runId}`)
      failed.push(`[${name}] ${result.failure.reason}`)
      continue
    }

    const { dossier, accounting, finderCache } = result.success
    const view = viewDossier(dossier)

    if (first === undefined) {
      first = { root: paths.root, short: describeTargetShort(dossier.target), target: describeTargetIdentity(dossier.target) }
      notes.push(...skippedLenses(plan))

      for (const warning of plan.target.warnings) notes.push(boundedLine(`warning — ${warning}`))
    }

    if (dossier.coverageGaps.length > 0) complete = false

    for (const warning of accounting.installedDependencies.lockfileWarnings) {
      notes.push(boundedLine(`${name} — warning — ${warning}`))
    }

    for (const note of reviewNotes(plan, dossier, accounting)) notes.push(`${name} — ${note}`)

    for (const entry of [...view.findings, ...view.unresolved]) entries.push({ name, entry })

    const confirmed = Array.filter(view.findings, (entry) => entry.tag === "confirmed").length
    const rejected = view.refutedClaims.length + view.droppedObservations.length
    const tokens = describeTokens(totalTokens(accounting.stageTokens))
    const cache = describeFinderFirstRequests(plan, finderCache)

    const seats = Array.dedupe([
      ...Array.map(plan.lenses, (lens) => lens.seat),
      ...Array.flatMap([plan.seats.pool, plan.seats.verification, plan.seats.judgment], (seat) => Array.fromNullishOr(seat)),
    ])

    rows.push(
      `| [${name}](../${plan.runId}/dossier.md) | ${confirmed} | ${view.findings.length - confirmed} | ${view.unresolved.length} | ${rejected} | ${dossier.coverageGaps.length} | ${accounting.wallTimeSeconds}s |`,
    )
    usage.push(
      `- **${name}** — ${Array.join(seats, ", ")}`,
      `  - ${accounting.invocationCount} invocations · ${tokens}`,
      `  - Finder first requests — ${cache}`,
    )
  }

  if (first === undefined) {
    return {
      failed,
      digest: Array.join(["Incomplete comparison — no recipe completed", ...notes], "\n"),
      report: undefined,
    }
  }

  const names = Array.join(Array.map(runs, ({ name }) => name), " + ")
  const status = complete ? "Review complete" : "Incomplete comparison"

  const digest = Array.join([
    `${status} — ${first.short} — ${names}`,
    ...notes,
    ...digestEntries(entries),
  ], "\n")

  const markdown = Array.join([
    "# Gauntlet comparison",
    "",
    `${status} — ${first.target}`,
    "",
    "| Recipe and dossier | Confirmed | Kept | Unresolved | Rejected | Gaps | Time |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
    "",
    ...usage,
    "",
    "Finder reuse excludes the starter in each group. Only the first request of each remaining Finder counts.",
    "",
    ...Array.map(notes, (note) => `- ${note}`),
    ...Array.map(failed, (reason) => `- ${boundedLine(reason)}`),
    "",
    entries.length === 0
      ? "No findings reported by completed checks."
      : "Findings and unresolved entries are grouped by exact file and line. A shared location can contain distinct issues.",
    ...locations(entries, complete),
    "",
  ], "\n")

  return { failed, digest, report: { root: first.root, markdown } }
}
