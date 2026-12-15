import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { isRunRole, writeRoles, type AgentName, type ResultCoercion, type RunSpec, type RoleResult, type SandboxEngine, type SandboxPosture } from "../src/types.ts";
import { acceptanceOutcome, commandOutcome, fallbackResult, isProvenRedCheck, pairingCmd, resultSchemaName, ROLE_REQUIRED_FIELDS, ROLE_RESULT_EXAMPLE, ROLE_VERDICTS, roleJsonSchema, stripNulls, validateRoleResult } from "../src/schema.ts";
import { appendJsonLine, countLines, writeJsonAtomic } from "../src/json.ts";
import { normalizeNativeText } from "../src/native-events.ts";
import { nativeResult } from "../src/native-result.ts";
import { codexBaselinePath, readCodexBaseline } from "../src/codex-baseline.ts";
import { scrubGitLocationEnv } from "../src/git-env.ts";
import { ORCH_RUN_SCRATCH_DIR_ENV } from "../src/scratch.ts";
import { sha256 } from "../src/hash.ts";
import { readOrchConfig } from "../src/config.ts";
import { claudeRunMode, claudeTuiArgv, resumedSessionId, runClaudeTui, type ClaudeMode } from "./claude-tui.ts";
import {
  acceptableHostTmpDir,
  canonicalizePath,
  exactStateDirReason,
  findWorktreeHardlinks,
  narrowWritableDirReason,
  providerStateDirReason,
  providerStatePaths,
  rootLevelStateFileReason,
  sandboxPosture,
  scratchEnv,
  SEATBELT_ENGINE,
  seatbeltProfile,
  seatbeltUnsupportedReason,
  workerCacheDir,
} from "./sandbox.ts";

export interface DriverArgs {
  specPath: string;
  runDir: string;
  worktree: string;
}

export function parseDriverArgs(argv: string[]): DriverArgs {
  const get = (name: string): string => {
    const index = argv.indexOf(`--${name}`);
    if (index < 0 || !argv[index + 1]) throw new Error(`missing --${name}`);
    return argv[index + 1]!;
  };
  return {
    specPath: get("spec"),
    runDir: get("run-dir"),
    worktree: get("worktree"),
  };
}

export function readSpec(path: string): RunSpec {
  return JSON.parse(readFileSync(path, "utf8")) as RunSpec;
}

// Per-run evidence dir: the one place inside the run dir a write-role worker
// may write (besides the Seatbelt scratch). Logs, reproduction scripts and
// check output written here outlive the worktree, so the worktree can end
// clean; the supervisor lists it in artifacts/evidence-manifest.json.
// Read-only roles (reviewer, researcher) and the controller get none.
export const ORCH_RUN_EVIDENCE_DIR_ENV = "ORCH_RUN_EVIDENCE_DIR";

export function runEvidenceDir(runDir: string): string {
  return `${runDir}/evidence`;
}

export function roleHasEvidenceDir(role: RunSpec["role"]): boolean {
  return writeRoles.has(role);
}

function scratchCopies(spec: RunSpec): NonNullable<RunSpec["scratch"]> {
  return spec.scratch_root && Array.isArray(spec.scratch) ? spec.scratch : [];
}

// `run create --scratch`: orch made these CoW copies before the run started
// and deletes them when it ends — the worker never copies the tree itself.
function scratchPromptLines(spec: RunSpec): string[] {
  const copies = scratchCopies(spec);
  if (copies.length === 0) return [];
  return [
    `Scratch copies (also $${ORCH_RUN_SCRATCH_DIR_ENV}=${spec.scratch_root}): copy-on-write snapshots of the worktree, dependencies and build output included, made for this run. Modify them freely (mutations, break checks, a base tree) instead of making your own whole-tree copy; orch deletes them when the run ends, so anything worth keeping goes to the evidence dir. Do not commit, fetch or change branches in them; their Git metadata is read-only.`,
    ...copies.map((copy) => `- ${copy.name}: ${copy.path} (at ${copy.head}${copy.rev ? `, from ${copy.rev}` : ", the worktree's own HEAD and content"})`),
  ];
}

// Worker prompt text: principle first, validator contracts verbatim. Adding a
// situation-specific rule needs a badcase, the failing provider/model and an
// owner-approved PR — see README "Prompt maintenance".
export function buildPrompt(spec: RunSpec, provider: string, runDir?: string): string {
  const role = isRunRole(spec.role) ? spec.role : "implementer";
  const evidenceDir = runDir && roleHasEvidenceDir(role) ? runEvidenceDir(runDir) : null;
  const schemaName = resultSchemaName(role);
  const verdicts = ROLE_VERDICTS[role];
  const failure = verdicts.find((verdict) => verdict === "failed" || verdict === "fail");
  const required = ROLE_REQUIRED_FIELDS[role];
  const lxVerifier = role === "verifier" && spec.task_text?.includes("Loopx-Verifier-Result-Rules");
  let example = ROLE_RESULT_EXAMPLE[role];
  if (lxVerifier) {
    // lx checks passed commands against exit 0, even for negative tests.
    const shape = JSON.parse(example);
    shape.commands = shape.commands.filter((c: { expected_exit_code?: number }) => !c.expected_exit_code);
    example = JSON.stringify(shape);
  }
  return [
    `You are running under orch provider driver: ${provider}.`,
    `Run id: ${spec.run_id}`,
    `Role: ${spec.role}`,
    `Worktree: ${spec.worktree}`,
    `Provider session mode: ${spec.provider_session_mode}`,
    `Provider session name: ${spec.provider_session_name ?? "none"}`,
    ...(evidenceDir
      ? [
          `Evidence dir: ${evidenceDir} (also $${ORCH_RUN_EVIDENCE_DIR_ENV})`,
          "The worktree must end clean (`git status --porcelain` empty) and the controller can cite only what is in the evidence dir, which outlives the worktree: so anything you want kept goes there, a subdirectory per check is fine (for example logs and red/break check output). Keep fixture repositories and whole-tree copies in $TMPDIR, not there; one-off scratch goes to $TMPDIR too.",
        ]
      : []),
    ...scratchPromptLines(spec),
    "",
    "Execute the task below. Your final answer must be a single JSON object matching this orch schema.",
    `The top-level JSON object must include: "schema": "${schemaName}".`,
    // Models cannot infer the field list from the schema name: live runs
    // dropped verdict, then summary. Spell out every validator-required field.
    `Required top-level fields — omitting any of them fails the run: ${required.map((field) => `"${field}"`).join(", ")}.`,
    `It must also include "verdict", exactly one of: ${verdicts.map((verdict) => `"${verdict}"`).join(" | ")}. Never omit "verdict".` +
      (failure ? ` Use "${failure}" when the task could not genuinely be completed; never claim success for ungrounded or partial work.` : ""),
    `Shape to copy (array items are objects only where shown; findings carry "body", blocking ones also id/severity/file): ${example}`,
    "Do not wrap the JSON in Markdown. Do not create or edit result files in the worktree; return the JSON as your final answer only.",
    ...(role === "implementer"
      ? [
          // Repeated full builds inside implement loops dominated real run wall
          // time on large repos — but an unconditional ban left gaps whenever
          // no verifier run followed, so required checks are always allowed.
          "Verification discipline: finish ALL edits first, then run the checks this change needs: targeted tests for the code you changed, plus any broader suite or build the task explicitly requires. Do not loop full builds inside edit cycles. A necessary check you could not run is reported as skipped, never as passed.",
        ]
      : []),
    // Principle first, then the validator contract as a checklist: the
    // contract items are parsed, so they stay explicit (docs: README
    // "Prompt maintenance").
    ...(role === "implementer" || role === "verifier"
      ? [
          "Command evidence: orch checks this JSON for consistency but does not re-run your commands, and the controller decides on it, so report every check exactly as it happened: list only commands you actually ran. The validator enforces:",
          `- every ${role === "verifier" ? "commands" : "tests"} entry carries "status": "passed" | "failed" | "skipped"; a check that did not run is "skipped" with "exit_code": null — never exit_code 0.`,
          ...(role === "verifier"
            ? [lxVerifier
                ? '- For auxiliary red/break tests, run an assertion that exits 0 only when the intended failure is reproduced. Check both the child exit code and the specific diagnostic. Record the exact assertion command and its real exit code, and put the child command, exit code and evidence path in summary. Never mask errors, change a required target, or relabel an already executed command.'
                : '- for a negative test whose expected outcome is a non-zero exit, set "expected_exit_code" to that code; "passed" then means exit_code equals it.']
            : [
                '- write a negative check so that success exits 0 (e.g. `! cmd`); implementer tests never set a non-zero "expected_exit_code".',
                '- every test carries "phase": a red check run on the unfixed tree is "before_change" (its failure is expected evidence, and the same cmd must also appear passing as "after_change" — the identical command string; put notes such as the tree, commit or mutation it ran against in "summary", not in "cmd"); everything else is "after_change".',
              ]),
          `- a success verdict must not contain a failed check or an unmet acceptance item (acceptance status: met | unmet | skipped): a required check that failed means the verdict is "${failure ?? "failed"}".`,
          ...(role === "verifier"
            ? [
                '- a verifier "pass" also needs at least one command that actually ran and passed, and may skip a command or acceptance item only when it is marked "optional": true.',
                '- For "pass", return "blocking_findings": []. For "fail", put each actual blocker in "blocking_findings" with id, severity, file and body. Cite the failed check or missing prerequisite. In each body include separate lines for "class: <category>", "invariant: <requirement>" and "failure_class: <one of defect, env, flake, classifier>". Report missing environment prerequisites as env. Never invent a defect.',
                '- nit and pre-existing observations go to the optional "non_blocking_findings" (severity "nit" | "pre-existing"); they never change the verdict.',
              ]
            : []),
        ]
      : []),
    // Researcher only: its result is read by a person who decides on it
    // (Fable 5.2 prompting guide, "Communicating clearly").
    ...(role === "researcher"
      ? [
          "写给低上下文读者：结果 JSON 里给人读的字段（summary、recommendation、alternatives、open_questions、risks）的读者是没看过你调研过程的用户。用户要读懂才会确认方案，读不懂的方案只会被搁置或者被误批，所以按这个读者来写：",
          "- 结论放最前面：先说推荐什么、为什么，再给依据和细节，因为读者可能只读开头几句。",
          "- 不用调研中自己起的术语、代号和缩写，读者不知道它们指什么；非用不可的，第一次出现时用一句话说明。",
          "- 用短句和主动语态，写明谁做什么，因为长句和被动句会把主语和因果藏起来。",
          "- 有关联的想法写成段落，让因果和取舍留在句子之间；只有真正并列的项（例如几个备选方案、几个步骤）才用列表。",
        ]
      : []),
    ...(spec.language === "中文"
      ? [
          "结果 JSON 中人类可读的 prose 字段(summary、blocking/non_blocking findings 的 body、suggested_tests、recommendation、risks、acceptance evidence、rollback)必须用中文书写;代码、命令、文件路径、标识符保持原样。",
        ]
      : []),
    "",
    "Task:",
    spec.task_text || "(no task text supplied)",
  ].join("\n");
}

const recursiveToolEnvKeys = [
  // Inherited Claude Code tool subprocess/session markers can make nested drivers
  // attach back to the parent tool/MCP session. Keep auth, model, HOME, and PATH intact.
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SSE_PORT",
  // Common direct MCP config env names used by wrappers and bridges.
  "MCP_CONFIG",
  "MCP_CONFIG_PATH",
  "MCP_SERVER_CONFIG",
  "MCP_SERVER_URL",
  "MCP_SERVERS",
  "MCP_TOOLS",
  "CLAUDE_CODE_MCP_CONFIG",
  "CLAUDE_MCP_CONFIG",
  "CODEX_MCP_CONFIG",
  "OPENAI_MCP_CONFIG",
  // orch bridge/tool endpoint env names must not recursively leak to workers.
  "ORCH_MCP_URL",
  "ORCH_MCP_TOKEN",
  "ORCH_MCP_WS_URL",
  "ORCH_TOOL_SERVER_URL",
] as const;

// Set by the supervisor on the driver it spawns: the driver must read a "go"
// line on stdin (sent once its process group is registered in status and the
// worktree lock) before doing anything. EOF means the supervisor died first.
export const DRIVER_HANDSHAKE_ENV = "ORCH_DRIVER_HANDSHAKE";

export async function awaitSupervisorHandshake(): Promise<boolean> {
  if (process.env[DRIVER_HANDSHAKE_ENV] !== "1") return true;
  delete process.env[DRIVER_HANDSHAKE_ENV];
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let received = "";
  while (!received.includes("\n")) {
    const { done, value } = await reader.read();
    if (done) break;
    received += decoder.decode(value, { stream: true });
  }
  reader.releaseLock();
  return received.split("\n")[0] === "go";
}

export const DEFAULT_CLAUDE_MAX_RETRIES = 30;

export function buildWorkerEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) env[key] = value;
  }

  for (const key of recursiveToolEnvKeys) delete env[key];
  delete env[DRIVER_HANDSHAKE_ENV];
  // Workers run in spec.worktree; inherited GIT_DIR & co. would point their
  // git at another checkout than the one snapshotted and locked.
  scrubGitLocationEnv(env);
  // Claude-specific hardening: do not auto-connect nested IDE/tool sessions, and
  // restrict any child-started Claude MCP servers to their own explicit allowlist.
  env.CLAUDE_CODE_AUTO_CONNECT_IDE = "false";
  env.CLAUDE_CODE_MCP_ALLOWLIST_ENV = "1";
  // Workers generate POSIX/bash commands; a fish login shell inherited via
  // $SHELL breaks providers whose shell tooling follows it (codex hooks do;
  // claude pins zsh, codex exec rejects fish, pi/omp pin /bin/bash).
  if (env.SHELL?.endsWith("fish")) env.SHELL = "/bin/bash";
  // Long headless runs ride out minutes of proxy/network flaps inside claude's
  // own request retry (default 10 attempts ends a run after ~1 min of
  // ECONNRESET; 2026-11-01 three replays died that way). An explicit value wins.
  if (env.CLAUDE_CODE_MAX_RETRIES === undefined || env.CLAUDE_CODE_MAX_RETRIES === "") {
    env.CLAUDE_CODE_MAX_RETRIES = String(DEFAULT_CLAUDE_MAX_RETRIES);
  }
  // bun prepends node_modules/.bin dirs (walking up from cwd, including
  // ~/node_modules/.bin) to spawned PATH; a stale provider CLI there (e.g. an
  // accidental old claude in $HOME) then shadows the real one. Provider
  // binaries must resolve from the real PATH.
  if (env.PATH) {
    env.PATH = env.PATH.split(":").filter((entry) => !entry.endsWith("/node_modules/.bin")).join(":");
  }
  return env;
}

