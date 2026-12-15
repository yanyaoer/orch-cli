# orch — daemonless multi-agent orchestrator (CLI)

Dispatches headless AI workers (codex / claude / pi / omp) against a git worktree
and records auditable per-run state under `XDG_STATE`. No daemon.
Repo: `github.com/yanyaoer/orch-cli`. Install:
`curl -fsSL https://raw.githubusercontent.com/yanyaoer/orch-cli/main/install.sh | sh`.

This file only routes intent → command. All mechanics — flags, defaults, role
permissions, model/effort tiers, result schemas — live in the CLI:
`orch --help`, `orch <cmd> --help`, `orch help <task-spec|result|events|concepts|forge>`.

## When to use what
- **Not sure what needs attention?** → bare `orch`: the overview prints every
  pending action as a runnable command line. Clear the backlog with
  `orch decision sweep`. Thread loops: `orch wait --thread <id>` blocks until
  the next run needs attention; `orch verdict --thread <id> --wait` suggests a
  whole-thread outcome.
- **Start a brand-new task from one sentence** → `orch new '<description>'
  [--workspace <id>]`: Fable drafts a validated plan, you confirm/amend it, then
  the resumed controller drives workers; persisted worker decisions determine success.
- **Implement / review / verify / research one task** → `orch run create`
  (agent = codex|claude|pi|omp|agy (agy reviewer/researcher: deny-rule read-only), role = implementer|reviewer|verifier|researcher).
  Follow with `orch status` / `orch result`; record `orch decision`, then
  `orch mirror` it to the PR/MR. Dispatching a rework? `orch run create
  --resume-from <run_id> --task rework.md` keeps the worker's provider session
  instead of re-reading the repo from zero. Wrong direction mid-run?
  `orch run cancel --run <id>` stops it and records a canceled result.
- **Need a plan/architecture decision, not code?** → `--role researcher`:
  read-only, web-research capable, returns a recommendation — or fan it out
  (below) for a second opinion.
- **Fan one task across agents** → `orch cross-review` (claude+omp review one
  diff; `--auto` records the unambiguous decisions and queues ONE merged MR
  comment; re-review rounds add `--rework` to auto-append prior rounds'
  adjudicated findings and the diff range since the last reviewed head),
  `orch investigate` (researcher role, omp+claude),
  `orch fanout --role <r>` (generic).
- **Bounded, testable task on a budget** → `orch prewalk --task <f>
  --executor-model <m>`: a guide model plans a validated TODO and lands the
  first edit, then the cheaper model resumes the SAME provider session to
  finish; the handoff gate is host-verified, an unmet gate keeps the guide
  model. Not for ambiguous or high-risk work — those stay frontier-only.
- **Drive orch by email** → `orch mailctl`: poll ingests an allowlisted,
  authenticated sender's task and spawns a claude controller that fans work out
  and replies in-thread; the controller orchestrates, it never edits code.
  MR progress email is synced by `orch mailctl sync` (or automatically by poll); configure `notify` first.
  Setup + security detail: README.
- **Reply to a mail thread without racing it** → held drafts: every accepted
  inbound message and delivered reply bumps the thread version;
  `orch mailctl delta --thread em-<id> [--since <v>]` shows the current version
  and what happened since. Pass that version as
  `orch mailctl reply … --base-version <v>`; if the thread moved while you
  drafted, the reply is parked (exit 3) with the missed events and you choose
  explicitly: resubmit with the new `--base-version` (revise),
  `orch mailctl draft release --thread … --report-key …` (send as-is; re-holds
  if the thread moved again, `--force` overrides), or
  `orch mailctl draft withdraw` (stay silent). Parked drafts re-trigger a
  controller until resolved (`orch mailctl draft list` to inspect).
- **Watch a live worker** → `orch events tail --run <id> --native -f`
  (provider-independent progress stream). Run-state authority stays with
  `orch status` + plain `orch events tail`.
