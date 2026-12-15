

# orch-cli

Daemonless multi-agent orchestration for coding work.

`orch` runs headless coding agents as supervised local jobs, keeps the state outside any one chat session, and lets a controller decide from normalized artifacts instead of provider-native text streams. It is built for workflows where one agent implements, another reviews, a verifier runs checks, and the final decision can be mirrored back to a GitHub PR or GitLab MR.

中文：`orch` 是一个无常驻 daemon 的多 Agent 编排 CLI。它把 Codex/Claude 这类 headless worker 进程化运行，把状态落到本地目录，并用统一的 `result.json` 给主控或人类做裁决。

Latest release: `v0.0.17` ([CHANGELOG.md](CHANGELOG.md)).

## Documentation map

This README is the reference and is written by hand in English. Everything under `docs/` is rendered as-is into the GitHub Pages site by `bun run docs:build` (`docs:check` link-checks it; `.github/workflows/pages.yml` deploys `dist/docs-site`). Nothing is copied between the two: the site links here for detail, this file links there for the walkthroughs.

| Where | What | Language |
|---|---|---|
| `README.md` | Reference: install, quickstart, config, mail bus, `mailctl`, how it works, safety model, result contract, commands. | English |
| `docs/index.html` | Landing page of the site: why, roles matrix, observability, quickstart, boundaries. Hand-written; shares its header/footer markup and stylesheet with the generated pages (a docs test enforces the header/footer). | EN / 中文 toggle |
| `docs/getting-started.md` + `.zh.md` | First run, `defaults.agents` / `models` / `fanout`, custom providers per CLI, the author's daily loops, sharp edges. A `<page>.md` + `<page>.zh.md` pair renders into one page with the same toggle. | EN + 中文 |
| `docs/orch.md` | Agent-facing quick reference (intent → command). `~/.agents/orch.md` is a symlink to it. | English |
| `docs/sandbox-design.md` | Seatbelt sandbox design (`seatbelt-v1`). | 中文 |
| `docs/adr/`, `docs/specs/` | Durable architecture decisions; task and feature specs. Kept in the repo, not published on the site until there is content worth binding a run to. When those constraints shape an `orch --task` file, inline the binding excerpts so the run stays replayable from `spec.json`. | English |
| `docs/reviews/` | Review rounds and byte-exact evidence (`.json`, `.txt`). | mixed |
| `docs/orch-mvp-spec.md`, `docs/multi-agent.md` | Design history: the v2 MVP spec this repository implements, and the earlier tmux + MR design it replaced. | 中文 |
| `CHANGELOG.md` | Every user-facing change, newest first. | English |

## Current scope

Shipped on `main` (v0.0.8, see [CHANGELOG.md](CHANGELOG.md)):