// omp = oh-my-pi, model-aware with a quota fallback chain. The primary model
// rides argv; the rest of the chain rides a per-run --config overlay (merged
// over the base config) as `retry.fallbackChains.default`. omp's retry
// recovery consumes it — `retry.modelFallback` (on by default) permits the
// switch — advancing to the next model when the provider reports
// quota/rate-limit exhaustion.
// Primary is gpt-6-astra at high thinking; gemini is the only fallback and
// sits last because its provider intermittently geo-rejects behind the
// corporate VPN.
export const OMP_MODEL_CHAIN: readonly string[] = [
  "openai-codex/gpt-6-astra",
  "google-antigravity/gemini-3.1-pro",
];

export const OMP_THINKING = "--thinking=high";

// pi default mirrors omp's primary: gpt-6-astra. pi has no quota-fallback
// chain; an explicit --model overrides the default. Thinking by role:
// implementer/verifier medium (same as claude's and the loopx policy's
// default), reviewer/researcher keep high for the deep passes.
export const PI_DEFAULT_MODEL = "openai-codex/gpt-6-astra";
export const PI_THINKING = "high";
const PI_ROLE_THINKING: Partial<Record<RunSpec["role"], string>> = {
  implementer: "medium",
  verifier: "medium",
};
// deepseek only reasons at high and above, so a medium role default would make
// it a non-reasoning worker; it keeps high (user 2026-11-02).
export function piThinking(spec: Pick<RunSpec, "role" | "effort">, model: string): string {
  const level = spec.effort ?? PI_ROLE_THINKING[spec.role] ?? PI_THINKING;
  return /deepseek/i.test(model) && level !== "xhigh" && level !== "max" ? "high" : level;
}

// agy = Antigravity CLI (Google). Same Antigravity account quota as pi's
// magpie/antigravity/* models, different harness. Print mode reads the prompt
// only from argv or, with --input-format stream-json, from stdin as NDJSON
// {"event":"user","message":{"content":…}}; orch uses stdin (keeps the prompt
// out of `ps` and clear of ARG_MAX) and stream-json output, whose terminal
// {"event":"result","result":{status,response}} line carries the answer.
// Reasoning rides --effort (same levels as claude); the model id has no
// -low/-medium/-high suffix then.
export const AGY_DEFAULT_MODEL = "gemini-4-argon";
const AGY_ROLE_EFFORT: Partial<Record<RunSpec["role"], string>> = {
  implementer: "medium",
  verifier: "medium",
  reviewer: "high",
  researcher: "high",
};

// agy print mode has no read-only tool switch (`--mode plan` is a no-op once
// slash commands are disabled, and without --dangerously-skip-permissions
// workspace writes still go through). Its permission deny rules do hold, also
// next to --dangerously-skip-permissions (probed on agy 1.4, 2026-12-13):
// write_file(*) covers every file tool (write, edit, overwrite), command(*)
// covers run_command, mcp(*) the user's MCP servers. Read tools and the
// built-in search_web stay available, so read-only roles keep repo reading
// and web research. Passed per session via --settings, never saved.
export const AGY_READ_ONLY_SETTINGS = JSON.stringify({
  permissions: { deny: ["write_file(*)", "command(*)", "mcp(*)"] },
});

export function agyStdinMessage(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`;
}

export function ompModelChain(model: string | null | undefined): { primary: string; fallbacks: string[] } {
  const primary = model ?? OMP_MODEL_CHAIN[0]!;
  // A primary outside the built-in chain names a provider orch knows nothing
  // about: no overlay is written, so omp's own retry.fallbackChains (its
  // config.yml) governs instead of a chain of providers the user may not have.
  if (!OMP_MODEL_CHAIN.includes(primary)) return { primary, fallbacks: [] };
  return { primary, fallbacks: OMP_MODEL_CHAIN.filter((entry) => entry !== primary) };
}

export function ompPromptPath(runDir: string): string {
  return `${runDir}/prompt.md`;
}

// Provider-native structured output (claude --json-schema, codex
// --output-schema) constrains the final answer's shape at the provider; the
// text path + repair round stays the fallback (and the only path for pi/omp).
// ORCH_NATIVE_SCHEMA=0 turns it off. The codex schema file lives in the
// host-owned run dir, which a sandboxed provider can read but not rewrite.
export function nativeSchemaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ORCH_NATIVE_SCHEMA !== "0";
}

export function resultSchemaPath(runDir: string): string {
  return `${runDir}/result.schema.json`;
}

export function writeResultSchemaFile(runDir: string, spec: RunSpec): void {
  if (!isRunRole(spec.role)) return;
  writeFileSync(resultSchemaPath(runDir), `${JSON.stringify(roleJsonSchema(spec.role))}\n`, "utf8");
}

export function ompFallbackConfigPath(runDir: string): string {
  return `${runDir}/omp-fallback.yml`;
}

export function ompFallbackConfigYaml(fallbacks: readonly string[]): string {
  return ["retry:", "  fallbackChains:", "    default:", ...fallbacks.map((model) => `      - ${model}`), ""].join("\n");
}

// Worktree permission posture matched to the role's constraint. `reviewer` and
// `researcher` are pure read-only analysis roles, so their providers are
// launched without write access. Write roles (implementer/...) and `verifier`
// (which must run tests/commands) keep each provider's default write-capable posture.
export function isReadOnlyRole(role: RunSpec["role"]): boolean {
  return role === "reviewer" || role === "researcher";
}

export const CLAUDE_CONTROLLER_ALLOWED_TOOLS = "Bash(orch *),Read,Grep,Glob,LS";

// Researcher does web research (jina/tvly CLIs + claude-native web tools) plus
// read-only repo inspection; no Edit/Write and no general Bash, so it can
// deliver plans but never code. dontAsk denies everything off this list headless.
export const CLAUDE_RESEARCHER_ALLOWED_TOOLS = "Bash(jina *),Bash(tvly *),WebSearch,WebFetch,Read,Grep,Glob,LS";

// Write roles (implementer/verifier) run headless: they must auto-run edits and
// test/build commands with no interactive approval. dontAsk auto-runs this
// whitelist and never prompts, while — unlike bypassPermissions — keeping
// claude's own guardrails engaged. Broad on purpose (all core write/exec tools)
// so implementers aren't silently denied; MCP tools stay gated by
// CLAUDE_CODE_MCP_ALLOWLIST_ENV. OS-level write confinement is layered on top
// via config `sandbox` (Seatbelt), not by this list.
export const CLAUDE_WRITE_ALLOWED_TOOLS =
  "Task,Bash,BashOutput,KillShell,Glob,Grep,LS,Read,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,TodoWrite";

// Researcher model per provider: codex pins gpt-6-astra at high reasoning and
// claude pins fable at high effort; omp rides its default quota-fallback
// chain (gpt-6-astra primary at high thinking).
export const CODEX_RESEARCHER_MODEL = "gpt-6-astra";
export const CODEX_RESEARCHER_EFFORT = "high";
// codex service tier for every launch: "default" is the standard tier (never priority / ultrafast).
export const CODEX_SERVICE_TIER = "default";

// claude model tier by role: reviewer escalates to opus (deep critique, paired
// with omp's gpt-6-astra as a distinct model family in cross-review);
// researcher escalates further to fable (deep research/architecture);
// implementer/verifier stay on the claude CLI's default model (sonnet) and only dial --effort.
const CLAUDE_ROLE_MODEL: Partial<Record<RunSpec["role"], string>> = {
  reviewer: "opus",
  researcher: "fable",
};

// claude reasoning effort by role: researcher and reviewer get the deep
// passes; implementer and verifier both run medium (a low-effort verifier
// missed real defects and returned unparseable results more often). The
// researcher (fable) runs high, Fable's own default: most of its gain is at
// high, while xhigh spends far more tokens and pays off only on the hardest
// tasks, so xhigh is a per-run `--effort xhigh`, not the default.
const CLAUDE_ROLE_EFFORT: Partial<Record<RunSpec["role"], string>> = {
  implementer: "medium",
  verifier: "medium",
  reviewer: "high",
  researcher: "high",
  controller: "medium",
};

// Providers whose argv carries a run's effort: claude and agy as --effort, pi
// as --thinking. codex and omp keep their own fixed reasoning settings and
// ignore a configured effort.
export function providerTakesEffort(provider: AgentName): boolean {
  return provider === "claude" || provider === "pi" || provider === "agy";
}

// The model a run actually launches when spec.model is null: the per-role
// tier or provider default. Config effort_by_model matches against it, so a
// researcher with no --model still matches "fable". null = the provider CLI's
// own default (claude implementer/verifier/controller).
export function builtinRunModel(provider: AgentName, role: RunSpec["role"]): string | null {
  if (provider === "claude") return CLAUDE_ROLE_MODEL[role] ?? null;
  if (provider === "pi") return PI_DEFAULT_MODEL;
  if (provider === "agy") return AGY_DEFAULT_MODEL;
  if (provider === "codex") return role === "researcher" ? CODEX_RESEARCHER_MODEL : null;
  return OMP_MODEL_CHAIN[0] ?? null;
}

// Built-in effort a provider gets for a role when neither --effort nor config
// names one (what the argv builders below fall back to).
export function builtinRunEffort(provider: AgentName, role: RunSpec["role"]): string | null {
  if (provider === "claude") return CLAUDE_ROLE_EFFORT[role] ?? null;
  if (provider === "pi") return PI_ROLE_THINKING[role] ?? PI_THINKING;
  if (provider === "agy") return AGY_ROLE_EFFORT[role] ?? "medium";
  return null;
}

// Non-sandboxed argv (engine "none"). The external-sandbox variant — the only
// one that flips codex/claude native sandboxes off — is deliberately not
// exported: those argv exist solely inside buildProviderExecutionPlan,
// atomically bound to the outer Seatbelt wrapper.
export function buildProviderArgv(
  provider: AgentName,
  spec: RunSpec,
  runDir: string,
  worktree: string,
  prompt = "",
): string[] {
  return providerArgv(provider, spec, runDir, worktree, prompt, false);
}

function providerArgv(
  provider: AgentName,
  spec: RunSpec,
  runDir: string,
  worktree: string,
  prompt: string,
  externalSandbox: boolean,
): string[] {
  const readOnly = isReadOnlyRole(spec.role);

  if (spec.role === "controller" && provider !== "claude") {
    throw new Error("controller role only supports claude provider");
  }
  // omp and pi researchers run with read-only tools and no web path
  // (repo-internal research): any outside material has to ride the task text.
  // pi takes whatever strong model --model names (e.g. a gemini argon route);
  // its default is gpt-6-astra at high thinking, like omp's primary.

  if (provider === "agy") {
    const argv = ["agy", "--model", spec.model ?? AGY_DEFAULT_MODEL, "--effort", spec.effort ?? AGY_ROLE_EFFORT[spec.role] ?? "medium"];
    argv.push("--input-format", "stream-json", "--output-format", "stream-json");
    // Headless: without it every edit and shell command (and, for read-only
    // roles, reads outside the workspace and URL fetches) waits for an approval
    // that never comes. Write roles get no write confinement from agy (same as
    // pi); read-only roles (reviewer, researcher) are held read-only by deny
    // rules, which win over the skip flag.
    argv.push("--dangerously-skip-permissions", "--disable-slash-commands");
    if (readOnly) argv.push("--settings", AGY_READ_ONLY_SETTINGS);
    if (roleHasEvidenceDir(spec.role)) argv.push("--add-dir", runEvidenceDir(runDir));
    if (scratchCopies(spec).length > 0) argv.push("--add-dir", spec.scratch_root!);
    if (spec.provider_session_mode === "resume_exact" && spec.provider_session_id) {
      argv.push("--conversation", spec.provider_session_id);
    }
    return argv;
  }

  if (provider === "omp") {
    const { primary, fallbacks } = ompModelChain(spec.model);
    const argv = ["omp", "--model", primary, OMP_THINKING];
    // The quota fallback chain rides a per-run config overlay written by
    // runProviderDriver before spawn (omp native retry.fallbackChains).
    if (fallbacks.length > 0) argv.push("--config", ompFallbackConfigPath(runDir));
    argv.push("-p", "--mode", "json");
    // omp's tool names diverge from pi's: find/ls are not valid (omp 17 exits 2
    // on argv validation, before any event); glob covers file discovery.
    if (readOnly) argv.push("--tools", "read,grep,glob");
    if (spec.provider_session_mode === "ephemeral") {
      argv.push("--no-session");
    } else if (spec.provider_session_mode === "resume_exact" && spec.provider_session_id) {
      argv.push("--resume", spec.provider_session_id);
    }
    // omp -p ignores stdin; the prompt rides an @file argument written by
    // runProviderDriver (keeps it out of `ps` and clear of ARG_MAX).
    argv.push(`@${ompPromptPath(runDir)}`);
    return argv;
  }

  if (provider === "claude") {
    const argv = ["claude", "-p", "--verbose", "--output-format", "stream-json", "--input-format", "text"];
    // Under the external Seatbelt, claude's internal OS sandbox must be off:
    // nested sandbox_apply fails (probe: Bash exit 71). Tool permissions
    // (allowedTools / permission-mode below) stay on as the intent layer; the
    // outer Seatbelt owns the filesystem write boundary.
    if (externalSandbox) argv.push("--settings", '{"sandbox":{"enabled":false}}');
    const model = spec.model ?? CLAUDE_ROLE_MODEL[spec.role];
    if (model) argv.push("--model", model);
    const effort = spec.effort ?? CLAUDE_ROLE_EFFORT[spec.role];
    if (effort) argv.push("--effort", effort);
    // Controller intentionally stays out of reviewer plan mode so dispatched
    // workers hold the worktree lock. Keep this whitelist narrow: no Edit/Write,
    // and Bash stays constrained to `orch *` to prevent controller-side writes.
    if (spec.role === "controller") argv.push("--allowedTools", CLAUDE_CONTROLLER_ALLOWED_TOOLS, "--permission-mode", "dontAsk");
    // Researcher needs web tools, which plan mode would deny headless; it rides
    // its own whitelist under dontAsk instead (read-only repo + web, no writes).
    else if (spec.role === "researcher") argv.push("--allowedTools", CLAUDE_RESEARCHER_ALLOWED_TOOLS, "--permission-mode", "dontAsk");
    else if (readOnly) argv.push("--permission-mode", "plan");
    // Write roles and verifier run headless: without an explicit mode, edits
    // and test commands wait for interactive approval that never comes. dontAsk
    // + a broad write whitelist auto-runs them without prompting while keeping
    // claude's own guardrails on (bypassPermissions would disable claude's
    // sandbox entirely). OS-enforced write confinement is opt-in via config
    // `sandbox`: the outer Seatbelt then jails every provider uniformly.
    else argv.push("--allowedTools", CLAUDE_WRITE_ALLOWED_TOOLS, "--permission-mode", "dontAsk");
    // Required, not hardening: Edit/Write and Bash output redirects (>, >>,
    // tee) are checked against the working directories, so without it a
    // dontAsk worker cannot write its evidence. Re-passed on every resume.
    if (roleHasEvidenceDir(spec.role)) argv.push("--add-dir", runEvidenceDir(runDir));
    if (scratchCopies(spec).length > 0) argv.push("--add-dir", spec.scratch_root!);
    if (spec.provider_session_name) argv.push("--name", spec.provider_session_name);
    if (nativeSchemaEnabled() && isRunRole(spec.role)) argv.push("--json-schema", JSON.stringify(roleJsonSchema(spec.role)));
    if (spec.provider_session_mode === "ephemeral") {
      argv.push("--no-session-persistence");
    } else if (spec.provider_session_mode === "resume_exact" && spec.provider_session_id) {
      argv.push("--resume", spec.provider_session_id);
    }
    return argv;
  }

  if (provider === "codex") {
    // Under the external Seatbelt the provider must not write formal run
    // artifacts: the last message lands in the provider-writable scratch and
    // the driver reads it back after exit. Unsandboxed runs keep the run dir
    // path so existing behavior is unchanged.
    const lastMessagePath = externalSandbox ? `${runDir}/scratch/last_message.txt` : `${runDir}/last_message.txt`;
    // Under the external Seatbelt, codex runs in its official "isolated by an
    // external sandbox" mode: the bypass flag and the outer wrapper are two
    // halves of one execution plan, never emitted separately.
    const sandboxFlags = externalSandbox
      ? ["--dangerously-bypass-approvals-and-sandbox"]
      : // codex exec DEFAULTS to the read-only sandbox (verified live: writes
        // blocked without an explicit -s); write-capable roles must ask for
        // workspace-write explicitly or implementers cannot edit anything.
        ["--sandbox", readOnly ? "read-only" : "workspace-write"];
    // Researcher: pin the strong-reasoning model at high effort and enable
    // codex-native web search — the read-only sandbox blocks network for shell
    // commands, so web research must ride the Responses web_search tool.
    const researcherFlags =
      spec.role === "researcher" ? ["-c", `model_reasoning_effort=${CODEX_RESEARCHER_EFFORT}`, "-c", "tools.web_search=true"] : [];
    // Pin the standard service tier on every codex launch (2026-11-07): gpt-6.1-sol / gpt-6-astra also offer
    // priority ("Fast") and ultrafast, and some bundled models default to priority, so ~/.codex/config.toml (which the
    // app's Fast toggle may rewrite) must not decide. codex records its standard tier as "default".
    const tierFlags = ["-c", `service_tier="${CODEX_SERVICE_TIER}"`];
    const model = spec.model ?? (spec.role === "researcher" ? CODEX_RESEARCHER_MODEL : null);
    // The run's evidence dir is the only writable root added to workspace-write
    // (worktree, $TMPDIR and /tmp are codex defaults); the rest of the run dir
    // stays unwritable. Like --sandbox it rides the parent `exec` level on resume.
    const evidenceFlags = [
      ...(roleHasEvidenceDir(spec.role) ? ["--add-dir", runEvidenceDir(runDir)] : []),
      ...(scratchCopies(spec).length > 0 ? ["--add-dir", spec.scratch_root!] : []),
      ...(!readOnly && !externalSandbox ? codexToolCacheDirs().flatMap((dir) => ["--add-dir", dir]) : []),
    ];
    if (spec.provider_session_mode === "resume_exact" && spec.provider_session_id) {
      // `codex exec resume` has no --sandbox flag (exit 2 if passed); the
      // sandbox rides the parent `exec` level, accepted before the subcommand.
      const resume = ["codex", "exec", ...sandboxFlags, ...evidenceFlags];
      resume.push("resume", "--json", "--output-last-message", lastMessagePath);
      if (nativeSchemaEnabled()) resume.push("--output-schema", resultSchemaPath(runDir));
      if (model) resume.push("--model", model);
      resume.push(...researcherFlags, ...tierFlags);
      resume.push(spec.provider_session_id, "-");
      return resume;
    }
    const argv = ["codex", "exec", "--json", "--cd", worktree, "--output-last-message", lastMessagePath];
    if (nativeSchemaEnabled()) argv.push("--output-schema", resultSchemaPath(runDir));
    if (model) argv.push("--model", model);
    argv.push(...researcherFlags, ...tierFlags);
    argv.push(...sandboxFlags);
    argv.push(...evidenceFlags);
    if (spec.provider_session_mode === "ephemeral") argv.push("--ephemeral");
    argv.push("-");
    return argv;
  }

  const piModel = spec.model ?? PI_DEFAULT_MODEL;
  const argv = ["pi", "--model", piModel, "--thinking", piThinking(spec, piModel)];
  argv.push("-p", "--mode", "json");
  if (readOnly) argv.push("--tools", "read,grep,find,ls");
  if (spec.provider_session_mode === "ephemeral") {
    argv.push("--no-session");
  } else if (spec.provider_session_mode === "resume_exact" && spec.provider_session_id) {
    argv.push("--session-id", spec.provider_session_id);
  }
  if (spec.provider_session_name) argv.push("--name", spec.provider_session_name);
  return argv;
}

// Tool homes a write-role codex run must write under its native
// workspace-write sandbox, which otherwise leaves $HOME read-only: Gradle takes
// its wrapper/daemon locks in GRADLE_USER_HOME (default ~/.gradle), so every
// Android target failed "lock creation denied" (2026-11-18 !1105 verifier r4).
// Pure (dry-run creates nothing); runProviderDriver creates them before a codex
// launch so a first Gradle run on a fresh host works too.
// Also ~/.android (the Android Gradle plugin creates the debug keystore there)
// and ~/.m2 (Robolectric resolves its android-all jars into ~/.m2/repository):
// both failed read-only in !1146 verifier r1 after the ~/.gradle fix.
export function codexToolCacheDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME?.trim() ?? "";
  const gradle = env.GRADLE_USER_HOME?.trim() || (home ? `${home}/.gradle` : "");
  const dirs = [gradle, ...(home ? [`${home}/.android`, `${home}/.m2`] : [])];
  return dirs.filter((dir) => dir.startsWith("/"));
}

function ensureCodexToolCacheDirs(spec: RunSpec): void {
  if (isReadOnlyRole(spec.role)) return;
  for (const dir of codexToolCacheDirs()) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch (error) {
      process.stderr.write(`orch: could not create codex tool cache dir ${dir}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}

