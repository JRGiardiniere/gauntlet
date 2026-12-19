# Pipeline shape

The frozen two-path review pipeline, as specification. Lenses and finder
prompts live in `content/`, the other Stages' templates with their Stage
modules in `src/stages/`; this file is the ordering, routing, and assembly
policy ported from the old reviewer and restated in GLOSSARY.md terms.

## Stages

```
Finders ──► (BugClaims)   ──► Pool ──► Verification ──┐
                                 │ (clusters)          │
        └─► (Observations) ──────┴──► Judgment ───────┴─► Assembly
```

1. **Finders** — one AgentInvocation per runnable selected lens, fanned out in
   parallel over the same frozen diff. System prompt = finder system prompt +
   shared block + ReviewSpecification (Interpretive Finders only, when the plan
   froze one); user message = lens tail (see the cache invariant below). Specific Finders never
   receive specification material. A plan frozen with `--related-files` also
   appends to every shared block the whole post-change text of each touched
   file and of related unchanged files, read from the Run's snapshot. A file
   is related when either file references the other by a path-shaped
   reference: a quoted `./`/`../` specifier, or a qualified name joined by
   `\`, `/`, `::` or `.` whose trailing segments (at least 2, case- and
   `_`/`-`-insensitive, after dropping up to 2 member segments) match the
   file's extensionless path and name at most 3 files. Referrers are found
   among the files `git grep` says mention the touched file's stem. A file in
   the same directory also counts when it mentions the other's stem as a
   word, for type-like stems (PascalCase or multi-word) only. Related files
   that a touched file references rank above those that reference one and
   siblings; within each tier, more distinct touched files linked ranks
   higher, then the smaller file. They are kept in that order up to 240K
   characters, skipping any file over a quarter of that; the kept set renders
   in path order. Lockfiles (one list of names, such as `bun.lock`) keep
   only their diff headers in the inlined diff and are left out of touched
   and related files; the size cap applies to touched files too. Agents can
   still read them in the snapshot. Each emits Candidates via
   `emit_findings`.
2. **Pool** — receives the BugClaims only. Clusters duplicates. May cluster,
   never delete. Text-only: no file reads, no ReviewSpecification.
3. **Verification** — takes Pool's clusters in verifier bundles of 4, one
   invocation per bundle; adversarial; attaches a Verdict (confirmed /
   refuted / plausible) and one-line evidence to each cluster, plus Review
   Priority to a confirmed or plausible one. Receives the frozen ReviewSpecification, when one
   exists, after the scope block and before the claims.
4. **Judgment** — one invocation, all Observations, decisions by index:
   kept (with Review Priority + reason + finder ratings), dropped (with reason), merged.
   Receives the frozen ReviewSpecification, when one exists, after the scope
   block and before the candidates. Starts once Pool has clustered the
   BugClaims and runs beside Verification: it sees Pool's clusters (never
   Verdicts) and drops an Observation restating one as a BugClaim-path claim.

A run whose plan froze no ReviewSpecification carries no absence text in any
prompt — nothing announces that no specification was supplied. The Caller
Addendum (`--spec <file>`) is the only Specification Source: the caller fetches
any issue text itself and passes it there, and the file is read once and
frozen into the plan.

The selected `spec-conformance` Lens is the one applicability exception: when
the plan froze no ReviewSpecification it creates no AgentInvocation and no
coverage gap. Other selected Finders run normally. The human-readable Dossier
lists only runnable Finders as completed coverage and adds one concise skipped
line for `spec-conformance`; invocation accounting counts only work that ran.

5. **Assembly** — deterministic code, no model. Produces the Dossier.

Every Stage with tools inspects the same snapshot, which links the Caller's
installed `node_modules` at the repository root and beside each `package.json`
the reviewed version has (for a working-tree review, a new uncommitted one too,
and not one it deletes), on demand. Finders and Judgment are read-only (`read`,
`grep`, `glob`). Claude Seats and regular Go DeepSeek V4.1 Flash High and Low
Finders batch these tools via Code Mode `execute`. Other read-only agents call
them directly. The Go Flash Finders receive guidance in their shared prefix
and reminders after 12 and 24 model steps if still inspecting. Reminders
leave the tools, deadline, emit contract and corrective turns unchanged. For a
shipped Lens whose own resolved Seat is one of these, Submission freezes its
wording from `content/prompts/finder-deepseek-lenses/` when that directory has
one. Project Lenses and every other Seat freeze the Lens's own text.
Verification runs Code Mode (`execute`) with
`tools.read`, `tools.grep`, `tools.glob`, and `tools.shell` (running in the
snapshot working directory with Git repository-selection variables scrubbed, not
sandboxed against writes or network). The read/search tools serve any path
inside the snapshot as written, and a path through a link reads its target;
Gauntlet reviews trusted internal repositories and does not defend against a
hostile one. A lockfile (`bun.lock`, `bun.lockb`,
`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`) at such a root that
differs between the reviewed version and the Caller's checkout (or is on one
side only) adds a Dossier warning; a repository with a `package.json` and no
installed `node_modules` gets one run note, and a tool call on a missing
`node_modules` path says why. The finder tool run note names the distinct
paths behind errored or refused calls, at most ten, then "+N more".

## Routing

A Candidate routes by its own type, decided at emit time by the presence of a
`failure_scenario` (ADR 0001, ADR 0004): present → BugClaim → Pool →
Verification; absent → Observation → Judgment. Any lens may emit both kinds.
There is no lens→path mapping anywhere.

## Internal constants (unmeasured folklore, kept as defaults per #7)

- **Pool skip**: with fewer than 3 BugClaims, Pool is skipped and each claim
  becomes its own single-member cluster.
- **Bundle size**: verifier bundles carry 4 clusters each.
- **Corrective turns**: an invocation that ends without calling its emit tool
  gets up to 2 corrective turns on the same session before its Termination is
  recorded as missing-emit.

Per-lens candidate caps live in the ReviewPlan. The cap is stated in the
prompt AND enforced at truncation — one over-emitting lens otherwise floods
every stage downstream. Historical default: 6 per lens, with the `subjective`
lens at 2× (it absorbed two lenses' budgets when the code/design altitudes
merged, 2026-08-04); when a lens's cap differs from the shared cap, the
override is stated in its tail position, never the shared block.

## Candidate line format

Pool, Verification, and Judgment all receive candidates in one format:

```
[i] (lens-name) file:line — summary
    claimed failure: <failure_scenario, when present>