- `orch run create` starts one supervised headless worker run. `--mr` is optional: it resolves from an `MR: <id-or-url>` line in the task's leading header block, a merge-request/pull URL in the task text, or the current branch name (`mr_source` reports which).
- Bare `orch` prints the overview: active runs plus every pending action (undecided terminal runs, stale runs, pending outbox) expressed as a runnable orch command line — the same contract humans copy and agents execute from `--json`. `--all` scans every repo under the state root. The overview is a notification center, not a debt ledger: items idle beyond `--attention-days` (default 14, `0` disables) age out, and mrs matching a local branch already merged into HEAD are archived wholesale. `orch decision close` acks a run without queueing a comment; `orch decision sweep --execute` batch-acks the whole backlog by the overview's own rubric (failed, contradictory, or unbound reviewer/verifier runs are listed under `manual`, never auto-decided).
- `orch verdict --thread <id>` aggregates a fan-out thread's verdicts into one suggestion (accept / rework / inspect / pending / reap); `--wait` blocks until the thread settles. Only runs in force count: a run superseded by a done replacement (`run create --supersedes`, same-role `--resume-from`, `--retry`) is history; decisions never change the aggregate (`close` stays a pure ack and does not clear a blocker), and one reviewer's later approve never clears another reviewer's blocker. Reviewer/verifier approvals are evidence only for the start/end snapshot the supervisor captured; they count when it equals the candidate (current `--worktree` HEAD + content, or `--head <rev>` clean). `--head` is local: it never reads the forge, so re-read the MR/PR source SHA yourself before pinning and before accepting. Failed, timed-out, missing, or contradictory results fail closed (inspect). `decision accept`, `decision sweep`, the overview, and `cross-review --auto` use the same rubric.
- `orch wait --thread <id>` is the wait-any primitive. Without `--cursor` a recorded decision acts as the ack. With `--cursor start|now|<cursor>` notification is decoupled from adjudication: every terminal/stale run is returned exactly once per cursor lineage, decided or not, and each event carries the next cursor. For one run use `orch result --run <id> --wait`. Both poll local state every 2s; there is no daemon or webhook — discovering new forge issues/tasks is a separate entry point, not `orch wait`.
- `orch run list`, `orch status`, `orch events tail`, and `orch result` read local run state; omitting `--mr` aggregates across all MRs in the repo. `orch result --wait` blocks until the run reaches a terminal state; reviewer results render findings, verifier results render commands and acceptance.
- `orch events tail --native` renders the provider-native stream (`native.jsonl`) as normalized progress events — `session`, `assistant`, `tool_use`, `tool_result`, `usage`, `final`, `raw` — so a controller can see what a worker is doing without parsing per-provider formats. The same normalizer (`src/native-events.ts`) backs result extraction and resume-id detection. `-f/--follow` streams appended lines live: with `--run` it exits once the run is terminal (or stale) and drained; without `--run` it multiplexes every active run in the repo (`--all`: every repo) with tail-style `==> mr/run <==` headers, picks up runs created while following, and announces its scope on stderr up front.
- `orch search` regex-scans the current repo's local run files (`result.json`, `events.jsonl`, `native.jsonl`, `artifacts/*.{txt,log,patch}`) plus mail `mail-events.jsonl` diagnostics; `orch usage run|thread|daily --json` adds normalized token counts, explicit coverage and observed phases while retaining legacy raw token maps. See [result delivery and usage evidence](docs/result-delivery-and-usage.md) for cache, resumed sessions and unknown waits.
- Non-terminal runs whose supervisor pid is gone show as `stale?`; `orch run reap` persists them as `stale`. A provider that exits 0 without any output fails its run instead of quietly reporting done. `orch run cancel --run <id> [--reason <text>]` stops a running worker mid-flight: it signals the driver's process group and the live supervisor finalizes the run with a `canceled: <reason>` result.
- `orch decision` records `accept` or `rework` locally and queues a mirror comment.
- `orch mail` provides the local message bus: signed mail events, Maildir delivery, router dispatch, atomic task claim, and result-driven review/verify follow-ups.
- `orch cross-review`, `orch fanout`, and `orch investigate` fan one task across several agents in a single command. They route through the mail layer, so a `--thread <id>` supplies the mr and workspace context (no `--mr` needed). With `--clone`, all read-only workers share one CoW snapshot of the worktree under the private sibling root `<repo-parent>/.orch-worktrees/<repo-name>` — the review target can't shift mid-run and there is no `index.lock` contention with your own git. Re-review rounds add `cross-review --rework`: it auto-appends prior rounds' verdicts, decisions, and adjudicated findings (re-raise only with new evidence) plus the `git diff` range since the last reviewed head, and warns from round 4 on so review loops converge.
- `orch worktree clone` CoW-clones a worktree (APFS `clonefile(2)` — a whole directory tree per kernel call, 3.9 GB / 13k files in 0.2 s — or Linux reflink) into an isolated per-agent checkout at near-zero disk cost, untracked build output included, so the clone's incremental builds start warm: a cloned Rust `target/`, Gradle `build/`, or `node_modules` stays valid at the new path (cargo reports every crate `Fresh`). Claude Code's own nested checkouts under `.claude/worktrees` are skipped like VCS metadata. Two modes (`snapshot` carries dirty/untracked/ignored state; `warm-head` is a clean HEAD plus configured ignored caches), an external-symlink policy (`preserve|warn|reject`; links resolving into the source are retargeted into the clone so writes can't leak back), and versioned provenance that gates removal: a clone is auto-removed only when loss detection proves nothing unrecorded would be lost. `orch worktree remove --dest <path>` tears one clone down behind that gate (`--force` discards deliberately but still refuses a directory that is not a registered worktree; the branch the clone was created with is deleted only when git considers it merged) and is shaped to be the body of a Claude Code `WorktreeRemove` hook. `orch worktree gc` inventories this repo's clones and trash and removes the proven-safe ones with `--execute`; the bare `orch` overview nudges when clones sit unremoved for a week. Disk sharing after clones rebuild independently is a build-cache concern, not a clone concern: for Rust repos a one-time global `kache init` ([Kache](https://github.com/kunobi-ninja/kache), content-addressed, reflink-restored) keeps identical artifacts shared across every clone.
- The `researcher` role (architect / deep research) is read-only and web-research capable: it delivers a plan, not code, and takes no worktree lock. claude runs `fable` at `high` effort (`--effort xhigh` per run for the hardest tasks) under a `dontAsk` whitelist (`jina`/`tvly` CLIs + WebSearch/WebFetch + read-only repo tools, no Edit/Write); codex defaults to `gpt-6-astra` at `high` reasoning with native `web_search` inside the read-only sandbox; omp rides its gemini quota-fallback chain read-only and pi runs its `--model` (default `gpt-6-astra`) at `high` thinking with read-only tools — both repo-internal research with no web path, so outside material must ride the task text.
- `orch new '<task description>'` — one-sentence task intake: a read-only Fable/high researcher drafts a mechanically validated Destination / Out of scope / Tasks / Later plan. Enter or `--yes` resolves safe recommended defaults into one self-contained final plan; questions without a safe default block execution. The same Fable session resumes at controller/medium effort to dispatch workers, while final success is derived from persisted worker status/result/decision files rather than the controller's claim alone.
- `--task -` on `orch run create` and the fanout commands reads the task text from stdin.
- The `challenger`, `rework`, and `debugger` roles are removed: `implementer` is the only write role; rework/debug follow-ups are implementer runs dispatched via `--resume-from`.
- `orch mailctl` drives orch by real email over IMAP/SMTP: an allowlisted, authenticated sender emails a task, `orch mailctl poll` ingests it, auto-spawns a claude **controller** run that decomposes/dispatches the work and replies progress in the same thread. Daemonless (`poll` is the cron/launchd contract; `watch` is a foreground IMAP-IDLE convenience), zero npm deps, any IMAP/SMTP provider (Gmail via app password). Inbound email is treated as an authentication boundary (allowlist + trusted-authserv-id Authentication-Results, fail-closed; text/plain-only task body). The controller result schema is `orch.result/controller/v1`. Replies are version-guarded (**held drafts**): every accepted inbound message and delivered reply bumps a per-thread version, and a reply submitted with a stale `--base-version` is parked with the events it missed until explicitly revised, released, or withdrawn — no silent stale sends, no double-answers between concurrent agents.
- `orch mirror` and `orch mirror sync` dry-run by default, then use `gh` or `glab` only with `--execute`.
- Drivers exist for `codex`, `claude`, `pi`, and `omp`.
- Permissions match the role: the read-only `reviewer` role launches each provider without write access (claude plan mode, codex `--sandbox read-only`, pi and omp read-only tools). `verifier` and write roles keep write-capable access — claude runs `--permission-mode dontAsk` under a broad write whitelist (edits and shell auto-run headless with claude's own guardrails on, rather than `bypassPermissions` which disables them), and codex keeps its `--sandbox workspace-write` jail.
- claude model/effort match the role too: `reviewer` runs `--model opus --effort high`; `implementer` stays on the default model at `--effort medium`; `verifier` stays on the default model at `--effort medium`.
- `orch run create --model <ref>` records a provider model override in `spec.json` and passes it through to model-aware drivers such as pi, omp, codex, and claude. Without the flag the model comes from `defaults.agents.<role>.model` (only when the run's agent is that entry's agent — a model ref is written in one CLI's format and never follows a `--agent` override to another CLI), then `defaults.models.<agent>`, then the driver's built-in default.
- Recommended default profile (`~/.config/orch/config.json`): set `defaults.agents.implementer` to `pi`, so `orch run create --role implementer` works without `--agent` and the mail roster auto-invites `pi-implementer`. In a same-model harness pilot (SWE-bench Verified subset, gpt-5.6-sol frozen across codex/omp/pi), resolve rates were indistinguishable while pi used ~45% of omp's and ~56% of codex's cache-read traffic — the cheapest implementer at equal quality:

```json
{
  "version": 1,
  "workspaces": {},
  "defaults": {
    "agents": {
      "implementer": "pi",
      "reviewer": "claude",
      "verifier": "pi",
      "controller": "claude",
      "researcher": "codex"
    }
  }
}
```

Each role value is either a bare agent name or an object carrying default args, e.g. `{"agent": "omp", "model": "openai-codex/gpt-5.6", "timeout_sec": 1800}` — explicit `orch run create` flags always win. Leave `model` unset unless you mean to override the driver's role tier (a configured model becomes `spec.model`, which for claude also replaces the reviewer/researcher model escalation).

`orch run create --dry-run` reports the effort in the planned provider command, including the minimum of `high` for Pi DeepSeek models. An external launcher such as `lx agent-effort` can still replace that value at execution time. For those runs, check the launcher's record for the final level.

An object entry may also set the role's reasoning effort: `effort` for the role, and `effort_by_model` keyed by model ref for a model-specific level, e.g. `"verifier": {"effort": "medium", "effort_by_model": {"fable": "high"}}`. A key matches the run's model (`--model`, the configured model, or the built-in tier such as researcher → `fable`) exactly, else the longest key contained in it, case-insensitively. Unlike `model`, effort applies whichever agent runs the role, since claude/agy (`--effort`) and pi (`--thinking`) share the levels `low|medium|high|xhigh|max`; codex and omp ignore it. Precedence: `orch run create --effort` > `effort_by_model` > `effort` > the built-in role table. The resolved value is snapshotted into `spec.json` `effort` and shown in `--dry-run` (`effort`, `effort_source`).

Two sibling sections cover what per-role entries cannot express. `defaults.models.<agent>` is a default model per agent in that CLI's own ref format (pi/omp `<provider>/<model>`, codex bare name, claude alias or full id); it fills in whenever neither `--model` nor a matching role default names one, which is what makes a custom provider work for every role and for fan-out runs of that agent. `defaults.fanout` replaces the built-in agent pairs of `cross-review` (`claude-reviewer` + `omp-reviewer`) and `investigate` (`omp-researcher` + `claude-researcher`) with mail-agent ids of your own (`orch mail agent bind`); a configured id missing from the roster fails the command instead of being dropped:

```json
{
  "defaults": {
    "agents": { "implementer": "pi", "reviewer": "claude" },
    "models": { "pi": "myprov/coder-large", "claude": "claude-opus-5" },
    "fanout": { "cross-review": ["claude-reviewer", "pi-reviewer"] }
  }
}
```

`config.json` is shape-checked on every read: an unknown key (`default.agents`, `sandbox_wirte_dirs`), an unknown role or agent name used as a key, or an unrecognized `language`/`sandbox` value prints one `[orch] config.json: …` warning per process on stderr because the field is ignored; a known key holding the wrong type (a non-string model, a negative `timeout_sec`, an unknown agent name as a value) fails the command.

An optional top-level `"language": "中文"` switches everything orch publishes to the MR/PR (mirror/decision/cross-review comments and worker result prose) to Chinese; code, commands, paths, and identifiers stay as-is. Missing or any other value (including `"english"`) keeps the current English output.

An optional top-level `"sandbox": true` (macOS only) adds one OS-enforced filesystem write jail on top of the per-role permissions above — engine `seatbelt-v1`, design in [docs/sandbox-design.md](docs/sandbox-design.md). All four providers (`claude`, `codex`, `pi`, `omp`) run under the same orch-generated macOS Seatbelt (`sandbox-exec`) profile; provider-native OS sandboxes are switched to their official external-sandbox modes (codex `--dangerously-bypass-approvals-and-sandbox`, claude `--settings '{"sandbox":{"enabled":false}}'`) because macOS cannot nest `sandbox_apply` — those argv are generated atomically with the outer wrapper and never without it, while role tool permissions (plan mode, allowedTools whitelists) stay on as the intent layer. Writes are confined to: the worktree for `implementer`/`verifier` (read-only roles get no worktree writes; `.git` and `.jj` stay read-only — agents deliver uncommitted diffs, the supervisor collects them), the selected provider's own auth/session state (`~/.pi`, `~/.omp`, `~/.codex`, `~/.claude` + `~/.claude.json*` — host OAuth logins are reused, no API keys), a per-run `scratch/` that temp/caches are redirected into, `/private/tmp`, and for `controller` only its own `dispatch/pending/<run-id>` request directory. Every writable path derived from provider/controller state is realpath'd and re-validated; top-level provider-state symlinks are rejected even when their target looks narrow, and Claude's root state files must keep their exact HOME filename and not be symlinked or hardlinked. The host `$TMPDIR` exception is honored only when it is the real Darwin per-user temp owned by the current user. Reads, process exec, and network stay open. The engine is snapshotted into `spec.json` (`sandbox_engine`), joins the default idempotency fingerprint (sandboxed and unsandboxed runs never reuse each other's results), and is audited in `status.json` and `--dry-run` (`sandbox_engine`, `sandbox_posture`, `sandbox_profile_sha256`, `provider_native_sandbox`). Fail-closed, never a silent downgrade: off darwin, missing `sandbox-exec`, uninitialized provider state, a hardlink-containing worktree (a path-based policy cannot stop writes through shared inodes), or a profile-apply failure all refuse to start the provider. This is accidental-write blast-radius control, not a hostile-code boundary: it does not stop an agent from reading secrets or exfiltrating over the network — that needs a VM/container.

Because a sandboxed `controller` cannot spawn a working worker (any process it spawns inherits its read-only Seatbelt, and macOS cannot nest `sandbox_apply`), a small mutation set is proxied through a **host-side dispatch queue**: `run create/cancel`, `fanout`, `cross-review`, `investigate`, `decision accept/rework`, and `mailctl reply/ack` (the last two only for a host-created mail controller). The controller can write only `pending/<controller-run-id>`; host-only `claims/` and `done/` hold execution ownership and results. All three endpoints must resolve to their exact canonical host-owned slots before and after creation; aliases are rejected before any Seatbelt grant. Requests are written under a non-`.json` temporary name and atomically linked into the visible queue only after serialization completes; the reconciler defers the brief two-link publication window, then retains its post-claim hardlink check. The reconciler does not trust request `cwd`, ids, or raw flags: it rebinds every request to the live controller's host-owned `spec.json`/`status.json`, exact canonical worktree and thread, rejects unknown/path-selecting operations, then reconstructs the allowed argv. The host orch executable/source entrypoint must itself resolve outside the controller worktree, so an agent editing orch's source cannot turn a later dispatch into unsandboxed code execution; self-hosted source checkouts must use an installed copy outside the checkout. A dead reconciler never blindly replays a claimed operation; it emits an explicit `outcome_unknown` result, while an already persisted valid result is preserved and a partial one is atomically replaced. `orch new` runs this reconciler in-process for its controller automatically; `orch mailctl poll` drains the queue on each cron tick and fails visibly on reconciler infrastructure errors, while `orch dispatch reconcile --watch` is the low-latency companion. Read-only `orch` commands (`wait`, `result`, `status`) still run in-sandbox.

- `omp` (oh-my-pi) defaults to `openai-codex/gpt-6-astra` at `--thinking=high` and falls back to `google-antigravity/gemini-3.1-pro` when the active model's quota/rate limit is exhausted; an explicit `--model <ref>` from that chain becomes the primary and the rest stays as fallbacks, while a `--model` outside the chain gets no orch overlay at all — omp's own `retry.fallbackChains` in its `config.yml` governs, so a custom provider never falls back to providers you do not have.
- `orch chatgpt-bridge` deploys a Cloudflare Worker (no tunnel) and connects ChatGPT (Developer Mode, e.g. `gpt-5.5-pro`) to a read-only view of the worktree.
- Role result schemas exist for `implementer`, `reviewer`, `verifier`, `researcher` (read-only plan-not-code research, `orch.result/researcher/v1`), and `controller` (the `orch mailctl` mail controller; claude-only, orchestrate-not-edit).
- Provider session/model controls are explicit: defaults avoid latest-session resume, exact resume requires `--session-mode resume_exact --session-id <id>`, `--model <ref>` selects a provider model when supported, and idempotency keys include session/model settings.

Deprecated (still working, slated for removal; see CHANGELOG "Deprecated"): `orch new`, `prewalk`, `fanout`, `investigate`, `mail`, `mailctl`, `dispatch`, `workspace`, `chatgpt-bridge`, `handoff-pro`, and config `sandbox: true`. Invoking one prints one stderr notice.

Not shipped yet:

- No long-running daemon.
- No multi-machine state database; the shipped bus is local mail/Maildir state.
- No interactive attach/debug shell command in the current CLI.
- [docs/multi-agent.md](docs/multi-agent.md) is historical context for the older tmux/MR-centered design, not the current quickstart path.

## Install

One line (downloads the latest release binary for your platform into `~/.local/bin`):

```sh
$ curl -fsSL https://raw.githubusercontent.com/yanyaoer/orch-cli/main/install.sh | sh
```

Override the target with `ORCH_INSTALL_DIR=/somewhere` or pin a tag with `ORCH_VERSION=v0.0.8`. Upgrade later with:

```sh
$ orch update          # self-replace with the latest release (--check to only compare)
```

Prerequisites:

- Bun and Git for source builds (the release binary needs neither)
- `codex`, `claude`, `pi`, and/or `omp` authenticated locally if you want real worker runs
- Optional: `gh` for GitHub mirroring or `glab` for GitLab mirroring
- Optional: `wrangler` and a Cloudflare account for `orch chatgpt-bridge`

Development setup:

```sh
$ bun install
$ bun test
$ bun run build
$ bun run orch --help
```

Run directly from source:

```sh
$ bun run orch --help
```

Build a single local binary:

```sh
$ bun run install:local
$ orch --help
```

`dist/` is intentionally ignored by Git. Treat the compiled binary as a local or release artifact.

Release binaries are published from GitHub Actions when a `v*` tag is pushed; `install.sh` and `orch update` consume them. Manual download:

```sh
$ curl -L https://github.com/yanyaoer/orch-cli/releases/latest/download/orch-darwin-arm64 -o ~/.local/bin/orch
$ chmod +x ~/.local/bin/orch
$ orch --help
```

Other assets use the same naming pattern, for example `orch-linux-x64` and `orch-linux-arm64`.

Sandboxed runners:

`orch` writes to `${XDG_STATE_HOME:-$HOME/.local/state}/orch` by default. In restricted agent sandboxes, that directory may not be writable unless it is explicitly granted by the runner. Use a writable state home when needed:

```sh
$ XDG_STATE_HOME=/tmp/orch-state orch run create --mr demo --role reviewer --agent codex --tag review-a --worktree . --task task.md
```

This is a sandbox policy issue, not a binary install issue. The installed `~/.local/bin/orch` works normally in your shell; inside a restricted sandbox it still follows the sandbox's writable roots.

## Quickstart

New here, or bringing your own provider? [docs/getting-started.md](docs/getting-started.md) (中文: [docs/getting-started.zh.md](docs/getting-started.zh.md)) walks a first run, the per-role `defaults.agents` config, custom providers per CLI, and the sharp edges.

Create a worker task (the optional `MR:` header pins the state namespace; a merge-request/pull URL in the text works too):

```md
Role: reviewer
MR: https://gitlab.example.com/group/repo/-/merge_requests/123
Goal: Review the implementation and report blocking issues.
Acceptance: Return orch.result/reviewer/v1 JSON with concrete findings.
```

Start a run — `--mr` resolves from the task header, a forge URL in the task text, or the current branch:

```sh
$ orch run create --role reviewer --agent codex --worktree . --task task.md
```

Block until it finishes and read the findings:

```sh
$ orch result --run review-a-20260619T120000-abc123 --wait
```

Preview a pi run with a non-default registered model:

```sh
$ orch run create --mr demo --role reviewer --agent pi --tag pi-fable \
  --worktree . --task task.md \
  --model myprov/coder-large \
  --dry-run
```

Observe it (omit `--mr` to aggregate every MR in the repo; dead-pid runs show as `stale?`):

```sh
$ orch run list --worktree .
$ orch status --json --worktree .
$ orch events tail --run review-a-20260619T120000-abc123 -n 20
$ orch events tail --run review-a-20260619T120000-abc123 --native -n 20
                           # provider progress: session/assistant/tool_use/tool_result/usage/final/raw
$ orch events tail --run review-a-20260619T120000-abc123 --native -f
                           # follow live; exits once the run is terminal (or stale) and drained
$ orch events tail -f --all --native
                           # no --run: multiplex every active run (tail-style ==> mr/run <== headers),
                           # pick up runs created while following, until Ctrl-C; --all spans every repo
$ orch run reap            # persist stale for runs whose supervisor died
$ orch run gc              # retention plan; --execute deletes merged/closed MR dirs past 30 days
```

Record a controller decision (the run id locates its MR):

```sh
$ orch decision accept \
  --run review-a-20260619T120000-abc123 \
  --reason "reviewed"
```

Preview or send mirror comments:

```sh
$ orch mirror sync --mr 123
$ orch mirror sync --mr 123 --execute
```

Mirror commands are dry-run by default. Without `--execute`, `orch` prints the planned `gh` or `glab` argv and does not touch the network.

## Mail Bus Dispatch

`orch mail` is the local message bus for multi-agent dispatch. It writes signed `orch.mail/event/v1` messages as `.eml` files, imports verified events into `mail-events.jsonl`, and keeps a Maildir view for NeoMutt or other mail tools.

```sh
$ orch mail agent defaults
$ orch workspace add --id orch-cli --path .
$ orch mail submit --thread th_123 --mr 123 --workspace orch-cli --task task.md
$ RAW=$(orch mail deliver-local --thread th_123 | bun -e 'const p=JSON.parse(await Bun.stdin.text()); console.log(p.delivered[0]?.to ?? "")')
$ orch mail import --thread th_123 --file "$RAW"
$ orch mail route --thread th_123
$ orch mail claim --thread th_123 --agent codex-implementer
```

Routing is result-driven:

1. `submit` queues a router task for `orch-router@local.orch`.
2. `route` turns the imported router task into one implementer task, usually `codex-implementer`.
3. `claim` atomically leases the task and starts `orch run create`.
4. `reply result` publishes the implementer's `result.json` as `result.submitted`.
5. A later `route` fans that result out to reviewer and verifier agents, so Claude/Pi review actual Codex output instead of racing on the original prompt.

The `MaildirBus` adapter in `src/bus.ts` is intentionally small: `publish*`, `import*`, `listEvents`, `claimTasks`, `ackTask`, and `nackTask`. Claims are stored under `mail/threads/<thread>/claims/` with a lease record, then acknowledged into the legacy `mail-claimed.json` projection after `orch run create` succeeds.

## Fan-out Dispatch

`cross-review`, `fanout`, and `investigate` are one-shot wrappers over the mail bus. Each resolves one `task.requested` per target agent into a thread, reusing an existing task with the same thread/role/agent/task hash when present, then claims only those resolved task events. Because they go through mail, the `--thread <id>` supplies the mr (defaults to the thread id) and the workspace worktree — there is no `--mr` flag.

```sh
$ orch mail agent defaults                       # once: register the default agents
$ orch cross-review --thread review-123 --task review.md
$ orch fanout --thread verify-123 --role verifier --to-agent pi-verifier --task verify.md
$ orch investigate --thread research-1 --task question.md
$ orch status --mr review-123                     # follow the runs (mr == thread)
```

- `cross-review`: reviewer role; default agents `claude-reviewer` (opus, high effort) + `omp-reviewer` (distinct model families).
- `fanout`: any result role via `--role`; default agents are the auto-invited agents for that role.
- `investigate`: researcher role for read-only research; default agents `omp-researcher` + `claude-researcher`.
- `--to-agent <mail-agent-id>` (repeatable) overrides the default roster; `--dry-run` prints the resolved agents without publishing; `--model <ref>` forwards a provider model override to every spawned run.
- Re-running the same thread with the same task is idempotent: already-acked assignments are reused and not run again; nacked or expired assignments can be claimed without publishing duplicates.
- `cross-review --auto` inlines the follow-up ritual: it waits for this fan-out's runs to settle (`--wait-sec`, default 900), records the unambiguous decisions (approve + 0 blocking → accept, real blocking findings → rework), and queues ONE merged comment covering every run instead of one per run. The comment stays a dry-run preview in the outbox until you pass `--execute` (same A5 posture as `orch mirror sync`). Runs whose result can't be trusted are surfaced with the exact follow-up command, never auto-decided: driver schema fallbacks get their raw review text recovered from `result.raw.md` into the comment body (the synthetic `orch-driver-result` placeholder is never mirrored), and failed/timeout/stale runs are listed under `attention`. Rework dispatch stays a human/controller call — `--auto` does not loop implementers.

```sh
$ orch cross-review --thread 3823 --task review.md --auto            # preview: decisions recorded, comment queued
$ orch cross-review --thread 3823 --task review.md --auto --execute  # same, and the merged comment is posted
```

## Mail Controller (`orch mailctl`)

`orch mailctl` drives orch by real email. An allowlisted, authenticated sender emails a task; `orch mailctl poll` ingests it over a zero-dependency IMAP client, publishes a router task, and — with no controller already running for the thread — auto-spawns a headless claude **controller** run. The controller decomposes the work, dispatches implementer/reviewer runs with `orch fanout`/`cross-review`, records `orch decision`s, and replies progress over SMTP in the same email thread. Works with any IMAP/SMTP provider (Gmail via an app password).

```sh
$ orch mailctl init --user you@example.com \
    --imap-host imap.gmail.com --smtp-host smtp.gmail.com --smtp-mode implicit \
    --allow boss@example.com --workspace my-repo \
    --password-cmd '["security","find-generic-password","-w","-s","orch-mail"]' \
    --trusted-authserv-id mx.google.com
$ orch mailctl poll --json      # main contract: one bounded ingest + reconcile cycle (cron/launchd)
$ orch mailctl watch            # foreground convenience: IMAP IDLE + periodic reconcile
$ orch mailctl status           # cursor, active threads, controller generations, outbound queue, recent rejections
$ orch mailctl reply   --thread em-<id> --report-key <k> --body "…" [--base-version <v>]   # (used by the controller)
$ orch mailctl ack     --thread em-<id> --attention <id>              # (used by the controller)
$ orch mailctl guidance --thread em-<id>                             # unacked instructions for the controller
$ orch mailctl delta   --thread em-<id> [--since <v>]                # thread version + events since a version
$ orch mailctl draft   list|show|release|withdraw …                  # inspect/resolve held (parked) reply drafts
$ orch mailctl attachments --thread em-<id>                          # quarantined attachments for a thread
$ orch mailctl attachment show --id att-<id>                         # print a safe text attachment (log/patch/md/json/csv)
$ orch mailctl attachment promote --id att-<id> [--dest <dir>]       # copy a stored payload out of quarantine
```

**Maildir transport (recommended).** The built-in IMAP/SMTP client is the one place orch holds a network socket, and every mail incident so far (a half-open IMAP connection holding the ingest lock for hours, SMTP submissions failing and replies dropped after eight retries) lived there. With `"transport": {"kind": "maildir", ...}` an external fetcher owns IMAP and an external submitter owns SMTP; orch reads and writes a directory. `sync_cmd` runs before every listing, so a scheduled `poll` stays self-contained; without `send_cmd` the built-in SMTP client still sends. mbsync writes its own per-store UID into the filename (`,U=<n>`, monotonic for that Maildir, not the server UID), which keeps the poll cursor monotonic — when pointing orch at a new Maildir, drain the old mailbox with a last poll, then set `cursor.json`'s `last_uid` to the new store's highest `U=` before polling it: a cursor left above the store's range skips every message forever (polls report only duplicates, no error, no alert), one left below re-ingests everything above it; processed mail moves to `cur/` as seen, which a two-way sync propagates to the server. There is no push channel: latency is the poll/watch interval unless an IMAP IDLE notifier (e.g. `goimapnotify`) triggers `orch mailctl poll`.

```jsonc
// ~/.config/orch/mail-control.json
"transport": {
  "kind": "maildir",
  "path": "/Users/you/Mail/orch",
  "sync_cmd": ["mbsync", "orch"],
  "send_cmd": ["msmtp", "-t", "--read-envelope-from"]
}
```

```ini
# ~/.mbsyncrc — one channel, INBOX only, flags both ways
IMAPAccount orch
Host imap.gmail.com
User you@example.com
PassCmd "pass show orch-mail"
TLSType IMAPS
IMAPStore orch-remote
Account orch
MaildirStore orch-local
Path ~/Mail/orch/
Inbox ~/Mail/orch
Channel orch
Far :orch-remote:INBOX
Near :orch-local:
Create Near
Expunge None
SyncState *

# ~/.msmtprc
account orch
host smtp.gmail.com
port 465
tls on
tls_starttls off
auth on
user you@example.com
passwordeval "pass show orch-mail"
from you@example.com
account default : orch
```

Notifications default to `{"enabled": false, "max_per_hour": 30}`; set `"to": "owner@example.com"` if needed.
`orch mailctl sync [--mr <id>] [--json]` previews MR progress email; `--execute` requires notifications enabled, while `poll` and `watch` sync automatically.
Each MR gets one subject root with dispatched/result/decision replies, with idempotency and backoff across retries. Policy checks are isolated per report: path-shaped private markers are redacted and revalidated, while genuinely unsafe bodies are fingerprint-quarantined once without blocking safe sibling updates.
Delivery is **at-least-once**: outbox markers dedupe re-sends, but a crash in the window between SMTP acceptance and the sent-marker write can deliver the same progress email twice (stable Message-IDs let mail clients collapse the duplicate). Changing or removing `notify.to` also invalidates queued progress mail — stale retries are marked superseded and re-queued for the current recipient on the next sync, and the new recipient receives the thread's anchoring root once before further updates.
Note: the first sync after enabling notifications backfills every existing MR under the repo (rate-limited by `max_per_hour`), so a repo with history produces a burst of catch-up mail. Set `"since": "<ISO-8601>"` in `notify` to cut the backfill: runs created before that timestamp are never projected.
Body paths may use `$ORCH_STATE`, `$WORKSPACE`, or `~`; the `secretPatterns` leak guard always runs, and `max_per_hour` limits delivery.

**Held drafts (optimistic concurrency).** Agents draft replies over seconds-to-minutes while the thread keeps moving — a new inbound mail or another agent's reply can make a drafted answer stale before it is sent. Every accepted inbound message and delivered reply appends one event to a per-thread append-only log; the line count is the **thread version**. `orch mailctl delta --thread em-<id> [--since <v>]` is the pull-based inbox: current version plus the events since a version. A reply submitted with `--base-version <v>` transmits only while the thread is still at `v`; otherwise the draft is **parked** under `outbox-email/held/` (exit code 3) and the JSON result carries the missed events plus the three explicit resolutions as literal commands: revise (resubmit the same `--report-key` with the current `--base-version`), `orch mailctl draft release` (send as-is — re-holds if the thread moved again after the hold; `--force` overrides), or `orch mailctl draft withdraw` (stay silent). A parked draft re-triggers a controller generation (trigger `T5`) with the draft and its missed events in the task file until it is resolved, and a thread cannot settle while one is parked. Guarded submits serialize on a per-thread lock, so two concurrent agents cannot double-answer: the second one is parked with the first one's reply in its delta. Replies without `--base-version` keep today's unguarded behavior.

**Daemonless, precisely.** `poll` is the primary contract — a bounded one-shot ingest + reconcile you drive from `cron` or `launchd`, exactly the stateless-reconciler model, with no orch-owned background service. `watch` is a **foreground** convenience: it is honestly a long-running process (an IMAP-IDLE loop), but it is *not a daemon* — it never forks or detaches, owns no global scheduler, holds no persistent model session, and does one bounded reconcile per wake before returning to IDLE (`Ctrl-C` exits). So the "daemonless" claim means *no background service / no `orchd`*, not "no long-running process ever". **For unattended operation, drive `poll` from cron/launchd — do not keep `watch` alive under a restart supervisor.**

**Scheduling `poll`.** Without a scheduler, mail sits unread on the IMAP server until the next manual `poll`. On macOS, a per-user LaunchAgent runs `poll` every 5 minutes (missed intervals coalesce into one run after wake; the unquoted heredoc expands `$HOME` at write time — launchd does not expand variables). launchd jobs get a minimal `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`), so `EnvironmentVariables` must include the directories of every helper your config shells out to — notably `password_cmd` tools like `pass` (which itself needs Homebrew's `gpg`); without it every poll fails with `Executable not found in $PATH`:

```sh
$ cat > ~/Library/LaunchAgents/com.orch.mailctl-poll.plist <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.orch.mailctl-poll</string>
  <key>ProgramArguments</key><array>
    <string>$HOME/.local/bin/orch</string>
    <string>mailctl</string><string>poll</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>StartInterval</key><integer>300</integer>
  <key>StandardOutPath</key><string>/tmp/orch-mailctl-poll.log</string>
  <key>StandardErrorPath</key><string>/tmp/orch-mailctl-poll.log</string>
</dict></plist>
EOF
$ launchctl load ~/Library/LaunchAgents/com.orch.mailctl-poll.plist
```

On Linux, the cron equivalent is `*/5 * * * * "$HOME"/.local/bin/orch mailctl poll`. Overlapping cycles are safe either way — a `poll` that finds `ingest.lock` held skips quietly. Check `orch mailctl status` for `last_poll_at` and `consecutive_failures` to confirm the schedule is alive.

State lives under `${XDG_STATE_HOME:-$HOME/.local/state}/orch/mail-control/` (a single `ingest.lock`, exactly-once `messages/<sha>` markers, per-thread mappings, outbound queue) plus per-thread controller runs under the usual run tree with mr `mailctl-em-<id>`.

Inbound email is treated as an **authentication boundary**:

- `From` must be on the `allowed_senders` allowlist (weak by itself), and must not be the account itself.
- By default (`require_auth_results`) the message must carry an `Authentication-Results` header from the configured `trusted_authserv_id` with dkim/dmarc `pass` and domain alignment — evaluated on the single top-most trusted instance only, fail-closed. A forged lower A-R can't override it. An optional `subject_token` adds a second factor.
- Task text comes only from a real `text/plain` part; **HTML-only mail is refused** (`rejected_html`) so HTML/CSS hidden text can never become task instructions. Quoted/forwarded tails and attachments are stripped from task text.
- Attachments on accepted mail are **quarantined**, not lost: payloads land under `mail-control/attachments/quarantine/<att-id>/` (never the worktree, never the prompt). The controller sees only a summary line per attachment; it reads safe text types (`txt/log/md/patch/diff/json/csv`) via `orch mailctl attachment show`, and anything else stays sealed unless a human (or the controller, explicitly) runs `attachment promote`.
- Rejections leave a `rejected_*` marker (never silent); `messages/<sha>` markers make ingestion exactly-once across crashes. `orch mailctl status` counts the last 7 days of `rejected_*` markers by reason, and the `orch` overview flags rejects that fire after the sender allowlist passes (auth/token/html_only/parse_error) — the "owner locked out by a missing subject token" case is visible without reading `audit.jsonl`.
- The controller runs with `Bash(orch *)` + read-only tools (no Edit/Write): it **orchestrates, it does not edit code** — code changes are dispatched to write-role workers holding the worktree lock.
- Outbound replies run a mail-specific leak scan (local paths / secret shapes / size cap) and `ORCH_MIRROR_ALLOW_PRIVATE` does not open the mail channel.

## How It Works

`orch` is a stateless reconciler. Every command reads local state, performs one action, and exits.

```text
controller / human
  -> orch mail submit / sendmail
  -> MaildirBus signed event log
  -> orch mail route / claim
  -> per-run supervisor
  -> codex, claude, pi, omp, or agy headless driver
  -> result.submitted mail
  -> reviewer / verifier follow-up tasks
  -> optional PR/MR mirror through outbox
```

### How claude workers start

A claude worker runs Claude Code's interactive mode (TUI) by default, not `claude -p`. Anthropic counts a request by its entrypoint, and `-p` reports `sdk-cli`, which draws on a subscription's allowance at a higher rate than the interactive `cli` (anthropics/claude-code#97074; [magpie](https://github.com/yetone/magpie) made the same switch). The driver (`drivers/claude-tui.ts`) starts the -p argv minus what only `-p` takes (`--output-format`, `--input-format`, `--verbose`, `--json-schema`, `--no-session-persistence`) in a 200x50 pseudo-terminal, with `--session-id <uuid>` for a fresh session (a resumed one keeps `--resume`), `--disallowedTools AskUserQuestion,ExitPlanMode` (both wait for a person), and the prompt as the initial message after `--`. It reads the session transcript (`$CLAUDE_CONFIG_DIR/projects/*/<session>.jsonl`, rows from before the run skipped) and writes `native.jsonl` in `-p`'s stream-json shapes: a `system` init line with the session id, `assistant` / `user` rows as they are written, and a `result` envelope at each `turn_duration` row (an API error's `<synthetic>` row is an error envelope), whose `usage` is the run's total per message. After a turn the driver waits `ORCH_CLAUDE_TUI_SETTLE_MS` (3000) for a wake-up turn (a background task's notification), then ends Claude Code (SIGTERM, SIGKILL after 3s). An ephemeral run's transcript is deleted once read. Claude Code's folder trust question (orch's own worktrees outside a trusted folder) is answered yes, since `-p` never asks it; `ORCH_CLAUDE_TUI_TRUST=0` makes such a run `-p` instead. A tool permission question (a call the role's permission mode does not allow, which `-p` denies unasked) that stays up `ORCH_CLAUDE_TUI_PERMISSION_WAIT_MS` (2000) with the transcript still is denied as `-p` would: Esc, then a message saying the call was denied and to go on without it (`claude_tui_permission` event).

A run is `-p`, as before, when `ORCH_CLAUDE_MODE=print` or config.json `"claude": {"mode": "print"}` says so (the env wins), when the run is sandboxed (`sandbox: true`), when the prompt is over 120 KiB (it is one argv argument), or off macOS/Linux. A TUI that does not take its prompt within `ORCH_CLAUDE_TUI_READY_MS` (60000), asks to sign in, exits early, or meets a trust question it may not answer has done nothing, and the same turn runs as `-p`. `events.jsonl` records each spawn's `claude_mode` (`mode`, `why`, and `fallback_from: "tui"` for a fallback), `claude_tui_trust` when the trust question was answered, and dry-run prints `claude_mode`. With the TUI, `--json-schema` is not passed: the answer is read from the final message text and the repair round, as for pi/omp.

`CLAUDE_CODE_ENTRYPOINT` inherited from a calling Claude Code is dropped from every worker's env. `ORCH_CLAUDE_ENTRYPOINT=<value>` or config.json `"claude": {"entrypoint": "<value>"}` exports it to claude workers instead (either mode). Claude Code reads it from its process env at start; the `env` block of its settings.json does not change the entrypoint a session reports.

The local state directory is:

```text
${XDG_STATE_HOME:-$HOME/.local/state}/orch/<repo_key>/mrs/<mr>/runs/<run_id>/
```

Important run files:

- `spec.json`: immutable run input snapshot
- `spec.sha256`: hash of the stored spec bytes
- `status.json`: run lifecycle, pid/pgid, timestamps, exit code, resume id, git shas
- `events.jsonl`: normalized orch events such as `created`, `running`, `heartbeat`, `done`, `failed`, `timeout`, `idle_watchdog`
- `native.jsonl`: provider-native stream, not treated as orch events; `orch events tail --native` renders it as normalized progress events. pi/omp `message_update` and `tool_execution_update` streaming deltas (accumulated partial snapshots that no reader consumes) are dropped at write time; complete messages stay in `message_end`, complete tool results in `tool_execution_end`
- `stdout.log` and `stderr.log`: process output
- `result.json`: role-specific result used for decisions
- `artifacts/`: optional worker artifacts

Outbox comments are stored under:

```text
${XDG_STATE_HOME:-$HOME/.local/state}/orch/<repo_key>/mrs/<mr>/outbox/{pending,sent}/
```

Mail bus state is stored under:

```text
${XDG_STATE_HOME:-$HOME/.local/state}/orch/<repo_key>/mail/threads/<thread>/
```

Important mail files:

- `outbox/pending/*.eml`: signed events queued for local delivery.
- `maildir/{new,cur,tmp}`: Maildir view for NeoMutt.
- `inbox/events/mail-events.jsonl`: verified append-only event projection.
- `claims/*.claim.json`: atomic task leases and ack/nack records.

## Safety Model

`orch` is deliberately file-first and conservative:

- Idempotency: the default key includes `mr`, `tag`, `task_sha`, provider session/model settings, and the actual HEAD orch captured (plus a content hash for reviewer/verifier on a dirty checkout), so repeated equivalent `run create` calls reuse an existing run unless `--retry` is passed, and the same request against a new candidate is a new run. Any key reuse (explicit `--idempotency-key` too) is refused when the existing run was bound to another snapshot or to none (runs created before snapshot binding).
- Snapshot binding: `run create` records the host-captured snapshot (`spec.snapshot`; `--head <rev>` pins a commit). Reviewer/verifier supervisors re-check it after taking the lock and again when the worker exits; any drift — including edits by tools outside orch, which no lock can prevent — fails the run with `snapshot_error`. On git the dirty fingerprint covers content only (each changed or untracked path's type and bytes; nested repositories by digest, refused when unprovable), not index state, so a clone made with `reset --mixed` matches its source when the bytes match. Implementers still leave uncommitted diffs; the controller commits, then reviews/verifies the committed HEAD.
- Worktree locking: a cross-process reader/writer lock per canonical checkout (realpath'd git/jj root, so symlinks and subdirectories share it). `implementer`/`verifier` are writers (verifiers build and generate artifacts) and exclude everyone; `reviewer` runs share; `controller`/`researcher` take none so a long-lived controller never blocks the workers it dispatches. Contention fails the run with exit 75. Each holder publishes its own uniquely named record under `<lock>.owners/` and then checks the others, so no process ever deletes or renames another live holder's file; dead holders' records are ignored and removed by name. Compatibility with orch ≤ 0.0.13 (single pidfile at `<lock>`): a live old pidfile blocks new holders and exclusive holders also publish that pidfile so old writers back off, but a stale old pidfile is ignored and never deleted (old writers may still break it with their racy logic), old writers ignore new readers, and old reviewers took no lock. To review while something else writes, use a separate checkout of the pinned commit.
- Native stream isolation: provider output is stored in `native.jsonl`; controllers should read normalized `events.jsonl`, `status.json`, and `result.json`. For progress observability, `orch events tail --native` gives a read-side normalized view of the native stream without promoting it to run-state authority.
- Provider sessions: default runs do not resume the latest provider session. Claude/Codex start fresh headless sessions, Pi stays ephemeral; exact resume requires explicit `--session-mode resume_exact --session-id <id>`.
- Resume a prior run: `orch run create --resume-from <run_id> --task rework.md` continues that run's provider session with a new task — the worker keeps its accumulated context (files read, reasoning, provider prompt cache) instead of re-reading the repo from zero. Agent, role, mr, worktree, and model are inherited unless overridden; `--agent` and the `--session-*` flags conflict with it (sessions are not portable across providers). The session id is taken from the prior run's `status.json` (`provider_resume_id`, backfilled from the native stream at terminal state); ephemeral runs are refused since their sessions were never persisted. Typical use: dispatch the rework run against the implementer run the reviewer's blocking findings were about.
- Schema gate: the supervisor validates `result.json` before marking a run `done`, including semantic consistency: a `pass`/`completed` result cannot carry a failed command or an unmet acceptance item, skipped checks have `exit_code: null`, and negative tests declare `expected_exit_code`. A verifier `pass` additionally needs at least one command that actually ran and passed, and may skip a command or acceptance item only when it is marked `"optional": true`. This checks the worker's own report only — orch does not re-run commands, so raw logs and the controller's independent verification remain the proof.
- Local-first mirroring: PR/MR comments go to `outbox/pending/` first. Network sends are opt-in with `--execute`, and concurrent executes are serialized per MR outbox.
- Atomic decisions: `decision.json` is created with `O_EXCL`, so concurrent controllers racing on the same run get one winner and one clear `already decided` error — the `orch wait` → decision loop stays safe with multiple controllers.
- Mail bus claims: `claimTasks` creates a per-event lease with atomic `O_EXCL`; `ackTask` is written only after `orch run create` succeeds, and `nackTask` records failed starts for retry.
- Result-driven review: reviewer and verifier mail tasks are routed from `result.submitted` implementer events, not from the original router task.
- Honest terminal states: a provider that exits 0 with no output fails its run, and `orch run reap` persists `stale` for runs whose supervisor died. Staleness follows `status.supervisor_pid` (the supervisor still finalizes evidence/result after the provider exits), falling back to the provider `pid` for statuses written by older versions. Stale means the supervisor is gone, not that the provider stopped: its process group keeps the worktree lock, `run reap` reports it (`provider_alive`), `orch run cancel` stops it (only while its leader matches the driver identity the supervisor recorded) and confirms the group exited, then clears the recorded pid/pgid, and `cross-review --clone --auto` keeps the clone until it is gone.
- Git location: inherited `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE` and the other repo-locating variables are cleared at entry, for every git/jj call, and for workers, so snapshots, repo identity, and locks always describe the `--worktree` checkout.
- Worker env hardening: spawned workers drop recursive tool/MCP variables, strip `node_modules/.bin` PATH entries (stale provider CLIs cannot shadow the real ones), and replace a fish `SHELL` with bash.

## Result Contract

Every successful worker must finish with a valid `result.json`.

Implemented schemas:

- `orch.result/implementer/v1`: `verdict`, `summary`, `base_sha`, `head_sha`, `changed_files`, `tests`, `acceptance`, `risks`, `rollback`
- `orch.result/reviewer/v1`: `verdict`, `reviews_run_id`, `blocking_findings`, `non_blocking_findings`, `suggested_tests`
- `orch.result/verifier/v1`: `verdict`, `verifies_run_id`, `commands`, `acceptance`, `blocking_findings` (empty on pass, structured findings on failure). Older v1 receipts without the field remain readable.

Command entries (`tests[]`, `commands[]`) carry `status` (`passed` | `failed` | `skipped`), `exit_code` (`null` only when skipped), and optional `expected_exit_code` for verifier negative tests (implementer tests write negative checks so success exits 0, e.g. `! cmd`; a non-zero `expected_exit_code` there is rejected). Implementer tests also carry `phase` (`before_change` | `after_change`): a failed `before_change` entry is a red check and does not contradict `completed`, but only when the same `cmd` also passed after the change (compared after dropping surrounding whitespace, a trailing ` # comment` and trailing ` (note)` annotations; the before `cmd` may also end with `; <after cmd>` or ` && <after cmd>`). Verifier results may carry optional `non_blocking_findings` (nit / pre-existing; never part of the verdict). Legacy entries without `status` are judged by `exit_code == expected_exit_code (default 0)`. Acceptance `status` is `met` | `unmet` | `skipped` (common synonyms are mapped).
- `orch.result/researcher/v1`: `verdict` (completed|failed), `summary`, `recommendation`, `alternatives[]`, `sources[]`, `open_questions[]`, `risks[]`
- `orch.result/controller/v1`: `verdict`, `summary`, `actions` (the `orch mailctl` controller; claude-only, not in `writeRoles`, launched with a `Bash(orch *)` + read-only allowed-tools whitelist)

The driver prompt asks the provider to return exactly one JSON object and prints the exact shape to copy (`ROLE_RESULT_EXAMPLE` in `src/schema.ts`, the same source the validator enforces). The driver extracts that object and repairs only deviations with a single reading: verdict case and known synonyms, arrays the model left out, `*_run_id` typed as numbers, `run_id`/`base_sha` that the spec owns, a bare string as a non-blocking finding body, and a gemini-style single `findings` list. Anything else — a finding body under another key, a blocking finding without id/severity/file, object items where strings belong, a missing summary — is rejected and, when the provider exited normally, sent back to the model once with the validator's own errors and its previous answer (the repair round; `result_repair` in `events.jsonl`, the repair stream appended to `native.jsonl` after an `orch_result_repair` marker; `ORCH_RESULT_REPAIR=0` disables it). The repair may move the verdict to the role's failure side (`completed`→`failed`, `pass`→`fail`, `approve`→`request_changes`; recorded as `verdict_downgraded` on the `result_repair` event) but never upgrade it. A result that still does not validate fails the run with the raw answer preserved in `result.raw.md`.

Idle watchdog. A run that has gone quiet is stopped after `ORCH_IDLE_TIMEOUT_MIN` minutes (default 90, fractions allowed, `0` disables) instead of waiting out its whole `timeout_sec`. Quiet means every signal agrees: no new `events.jsonl` entry other than the supervisor's own heartbeats, no growth of `native.jsonl` / `stdout.log` / `stderr.log`, no write under the run's `evidence/` dir, and no process left below the agent — the supervisor walks the process tree from the driver pid (providers start tool commands in sessions of their own, so the process group alone would miss a background `full-test.py`, `make`, `gradle` or `ssh`), counting the driver, the provider and a provider binary behind a wrapper as the agent and skipping long-lived provider helpers (`node_repl`, `codex-code-mode-host`, `caffeinate`, any executable with `mcp` in its name, plus the comma-separated basenames in `ORCH_IDLE_IGNORE_PROCS`). A process table that cannot be read counts as busy. The stop kills the driver's process group exactly like the total timeout and appends an `idle_watchdog` event with the criteria snapshot (last activity time and source, per-signal times, busy/ignored processes). Without a `result.json` the run ends `timeout` with `status.timeout_reason: "idle"` (`"total"` for the `timeout_sec` limit) and the usual fallback result; when the agent had already delivered `result.json`, the run is finalized on it like a normal exit (`done`, or `failed` on schema errors or worktree drift). `status.idle_stop` records the stop either way. The total timeout, API resume and `orch run cancel` are unchanged.

A claude run whose provider ends on a transient API error (network drop, timeout, 429 Too many requests, 5xx, overloaded; not a usage limit) is resumed in the same run: after `ORCH_API_RESUME_DELAY_SEC` (default 60) the driver runs `claude --resume <same session>` with a one-line "continue" message, at most `ORCH_API_RESUME_MAX` times (default 5, `0` disables), recording `api_resume` / `api_resume_stopped` events and an `orch_api_resume` marker in `native.jsonl`. Provider processes get `CLAUDE_CODE_MAX_RETRIES=30` unless it is set. A pi run (implementer/verifier) gets the same in-run resume: when the last assistant message ends `stopReason: "error"` with a transient `errorMessage` after pi's own retries (`Upstream error`, `Connection error`, `Request timed out`, 429, 5xx; not auth, quota, context length or a missing model), the driver runs `pi --session-id <same session>` with the same "continue" message. pi implementer/verifier runs therefore default to `--session-mode fresh_persistent` (reviewer/researcher stay `ephemeral`); pass `--session-mode ephemeral` to opt out.

A write-role codex run (implementer/verifier) under codex's own `workspace-write` sandbox also gets `--add-dir` for the Android build's tool homes, created if missing: Gradle's (`GRADLE_USER_HOME`, else `~/.gradle`; wrapper and daemon locks), `~/.android` (debug keystore) and `~/.m2` (Robolectric's jars). The sandbox otherwise leaves `$HOME` read-only.

A claude implementer, verifier or researcher run whose turn ends normally in text only — no result attempt at all, typically a progress report such as "still waiting for the sub-agent" or "the next message writes section 4" — is continued in the same run instead of going straight to the repair round: the driver runs `claude --resume <same session>` with the same plan and one added user message that names what is missing (a JSON object with `"schema": "orch.result/<role>/v1"`; keep working if the task is not done; sub-agents of the earlier turn do not report back; if blocked, say so in the result with the failure verdict). At most `ORCH_AUTO_CONTINUE_MAX` times (default 2, `0` disables), recording `auto_continue` events (attempt, session id, `final_turn_excerpt`), an `auto_continue_stopped` event (`result_delivered`, `result_attempt`, `provider_failed`, `max_attempts`, `disabled`, `no_session_id`, `plan_failed`) and an `orch_auto_continue` marker in `native.jsonl`; a continuation cut off by a transient API error gets the API resume above. A final answer that is a result attempt (malformed JSON, missing fields) is not continued: the repair round fixes its shape. Reviewer and controller runs, ephemeral sessions and other providers are unchanged. `--dry-run` shows `auto_continue_max`.

claude and codex additionally get the role's provider-native strict JSON Schema (`roleJsonSchema` in `src/schema.ts`): claude `--json-schema` (the answer is read from the terminal `result.structured_output`; `null` falls back to the text path above), codex `--output-schema <run-dir>/result.schema.json`, on fresh and resumed runs. The schema constrains shape only; the validator above still runs on every result. pi and omp keep the prompt + repair path. `ORCH_NATIVE_SCHEMA=0` turns the native schema off.

## Commands

```text
orch               Overview: active runs + pending actions as runnable commands
orch new           One-sentence task: plan -> confirm in terminal -> controller executes
orch verdict       Aggregate one thread's verdicts and suggest a decision (--wait)
orch wait          Block until the next run in a thread needs attention (wait-any)
orch run create    Start one headless worker run for an MR task
orch run list      List local runs for an MR (dead-pid runs show as stale?)
orch run cancel    Stop a running worker (supervisor finalizes it as failed)
orch run reap      Persist stale for non-terminal runs whose supervisor died
orch evidence compact  Gzip large text, drop rebuildable binaries in stored evidence (plan; --execute)
orch run gc        Retention: delete this repo's MR dirs merged/closed >= 30 days (plan by default, --execute)
orch search        Regex-search run files and mail event diagnostics
orch usage         Summarize token usage by run, thread, or day
orch cross-review  Review one diff in parallel with several agents (via mail thread)
orch fanout        Run one task across several agents, any result role (via mail thread)
orch investigate   Read-only research via the researcher role; default agents omp-researcher + claude-researcher (via mail thread)
orch events tail   Print a run's local events.jsonl (--native: normalized provider progress;
                   -f: follow live, without --run multiplexing every active run, --all every repo)
orch result        Print a run's local result.json
orch status        Read local run status for an MR
orch decision      Record accept/rework and queue a PR/MR mirror comment
orch mail          Local signed-mail bus: submit, route, claim, reply, import
orch mailctl       Email-driven orchestration over IMAP/SMTP (init/poll/watch/status/reply/ack/guidance/delta/draft)
orch workspace     Register local workspaces for mail routing
orch worktree clone  CoW-clone a worktree into an isolated per-agent checkout (APFS clonefile/reflink,
                   carries untracked build output so incremental builds start warm)
orch worktree remove  Remove one clone behind the loss-detection gate (--force discards; merged branch tidied)
orch worktree gc   Inventory this repo's clones and trash; remove the proven-safe ones with --execute
orch mirror        Mirror one local run result summary to a PR/MR comment
orch mirror sync   Send queued outbox comments to a PR/MR
orch chatgpt-bridge  Deploy + connect the read-only ChatGPT bridge (Cloudflare Worker)
orch handoff-pro   Hand off full repo context to a tool-less model (e.g. gpt-5.5-pro)
```

Use command help as the source of truth:

```sh
$ orch <command> --help
$ orch help task-spec
$ orch help result
$ orch help events
$ orch help concepts
$ orch help forge
```

## Development

```sh
$ bun test
$ bun run install:local
$ orch --help
```

Useful smoke test without spending provider tokens:

```sh
$ env ORCH_DRIVER_FAKE_RESULT=1 XDG_STATE_HOME=/tmp/orch-demo-state orch run create \
  --mr demo \
  --role reviewer \
  --agent codex \
  --tag fake-review \
  --worktree . \
  --task task.md
```

Then inspect:

```sh
$ XDG_STATE_HOME=/tmp/orch-demo-state orch run list --mr demo
$ XDG_STATE_HOME=/tmp/orch-demo-state orch status --mr demo --json
```

### Source layout

- `src/orch.ts`: entry point and command dispatch only.
- `src/commands/*.ts`: one file per command family (`run`, `status`, `events`, `decision`, `mirror`, `fanout`, `new`, `mailctl`, `search`, `usage`, `trajectory`, `bridge`, `update`).
- `src/run-store.ts`: run-state readers shared by commands (locate runs, list an MR's runs, outbox and forge-ref helpers).
- `src/render.ts`: terminal summaries and PR/MR comment bodies.
- `src/supervisor.ts` + `drivers/`: the run engine (spawn, heartbeat, result extraction, sandbox).
- `src/mailctl.ts`, `src/mail*.ts`, `src/imap.ts`, `src/smtp.ts`, `src/mime.ts`: the mail control plane.
- `src/worktree.ts`: CoW clone lifecycle.

### Golden fixtures

`fixtures/` holds data-only contract cases (worker text → `result.json`, result → comment body) run by `src/golden.test.ts`. Add a case by adding a directory; after an intentional behaviour change regenerate with `UPDATE_FIXTURES=1 bun test src/golden.test.ts` and review the diff. See `fixtures/README.md`.

### Prompt maintenance

Worker prompt text (`buildPrompt` and the repair prompt in `drivers/driver-common.ts`, the rework appendix in `src/mail-cli.ts`, the mail controller task in `src/mailctl.ts`) follows these principles:

- **Principles first, each with its reason.** The reason lets a model apply the rule to cases nobody wrote down; a bare list of cases gets matched literally and read as closed.
- **Examples are labelled as examples, one or two of them.** Cases a principle already covers are not listed one by one.
- **Contracts and red lines stay verbatim and checkable.** Anything the validator parses (schema name, required fields, verdict enum, `status` / `exit_code` / `phase` / `expected_exit_code` rules, result shape), worktree hygiene (`git status --porcelain` empty, no commits in scratch copies) and safety rules are written as explicit items, not paraphrased into principles. Tests assert several of these strings.
- **Fix behaviour by changing a principle or the model first.** A new *situation-specific* rule (a sentence that only covers one observed case) is the last resort, because each one patches the case in front of you and the next unlisted variant fails the same way.

A PR that adds a situation-specific rule must:

1. include the badcase (a run transcript or evidence path), the provider + model that fails it, and why changing a principle or switching model does not fix it;
2. be approved on the PR by the repository owner in person (a delegated or AI review does not count);
3. carry replay evidence with pass counts: replay the badcase 10 times on the default model and on the weakest supported model; it counts as reproduced only with at least 3 failures, and must pass 10/10 after the change; replay 3 main-path cases twice each with no new failure; a verifier from a different model family re-runs the badcase set. Without a replay fixture, replay at least 3 historical transcripts cut at the decision point, then ship it as a dated trial and record the next 10 real runs; if neither is possible, write `not run` and do not merge.

Changing or deleting a principle skips item 1 but not the verification: run `bun test`, the affected main-path replays and one real run per model family. Example of what this replaces: the old "Command evidence" line packed about ten rules into one sentence; it is now one principle followed by the validator checklist.

## Roadmap

The current MVP intentionally avoids a daemon. Natural next steps are:

- `orch doctor`: preflight checks for provider binaries, versions, flags, and roster consistency
- policy-driven reconcile: auto-execute low-risk suggested actions (`--apply` behind an explicit policy file)
- reviewer runs against an immutable artifact (temporary worktree at `base_sha`) instead of the live worktree
- better provider resume support; `attach` as log tailing and `debug shell` as human takeover helpers
- daemon or queue service only when unattended multi-machine orchestration becomes real