function tryParseJson(text: string): unknown | null {
  try {
    return JSON.parse(text.trim());
  } catch {
    return null;
  }
}

export interface ExtractedResult {
  result: RoleResult;
  coercions: ResultCoercion[];
}

const COERCION_VALUE_LIMIT = 120;

function compactCoercionValue(value: unknown): string {
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else if (value === undefined) {
    text = "undefined";
  } else {
    try {
      text = JSON.stringify(value) ?? String(value);
    } catch {
      text = String(value);
    }
  }
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > COERCION_VALUE_LIMIT ? `${compact.slice(0, COERCION_VALUE_LIMIT - 3)}...` : compact;
}

function recordCoercion(coercions: ResultCoercion[], field: string, from: unknown, to: unknown, reason: string): void {
  const compactFrom = compactCoercionValue(from);
  const compactTo = compactCoercionValue(to);
  if (compactFrom === compactTo) return;
  coercions.push({ field, from: compactFrom, to: compactTo, reason });
}

// Balanced-object end for the `{` at `start`. `bracesInStrings` collects the
// positions of every `{` the scan passed inside a string literal: those are
// not object starts, and a scan started from one runs with inverted quote
// state to the end of the text.
function findJsonObjectEnd(text: string, start: number, bracesInStrings: number[]): number | null {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      } else if (char === "{") {
        bracesInStrings.push(index);
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth++;
    } else if (char === "}") {
      depth--;
      if (depth === 0) return index;
      if (depth < 0) return null;
    }
  }

  return null;
}

function parsedJsonCandidates(text: string): unknown[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const direct = tryParseJson(trimmed);
  if (direct !== null) return [direct];

  const candidates: unknown[] = [];
  const seen = new Map<string, boolean>();
  const pushJson = (json: string): boolean => {
    const key = json.trim();
    if (!key) return false;
    const known = seen.get(key);
    if (known !== undefined) return known;
    const parsed = tryParseJson(key);
    seen.set(key, parsed !== null);
    if (parsed !== null) candidates.push(parsed);
    return parsed !== null;
  };

  for (const fenced of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
    if (fenced[1]) pushJson(fenced[1]);
  }

  // Native streams are JSONL whose string payloads (tool output: code, JSON,
  // diffs) are full of braces; restarting the scan at each of them cost
  // O(braces × text). A scan whose substring parses as JSON had its string
  // boundaries right, so the braces it passed inside strings are dropped as
  // starts. Nothing else is trusted: a scan that failed or closed on a
  // non-JSON substring may have run with inverted quote state, so prose
  // candidates with unbalanced quotes are read exactly as before.
  const skippedStarts = new Set<number>();
  for (let start = 0; start < trimmed.length; start++) {
    if (trimmed[start] !== "{" || skippedStarts.has(start)) continue;
    const bracesInStrings: number[] = [];
    const end = findJsonObjectEnd(trimmed, start, bracesInStrings);
    if (end === null || !pushJson(trimmed.slice(start, end + 1))) continue;
    for (const index of bracesInStrings) skippedStarts.add(index);
  }

  return candidates;
}

function roleResultFromCandidate(value: unknown, spec: RunSpec): ExtractedResult | null {
  for (const candidate of unwrappedCandidates(value, spec)) {
    const normalized = normalizedRoleResult(candidate, spec);
    if (normalized) return normalized;
  }
  return null;
}

// Providers often deviate from the schema in benign ways (string items where
// objects are expected and vice versa, invented run ids, verdict synonyms).
// Real usage showed ~2/3 of runs losing their result to strict validation, so
// coerce the unambiguous deviations instead of discarding the whole result.
// A bare string is unambiguously the finding body. Every other deviation —
// title/detail under other keys, a blocking finding without id/severity/file —
// goes back to the model through the repair round instead of being guessed here
// (the old aliases and "unspecified" defaults fabricated content).
function coerceFindings(obj: Record<string, unknown>, field: string, coercions: ResultCoercion[]): void {
  if (!Array.isArray(obj[field])) return;
  obj[field] = (obj[field] as unknown[]).map((item, index) => {
    if (typeof item !== "string") return item;
    const finding = { body: item };
    recordCoercion(coercions, `${field}[${index}]`, item, finding, "finding object");
    return finding;
  });
}

const VERDICT_SYNONYMS: Record<string, string> = {
  approved: "approve",
  changes_requested: "request_changes",
  "request-changes": "request_changes",
  passed: "pass",
  complete: "completed",
};

// Models routinely omit arrays that would be empty; restoring them is unambiguous.
function coerceMissingArrays(obj: Record<string, unknown>, fields: string[], coercions: ResultCoercion[]): void {
  for (const field of fields) {
    if (obj[field] === undefined || obj[field] === null) {
      recordCoercion(coercions, field, obj[field], [], "missing array default");
      obj[field] = [];
    }
  }
}

// Only deviations with exactly one reading are repaired here (case, known
// synonyms, arrays a model left out, ids it typed as numbers, facts the spec
// owns). Anything that would need a guess is left for validation to reject and
// the repair round to send back to the model.
function coerceRoleResult(role: RunSpec["role"], obj: Record<string, unknown>, coercions: ResultCoercion[], spec: RunSpec): void {
  if (typeof obj.verdict === "string") {
    const original = obj.verdict;
    const verdict = original.trim().toLowerCase();
    const coerced = VERDICT_SYNONYMS[verdict] ?? verdict;
    recordCoercion(coercions, "verdict", original, coerced, VERDICT_SYNONYMS[verdict] ? "known synonym" : "normalized verdict");
    obj.verdict = coerced;
  }
  if (role === "reviewer") {
    // Gemini-family models flatten the two finding arrays into a single
    // `findings` list. An approving reviewer's findings are by definition
    // non-blocking (blocking ones would force request_changes); everything
    // else surfaces as blocking so no finding is dropped.
    if (!Array.isArray(obj.blocking_findings) && Array.isArray(obj.findings)) {
      if (obj.verdict === "approve") {
        obj.non_blocking_findings = Array.isArray(obj.non_blocking_findings)
          ? [...(obj.non_blocking_findings as unknown[]), ...(obj.findings as unknown[])]
          : obj.findings;
        recordCoercion(coercions, "findings", obj.findings, { non_blocking_findings: obj.non_blocking_findings }, "flattened reviewer findings");
      } else {
        obj.blocking_findings = obj.findings;
        recordCoercion(coercions, "findings", obj.findings, { blocking_findings: obj.blocking_findings }, "flattened reviewer findings");
      }
      delete obj.findings;
    }
    coerceMissingArrays(obj, ["blocking_findings", "non_blocking_findings", "suggested_tests"], coercions);
    coerceFindings(obj, "blocking_findings", coercions);
    coerceFindings(obj, "non_blocking_findings", coercions);
    if (typeof obj.reviews_run_id !== "string") {
      const next = obj.reviews_run_id == null ? "" : String(obj.reviews_run_id);
      recordCoercion(coercions, "reviews_run_id", obj.reviews_run_id, next, "stringified id");
      obj.reviews_run_id = next;
    }
  } else if (role === "implementer") {
    coerceMissingArrays(obj, ["changed_files", "tests", "acceptance", "risks"], coercions);
    if (typeof obj.base_sha !== "string" || !obj.base_sha.trim()) {
      recordCoercion(coercions, "base_sha", obj.base_sha, spec.base_sha, "spec base_sha is authoritative");
      obj.base_sha = spec.base_sha;
    }
  } else if (role === "controller") {
    coerceMissingArrays(obj, ["actions"], coercions);
  } else if (role === "researcher") {
    coerceMissingArrays(obj, ["alternatives", "sources", "open_questions", "risks"], coercions);
    // recommendation and summary are the deliverable; a missing or misnamed
    // one is sent back through the repair round rather than derived here.
  } else if (role === "verifier") {
    coerceMissingArrays(obj, ["commands", "acceptance"], coercions);
    if (typeof obj.verifies_run_id !== "string") {
      const next = obj.verifies_run_id == null ? "" : String(obj.verifies_run_id);
      recordCoercion(coercions, "verifies_run_id", obj.verifies_run_id, next, "stringified id");
      obj.verifies_run_id = next;
    }
  }
}