```

`line` may be absent on whole-change findings. Verifier bundles label clusters
`[cN]`, numbered across the whole run, each cluster listing its member
candidates with lens, location, and claimed failure.

## Assembly policy

Each Stage enforces its own accounting and sanitization at its result seam;
Assembly is the deterministic aggregation of those results.

- Every candidate index takes exactly one keep / drop / merge decision
  (Judgment) or appears in exactly one cluster (Pool). The stage output
  decoders are strict — one off-spec field fails the stage result so the
  affected candidates surface as plausible/undecided rather than silently
  relabeled.
- A BugClaim whose verifier never returned a verdict is **plausible** — a
  first-class Verdict rendered in Unresolved with its domain tag.
- An Observation the judge said nothing about is **undecided** — retained in
  Unresolved with its domain tag, never silently dropped.
- Malformed Pool output is repaired (per #7): unclustered indexes become
  single-member clusters; a candidate may never be lost to a clustering error.
- A Pool cluster renders as one finding: its fullest member states it, every
  member's lens is credited, and all members stay in the Dossier.
- Judge merges are sanitized: a merge into a dropped candidate shares its
  drop; a merge into itself, an unknown index, or an undecided candidate
  leaves the merged candidate undecided.
- Review Priority is judged downstream (verifier/judge), never self-reported by
  finders — a finder rates its own work and has seen only its own lens.
- Refuted claims and judge drops are not discarded: they land under the
  Dossier's Rejected hierarchy and render in separate subsections (ADR 0006).

## The cache-prefix invariant (finder fan-out)

Provider prefix caching only engages when the prompt is byte-identical from
the first token to the point of divergence. So: shared block first, lens tail
last, always — nothing lens-specific (no label, no index, no run id, no
timestamp) may appear before the tail, and every finder in a fan-out carries a
byte-identical tool set. The shared block is part of the system prompt, not
the first user message: some providers (OpenAI Codex, measured 2026-09-10)
share a cached prefix across requests only for the system/instructions
portion and reuse a user-message prefix only within one conversation. An Interpretive Finder's ReviewSpecification section
sits between the shared block and the tail: it is identical for every
interpretive lens in the run, so it extends the shared prefix rather than
breaking it (interpretive finders simply share a longer prefix than specific
ones). Fan-out sequencing, cache-key sharing and cache diagnostics are
operational mechanics (ADR 0002), not review semantics.

Every runnable planned Finder is partitioned by the complete resolved Seat and
shared context shape: ordinary context, or ordinary context plus the frozen
ReviewSpecification. A singleton runs directly. A larger partition starts one
ordinary Finder first. Its first streamed token produces the total
`PrefixObserved` scheduling signal. If the invocation settles or fails before
that evidence, finalization produces `PrefixNotObserved` instead, so the
partition cannot deadlock. `PrefixObserved` starts a fixed 1,500 ms best-effort
settle delay; then every remaining ordinary Finder starts while the first
continues concurrently. `PrefixNotObserved` skips only the delay. The
followers wait at most 120 s for either signal; past that they start beside
the first without the delay.

One provider-neutral cache-group identifier names the partition; the Host sends
it as every partition request's OpenAI `prompt_cache_key` and session headers. Every Finder receives a complete prompt whose system
prompt (finder system prompt plus shared block) and tools are byte-identical;
only the user message, the Lens tail, differs.
A missing or failed cache changes cost only: all Finders retain the ordinary
invocation retry, termination, output, and coverage behavior.
If the adapter cannot decode enough evidence to construct an honest typed
outcome, the review fails.
Only after every Finder completes does Gauntlet atomically write the ordered
Finder outcomes to `finder-stage.json`, the run directory's record of the
Finder stage (ADR 0006). Pool, Verification, and Judgment have no
intermediate files.
Dossier accounting covers the Run's own invocations.
