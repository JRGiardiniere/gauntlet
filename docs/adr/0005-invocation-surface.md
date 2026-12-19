# Invocation surface: three verbs, one syntax for both Hosts, recipes as content

The old reviewer's five-verb grammar (`start|status|wait|execute|deliver`)
existed only because launchd detached execution; #8 gave the Run back to the
CLI, so four verbs lose their reason to exist. Provenance confirmed the real
invocation was always one shape (`start --repo $PWD --preset X --destination Y
--wait`), with `status`/`wait`, `--runs-root`, `--config`, and the seat-override
flags documented-but-unexercised.

**Amended for v2 (#196–#201, ADR-0010).** There is one Host and one way to
start a Run, the CLI, so where this ADR speaks of "both Hosts" or the Mod
(`/gauntlet`, `~/.gauntlet/mod/`, per-Host Recipe Catalogs and Seat schemas),
read the CLI alone. The commands are `review`, `compare`, `deliver`, `config`,
`login` and `upgrade`. There is no `gauntlet mcp` (#202), `page` or `brief`. `--spec`
is the only Specification Source: `--github-spec` and the automatic Linear
and GitHub closing-issue resolution are gone, and the Caller fetches any issue
itself. Related files are off unless `--related-files` is passed. Pi is gone:
`gauntlet upgrade` picks Seat upgrades from the Host's model list, and `+fast`
names OpenAI's `<model>-fast` model rather than setting a service tier.

## Verbs

```
gauntlet review [target] [--working-tree] [--recipe <name>] [--lenses <a,b>] [--spec <file>]
                [--related-files | --no-related-files] [--destination local|pr] [--repo <path>]
  [target] = <number>                 a pull request
           | <base>[..<head>]         a commit range, any committish on either end
           | (omitted)                the uncommitted changes against HEAD
gauntlet compare [target] [--working-tree] [--recipes <a,b,...>] [--lenses <a,b>] [--spec <file>]
                 [--related-files | --no-related-files] [--repo <path>]
gauntlet login [chatgpt|opencode]
gauntlet deliver <run-id>
gauntlet config
gauntlet config init
gauntlet config set <key> <value...>
gauntlet config unset <key>
```

The local `compare` command submits one Run per distinct Recipe on a single
snapshot. It defaults to `high,deepseek-high`. Each Run has its own worktree
and Dossier. The CLI prints one digest after all Runs settle and stores
`comparison.md` with the first successful Run. A failed Run makes the command
exit 1 while preserving the results from completed Runs.

Amended per #159: one syntax for both Hosts. `review` and `deliver` are the
same words in the Mod (`/gauntlet [target] …`, `/gauntlet deliver <run-id>`),
parsed by one grammar into the Run module's typed request; `config`, `login`
and `upgrade` stay the CLI's own. The target became a positional word and
the Recipe a `--recipe` flag, replacing `--pr`, `--commits` and the
positional recipe, so the Mod's shorter syntax and the CLI's are one.

A target of all digits is a pull request; anything else is a commit range as
`--commits` took it: `<base>` reviews merge-base(base, HEAD)..HEAD,
`<base>..<head>` that range, so `abc~1..abc` is one commit. `--working-tree`
with a `<base>` target is the one combined form — a branch's committed work
plus its current uncommitted state; with no target it is redundant and
accepted, and with a pull request or a `<base>..<head>` range it is refused,
because those have their own head. `--spec <file>` supplies a Caller Addendum
per the specification-ingress spec (#70); it is the only Specification
Source (v2). `--repo <path>` reviews another local checkout (absolute, `~/…`,
or from where the command runs). Related files are off unless
`--related-files` is passed.

- `review` runs the pipeline to completion — running *is* waiting; there is no
  `--wait`, `start`, `execute`, `status`, or bare `wait`. The CLI process (or
  the Mod's session) owns the Run from start to finish: no launchd, OS
  supervisor or self-detached child. A caller that wants it in the
  background uses its own shell or harness.
- `deliver` posts an already-completed pull-request run's Dossier to the PR —
  #8's "run directory is the backstop" made actionable, never re-paying a
  review.
- `config set` and `config unset` explicitly manage the standing choices in
  `~/.gauntlet/settings.json`:
  `default-recipe`, `default-lenses`, `favorites`, `runs-root`. Bare `gauntlet
  config` prints settings and the recipe list, favorites first. An unnamed
  review requires a configured Default Recipe and every review requires
  configured Default Lenses; invalid standing selections fail clearly instead
  of silently choosing one.
- `config init` explicitly creates the initial Recipe Catalog and settings. It
  is idempotent when they are already valid, never overwrites or replenishes a
  partial catalog, and ordinary review commands never mutate configuration.

## Targets: no autodetect

Amended per #159: a review may omit its target, and an omitted target is the
working tree. This reverses "explicit aiming, no default" below. That rule
was written for an agent that writes a flag either way; with one syntax for
both Hosts, a person types `/gauntlet` or `gauntlet review` and means the
change in front of them, and the person typing the command is explicit
enough. What stays is the rest of it: no autodetect, no clean-tree fallback,
no guessing between a pull request and a branch. An omitted target never
becomes anything but the uncommitted changes.

The caller aims the tool, and (amended 2026-08-14) aimed it *explicitly*:
every review named its target — `--working-tree` (uncommitted changes vs HEAD — the
mid-flight agent case), `--pr <number>` for that PR's range, `--commits
<base>[..<head>]` for committed work with no PR (#82), or the two together for
a branch's work including its uncommitted edits. There was no default
target and no clean-tree fallback: with three target kinds an implicit default
invites exactly the guessing this ADR bans, an omitted target is a usage error
naming all options instead of a post-invocation `TargetUnresolvable`, and the
primary caller is an agent that writes the flag either way. The explicit-target
requirement is implemented alongside the commit-range ticket so the CLI breaks
once, not twice. Target selection is independent of Specification Source
resolution (which keys on machine-recoverable signals like the current branch
name, not on which target kind was named).

Automatic Specification Source resolution gives a resolved branch-bound Linear
issue precedence. When Linear is absent or unreachable, a PullRequest falls back
to GitHub closing issues; an unreachable Linear diagnostic remains frozen beside
any GitHub material and visible in progress and the report. This deterministic
chain replaces a standing source-preference setting: the common path has no
configuration, and the exceptional GitHub-only choice is explicit on the Run.

The commit range mirrors the PullRequest target's mechanics (settled
2026-08-14, #82): `<head>` defaults to `HEAD`, either end accepts any
committish, the diff base is `merge-base(base, head)`, and both ends resolve
to commit SHAs at submission. The frozen target identity is that SHA pair, so
the Run stays aimed at the same commits when refs move. The reviewed tree is
the head commit's; uncommitted working-tree edits are ignored with one
scope-degradation warning (the mirror of the working tree's untracked-files
warning), never inferred into the review.

`<base> --working-tree` is that range extended to the working tree
as submitted: the review diff supplied to agents runs from the merge-base to
the final checkout, while the run directory's `workspace-overlay.patch` stays
a saved-HEAD-to-working-tree patch, so `/repo` remains a detached worktree at
the saved head commit plus that overlay. Its frozen
identity is therefore the merge-base and the saved head commit.

An unresolvable ref fails before a Run is created; a range whose merge-base
equals its head — and, for the combined form, over a clean working tree — is
"nothing to review", the clean-working-tree treatment.
Commit-range and working-tree runs are local-destination; `pr` still requires
a pull request target.

Destination defaults to `local`, which means the Run lands on disk
and its bounded digest is printed. `pr` keeps those local outputs and also
posts the human-readable Dossier; it requires a pull request target. There is no `both`
destination because local artifacts are always produced. The old repo's ~250-line
autodetect (gh PR discovery plus a degradation-warning ladder) existed only to
guess what the caller already knows; the invoking agent states it in one flag,
and the future PR watcher arrives with the number in hand.
Amended per #159: `pr` is a review followed by a `deliver` of its Run, so
`deliver` is the one way a Dossier gets posted. The Host shows the digest
before the post starts, so a post that hangs or fails never withholds it. On
a failed post the CLI still exits 1, with the retry hint, because the post was
asked for and did not happen.

## Recipes

The Recipe Catalog is user-owned content: one JSON file per Recipe in
`~/.gauntlet/recipes/`, with a portable lowercase-kebab-case filename as its
sole name — the JSON does not repeat it. There is no app/user or built-in/custom
distinction and no second recipe source to merge: writing `high.json` changes
the Recipe named `high`. Even a large catalog remains ordinary inspectable
files; SQLite and a monolithic catalog file add machinery without a present
reader or scale problem.

A Recipe contains a required `default` Seat and optional top-level `finders`,
`interpretive-finders`, `pool`, `verification`, and `judgment` Seat overrides;
no budget or cost fields (amended by ADR 0006: cost is read afterward, never
constrained proactively). A specific Finder resolves through `finders` then
`default`; an interpretive Finder resolves through `interpretive-finders`, then
`finders`, then `default`. All other seated Stages resolve through their named
override then `default`.
Unknown keys are invalid so a misspelled Stage cannot silently inherit the
Default Seat. Trialling a model is writing one file directly — agents do not
need a recipe CRUD command. There are no per-stage override flags or config
overlay file (the old one shipped literally empty).

Amended by #81's 2026-08-18 complexity challenge: Recipes remain Seat policy
only. No installed Recipe or project-local Lens demonstrated a repeated Lens
policy, so `lenses.extend` and `lenses.only` were deferred rather than reserved
in the schema. The configured Default Lenses apply unless the caller supplies
the exact `--lenses` override. Resolved names are validated before a Run is
created. An empty Default Lens selection is valid: the Run has no Finder
invocations and produces the ordinary zero-result Dossier. Gauntlet adds no
special protection for an obviously empty review.

Amended by #121's 2026-09-22 complexity challenge: the Recipe Catalog stays
user-owned, with one exception — `gauntlet upgrade` refreshes Pi's model
catalog and rewrites any Seat whose model has a newer Luna/Sol on the same
provider, preserving its thinking level. Seats keep exact model ids (runs record
only the Seat string, so a fuzzy Seat would lose which model ran). Only the
hardcoded `gpt-<version>-(luna|sol)` pattern matches, versions compare
numerically, and a model launch reaches users as a Gauntlet release whose notice
prompts the upgrade — no background check, separate command, or notified state.

Amended 2026-11-18: Terra joins the pattern, `gpt-<version>-(luna|terra|sol)`,
since the quick Recipe now runs on it. A Pi Seat's effort may end in `+fast`
(`openai/gpt-6.1-terra:high+fast`) for OpenAI's Fast mode: the live adapter
sets `service_tier: "priority"` on each request. It stays in the Seat string
because runs record only that, and an upgrade keeps it with the thinking level.

Amended per #177: each Host has its own Recipe Catalog and settings. The CLI's
stay in `~/.gauntlet/`; the Mod's are in `~/.gauntlet/mod/` (`settings.json`,
`recipes/`), so the CLI and the Mod can each name their own `low`, `medium` and
`high`, and a CLI's Pi Default Recipe never reaches the Mod. A Host's Recipe
schema admits only the Seats it runs (`claude-code/` for the Mod, every other
provider for the CLI), so a foreign Seat makes that Recipe invalid where it is
listed. The Mod writes its initial configuration itself the first time it
loads with none (Sonnet medium, Opus medium, Opus high; Default Recipe
`medium`), exactly as `config init` would, and never heals a partial one.
`/gauntlet config` is the CLI's `config` over the Mod's files. Lenses,
Standards Manifests and the update cache stay shared, and both Hosts' runs land
in `~/.gauntlet/runs` unless that Host's own `runs-root` moves them.

Amended per #197 (v2, embedded OpenCode Host): with the Mod retired, one Recipe
Catalog holds Seats for all providers. A `claude-code/` Seat names a Claude
model alias run through OpenCode's `claude-agent` provider on the installed
`claude` login; `+fast` names OpenAI's `<model>-fast` model. `config init`
seeds `claude-low`, `claude-medium` and `claude-high` (Sonnet medium, Opus
medium, Opus high) beside the OpenAI four. OpenCode Go support adds
`deepseek-high`. On a valid configuration, `config init` adds missing Claude
and DeepSeek recipes and leaves existing files alone. `gauntlet upgrade` picks Seat
upgrades from the Host's model list instead of refreshing Pi's catalog.

Lens selections express membership, not priority or execution order. Planning
produces a deterministic invocation array and the ReviewPlan records that
resolved array because downstream candidate indexes consume it. The array's
operational order stays stable within the Run, but callers are
not promised that configuration order controls scheduling, output, or cache
behavior. The ReviewPlan does not retain the Default Lenses or source-catalog
provenance after resolution.

One invalid Recipe never disables the catalog: bare `config` marks its file
invalid with the Schema error, selecting it fails before a Run is created, and
unrelated Recipes remain usable. Documentation gives one positive JSON example
and the admitted fields; agents can inspect or copy nearby Recipes rather than
learning a mutation DSL.

Favorites are ordered settings metadata, not recipe anatomy: bare `config`
lists existing Favorites in configured order and all remaining Recipes
alphabetically. It prints the settings and Recipe Catalog paths, annotates the
Default Recipe wherever it appears, and summarizes each Recipe's Default Seat
and overrides. Missing Favorite names produce one warning rather than hiding
the rest of the catalog. No separate machine-output mode exists without a real
consumer.

Bare `config` is also the Lens discovery surface: it lists the effective Lens
Catalog and identifies the Default Lenses. It decodes the complete catalog and
fails with the first invalid file's path and reason rather than maintaining a
second error-tolerant Lens-entry model. Help text explains selection semantics;
it does not embed a mutable catalog listing.

Selection precedence is exactly: a Recipe named with `--recipe`, otherwise
the configured Default Recipe. If neither resolves, review fails and lists the
available Recipes. Environment variables, other flags, and a hidden
built-in fallback do not select a Recipe. The ReviewPlan freezes the resolved seats at
submission (#6), so editing a Recipe never changes an in-flight run.

`config set default-recipe` accepts only an available valid Recipe and
`config unset default-recipe` is rejected. `config set default-lenses` replaces
the standing selection and `config unset default-lenses` is likewise rejected.
Unsetting `favorites` restores an empty list; unsetting `runs-root` restores
`~/.gauntlet/runs`. Direct edits may still create dangling or malformed
settings, so bare `config` explains the inconsistency and `review` refuses to
guess.

Settings are strict JSON: required `default-recipe`, required `default-lenses`,
required ordered `favorites` (possibly empty), and optional `runs-root`.
An invocation that explicitly names both its Recipe and exact `--lenses` may
run without settings because it needs neither standing selection; omitting
either selection requires the corresponding configured default.
`config set favorites` replaces the whole list, requires distinct available
valid Recipe names, and `config unset favorites` clears it. Settings writes use
the existing atomic sibling-temp-and-rename mechanism; the personal-tool use
case does not justify locking or conflict machinery.

On a genuinely fresh configuration, `config init` creates ordinary `quick`,
`low`, `medium`, and `high` Recipe files, makes all four Favorites, and selects
`medium` as the Default Recipe. It also writes the initial Default Lenses as an
explicit user-owned setting rather than inferring them from every available
Lens. The Recipe files and Default Lenses are immediately user-owned; after
creation Gauntlet retains no special behavior for them. A valid second
invocation changes nothing. A partial configuration gets a precise repair error
rather than an automatic overwrite. Exact initial Seats and Default Lenses are
selected at implementation time, not frozen in this ADR.

The initial selection preserves the shipped review shape finalized for that
release. Later Lens files become available without silently joining an existing
user's Default Lenses. Gauntlet is presently a personal tool with one known
configuration, so adding this required setting does not justify general schema
migration machinery or an old-settings compatibility contract; the known
configuration may be updated explicitly during rollout.

## Output contract

Shell tools truncate output (~30k chars), and truncated JSON is garbage — so
stdout never carries the review, it lands it:

- **stdout**: a bounded markdown digest — one tally line (confirmed / kept /
  plausible / undecided counts, recipe, target), one line per Findings and
  Unresolved entry in their Dossier order, an optional single bounded
  cache-health line, then paths to `dossier.md` and `dossier.json`. Refuted,
  dropped, and evidence live only in the run dir.
  Amended per #137: an optional single bounded coverage-gap line follows the
  tally whenever the Dossier has coverage gaps. Agents relay the digest
  verbatim, so with gaps left to `dossier.md` a run whose every Finder failed
  read as a clean `0 confirmed` exit 0 and the person never heard. The exit
  code is unchanged: a review with gaps is still a review produced.
  Amended per #138: the cache-health line leaves the digest for `dossier.md`'s
  Run notes; relayed verbatim, it was called out as if it were a finding.
  Amended per #200: after the tally and its gap, tool-health and "Not run"
  lines, Findings and Unresolved entries are grouped by Review Priority. P1
  and P2 entries keep one line each; P3 entries and those with no priority
  collapse to one count line each, their detail left to `dossier.md`. Then
  one token line per seated Stage plus the total (tokens and cache hit rate,
  never dollars), and the path to `dossier.md` alone: `dossier.json` sits
  beside it.
- **stderr**: progress narration only. Amended per #138: its lines carry no
  cache share; `run.log` keeps it.
- **exit code**: 0 = review produced (even with zero findings), 1 = could not
  review or delivery failed. Findings never affect the exit code.

Amended per #159: this contract is the CLI's rendering of the Run module's
answer, not the Run's own output. Reviewing a request and delivering a Run
answer data — the run id, the Dossier paths, the digest, coverage gaps, the
delivery receipt, or a refusal with its reason — and each Host words it: the
CLI as above, including its retry hint `gauntlet deliver <id>`; the Mod in
its own words (`/gauntlet deliver <id>`), with no reading of stderr.

Agents triage from the digest — small enough to relay verbatim — and read
`dossier.md` only for what they act on.

Delivery posts `dossier.md`, never raw `dossier.json`. Re-delivering a Run with
a posted receipt is an idempotent no-op that returns the existing comment URL;
a not-posted attempt may be retried. Oversize handling stays deliberately
simple: truncate the posted rendering, preserve identity, and point to the full
Dossier in the Run directory.

## Skill

One universal markdown skill, copyable across agent hosts: run `gauntlet
review` through the host's managed long-running command facility, keep the
command itself in the foreground, and use short host-specific launch notes.
Aim it at what the caller means (a pull request number, a commit range, no
target for the working tree, or the combined form), choose the destination (#8's judgment text), relay the digest.

## Consequences

- Jettisoned: `start`/`execute`/`status`/`wait` verbs, target autodetect,
  the config overlay file, seat-override flags, `--runs-root` and
  `$CODE_REVIEW_DIR`, the speed axis, and a two-tier preset/recipe split.
- "Preset" leaves the vocabulary; **Recipe** enters GLOSSARY.md.
- Paths: the Recipe Catalog and settings in `~/.gauntlet/`; runs under
  `~/.gauntlet/runs/` unless `runs-root` says otherwise; project-local lenses
  in `.gauntlet/lenses/` (#9's loader). `runs-root` accepts an absolute path or
  a `~/` path and is persisted as a normalized absolute path; other relative
  paths are rejected so invocation directory never changes its meaning.
- Machine consumers parse `dossier.json` from disk, never stdout.