function coerceCandidate(value: unknown, spec: RunSpec): { obj: Record<string, unknown>; coercions: ResultCoercion[] } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!isRunRole(spec.role)) return null;

  const schemaName = resultSchemaName(spec.role);
  // Strict provider schemas (codex --output-schema) encode absent optional
  // fields as null; the validator expects them missing.
  const obj = stripNulls(value) as Record<string, unknown>;
  const coercions: ResultCoercion[] = [];
  // Candidates only come from this run's own stream, so the spec is the
  // authority on run_id — models frequently invent one, which used to reject
  // the entire result.
  if (obj.run_id !== spec.run_id) {
    recordCoercion(coercions, "run_id", obj.run_id, spec.run_id, "spec run_id is authoritative");
    obj.run_id = spec.run_id;
  }
  if (validateRoleResult(spec.role, obj).ok) return { obj, coercions };
  if (obj.schema === undefined) {
    recordCoercion(coercions, "schema", obj.schema, schemaName, "missing schema");
    obj.schema = schemaName;
  }
  coerceRoleResult(spec.role, obj, coercions, spec);
  return { obj, coercions };
}

function normalizedRoleResult(value: unknown, spec: RunSpec): ExtractedResult | null {
  const coerced = coerceCandidate(value, spec);
  if (!coerced) return null;
  return validateRoleResult(spec.role, coerced.obj).ok ? { result: coerced.obj as unknown as RoleResult, coercions: coerced.coercions } : null;
}

// The candidate itself, then the same object wrapped under the schema name or
// `result` (models sometimes envelope the answer).
function unwrappedCandidates(value: unknown, spec: RunSpec): unknown[] {
  if (!value || typeof value !== "object" || Array.isArray(value) || !isRunRole(spec.role)) return [];
  const obj = value as Record<string, unknown>;
  return [value, obj[resultSchemaName(spec.role)], obj.result].filter((v) => v && typeof v === "object" && !Array.isArray(v));
}

export function extractResultWithCoercionsFromText(text: string, spec: RunSpec): ExtractedResult | null {
  for (const candidate of parsedJsonCandidates(text)) {
    const extracted = roleResultFromCandidate(candidate, spec);
    if (extracted) return extracted;
  }
  return null;
}

export function extractResultFromText(text: string, spec: RunSpec): RoleResult | null {
  return extractResultWithCoercionsFromText(text, spec)?.result ?? null;
}

// Whether a final answer is an attempt at the result at all: it parses to a
// role-shaped object, or merely mentions a verdict key or result schema (a
// truncated or malformed JSON attempt). Deliberately broad: anything that may
// be a result attempt is judged as the final answer, never replaced.
function looksLikeResultAttempt(text: string, spec: RunSpec): boolean {
  if (/"verdict"|orch\.result\//.test(text)) return true;
  return parsedJsonCandidates(text).some((candidate) =>
    unwrappedCandidates(candidate, spec).some((value) => "schema" in (value as object) || "verdict" in (value as object)));
}

export interface FinalAnswer {
  text: string;
  // "earlier_turn": the stream ended on a prose turn with no result attempt,
  // after an earlier terminal envelope of the same attempt carried one.
  source: "final" | "earlier_turn";
  // The prose final turn that was passed over (source "earlier_turn" only).
  finalTurn?: string;
}

// The answer that is judged as the run's result. Normally the final message.
// One exception (spec required): a Claude session that delivered its result
// and was then woken again by its own reminder or a background task
// notification ends on a prose turn ("Nothing left to do… final result
// already delivered"); 9 of 42 rejected claude results were that. When the
// final turn is not a result attempt at all, the latest earlier terminal
// envelope of the same attempt that is one stands in for it. A final answer
// that may be a result attempt (even malformed) is never replaced, and
// nothing outside terminal envelopes (assistant messages, tool output, stale
// files) or before a repair marker is ever considered.
export function effectiveFinalAnswer(runDir: string, spec?: RunSpec): FinalAnswer | null {
  const nativePath = `${runDir}/native.jsonl`;
  const native = existsSync(nativePath) ? nativeResult(readFileSync(nativePath, "utf8")) : null;
  // Once a structured stream or repair attempt exists it is authoritative.
  // Never search old messages, tool output, or stale last_message files for
  // a valid-looking result if the actual final message is invalid/empty.
  if (native && (native.structured || native.repair)) {
    if (native.text === null) return null;
    if (spec && native.earlier.length > 0 && !looksLikeResultAttempt(native.text, spec)) {
      const earlier = [...native.earlier].reverse().find((text) => looksLikeResultAttempt(text, spec));
      if (earlier) return { text: earlier, source: "earlier_turn", finalTurn: native.text };
    }
    return { text: native.text, source: "final" };
  }
  const fallback = collectFileCandidates(runDir);
  if (fallback) return { text: fallback, source: "final" };
  return native?.text ? { text: native.text, source: "final" } : null;
}

function collectResultCandidates(runDir: string, spec?: RunSpec): string[] {
  const answer = effectiveFinalAnswer(runDir, spec);
  return answer ? [answer.text] : [];
}

function collectFileCandidates(runDir: string): string | null {
  // scratch/last_message.txt is the sandboxed codex location (provider-writable
  // scratch); last_message.txt is the unsandboxed one.
  for (const path of [`${runDir}/scratch/last_message.txt`, `${runDir}/last_message.txt`, `${runDir}/stdout.log`]) {
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      if (text.trim()) return text;
    }
  }
  return null;
}

function providerFailed(runDir: string): boolean {
  const path = `${runDir}/native.jsonl`;
  return existsSync(path) && nativeResult(readFileSync(path, "utf8")).failed;
}

export function extractResultWithCoercionsFromRunDir(runDir: string, spec: RunSpec): ExtractedResult | null {
  if (providerFailed(runDir)) return null;
  for (const candidate of collectResultCandidates(runDir, spec)) {
    const extracted = extractResultWithCoercionsFromText(candidate, spec);
    if (extracted) return extracted;
  }
  return null;
}

export function extractResultFromRunDir(runDir: string, spec: RunSpec): RoleResult | null {
  return extractResultWithCoercionsFromRunDir(runDir, spec)?.result ?? null;
}

// Why the run has no valid result yet, as the validator would say it: the
// errors of the first candidate that looks like a result (carries schema or
// verdict), else of the first JSON object at all, else a "no JSON" line. Fed
// back to the model by the repair round.
export function resultValidationErrors(runDir: string, spec: RunSpec): string[] {
  let fallback: string[] | null = null;
  for (const text of collectResultCandidates(runDir, spec)) {
    for (const candidate of parsedJsonCandidates(text)) {
      for (const value of unwrappedCandidates(candidate, spec)) {
        const coerced = coerceCandidate(value, spec);
        if (!coerced) continue;
        const { errors } = validateRoleResult(spec.role, coerced.obj);
        if (errors.length === 0) return [];
        const obj = value as Record<string, unknown>;
        if ("schema" in obj || "verdict" in obj) return errors;
        fallback ??= errors;
      }
    }
  }
  return fallback ?? ["no JSON object was found in the final answer"];
}

export function appendDriverEvent(runDir: string, event: Record<string, unknown>): void {
  try {
    const eventsPath = `${runDir}/events.jsonl`;
    appendJsonLine(eventsPath, { ...event, seq: countLines(eventsPath), ts: new Date().toISOString() });
  } catch {
    // Diagnostic only; extraction/result writing must win.
  }
}

export function appendResultCoercionEvent(runDir: string, coercions: ResultCoercion[]): void {
  if (coercions.length === 0) return;
  appendDriverEvent(runDir, { type: "result_coercion", coercions });
}

const REPAIR_PREVIOUS_MAX_CHARS = 16_000;

// The previous answer's role-shaped object (coerced), for explaining its
// validator errors and judging a repair's downgrade.
function previousResultObject(previous: string, spec: RunSpec): Record<string, unknown> | null {
  for (const candidate of parsedJsonCandidates(previous)) {
    for (const value of unwrappedCandidates(candidate, spec)) {
      const obj = coerceCandidate(value, spec)?.obj;
      if (obj && ("schema" in obj || "verdict" in obj)) return obj;
    }
  }
  return null;
}

const RED_CHECK_PAIRING_RULE =
  'A failed "before_change" red check counts only when an "after_change" entry with the same cmd passed. orch compares the two cmd strings character for character after dropping surrounding whitespace, a trailing shell comment (" # ...") and trailing " (note)" annotations; the before cmd may also end with "; <after cmd>" or " && <after cmd>" (a mutation step, then the same command). Keep notes such as the tree, commit or mutation a check ran against in "summary", not in "cmd".';

// The rule behind each validator error, stated so that the formatting call
// can fix the shape instead of reaching for the verdict: in live repairs a
// red check whose cmd carried a note ("... (module from 439227a3)") was
// "fixed" by turning completed into failed.
export function repairHints(errors: string[], previous: string, spec: RunSpec): string[] {
  const obj = previousResultObject(previous, spec);
  const hints: string[] = [];
  const add = (hint: string) => { if (!hints.includes(hint)) hints.push(hint); };
  for (const error of errors) {
    const contradiction = /^verdict \S+ contradicts (tests|commands)\[(\d+)\]/.exec(error);
    if (contradiction) {
      const [, field, index] = contradiction;
      const entries = Array.isArray(obj?.[field!]) ? (obj![field!] as unknown[]) : [];
      const entry = entries[Number(index)] as Record<string, unknown> | undefined;
      if (entry?.phase === "before_change") {
        const passing = entries
          .filter((other): other is Record<string, unknown> => Boolean(other) && typeof other === "object" && (other as Record<string, unknown>).phase !== "before_change" && commandOutcome(other as Record<string, unknown>) === "passed" && (other as Record<string, unknown>).exit_code === 0)
          .map((other) => JSON.stringify(String(other.cmd)));
        add(RED_CHECK_PAIRING_RULE);
        add(`${field}[${index}] is a before_change red check with no passing after_change entry of the same cmd. Passing after_change cmds in the previous answer: ${passing.length ? passing.slice(0, 12).join(", ") : "none"}. If one of them re-ran exactly this command, make the two cmd strings match (move the note to summary); that is a formatting fix and the verdict stays. A red check that failed before the change is not a failed required check. Only if none of them ran the same command can orch not accept the red check under a success verdict.`);
      } else if (field === "tests" && spec.role === "implementer") {
        add(`${field}[${index}] failed and is not phase "before_change". If it was a red check run on the unfixed tree, its phase is "before_change" (pairing rule above applies). If its failure was the expected outcome of a break/mutation check, it is a negative check: cmd "! <cmd>", exit_code 0, status "passed". Otherwise it is a failed required check.`);
        add(RED_CHECK_PAIRING_RULE);
      }
      continue;
    }
    const mismatch = /^(tests|commands)\[(\d+)\] is passed but exit_code (-?\d+) != expected_exit_code (-?\d+)/.exec(error);
    if (mismatch) {
      const [, field, index, code] = mismatch;
      add(spec.role === "verifier"
        ? `status must agree with exit_code: "passed" means exit_code equals expected_exit_code (default 0). For ${field}[${index}], if exit ${code} was the expected outcome of a negative test, set "expected_exit_code": ${code}; otherwise its status is "failed".`
        : `status must agree with exit_code: an implementer test is "passed" only with exit_code 0 (expected_exit_code is always 0). For ${field}[${index}], if exit ${code} was the expected outcome (a break/mutation check that must fail), report it as a negative check: cmd "! <cmd>", exit_code 0, status "passed". Otherwise its status is "failed".`);
      continue;
    }
    if (/^(tests|commands)\[\d+\] is skipped, so exit_code must be null/.test(error)) {
      add('A "skipped" check did not run and has "exit_code": null. A check that ran is "passed" or "failed" according to its exit code.');
    }
  }
  return hints;
}

function repairTaskText(spec: RunSpec, errors: string[], previous: string): string {
  const role = isRunRole(spec.role) ? spec.role : "implementer";
  const excerpt = previous.length > REPAIR_PREVIOUS_MAX_CHARS ? `${previous.slice(0, REPAIR_PREVIOUS_MAX_CHARS)}\n[truncated]` : previous;
  const hints = repairHints(errors, previous, spec);
  return [
    "Your previous final answer for this run did not validate as an orch result. Validator errors:",
    ...errors.map((error) => `- ${error}`),
    ...(hints.length ? ["", "Rules behind these errors:", ...hints.map((hint) => `- ${hint}`)] : []),
    "",
    "Return the corrected JSON object as your final answer and nothing else. This is a formatting pass, not a second attempt at the task: the previous answer is the only record of what happened, so keep every fact and the verdict (for example, do not upgrade failures, remove findings or invent evidence), and do not run tools or edit files. Fix the shape the rules above describe (cmd strings, status, exit_code, phase) before considering the verdict.",
    `Exception: if the previous answer claimed success but its own evidence shows a failed required check or an unmet acceptance item, a required check that failed means the verdict is ${JSON.stringify(ROLE_VERDICTS[role][1])}: return that verdict with the facts unchanged. A failed before_change red check is not a failed required check.`,
    `Required shape: ${ROLE_RESULT_EXAMPLE[role]}`,
    "",
    "--- previous answer ---",
    excerpt,
  ].join("\n");
}