- **Export a run's full message history** → `orch trajectory --run <id>
  [--jsonl] [--archive]` / `--thread <id>`: the provider's own session file
  normalized to role-based records (user/assistant/tool_calls/tool/reasoning).
  Built-in adapters: claude + codex; resumed chains share one session, so
  records cover the whole chain.
- **Let ChatGPT read this repo live** → `orch chatgpt-bridge` (Cloudflare
  Worker MCP bridge, no tunnel). ⚠️ ChatGPT Pro / heavy-reasoning modes don't
  mount MCP connector tools — pick a non-Pro model, or use handoff-pro.
- **Hand a strong but tool-less model a full snapshot** (e.g. gpt-5.5-pro) →
  `orch handoff-pro` packs the repo into one markdown blob to paste in;
  execute the returned plan via `orch run create`.

## Scratch worktrees (review / verify)
One persistent scratch worktree per repo — never one per MR, never a full
`git clone` under /tmp. First time: `git -C <repo> worktree add --detach
/tmp/<repo>-review`. Each round: `git -C /tmp/<repo>-review checkout --detach
<mr-head> && git clean -fd` (keep ignored build dirs for incremental verify).
Parallel reviewers of the same MR share it read-only. A second concurrent MR
may get one extra worktree, but `git -C <repo> worktree remove --force <path>`
it the moment its round ends — `git worktree list` must stay clean.

**Parallel implementers** each get their own checkout via
`orch worktree clone --source <repo> --branch <name>` (dest defaults to the
sibling `<repo>-<slug>`): a CoW clone — APFS or reflink, probed — in seconds
at near-zero disk that carries untracked build output, so incremental builds
start warm, registered as an isolated git worktree — own index/HEAD, no lock
contention with the source, branch tracking the explicit target, `origin/HEAD`,
or a `main`/`master`/`trunk` fallback. Teardown: `orch worktree remove
--dest <dest>` — loss detection gates it (kept clones exit 1 with the
`--force` command), and the clone's branch is deleted only when merged.
Leftovers accumulate silently (removal is fail-closed): `orch worktree gc`
inventories this repo's clones and trash and `--execute` removes the
proven-safe ones — the bare `orch` overview nudges when clones sit
unremoved for a week.

**Read-only fan-outs**: `cross-review`/`investigate`/`fanout --clone`
dispatch every worker against ONE shared CoW clone under the private sibling
root `<repo-parent>/.orch-worktrees/<repo-name>` instead of the live worktree.
The review target cannot shift while you keep editing, workers never take
index locks in your tree, and Linux does not lose reflink support merely
because `/tmp` is tmpfs. `cross-review --auto` removes the clone once all runs
settle; otherwise the payload's `clone.remove_with` has the teardown. Writable
roles are refused (use per-agent `orch worktree clone`).

## Local VCS: jj first
A worktree with a Jujutsu workspace (`.jj`, colocated included) is driven
through jj: MR inference reads the nearest bookmark, base/dirty/evidence use
the auto-snapshotted working-copy commit (`jj diff --from <base> --git`).
Anything else uses git. Sandboxed workers see `.jj` like `.git` — read-only:
edit files, leave VCS to the host.

## Publication language
Optional `language` in `~/.config/orch/config.json`: `中文` or `english`
(default; any other value falls back to english). Rule: when set to `中文`,
review/wiki/comment content published to GitLab (or GitHub) is written in
Chinese — orch enforces it for mirror/decision/cross-review comments and worker
result prose; agents posting wiki or other content on orch's behalf must follow
the same setting. Code, commands, file paths, and identifiers stay as-is.

## Division of labor
Strong model plans (via handoff-pro); tool-capable workers (codex / pi)
execute; omp (gpt-6-astra at high thinking, quota fallback gemini-3.1-pro)
covers review / research; claude escalates by role (reviewer opus/high, researcher
fable/xhigh). orch orchestrates and keeps all run state auditable under XDG_STATE.
