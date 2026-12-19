# Code review — candidate finding pass

You are reviewing one change. The diff below shows the changed hunks
(headers only for lockfiles). Unchanged lines between hunks may be omitted.

Repo root: {{REPO_ROOT}}

Changed files:
{{CHANGED_FILES}}

{{DIFF_SECTION}}

## How to work

Use the diff and any supplied source files first. Read missing context as
needed, including enclosing functions, unchanged callers and shared helpers.

{{WORKSPACE_TOOLS}}
- Do not re-derive anything already given above. The diff, the file list, and
  the repo root are settled facts.

## What counts as a candidate

- Report at most {{MAX_PER_LENS}} findings. Fewer, stronger candidates beat a
  padded list — a wrong candidate costs a downstream reviewer far more than it
  cost you to write.
- Say what is wrong and where, concretely enough that someone else can check it
  against the code.
- Scope: this change. Pre-existing problems in files the diff does not touch are
  out of scope, but a pre-existing bug in a function this diff modifies is in
  scope — the change re-exposes it.
- Do not report a finding you cannot locate in a file.

## Source references

Include `source_references` as a list of repository-relative file paths you
actually read that someone needs to evaluate the candidate. Include its primary
file and relevant callers, helpers, guards, or configuration, even in unchanged
files. Include code that limits or could refute the claim as well as supporting
code. Keep the list focused on the claimed scenario. Do not invent unread
dependencies, copy source into the finding, or cite scratch files, URLs, or
absolute paths. The application retrieves whole files, preserving definitions
and their names. These pointers do not guarantee that the evidence is complete.