// Spawns a built plan and writes the provider's stream to nativePath. A claude
// TUI plan runs in a pseudo-terminal (drivers/claude-tui.ts); one that never
// took its prompt has done nothing, so the same turn runs again as -p, with
// the reason in events.jsonl.
async function spawnProvider(input: {
  provider: AgentName;
  plan: ProviderExecutionPlan;
  prompt: string;
  spec: RunSpec;
  runDir: string;
  worktree: string;
  nativePath: string;
  nativeMode: "w" | "a";
}): Promise<number> {
  const { plan } = input;
  if (input.provider === "claude" && plan.claude) {
    appendDriverEvent(input.runDir, {
      type: "claude_mode",
      mode: plan.claude.mode,
      ...(plan.claude.why ? { why: plan.claude.why } : {}),
      ...(plan.claude.entrypoint ? { entrypoint: plan.claude.entrypoint } : {}),
    });
  }
  if (input.provider === "claude" && plan.claude?.mode === "tui" && plan.claude.sessionId) {
    const tui = await runClaudeTui({
      argv: plan.argv,
      env: plan.env,
      cwd: input.worktree,
      sessionId: plan.claude.sessionId,
      resumed: input.spec.provider_session_mode === "resume_exact" && Boolean(input.spec.provider_session_id),
      ephemeral: input.spec.provider_session_mode === "ephemeral",
      nativePath: input.nativePath,
      nativeMode: input.nativeMode,
      trustFolder: process.env.ORCH_CLAUDE_TUI_TRUST !== "0",
      onEvent: (event) => appendDriverEvent(input.runDir, event),
    });
    if (tui.started) return tui.code;
    appendDriverEvent(input.runDir, { type: "claude_mode", mode: "print", fallback_from: "tui", why: tui.why });
    process.stderr.write(`orch: claude interactive mode did not start (${tui.why}); running claude -p\n`);
    const printPlan = buildProviderExecutionPlan({
      provider: input.provider,
      spec: input.spec,
      runDir: input.runDir,
      worktree: input.worktree,
      prompt: input.prompt,
      claudeMode: "print",
    });
    return spawnProvider({ ...input, plan: printPlan });
  }
  const proc = Bun.spawn(plan.argv, { cwd: input.worktree, stdin: "pipe", stdout: "pipe", stderr: "inherit", env: plan.env });
  if (input.provider === "agy") proc.stdin.write(agyStdinMessage(input.prompt));
  else if (input.provider !== "omp") proc.stdin.write(input.prompt);
  proc.stdin.end();
  await pipeToFile(proc.stdout, input.nativePath, input.nativeMode);
  return proc.exited;
}

// One extra provider call that only reformats: the model gets the validator's
// own errors plus its previous answer and returns the corrected JSON. Fresh
// ephemeral session, same sandbox plan; its stream is appended to native.jsonl
// after a marker line so the run stays inspectable. Returns the provider exit
// code, or null when no plan could be built.
async function runResultRepair(input: {
  provider: AgentName;
  spec: RunSpec;
  runDir: string;
  worktree: string;
  errors: string[];
  previous: string;
}): Promise<number | null> {
  const spec: RunSpec = {
    ...input.spec,
    provider_session_mode: "ephemeral",
    provider_session_id: null,
    provider_session_name: null,
    task_text: repairTaskText(input.spec, input.errors, input.previous),
  };
  const prompt = buildPrompt(spec, input.provider);
  if (input.provider === "omp") writeFileSync(ompPromptPath(input.runDir), prompt, "utf8");
  let plan: ProviderExecutionPlan;
  try {
    plan = buildProviderExecutionPlan({ provider: input.provider, spec, runDir: input.runDir, worktree: input.worktree, prompt });
  } catch {
    return null;
  }
  const nativePath = `${input.runDir}/native.jsonl`;
  appendFileSync(nativePath, `${JSON.stringify({ type: "orch_result_repair", attempt: 1, errors: input.errors })}\n`, "utf8");
  appendDriverEvent(input.runDir, { type: "phase", phase: "result_repair_start", wait_reason: "provider_process" });
  const code = await spawnProvider({
    provider: input.provider,
    plan,
    prompt,
    spec,
    runDir: input.runDir,
    worktree: input.worktree,
    nativePath,
    nativeMode: "a",
  });
  appendDriverEvent(input.runDir, { type: "phase", phase: "result_repair_end", exit_code: code });
  return code;
}

// Best human-readable stand-in for the worker's final answer, used to preserve
// the raw output when schema extraction fails: candidates are ordered
// final-message-first, so the first non-empty one is the closest thing to the
// provider's answer.
export function rawResultText(runDir: string, spec?: RunSpec): string | null {
  for (const candidate of collectResultCandidates(runDir, spec)) {
    if (candidate.trim().length > 0) return candidate;
  }
  return null;
}

// A red check the repair round may pair by fixing cmd strings: already proven,
// or a passing after_change entry of the same answer ran a command that the
// red check's cmd contains ("REDCHECK R3 (note): node x.cjs" / "node x.cjs").
// The repaired result must still pair it strictly (validateRoleResult); this
// only keeps the gate below from treating such a red check as a failed check
// the success verdict would be hiding. With no passing after_change command
// in the red cmd there is nothing a formatting call can pair it with.
function isRepairableRedCheck(entry: Record<string, unknown>, all: readonly unknown[]): boolean {
  if (isProvenRedCheck(entry, all)) return true;
  if (entry.phase !== "before_change" || typeof entry.cmd !== "string") return false;
  const before = pairingCmd(entry.cmd);
  return all.some((other) => {
    if (!other || typeof other !== "object" || other === entry) return false;
    const item = other as Record<string, unknown>;
    if (item.phase === "before_change" || typeof item.cmd !== "string" || commandOutcome(item) !== "passed") return false;
    const after = pairingCmd(item.cmd);
    return after.length > 0 && before.includes(after);
  });
}

// A formatting call is not a second assessment. Only an explicit, parseable
// original verdict can authorize a successful repaired result. Unparseable
// answers stay failed even if the formatting model guesses a success. A move
// to the role's failure verdict is always allowed (never an upgrade): live
// repairs correctly turned "completed + failed test" into "failed", and
// rejecting that discarded the real answer for a synthetic fallback.
export function repairPreservesVerdict(previous: string, result: RoleResult, spec: RunSpec): boolean {
  if (isRunRole(spec.role) && result.verdict === ROLE_VERDICTS[spec.role][1]) return true;
  const verdicts = new Set<string>();
  const success = ["completed", "approve", "pass"].includes(result.verdict);
  for (const candidate of parsedJsonCandidates(previous)) {
    for (const value of unwrappedCandidates(candidate, spec)) {
      const obj = coerceCandidate(value, spec)?.obj;
      if (typeof obj?.verdict === "string" && ROLE_VERDICTS[spec.role].includes(obj.verdict)) verdicts.add(obj.verdict);
      if (success && obj && typeof obj.verdict === "string") {
        if (Array.isArray(obj.blocking_findings) && obj.blocking_findings.length) return false;
        for (const field of ["tests", "commands"]) {
          const entries = obj[field];
          if (Array.isArray(entries) && entries.some((entry: any, _index: number, all: unknown[]) => entry && !isRepairableRedCheck(entry, all) && (
            commandOutcome(entry) === "failed" ||
            (typeof entry.exit_code === "number" && entry.exit_code !== (entry.expected_exit_code ?? 0)) ||
            (spec.role === "verifier" && entry.status === "skipped" && entry.optional !== true)
          ))) return false;
        }
        if (Array.isArray(obj.acceptance) && obj.acceptance.some((entry: any) => entry && (
          acceptanceOutcome(entry.status) === "unmet" ||
          acceptanceOutcome(entry.status) === null ||
          (spec.role === "verifier" && acceptanceOutcome(entry.status) === "skipped" && entry.optional !== true)
        ))) return false;
      }
    }
  }
  if (verdicts.size === 1) return verdicts.has(result.verdict);
  return verdicts.size === 0 && ["failed", "fail", "request_changes"].includes(result.verdict);
}

// The verdict the provider's own (invalid) answer claimed, when exactly one
// is parseable; feeds the result_repair event's downgrade note.
export function previousVerdictOf(previous: string, spec: RunSpec): string | null {
  const verdicts = new Set<string>();
  for (const candidate of parsedJsonCandidates(previous)) {
    for (const value of unwrappedCandidates(candidate, spec)) {
      const verdict = (value as Record<string, unknown>).verdict;
      if (typeof verdict === "string" && isRunRole(spec.role) && ROLE_VERDICTS[spec.role].includes(verdict)) verdicts.add(verdict);
    }
  }
  return verdicts.size === 1 ? [...verdicts][0]! : null;
}

// Why a repair moved the verdict to the failure side. "evidence": the
// previous answer itself had a failed after-change check, a passed check with
// a non-zero exit, a failed verifier command, or an unmet acceptance item.
// "red_checks_only": its only failed checks were before_change red checks
// orch could not pair — the downgrade came from the format, not from a failed
// check of the change (4 live repairs did this), so it is flagged for the
// controller instead of passing as an ordinary failure. It is not rejected:
// that would throw the whole answer away for a synthetic failure.
export function downgradeBasis(previous: string, spec: RunSpec): "evidence" | "red_checks_only" {
  const obj = previousResultObject(previous, spec);
  if (!obj) return "evidence";
  for (const field of ["tests", "commands"]) {
    const entries = Array.isArray(obj[field]) ? (obj[field] as unknown[]) : [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      if (item.phase === "before_change") continue;
      if (commandOutcome(item) === "failed") return "evidence";
      const expected = typeof item.expected_exit_code === "number" ? item.expected_exit_code : 0;
      if (typeof item.exit_code === "number" && item.exit_code !== expected) return "evidence";
    }
  }
  if (Array.isArray(obj.acceptance) && obj.acceptance.some((item: any) => item && acceptanceOutcome(item.status) === "unmet")) return "evidence";
  if (Array.isArray(obj.blocking_findings) && obj.blocking_findings.length > 0) return "evidence";
  return "red_checks_only";
}

// An orch note on the delivered result, for roles that carry a risks list
// (implementer, researcher); other roles keep the note in events.jsonl only.
function noteOnResult(result: RoleResult, note: string): RoleResult {
  const risks = (result as { risks?: unknown }).risks;
  if (!Array.isArray(risks)) return result;
  return { ...result, risks: [...risks, note] } as RoleResult;
}

export function synthesizeResult(spec: RunSpec, summary: string): RoleResult {
  return fallbackResult({
    role: spec.role,
    run_id: spec.run_id,
    base_sha: spec.base_sha,
    head_sha: spec.base_sha,
    summary,
  });
}

export function writeResult(runDir: string, spec: RunSpec, result: RoleResult): void {
  const validation = validateRoleResult(spec.role, result);
  if (!validation.ok) {
    throw new Error(`invalid driver result: ${validation.errors.join("; ")}`);
  }
  writeJsonAtomic(`${runDir}/result.json`, result);
}

export function writeExitCode(runDir: string, code: number): void {
  writeFileSync(`${runDir}/exit_code`, `${code}\n`, "utf8");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeResearchValue(spec: RunSpec, field: "RECOMMENDATION" | "OPEN_QUESTIONS"): string | undefined {
  const revision = spec.tag.startsWith("plan-r") ? process.env[`ORCH_DRIVER_FAKE_RESEARCH_REVISION_${field}`] : undefined;
  return revision ?? process.env[`ORCH_DRIVER_FAKE_RESEARCH_${field}`];
}

function fakeResearchQuestions(spec: RunSpec): string[] {
  const raw = fakeResearchValue(spec, "OPEN_QUESTIONS");
  if (!raw) return [];
  const value = JSON.parse(raw) as unknown;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("ORCH_DRIVER_FAKE_RESEARCH[_REVISION]_OPEN_QUESTIONS must be a JSON string array");
  }
  return value;
}

// Optional fake implementer edit: writes a real file into the worktree so the
// supervisor's git/jj evidence (git-status.txt) reflects a change, letting
// composition flows (prewalk's handoff gate) exercise their host-side checks.
function fakeImplementerEdit(spec: RunSpec): string[] {
  const rel = process.env.ORCH_DRIVER_FAKE_IMPL_EDIT;
  if (!rel) return [];
  const path = `${spec.worktree}/${rel}`;
  mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  writeFileSync(path, `fake edit by ${spec.run_id}\n`, "utf8");
  return [rel];
}

const FAKE_RESEARCH_PLAN = [
  "## Destination",
  "Complete one fake worker task.",
  "",
  "## Out of scope",
  "None.",
  "",
  "## Tasks (now)",
  "### fake-task",
  "- Role: implementer",
  "- After: none",
  "- Spec: Execute the fake task without external side effects.",
  "- Acceptance:",
  "  - the fake worker reaches done",
  "",
  "## Later (not yet specified)",
  "None.",
].join("\n");

export async function maybeWriteFakeResult(runDir: string, spec: RunSpec, provider: string): Promise<boolean> {
  if (process.env.ORCH_DRIVER_FAKE_RESULT !== "1") return false;
  // Test seam: a fake write-role run leaves one file in its evidence dir, the
  // way a real worker would, so the supervisor's manifest can be checked.
  const fakeEvidence = process.env.ORCH_DRIVER_FAKE_EVIDENCE;
  if (fakeEvidence && roleHasEvidenceDir(spec.role)) {
    if (!/^[A-Za-z0-9._-]+$/.test(fakeEvidence) || fakeEvidence === "." || fakeEvidence === "..") {
      throw new Error(`ORCH_DRIVER_FAKE_EVIDENCE must be a plain file name: ${JSON.stringify(fakeEvidence)}`);
    }
    mkdirSync(runEvidenceDir(runDir), { recursive: true, mode: 0o700 });
    const line = `fake ${provider} evidence for ${spec.run_id}\n`;
    // ORCH_DRIVER_FAKE_EVIDENCE_BYTES pads the file (compaction tests).
    const padTo = Number(process.env.ORCH_DRIVER_FAKE_EVIDENCE_BYTES ?? "0");
    const body = Number.isFinite(padTo) && padTo > line.length ? line.repeat(Math.ceil(padTo / line.length)) : line;
    writeFileSync(`${runEvidenceDir(runDir)}/${fakeEvidence}`, body, "utf8");
  }
  const sleepMs = Number(process.env.ORCH_DRIVER_FAKE_SLEEP_MS ?? "0");
  if (Number.isFinite(sleepMs) && sleepMs > 0) await sleep(sleepMs);
  writeFileSync(
    `${runDir}/native.jsonl`,
    // session_id: fixed UUID so fake runs are resumable in tests (claude's
    // resume path requires a UUID; the value itself is never dereferenced).
    `${JSON.stringify({ type: "fake", provider, run_id: spec.run_id, session_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", ts: new Date().toISOString() })}\n`,
    "utf8",
  );
  writeResult(
    runDir,
    spec,
    spec.role === "reviewer"
      ? {
          schema: "orch.result/reviewer/v1",
          run_id: spec.run_id,
          verdict: "approve",
          reviews_run_id: spec.run_id,
          blocking_findings: [],
          non_blocking_findings: [],
          suggested_tests: [],
        }
      : spec.role === "controller"
        ? {
            schema: "orch.result/controller/v1",
            run_id: spec.run_id,
            verdict: "completed",
            summary: `fake ${provider} controller completed`,
            actions: [],
          }
      : spec.role === "verifier"
        ? {
            schema: "orch.result/verifier/v1",
            run_id: spec.run_id,
            verdict: "pass",
            verifies_run_id: spec.run_id,
            commands: [{ cmd: `fake ${provider} check`, exit_code: 0, status: "passed", summary: "fake check passed" }],
            acceptance: [],
          }
      : spec.role === "researcher"
        ? {
            schema: "orch.result/researcher/v1",
            run_id: spec.run_id,
            verdict: "completed",
            summary: `fake ${provider} research completed`,
            recommendation: fakeResearchValue(spec, "RECOMMENDATION") ?? FAKE_RESEARCH_PLAN,
            alternatives: [],
            sources: [],
            open_questions: fakeResearchQuestions(spec),
            risks: [],
          }
        : {
            schema: "orch.result/implementer/v1",
            run_id: spec.run_id,
            verdict: "completed",
            summary: process.env.ORCH_DRIVER_FAKE_IMPL_SUMMARY ?? `fake ${provider} completed`,
            base_sha: spec.base_sha,
            head_sha: spec.base_sha,
            changed_files: fakeImplementerEdit(spec),
            tests: [],
            acceptance: [],
            risks: [],
            rollback: "No changes made.",
          },
  );
  writeExitCode(runDir, 0);
  return true;
}

// pi/omp emit one line per streaming delta that re-embeds the accumulated state
// so far: message_update carries the partial message, tool_execution_update the
// tool call's args plus its partial result (a subagent call was seen to emit
// 10k of them, each repeating its full prompt) — O(n²) bytes per message/call
// that no reader consumes (native-events.ts normalizes message_end/turn_end/
// agent_end and tool_execution_start/end only; the end lines carry the complete
// message/result), so those lines never reach disk. Matching is structural like
// the read side: top-level JSONL events serialize their type key first.
const droppedNativeLinePrefixes = ['{"type":"message_update"', '{"type":"tool_execution_update"'].map((prefix) =>
  Buffer.from(prefix),
);

function keepsNativeLine(line: Buffer): boolean {
  return !droppedNativeLinePrefixes.some((prefix) => line.subarray(0, prefix.length).equals(prefix));
}

export async function pipeToFile(stream: ReadableStream<Uint8Array> | null, path: string, mode: "w" | "a" = "w"): Promise<void> {
  if (!stream) return;
  const fd = openSync(path, mode);
  try {
    const reader = stream.getReader();
    let pending = Buffer.alloc(0);
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      pending = pending.length === 0 ? Buffer.from(chunk.value) : Buffer.concat([pending, chunk.value]);
      let start = 0;
      for (let nl = pending.indexOf(0x0a, start); nl !== -1; nl = pending.indexOf(0x0a, start)) {
        const line = pending.subarray(start, nl + 1);
        if (keepsNativeLine(line)) writeSync(fd, line);
        start = nl + 1;
      }
      pending = pending.subarray(start);
    }
    if (pending.length > 0 && keepsNativeLine(pending)) writeSync(fd, pending);
  } finally {
    closeSync(fd);
  }
}

export interface ExecutionContext {
  provider: AgentName;
  spec: RunSpec;
  runDir: string;
  worktree: string;
  prompt?: string;
  // Dry-run previews the exact same plan (same builder, same validations) but
  // must not mutate the host: scratch dirs are not created, and the
  // not-yet-existing run dir canonicalizes via its deepest existing ancestor.
  dryRun?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  // claude only: force the mode (the driver's -p fallback after a TUI that
  // did not start) and the session id a fresh TUI run is given.
  claudeMode?: ClaudeMode;
  claudeSessionId?: string;
}

// How a claude run is started: Claude Code's interactive mode in a
// pseudo-terminal (tui, the default) or `claude -p` (print), and why it is -p.
export interface ClaudeRunPlan {
  mode: ClaudeMode;
  why: string | null;
  sessionId: string | null;
  entrypoint: string | null;
}

export interface ProviderExecutionPlan {
  argv: string[]; // final spawnable command, outer wrapper included
  sandboxEngine: SandboxEngine;
  sandboxPosture: SandboxPosture;
  profileSha256: string | null;
  providerNativeSandbox: boolean;
  evidenceDir: string | null; // ${runDir}/evidence for write roles, exported as ORCH_RUN_EVIDENCE_DIR
  env: Record<string, string>;
  claude?: ClaudeRunPlan;
}

function orchClaudeConfig(): { mode?: unknown; entrypoint?: unknown } {
  try {
    return readOrchConfig().claude ?? {};
  } catch {
    return {};
  }
}

// CLAUDE_CODE_ENTRYPOINT for claude workers: unset by default (buildWorkerEnv
// drops an inherited one), so Claude Code reports its own (`cli` for the TUI,
// `sdk-cli` for -p). ORCH_CLAUDE_ENTRYPOINT or config.json claude.entrypoint
// sets it.
export function claudeEntrypoint(env: NodeJS.ProcessEnv, configured: unknown): string | null {
  const fromEnv = env.ORCH_CLAUDE_ENTRYPOINT?.trim();
  if (fromEnv) return fromEnv;
  return typeof configured === "string" && configured.trim() ? configured.trim() : null;
}

export function buildProviderExecutionPlan(ctx: ExecutionContext): ProviderExecutionPlan {
  const plan = buildProviderExecutionPlanBase(ctx);
  if (ctx.provider !== "claude") return plan;
  const baseEnv = ctx.env ?? process.env;
  const config = orchClaudeConfig();
  const entrypoint = claudeEntrypoint(baseEnv, config.entrypoint);
  if (entrypoint) plan.env.CLAUDE_CODE_ENTRYPOINT = entrypoint;
  const prompt = ctx.prompt ?? "";
  const choice = ctx.claudeMode === "print"
    ? { mode: "print" as const, why: "the interactive mode did not start; this run is -p" }
    : claudeRunMode({ env: baseEnv, configMode: config.mode, sandboxed: plan.sandboxEngine !== "none", prompt, platform: ctx.platform });
  if (choice.mode === "print") {
    plan.claude = { mode: "print", why: choice.why, sessionId: null, entrypoint };
    return plan;
  }
  const resumed = resumedSessionId(plan.argv);
  const sessionId = resumed ?? ctx.claudeSessionId ?? crypto.randomUUID();
  plan.argv = claudeTuiArgv(plan.argv, sessionId, prompt);
  plan.claude = { mode: "tui", why: null, sessionId, entrypoint };
  return plan;
}

// Marker inherited by every descendant of a sandboxed worker. A sandboxed run
// that dispatches another sandboxed run (controller → `orch run create` →
// worker driver) would nest sandbox_apply, which macOS rejects (probe: exit
// 71); the nested driver sees the marker and fails closed with a specific
// error instead of a bare 71.
export const SEATBELT_ENV_MARKER = "ORCH_SANDBOX_ENGINE";
// Immutable host-owned run context inherited by a sandboxed controller's
// `orch ...` subprocesses. The host reconciler validates these values against
// spec.json/status.json before honoring a queued mutation.
export const ORCH_SANDBOX_RUN_ID_ENV = "ORCH_SANDBOX_RUN_ID";
export const ORCH_SANDBOX_RUN_DIR_ENV = "ORCH_SANDBOX_RUN_DIR";

// The single atomic decision point for how a provider executes: engine and
// posture, provider argv, native-sandbox opt-outs (codex bypass, claude
// settings), env redirections, and the Seatbelt wrapper are produced together,
// so a sandbox-disabling argv can never escape without its outer jail. Drivers
// spawn plan.argv with plan.env, nothing else; dry-run displays the same plan.
function buildProviderExecutionPlanBase(ctx: ExecutionContext): ProviderExecutionPlan {
  const { provider, spec, runDir, worktree } = ctx;
  const posture = sandboxPosture(spec.role);
  const env = buildWorkerEnv(ctx.env ?? process.env);
  env[ORCH_SANDBOX_RUN_ID_ENV] = spec.run_id;
  env[ORCH_SANDBOX_RUN_DIR_ENV] = runDir;
  const evidenceDir = roleHasEvidenceDir(spec.role) ? runEvidenceDir(runDir) : null;
  // The plan never touches the host (its fail-closed checks come first): run
  // create makes the dir, and runProviderDriver re-ensures it before spawning.
  if (evidenceDir) env[ORCH_RUN_EVIDENCE_DIR_ENV] = evidenceDir;
  if (scratchCopies(spec).length > 0) env[ORCH_RUN_SCRATCH_DIR_ENV] = spec.scratch_root!;
  if (spec.sandbox_engine === undefined) {
    return {
      argv: providerArgv(provider, spec, runDir, worktree, ctx.prompt ?? "", false),
      sandboxEngine: "none",
      sandboxPosture: posture,
      profileSha256: null,
      providerNativeSandbox: provider === "codex" || provider === "claude",
      evidenceDir,
      env,
    };
  }
  // A spec from a newer orch may carry an engine this build does not
  // implement; running it unsandboxed would silently drop the boundary.
  if (spec.sandbox_engine !== SEATBELT_ENGINE) {
    throw new Error(`sandbox: spec requests unsupported sandbox_engine ${JSON.stringify(spec.sandbox_engine)} (this build implements ${SEATBELT_ENGINE})`);
  }
  const fail = (stage: string, detail: string): never => {
    throw new Error(`sandbox ${SEATBELT_ENGINE} (provider=${provider} role=${spec.role} stage=${stage}): ${detail}`);
  };

  const unsupported = seatbeltUnsupportedReason(ctx.platform ?? process.platform);
  if (unsupported) fail("platform", unsupported);
  // agy keeps its login and conversation store with a local language-server
  // daemon outside any provider state dir orch knows; unverified under the
  // profile, so it fails closed instead of guessing the writable roots.
  if (provider === "agy") fail("provider", "agy is not supported under the Seatbelt engine; run it with sandbox_engine none");
  const outerEngine = env[SEATBELT_ENV_MARKER];
  if (outerEngine) {
    fail(
      "nesting",
      `already inside an orch ${outerEngine} sandbox; macOS cannot nest sandbox_apply — dispatch this run from an unsandboxed host process`,
    );
  }
  const home = env.HOME;
  if (!home) fail("paths", "HOME is not set");
  if (!existsSync(worktree)) fail("paths", `worktree does not exist: ${worktree}`);
  const canonicalHome = canonicalizePath(home!);
  const canonicalWorktree = canonicalizePath(worktree);

  // The selected provider reuses the host's real login/session state; a
  // missing state dir means "log in from a normal terminal first", not "open
  // $HOME so the provider can pick a landing spot".
  const state = providerStatePaths(provider, canonicalHome);
  for (const dir of state.dirs) {
    if (!existsSync(dir)) fail("provider-state", `${dir} not found; run \`${provider}\` interactively once to initialize it`);
  }

  // Host-owned, run-scoped scratch: the only provider-writable spot inside the
  // run dir. Formal artifacts (native.jsonl, result.json, …) stay outside it.
  const scratchDir = `${runDir}/scratch`;
  if (!ctx.dryRun) {
    mkdirSync(`${scratchDir}/tmp`, { recursive: true, mode: 0o700 });
    mkdirSync(`${scratchDir}/cache`, { recursive: true, mode: 0o700 });
  }
  const canonicalScratch = canonicalizePath(scratchDir);

  // Persistent worker cache: heavyweight tool state (Gradle home & co.) lives
  // across runs in one host-owned dir instead of cold per-run scratch or
  // ad-hoc /tmp dirs. Same fail-closed narrow-dir gate as every other grant.
  const cacheDir = workerCacheDir(env, home!);
  if (!ctx.dryRun) mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const canonicalCache = canonicalizePath(cacheDir);
  {
    const reason = narrowWritableDirReason(canonicalCache, canonicalHome, canonicalWorktree, ctx.dryRun === true);
    if (reason) fail("cache-target", `worker cache ${canonicalCache} ${reason}; refusing to grant it as a write subpath (set XDG_CACHE_HOME to a plain per-user cache dir)`);
  }

  // Config-declared extra write dirs, snapshotted into the spec at create
  // (the driver never reads live config). Re-vet each entry fail-closed:
  // orch's own config dir and state root are never grantable — a worker could
  // otherwise edit sandbox_write_dirs for future runs or forge run state —
  // and everything else passes the same narrow-dir gate as built-in grants.
  const extraWriteDirs: string[] = [];
  if ((spec.sandbox_write_dirs ?? []).length > 0) {
    const guarded: Array<[string, string]> = [
      [canonicalizePath(env.XDG_CONFIG_HOME ? `${env.XDG_CONFIG_HOME}/orch` : `${home}/.config/orch`), "orch config dir"],
      [canonicalizePath(env.XDG_STATE_HOME ? `${env.XDG_STATE_HOME}/orch` : `${home}/.local/state/orch`), "orch state root"],
    ];
    for (const raw of spec.sandbox_write_dirs!) {
      if (typeof raw !== "string" || !raw.startsWith("/")) {
        fail("config-write-dir", `sandbox_write_dirs entry is not an absolute path: ${JSON.stringify(raw)}`);
      }
      const canonical = canonicalizePath(raw);
      for (const [dir, label] of guarded) {
        if (canonical === dir || canonical.startsWith(`${dir}/`) || dir.startsWith(`${canonical}/`)) {
          fail("config-write-dir", `sandbox_write_dirs entry ${raw} overlaps the ${label} (${dir}); orch's own config/state is never grantable`);
        }
      }
      const reason = narrowWritableDirReason(canonical, canonicalHome, canonicalWorktree, ctx.dryRun === true);
      if (reason) fail("config-write-dir", `sandbox_write_dirs entry ${raw} ${reason}; refusing to grant it as a write subpath`);
      if (!extraWriteDirs.includes(canonical)) extraWriteDirs.push(canonical);
    }
  }

  // A hardlink escape needs a write-allowed path to the shared inode. Only the
  // project-write posture puts worktree paths in the allow set — plus the edge
  // case of a worktree living under the always-writable /private/tmp. Under a
  // read-only worktree every write through a hardlinked path is denied anyway,
  // so pure-analysis roles must not be blocked by build-tool hardlinks (e.g.
  // Gradle hardlinks cxx intermediates to committed jniLibs).
  const worktreeWritable = posture === "project-write"
    || canonicalWorktree === "/private/tmp"
    || canonicalWorktree.startsWith("/private/tmp/");
  if (worktreeWritable) {
    const hardlinks = findWorktreeHardlinks(canonicalWorktree);
    if (hardlinks.length > 0) {
      fail(
        "hardlink-preflight",
        `worktree files share inodes with content that may live outside the sandbox (Seatbelt is path-based and cannot stop writes through them): ${hardlinks.join(", ")} — use a hardlink-free copy of the project or stronger isolation`,
      );
    }
  }

  // Every canonical write subpath derived from provider/controller state must
  // survive the narrow-dir gate: a symlinked `~/.pi -> $HOME` or
  // `XDG_STATE_HOME -> /` would otherwise become a home/root-wide (subpath ...)
  // allow. Fail closed on the first offender instead of widening the boundary.
  const providerStateDirs = state.dirs.map(canonicalizePath);
  for (let index = 0; index < providerStateDirs.length; index += 1) {
    const dir = providerStateDirs[index]!;
    const reason = providerStateDirReason(state.dirs[index]!, dir, canonicalHome, canonicalWorktree);
    if (reason) fail("state-target", `provider state ${dir} ${reason}; refusing to grant it as a write subpath`);
  }
  const providerStateFiles = state.files.map(canonicalizePath);
  for (let index = 0; index < providerStateFiles.length; index += 1) {
    const file = providerStateFiles[index]!;
    const reason = rootLevelStateFileReason(state.files[index]!, file, canonicalHome);
    if (reason) fail("state-target", `provider state file ${file} ${reason}; refusing to grant it as a write literal`);
  }

  // Finding 5: the controller does NOT get the whole orch state root (that
  // would let it overwrite every run's spec/status/result/sandbox.json). Its
  // only writable orch area is dispatch/pending; done/ stays host-owned so the
  // controller cannot forge a result. A host-side reconciler
  // executes the queued state mutations (see src/dispatch.ts). The driver runs
  // unsandboxed, so it creates and canonicalizes the dir here.
  let orchStateDir: string | null = null;
  if (spec.role === "controller") {
    const stateRoot = env.XDG_STATE_HOME ? `${env.XDG_STATE_HOME}/orch` : `${home}/.local/state/orch`;
    const canonicalStateRoot = canonicalizePath(stateRoot);
    const dispatchDir = `${canonicalStateRoot}/dispatch`;
    const controllerPendingDir = `${dispatchDir}/pending/${spec.run_id}`;
    const controllerQueueDirs = [
      controllerPendingDir,
      `${dispatchDir}/claims/${spec.run_id}`,
      `${dispatchDir}/done/${spec.run_id}`,
    ];
    for (const dir of controllerQueueDirs) {
      const reason = exactStateDirReason(dir, canonicalizePath(dir));
      if (reason) fail("state-target", `controller dispatch dir ${dir} ${reason}; refusing to use it as a queue endpoint`);
    }
    if (!ctx.dryRun) {
      for (const dir of controllerQueueDirs) mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const dir of controllerQueueDirs) {
        const reason = exactStateDirReason(dir, canonicalizePath(dir));
        if (reason) fail("state-target", `controller dispatch dir ${dir} ${reason}; refusing to use it as a queue endpoint`);
      }
    }
    orchStateDir = controllerPendingDir;
    const reason = narrowWritableDirReason(orchStateDir, canonicalHome, canonicalWorktree, ctx.dryRun === true);
    if (reason) fail("state-target", `controller dispatch dir ${orchStateDir} ${reason}; refusing to grant it as a write subpath`);
  }

  const hostTmp = env.TMPDIR ? canonicalizePath(env.TMPDIR) : null;
  const profile = seatbeltProfile({
    posture,
    worktree: canonicalWorktree,
    scratchDir: canonicalScratch,
    providerStateDirs,
    providerStateFiles,
    hostTmpDir: hostTmp && acceptableHostTmpDir(hostTmp, canonicalHome, canonicalWorktree) ? hostTmp : null,
    orchStateDir,
    workerCacheDir: canonicalCache,
    extraWriteDirs,
    evidenceDir: evidenceDir ? canonicalizePath(evidenceDir) : null,
    // run create made the copies before the driver runs; a dry-run plans
    // paths that do not exist yet (canonicalizePath rebuilds those on the parent).
    scratchCopiesRoot: scratchCopies(spec).length > 0 ? canonicalizePath(spec.scratch_root!) : null,
    scratchCopyPaths: scratchCopies(spec).map((copy) => canonicalizePath(copy.path)),
  });

  return {
    argv: ["/usr/bin/sandbox-exec", "-p", profile, ...providerArgv(provider, spec, runDir, worktree, ctx.prompt ?? "", true)],
    sandboxEngine: SEATBELT_ENGINE,
    sandboxPosture: posture,
    profileSha256: sha256(profile),
    providerNativeSandbox: false,
    evidenceDir,
    env: {
      ...env,
      ...scratchEnv(canonicalScratch),
      // The env seam to the persistent cache grant above. Gradle cannot write
      // ~/.gradle inside the jail; without a stable home it rebuilds a cold
      // cache per run (or lands in ad-hoc /tmp dirs), dominating wall time.
      ORCH_WORKER_CACHE: canonicalCache,
      GRADLE_USER_HOME: `${canonicalCache}/gradle`,
      // Git metadata is read-only in the jail; without this, `git status`
      // tries to take the optional index lock to refresh stat data and fails.
      GIT_OPTIONAL_LOCKS: "0",
      [SEATBELT_ENV_MARKER]: SEATBELT_ENGINE,
    },
  };
}

// ---- In-run resume after a transient API error (claude, pi) ----
// A claude run that ends on a network/overload API error after its own request
// retries is not a failed task: the session is persisted (fresh_persistent /
// resume_exact) and the worktree still holds the work. The driver resumes the
// same session inside the same run — same run id, lock, evidence dir and
// timeout — with one "continue" message, instead of the controller rerunning
// from zero (2026-11-01: three ~100-call replays lost $22.7 that way).
// Usage limits are not transient: loopx/the controller resume those after the
// reset (`orch run create --resume-from`). ORCH_API_RESUME_MAX=0 disables.
export const API_RESUME_MAX_DEFAULT = 5;
export const API_RESUME_DELAY_SEC_DEFAULT = 60;
// "Connection lost mid-response" / "went to sleep mid-response": the stream broke after part of the
// answer arrived (7 TUI implementer runs on 2026-11-01..02 ended this way and were not resumed).
const API_RESUME_TRANSIENT =
  /ECONNRESET|Connection dropped|Connection error|Connection lost|mid-response|Can't reach the API|socket hang up|ETIMEDOUT|timed out|terminated|overloaded|\(429\)|Too many requests|API Error:?\s*\(?5\d\d\b|\(5\d\d\)/i;
const API_RESUME_NOT_TRANSIENT = /hit your .*limit|usage limit|Fable limit|Not logged in|prompt is too long|credit balance/i;
const SESSION_LOST = /No conversation found with session ID/;

export const API_RESUME_PROMPT = [
  "Continue. Your previous turn in this session was cut off by an API/network error; the session and every change in the worktree are intact.",
  "Pick up exactly where you stopped: check the worktree state if you need to, do not redo steps you already completed,",
  "and finish the original task, ending with the final answer it requires.",
].join(" ");

export interface ApiResumeVerdict {
  resumable: boolean;
  // the API error text of the segment's terminal result (null: none)
  error: string | null;
  // why not resumable: "no_error" | "not_transient" | "session_lost" | "no_result"
  reason: string | null;
  num_turns: number | null;
  cost_usd: number | null;
}

// Classifies one provider segment's native output (the bytes it appended).
export function apiResumeVerdict(segment: string): ApiResumeVerdict {
  let last: Record<string, any> | null = null;
  for (const line of segment.split(/\r?\n/)) {
    if (!line.includes('"result"')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && obj.type === "result") last = obj;
    } catch {
      // partial or non-JSON line: not a terminal envelope
    }
  }
  const base = {
    num_turns: typeof last?.num_turns === "number" ? last.num_turns : null,
    cost_usd: typeof last?.total_cost_usd === "number" ? last.total_cost_usd : null,
  };
  if (SESSION_LOST.test(segment)) return { resumable: false, error: SESSION_LOST.exec(segment)![0], reason: "session_lost", ...base };
  if (!last) return { resumable: false, error: null, reason: "no_result", ...base };
  if (last.is_error !== true) return { resumable: false, error: null, reason: "no_error", ...base };
  const text = typeof last.result === "string" ? last.result : Array.isArray(last.errors) ? last.errors.join("; ") : "";
  const error = text.slice(0, 300) || null;
  if (!/^\s*API Error\b/.test(text) || API_RESUME_NOT_TRANSIENT.test(text) || !API_RESUME_TRANSIENT.test(text)) {
    return { resumable: false, error, reason: "not_transient", ...base };
  }
  return { resumable: true, error, reason: null, ...base };
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function readFrom(path: string, offset: number): string {
  if (!existsSync(path)) return "";
  const buffer = readFileSync(path);
  return buffer.subarray(Math.min(offset, buffer.length)).toString("utf8");
}

function fileSize(path: string): number {
  return existsSync(path) ? readFileSync(path).length : 0;
}

// pi (and omp, same stream) report a failed model request on the assistant
// message: `stopReason: "error"` + `errorMessage`, after pi's own retries
// (`auto_retry_*`, settings.json retry) gave up. The process still exits 0, so
// without this the run is "failed: no valid result" and reruns from zero
// (2026-11-18 !1105 verifier r3: 40 min of suites lost to "Upstream error").
const PI_RESUME_TRANSIENT = new RegExp(
  `${API_RESUME_TRANSIENT.source}|Upstream error|Request timed out|fetch failed|network|\\bstream (?:closed|ended|error)|rate limit|\\b(?:500|502|503|504|529)\\b|Service Unavailable|Bad Gateway|Gateway Timeout|Internal Server Error`,
  "i",
);
const PI_RESUME_NOT_TRANSIENT = new RegExp(
  `${API_RESUME_NOT_TRANSIENT.source}|quota|insufficient|invalid api key|unauthori[sz]ed|\\b(?:401|403)\\b|forbidden|context (?:length|window)|too long|No models match|model .*not (?:found|exist)`,
  "i",
);

// Classifies one pi segment's native output: the last assistant message decides.
export function piResumeVerdict(segment: string): ApiResumeVerdict {
  let last: Record<string, any> | null = null;
  let turns = 0;
  for (const line of segment.split(/\r?\n/)) {
    if (!line.includes('"assistant"')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.type === "turn_end") turns++;
      if ((obj?.type === "message_end" || obj?.type === "turn_end") && obj.message?.role === "assistant") last = obj.message;
    } catch {
      // partial or non-JSON line
    }
  }
  const base = { num_turns: turns || null, cost_usd: null };
  if (!last) return { resumable: false, error: null, reason: "no_result", ...base };
  if (last.stopReason !== "error") return { resumable: false, error: null, reason: "no_error", ...base };
  const error = (typeof last.errorMessage === "string" ? last.errorMessage : "").slice(0, 300) || null;
  if (!error || PI_RESUME_NOT_TRANSIENT.test(error) || !PI_RESUME_TRANSIENT.test(error)) {
    return { resumable: false, error, reason: "not_transient", ...base };
  }
  return { resumable: true, error, reason: null, ...base };
}

// Providers whose sessions the driver resumes in-run after a transient API error.
const API_RESUME_PROVIDERS: ReadonlySet<AgentName> = new Set(["claude", "pi"]);

// Runs after the first provider exit; returns the exit code of the last segment.
async function resumeOnApiError(input: {
  provider: AgentName;
  spec: RunSpec;
  runDir: string;
  worktree: string;
  firstSegmentStart: number;
  firstCode: number;
}): Promise<number> {
  const { provider, spec, runDir, worktree } = input;
  let code = input.firstCode;
  if (!API_RESUME_PROVIDERS.has(provider) || spec.provider_session_mode === "ephemeral") return code;
  const classify = provider === "pi" ? piResumeVerdict : apiResumeVerdict;
  const max = envInt("ORCH_API_RESUME_MAX", API_RESUME_MAX_DEFAULT);
  const delaySec = envInt("ORCH_API_RESUME_DELAY_SEC", API_RESUME_DELAY_SEC_DEFAULT);
  const nativePath = `${runDir}/native.jsonl`;
  let segmentStart = input.firstSegmentStart;
  for (let attempt = 1; ; attempt++) {
    const verdict = classify(readFrom(nativePath, segmentStart));
    if (!verdict.resumable) {
      // Only a stop that follows a resume (or a lost session) is worth a record;
      // a run that simply succeeded or failed for another reason stays as-is.
      if (attempt > 1 || verdict.reason === "session_lost") {
        appendDriverEvent(runDir, { type: "api_resume_stopped", attempt: attempt - 1, reason: verdict.reason, error: verdict.error, exit_code: code });
      }
      return code;
    }
    if (attempt > max) {
      appendDriverEvent(runDir, { type: "api_resume_stopped", attempt: attempt - 1, reason: max === 0 ? "disabled" : "max_attempts", error: verdict.error, exit_code: code });
      return code;
    }
    const sessionId =
      (spec.provider_session_mode === "resume_exact" ? spec.provider_session_id : null) ??
      normalizeNativeText(readFileSync(nativePath, "utf8")).find((event) => event.kind === "session")?.session_id ??
      null;
    if (!sessionId) {
      appendDriverEvent(runDir, { type: "api_resume_stopped", attempt: attempt - 1, reason: "no_session_id", error: verdict.error, exit_code: code });
      return code;
    }
    appendDriverEvent(runDir, {
      type: "api_resume",
      attempt,
      max,
      delay_sec: delaySec,
      session_id: sessionId,
      error: verdict.error,
      prev_exit_code: code,
      prev_num_turns: verdict.num_turns,
      prev_cost_usd: verdict.cost_usd,
    });
    process.stderr.write(`orch: ${provider} ended on a transient API error (${verdict.error}); resuming session ${sessionId} in ${delaySec}s (attempt ${attempt}/${max})\n`);
    await sleep(delaySec * 1000);
    const resumeSpec: RunSpec = { ...spec, provider_session_mode: "resume_exact", provider_session_id: sessionId, provider_session_name: null };
    let plan: ProviderExecutionPlan;
    try {
      plan = buildProviderExecutionPlan({ provider, spec: resumeSpec, runDir, worktree, prompt: API_RESUME_PROMPT });
    } catch (error) {
      appendDriverEvent(runDir, { type: "api_resume_stopped", attempt, reason: "plan_failed", error: error instanceof Error ? error.message : String(error), exit_code: code });
      return code;
    }
    segmentStart = fileSize(nativePath);
    appendFileSync(nativePath, `${JSON.stringify({ type: "orch_api_resume", attempt, session_id: sessionId, error: verdict.error })}\n`, "utf8");
    appendDriverEvent(runDir, { type: "phase", phase: "provider_start", wait_reason: "provider_process", api_resume_attempt: attempt });
    // spawnProvider runs the TUI or -p plan (and its own -p fallback) and
    // appends this segment after the marker; segmentStart is taken before it.
    code = await spawnProvider({ provider, plan, prompt: API_RESUME_PROMPT, spec: resumeSpec, runDir, worktree, nativePath, nativeMode: "a" });
    appendDriverEvent(runDir, { type: "phase", phase: "provider_end", exit_code: code, api_resume_attempt: attempt });
  }
}

// A claude turn that ends in text only, with no result attempt, is a progress
// report, not the end of the task (Opus 5.5 prompting guide: the harness, not
// the model, decides completion). In the runs of 2026-10-28..11-12 every such
// end was a report of this kind — "the reviewer sub-agent is still running,
// I'll wait for its notification", "next message writes section 4" — and the
// formatting-only repair round then turned it into a "failed" result although
// the work was partly or fully done. So the driver resumes the same session
// inside the same run with one message that names what is missing, at most
// ORCH_AUTO_CONTINUE_MAX times (default 2, 0 disables) so a session that is
// truly stuck still ends. Only the new user message is added: the resumed argv
// is the same plan as the API resume (same model, effort, tools, system
// prompt), so the cached prefix holds. A final answer that is a result attempt
// (malformed JSON, missing fields) is not continued: the repair round fixes
// its shape. Roles: the ones that deliver a result JSON and keep a session
// (implementer, verifier, researcher).
export const AUTO_CONTINUE_MAX_DEFAULT = 2;
const AUTO_CONTINUE_ROLES: ReadonlySet<RunSpec["role"]> = new Set(["implementer", "verifier", "researcher"]);

// How many continuations a run may get; null when the run never gets one
// (provider, role or an ephemeral session).
export function autoContinueLimit(provider: AgentName, spec: Pick<RunSpec, "role" | "provider_session_mode">): number | null {
  if (provider !== "claude" || !AUTO_CONTINUE_ROLES.has(spec.role) || spec.provider_session_mode === "ephemeral") return null;
  return envInt("ORCH_AUTO_CONTINUE_MAX", AUTO_CONTINUE_MAX_DEFAULT);
}

export function autoContinuePrompt(spec: RunSpec): string {
  const role = isRunRole(spec.role) ? spec.role : "implementer";
  const failure = ROLE_VERDICTS[role][1];
  return [
    `Your last turn ended without the final answer this run needs: one JSON object with "schema": "${resultSchemaName(role)}".`,
    "orch reads a turn that ends in text only as a progress report, not as the end of the task, so the run is not finished yet.",
    "If the task is not done, continue it now; the session and the worktree are as you left them.",
    "Background tasks or sub-agents you were waiting on do not report back into this turn: read their output yourself if it exists, otherwise do that part directly.",
    `If you are blocked, say so in the result JSON: verdict "${failure}", what blocks you, and what is already done.`,
    "End this turn with the result JSON as your final answer.",
  ].join(" ");
}

// Runs after the provider (and its API resumes) ended; returns the exit code
// of the last segment.
async function continueOnMissingResult(input: {
  provider: AgentName;
  spec: RunSpec;
  runDir: string;
  worktree: string;
  code: number;
}): Promise<number> {
  const { provider, spec, runDir, worktree } = input;
  let code = input.code;
  const max = autoContinueLimit(provider, spec);
  if (max === null) return code;
  const nativePath = `${runDir}/native.jsonl`;
  const prompt = autoContinuePrompt(spec);
  for (let attempt = 1; ; attempt++) {
    // Why this segment does not get a continuation; null: it does.
    let reason: string | null = null;
    let finalTurn = "";
    const native = existsSync(nativePath) ? readFileSync(nativePath, "utf8").trimEnd() : "";
    // An exit code of zero alone cannot distinguish a finished turn from
    // a truncated stream. Require a successful terminal envelope with text.
    let last;
    try {
      last = JSON.parse(native.slice(native.lastIndexOf("\n") + 1));
    } catch {
      last = null;
    }
    if (code !== 0 || last?.is_error === true) reason = "provider_failed";
    else if (last?.type !== "result" || last.subtype !== "success" || last.is_error !== false) reason = "no_success_envelope";
    else {
      const answer = effectiveFinalAnswer(runDir, spec);
      if (!answer?.text.trim()) reason = "empty_result";
      else if (extractResultWithCoercionsFromText(answer.text, spec)) reason = "result_delivered";
      else if (looksLikeResultAttempt(answer.text, spec)) reason = "result_attempt";
      finalTurn = compactCoercionValue(answer?.text ?? "");
    }
    if (reason) {
      // Only the end of a continuation is worth a record.
      if (attempt > 1) appendDriverEvent(runDir, { type: "auto_continue_stopped", attempt: attempt - 1, reason, exit_code: code });
      return code;
    }
    if (attempt > max) {
      appendDriverEvent(runDir, { type: "auto_continue_stopped", attempt: attempt - 1, reason: max === 0 ? "disabled" : "max_attempts", final_turn_excerpt: finalTurn, exit_code: code });
      return code;
    }
    const sessionId =
      (spec.provider_session_mode === "resume_exact" ? spec.provider_session_id : null) ??
      normalizeNativeText(native).find((event) => event.kind === "session")?.session_id ??
      null;
    if (!sessionId) {
      appendDriverEvent(runDir, { type: "auto_continue_stopped", attempt: attempt - 1, reason: "no_session_id", exit_code: code });
      return code;
    }
    appendDriverEvent(runDir, { type: "auto_continue", attempt, max, session_id: sessionId, missing: "result_json", final_turn_excerpt: finalTurn });
    process.stderr.write(`orch: claude ended its turn without a result JSON; continuing session ${sessionId} (attempt ${attempt}/${max})\n`);
    const resumeSpec: RunSpec = { ...spec, provider_session_mode: "resume_exact", provider_session_id: sessionId, provider_session_name: null };
    let plan: ProviderExecutionPlan;
    try {
      plan = buildProviderExecutionPlan({ provider, spec: resumeSpec, runDir, worktree, prompt });
    } catch (error) {
      appendDriverEvent(runDir, { type: "auto_continue_stopped", attempt, reason: "plan_failed", error: error instanceof Error ? error.message : String(error), exit_code: code });
      return code;
    }
    const segmentStart = fileSize(nativePath);
    appendFileSync(nativePath, `${JSON.stringify({ type: "orch_auto_continue", attempt, session_id: sessionId })}\n`, "utf8");
    appendDriverEvent(runDir, { type: "phase", phase: "provider_start", wait_reason: "provider_process", auto_continue_attempt: attempt });
    code = await spawnProvider({ provider, plan, prompt, spec: resumeSpec, runDir, worktree, nativePath, nativeMode: "a" });
    appendDriverEvent(runDir, { type: "phase", phase: "provider_end", exit_code: code, auto_continue_attempt: attempt });
    // A continuation cut off by a transient API error is resumed like the first segment.
    code = await resumeOnApiError({ provider, spec: resumeSpec, runDir, worktree, firstSegmentStart: segmentStart, firstCode: code });
  }
}

export async function runProviderDriver(provider: AgentName, argv: string[]): Promise<number> {
  const args = parseDriverArgs(argv);
  const spec = readSpec(args.specPath);
  if (await maybeWriteFakeResult(args.runDir, spec, provider)) return 0;

  const prompt = buildPrompt(spec, provider, args.runDir);
  if (provider === "codex" && nativeSchemaEnabled()) writeResultSchemaFile(args.runDir, spec);
  if (provider === "codex") ensureCodexToolCacheDirs(spec);
  if (provider === "codex" && spec.provider_session_mode === "resume_exact" && spec.provider_session_id) {
    const baseline = readCodexBaseline(spec.provider_session_id);
    if (baseline) writeFileSync(codexBaselinePath(args.runDir), `${JSON.stringify(baseline)}\n`, "utf8");
  }
  if (provider === "omp") {
    // omp -p ignores stdin: the prompt rides an @file argument, and the quota
    // fallback chain rides a per-run config overlay (omp retry.fallbackChains).
    writeFileSync(ompPromptPath(args.runDir), prompt, "utf8");
    const { fallbacks } = ompModelChain(spec.model);
    if (fallbacks.length > 0) {
      writeFileSync(ompFallbackConfigPath(args.runDir), ompFallbackConfigYaml(fallbacks), "utf8");
    }
  }
  let plan: ProviderExecutionPlan;
  try {
    plan = buildProviderExecutionPlan({ provider, spec, runDir: args.runDir, worktree: args.worktree, prompt });
  } catch (error) {
    // Fail closed: a run whose sandbox cannot be built/applied must never
    // reach the provider. The error names engine/provider/role/stage; writing
    // result + exit_code makes the run terminally failed instead of hung.
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    writeExitCode(args.runDir, 1);
    writeResult(args.runDir, spec, synthesizeResult(spec, message));
    return 1;
  }
  if (plan.evidenceDir) mkdirSync(plan.evidenceDir, { recursive: true, mode: 0o700 });
  // Audit record of the plan actually used; the supervisor folds it into
  // status.json (the driver never writes status.json itself).
  writeJsonAtomic(`${args.runDir}/sandbox.json`, {
    sandbox_engine: plan.sandboxEngine,
    sandbox_posture: plan.sandboxPosture,
    sandbox_profile_sha256: plan.profileSha256,
    provider_native_sandbox: plan.providerNativeSandbox,
    evidence_dir: plan.evidenceDir,
  });
  appendDriverEvent(args.runDir, { type: "phase", phase: "provider_start", wait_reason: "provider_process" });
  const firstCode = await spawnProvider({
    provider,
    plan,
    prompt,
    spec,
    runDir: args.runDir,
    worktree: args.worktree,
    nativePath: `${args.runDir}/native.jsonl`,
    nativeMode: "w",
  });
  appendDriverEvent(args.runDir, { type: "phase", phase: "provider_end", exit_code: firstCode });
  const resumedCode = await resumeOnApiError({ provider, spec, runDir: args.runDir, worktree: args.worktree, firstSegmentStart: 0, firstCode });
  const code = await continueOnMissingResult({ provider, spec, runDir: args.runDir, worktree: args.worktree, code: resumedCode });
  writeExitCode(args.runDir, code);

  appendDriverEvent(args.runDir, { type: "phase", phase: "result_validation" });
  const original = rawResultText(args.runDir, spec);
  const failed = code !== 0 || providerFailed(args.runDir);
  const answer = failed ? null : effectiveFinalAnswer(args.runDir, spec);
  let extracted = failed ? null : extractResultWithCoercionsFromRunDir(args.runDir, spec);
  let note: string | null = null;
  if (answer?.source === "earlier_turn") {
    // Recorded whether or not that answer validates: the controller should
    // see that the final turn was passed over, and what it said.
    const finalTurn = compactCoercionValue(answer.finalTurn ?? "");
    appendDriverEvent(args.runDir, { type: "result_source", source: "earlier_turn", final_turn_excerpt: finalTurn });
    note = `orch: the session ended on a prose turn without a result; the result is the one it delivered in an earlier turn. Final turn: ${finalTurn}`;
  }
  // A provider that finished normally but whose answer does not validate gets
  // one repair round (ORCH_RESULT_REPAIR=0 disables it); a crashed or killed
  // provider does not, its raw output is preserved below instead.
  if (!extracted && !failed && process.env.ORCH_RESULT_REPAIR !== "0") {
    const errors = resultValidationErrors(args.runDir, spec);
    const previous = rawResultText(args.runDir, spec);
    if (previous) {
      writeFileSync(`${args.runDir}/result.original.md`, previous, "utf8");
      const repairCode = await runResultRepair({ provider, spec, runDir: args.runDir, worktree: args.worktree, errors, previous });
      const repaired = repairCode === 0 ? extractResultWithCoercionsFromRunDir(args.runDir, spec) : null;
      extracted = repaired && repairPreservesVerdict(previous, repaired.result, spec) ? repaired : null;
      const previousVerdict = previousVerdictOf(previous, spec);
      const downgraded = Boolean(extracted && previousVerdict && previousVerdict !== extracted.result.verdict);
      const basis = downgraded ? downgradeBasis(previous, spec) : null;
      appendDriverEvent(args.runDir, {
        type: "result_repair",
        attempt: 1,
        errors,
        repair_exit_code: repairCode,
        outcome: extracted ? "valid" : "invalid",
        ...(downgraded ? { verdict_downgraded: { from: previousVerdict, to: extracted!.result.verdict, basis } } : {}),
      });
      if (downgraded) {
        const change = `the result repair round changed the verdict from ${previousVerdict} to ${extracted!.result.verdict}`;
        const why = basis === "red_checks_only"
          ? "although the original answer's only failed checks were before_change red checks orch could not pair with a passing after_change of the same cmd, so the change itself may be complete"
          : "because the original answer's own evidence had a failed check or unmet acceptance item";
        note = [note, `orch: ${change} ${why}; the original answer is in result.original.md.`].filter(Boolean).join(" ");
      }
    }
  }
  if (extracted) {
    if (note) extracted = { ...extracted, result: noteOnResult(extracted.result, note) };
    writeResult(args.runDir, spec, extracted.result);
    appendResultCoercionEvent(args.runDir, extracted.coercions);
    appendDriverEvent(args.runDir, { type: "phase", phase: "delivery_complete", valid_result: true });
    return code;
  }

  // Preserve the worker's real answer even when it doesn't fit the schema —
  // in practice most runs produce a usable review that must stay reachable.
  const raw = original;
  if (raw) writeFileSync(`${args.runDir}/result.raw.md`, raw, "utf8");

  // Exit 71 under the Seatbelt wrapper is the canonical sandbox_apply failure:
  // the sandbox was not applied and the provider never ran (fail-closed).
  const sandboxApplyHint =
    plan.sandboxEngine !== "none" && code === 71 ? ` (Seatbelt sandbox_apply failed; the provider never started)` : "";
  const summary =
    code === 0 && !raw
      ? `${provider} exited 0 but produced no output; check the provider CLI auth/session (run \`${provider}\` interactively once)`
      : code === 0
        ? `${provider} did not return a valid orch result JSON; raw output saved to result.raw.md. Excerpt: ${raw!.slice(0, 400)}`
        : `${provider} exited ${code}${sandboxApplyHint}${raw ? "; raw output saved to result.raw.md" : ""}`;
  writeResult(args.runDir, spec, synthesizeResult(spec, summary));
  appendDriverEvent(args.runDir, { type: "phase", phase: "delivery_complete", valid_result: false });
  // No valid result is a failed run whatever the provider exit code claims:
  // exit 0 here would let the supervisor mark a protocol failure `done`, and
  // run-state consumers (overview, wait, retries) would read it as success.
  // The raw answer stays reachable via result.raw.md either way.
  writeExitCode(args.runDir, code || 1);
  return code || 1;
}
