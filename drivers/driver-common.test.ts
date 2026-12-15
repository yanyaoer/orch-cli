import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPrompt,
  AGY_READ_ONLY_SETTINGS,
  agyStdinMessage,
  buildProviderArgv,
  buildProviderExecutionPlan,
  buildWorkerEnv,
  builtinRunEffort,
  builtinRunModel,
  providerTakesEffort,
  CLAUDE_CONTROLLER_ALLOWED_TOOLS,
  CLAUDE_RESEARCHER_ALLOWED_TOOLS,
  CLAUDE_WRITE_ALLOWED_TOOLS,
  CODEX_RESEARCHER_MODEL,
  extractResultFromRunDir,
  extractResultFromText,
  ompFallbackConfigYaml,
  ompModelChain,
  OMP_MODEL_CHAIN,
  pipeToFile,
  resultValidationErrors,
  rawResultText,
  repairPreservesVerdict,
  runProviderDriver,
  ORCH_RUN_EVIDENCE_DIR_ENV,
  SEATBELT_ENV_MARKER,
  codexToolCacheDirs,
} from "./driver-common.ts";
import type { AgentName, RunSpec } from "../src/types.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.ORCH_NATIVE_SCHEMA;
});

// The exact-argv tests below pin session/model/posture flags; the native
// schema flags they would also carry are asserted in result-contract.test.ts.
function withoutNativeSchema(): void {
  process.env.ORCH_NATIVE_SCHEMA = "0";
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "orch-driver-common-"));
  tempDirs.push(dir);
  return dir;
}

function spec(role: RunSpec["role"], runId: string): RunSpec {
  return {
    version: 1,
    run_id: runId,
    mr: "123",
    role,
    agent: "claude",
    model: null,
    tag: role,
    provider_session_name: null,
    provider_session_id: null,
    provider_session_mode: "fresh_persistent",
    idempotency_key: runId,
    repo_key: "local/repo",
    worktree: "/tmp/repo",
    task_path: null,
    task_text: "test task",
    task_sha: "task-sha",
    base_sha: "base",
    timeout_sec: 60,
    created_at: "2026-06-19T12:00:00.000Z",
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function writeFakeCodex(binDir: string, output: unknown): void {
  const path = join(binDir, "codex");
  writeFileSync(path, `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' ${shellQuote(JSON.stringify(output))}\n`, "utf8");
  chmodSync(path, 0o755);
}

async function runFakeCodexResult(output: unknown, role: RunSpec["role"] = "reviewer"): Promise<{ runDir: string; exitCode: number }> {
  const root = tempDir();
  const runDir = join(root, "run");
  const binDir = join(root, "bin");
  const worktree = join(root, "worktree");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFakeCodex(binDir, output);

  const runSpec = spec(role, "review-coercion-event");
  const specPath = join(runDir, "spec.json");
  writeFileSync(specPath, `${JSON.stringify(runSpec, null, 2)}\n`, "utf8");

  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}:${previousPath ?? ""}`;
  try {
    const exitCode = await runProviderDriver("codex", ["--spec", specPath, "--run-dir", runDir, "--worktree", worktree]);
    return { runDir, exitCode };
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
}

function readRunEvents(runDir: string): Array<{ type?: unknown; coercions?: Array<{ field?: unknown; from?: unknown; to?: unknown }> }> {
  const path = join(runDir, "events.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("buildWorkerEnv preserves normal env and removes recursive tool settings", () => {
  const baseEnv = {
    PATH: "/usr/bin",
    HOME: "/home/orch",
    ANTHROPIC_API_KEY: "keep-auth",
    OPENAI_API_KEY: "keep-openai-auth",
    CODEX_HOME: "/home/orch/.codex",
    ORCH_DRIVER_FAKE_RESULT: "1",
    CLAUDECODE: "1",
    CLAUDE_CODE_CHILD_SESSION: "1",
    CLAUDE_CODE_SESSION_ID: "session",
    CLAUDE_CODE_ENTRYPOINT: "entry",
    CLAUDE_CODE_SSE_PORT: "1234",
    CLAUDE_CODE_AUTO_CONNECT_IDE: "true",
    MCP_CONFIG: "/tmp/mcp.json",
    CODEX_MCP_CONFIG: "/tmp/codex-mcp.json",
    ORCH_MCP_URL: "http://127.0.0.1:9999/mcp",
    GIT_DIR: "/elsewhere/.git",
    GIT_WORK_TREE: "/elsewhere",
    GIT_INDEX_FILE: "/elsewhere/.git/index",
    ORCH_DRIVER_HANDSHAKE: "1",
    EMPTY_VALUE: undefined,
  };
  const env = buildWorkerEnv(baseEnv);
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "ORCH_DRIVER_HANDSHAKE"]) expect(key in env).toBe(false);

  expect(env.PATH).toBe("/usr/bin");
  expect(env.HOME).toBe("/home/orch");
  expect(env.ANTHROPIC_API_KEY).toBe("keep-auth");
  expect(env.OPENAI_API_KEY).toBe("keep-openai-auth");
  expect(env.CODEX_HOME).toBe("/home/orch/.codex");
  expect(env.ORCH_DRIVER_FAKE_RESULT).toBe("1");
  expect(env.CLAUDE_CODE_AUTO_CONNECT_IDE).toBe("false");
  expect(env.CLAUDE_CODE_MCP_ALLOWLIST_ENV).toBe("1");
  expect("CLAUDECODE" in env).toBe(false);
  expect("CLAUDE_CODE_CHILD_SESSION" in env).toBe(false);
  expect("CLAUDE_CODE_SESSION_ID" in env).toBe(false);
  expect("CLAUDE_CODE_ENTRYPOINT" in env).toBe(false);
  expect("CLAUDE_CODE_SSE_PORT" in env).toBe(false);
  expect("MCP_CONFIG" in env).toBe(false);
  expect("CODEX_MCP_CONFIG" in env).toBe(false);
  expect("ORCH_MCP_URL" in env).toBe(false);
  expect("EMPTY_VALUE" in env).toBe(false);
  expect(baseEnv.CLAUDECODE).toBe("1");
  expect(baseEnv.MCP_CONFIG).toBe("/tmp/mcp.json");
  expect(buildWorkerEnv(env)).toEqual(env);
});

test("buildWorkerEnv replaces a fish SHELL with bash and keeps POSIX shells", () => {
  expect(buildWorkerEnv({ PATH: "/usr/bin", SHELL: "/opt/homebrew/bin/fish" }).SHELL).toBe("/bin/bash");
  expect(buildWorkerEnv({ PATH: "/usr/bin", SHELL: "/bin/zsh" }).SHELL).toBe("/bin/zsh");
  expect(buildWorkerEnv({ PATH: "/usr/bin" }).SHELL).toBeUndefined();
});

test("buildWorkerEnv strips node_modules/.bin entries from PATH", () => {
  const env = buildWorkerEnv({
    PATH: "/Users/u/node_modules/.bin:/Users/u/repo/node_modules/.bin:/usr/local/bin:/usr/bin",
  });
  expect(env.PATH).toBe("/usr/local/bin:/usr/bin");
});

test("lx verifier prompt separates red tests from required targets and requests structured blockers", () => {
  const v = spec("verifier", "lx-contract");
  for (const provider of ["codex", "pi", "agy"]) {
    const prompt = buildPrompt({ ...v, task_text: "Loopx-Verifier-Result-Rules" }, provider);
    expect(prompt).toContain("child exit code and the specific diagnostic");
    expect(prompt).toContain("failure_class:");
    expect(prompt).toContain('"blocking_findings":[]');
    expect(prompt).not.toContain('"expected_exit_code":2');
    expect(buildPrompt(v, provider)).toContain('"expected_exit_code":2');
  }
});

test("buildPrompt names schema property and forbids worktree result files", () => {
  const prompt = buildPrompt(spec("reviewer", "review-prompt"), "pi");
  expect(prompt).toContain('"schema": "orch.result/reviewer/v1"');
  expect(prompt).toContain("Do not create or edit result files in the worktree");
  expect(prompt).not.toContain("Required schema field");

  const controllerPrompt = buildPrompt(spec("controller", "control-prompt"), "claude");
  expect(controllerPrompt).toContain('"schema": "orch.result/controller/v1"');
});

test("buildPrompt demands a role-appropriate verdict from every role", () => {
  // Verdict is the only success/failure signal and can never be coerced
  // (completed and failed share identical content fields), so the prompt
  // contract is the layer that must demand it.
  const verdictLine: Record<string, string> = {
    implementer: '"completed" | "failed"',
    reviewer: '"approve" | "request_changes"',
    controller: '"completed" | "failed"',
    researcher: '"completed" | "failed"',
    verifier: '"pass" | "fail"',
  };
  for (const [role, verdicts] of Object.entries(verdictLine)) {
    const prompt = buildPrompt(spec(role as RunSpec["role"], `verdict-${role}`), "claude");
    expect(prompt).toContain(`It must also include "verdict", exactly one of: ${verdicts}.`);
    expect(prompt).toContain('Never omit "verdict".');
  }
  // Roles with a failure verdict get the honesty clause; reviewer's two
  // verdicts are both valid review outcomes, so it must not.
  expect(buildPrompt(spec("researcher", "verdict-honesty"), "claude")).toContain('Use "failed" when the task could not genuinely be completed');
  expect(buildPrompt(spec("verifier", "verdict-honesty-v"), "claude")).toContain('Use "fail" when the task could not genuinely be completed');
  expect(buildPrompt(spec("reviewer", "verdict-honesty-r"), "claude")).not.toContain("could not genuinely be completed");
});

test("buildPrompt spells out every validator-required field per role", () => {
  // Models cannot infer the field list from the schema name alone: live plan
  // runs dropped verdict, then summary. The prompt and the validator must
  // share one field list (ROLE_REQUIRED_FIELDS).
  const requiredLine: Record<string, string> = {
    implementer: '"verdict", "summary", "base_sha", "head_sha", "rollback"',
    reviewer: '"verdict"',
    controller: '"verdict", "summary"',
    researcher: '"verdict", "summary", "recommendation"',
    verifier: '"verdict"',
  };
  for (const [role, fields] of Object.entries(requiredLine)) {
    const prompt = buildPrompt(spec(role as RunSpec["role"], `fields-${role}`), "claude");
    expect(prompt).toContain(`Required top-level fields — omitting any of them fails the run: ${fields}.`);
  }
});

test("buildPrompt adds the Chinese prose rule only when the spec language is 中文", () => {
  const zhSpec: RunSpec = { ...spec("reviewer", "lang-zh"), language: "中文" };
  const zhPrompt = buildPrompt(zhSpec, "claude");
  expect(zhPrompt).toContain("必须用中文书写");
  expect(zhPrompt).toContain("代码、命令、文件路径、标识符保持原样");

  // Legacy specs without the field and any non-中文 value stay byte-identical
  // to the current english prompt.
  const plain = buildPrompt(spec("reviewer", "lang-zh"), "claude");
  expect(plain).not.toContain("中文");
  expect(buildPrompt({ ...spec("reviewer", "lang-zh"), language: "english" as unknown as "中文" }, "claude")).toBe(plain);
  expect(buildPrompt({ ...spec("reviewer", "lang-zh"), language: "chinese" as unknown as "中文" }, "claude")).toBe(plain);
});

test("buildProviderArgv keeps defaults fresh and only resumes exact sessions", () => {
  withoutNativeSchema();
  const base = spec("implementer", "impl-session");

  expect(buildProviderArgv("claude", base, "/run", "/worktree")).toEqual([
    "claude",
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "text",
    "--effort",
    "medium",
    "--allowedTools",
    CLAUDE_WRITE_ALLOWED_TOOLS,
    "--permission-mode",
    "dontAsk",
    "--add-dir",
    "/run/evidence",
  ]);
  expect(buildProviderArgv("codex", base, "/run", "/worktree")).toEqual([
    "codex",
    "exec",
    "--json",
    "--cd",
    "/worktree",
    "--output-last-message",
    "/run/last_message.txt",
    "-c",
    'service_tier="default"',
    "--sandbox",
    "workspace-write",
    "--add-dir",
    "/run/evidence",
    ...codexToolCacheDirs().flatMap((dir) => ["--add-dir", dir]),
    "-",
  ]);
  expect(buildProviderArgv("pi", { ...base, provider_session_mode: "ephemeral" }, "/run", "/worktree")).toEqual([
    "pi",
    "--model",
    "openai-codex/gpt-6-astra",
    "--thinking",
    "medium",
    "-p",
    "--mode",
    "json",
    "--no-session",
  ]);

  expect(
    buildProviderArgv(
      "claude",
      {
        ...base,
        provider_session_name: "mr123-review",
        provider_session_mode: "resume_exact",
        provider_session_id: "123e4567-e89b-12d3-a456-426614174000",
      },
      "/run",
      "/worktree",
    ),
  ).toEqual([
    "claude",
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "text",
    "--effort",
    "medium",
    "--allowedTools",
    CLAUDE_WRITE_ALLOWED_TOOLS,
    "--permission-mode",
    "dontAsk",
    "--add-dir",
    "/run/evidence",
    "--name",
    "mr123-review",
    "--resume",
    "123e4567-e89b-12d3-a456-426614174000",
  ]);
  expect(
    buildProviderArgv(
      "codex",
      { ...base, provider_session_mode: "resume_exact", provider_session_id: "thread-123" },
      "/run",
      "/worktree",
    ),
  ).toEqual(["codex", "exec", "--sandbox", "workspace-write", "--add-dir", "/run/evidence", ...codexToolCacheDirs().flatMap((dir) => ["--add-dir", dir]), "resume", "--json", "--output-last-message", "/run/last_message.txt", "-c", 'service_tier="default"', "thread-123", "-"]);
  expect(
    buildProviderArgv(
      "pi",
      { ...base, provider_session_mode: "resume_exact", provider_session_id: "pi-session" },
      "/run",
      "/worktree",
    ),
  ).toEqual(["pi", "--model", "openai-codex/gpt-6-astra", "--thinking", "medium", "-p", "--mode", "json", "--session-id", "pi-session"]);
});

test("buildProviderArgv passes explicit model overrides to supporting providers", () => {
  withoutNativeSchema();
  const base = spec("reviewer", "model-override");
  const model = "myprov/reviewer-xl";

  expect(buildProviderArgv("pi", { ...base, model, provider_session_mode: "ephemeral" }, "/run", "/worktree")).toEqual([
    "pi",
    "--model",
    model,
    "--thinking",
    "high",
    "-p",
    "--mode",
    "json",
    "--tools",
    "read,grep,find,ls",
    "--no-session",
  ]);

  expect(buildProviderArgv("claude", { ...base, model }, "/run", "/worktree")).toEqual([
    "claude",
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "text",
    "--model",
    model,
    "--effort",
    "high",
    "--permission-mode",
    "plan",
  ]);

  expect(buildProviderArgv("codex", { ...base, model }, "/run", "/worktree")).toEqual([
    "codex",
    "exec",
    "--json",
    "--cd",
    "/worktree",
    "--output-last-message",
    "/run/last_message.txt",
    "--model",
    model,
    "-c",
    'service_tier="default"',
    "--sandbox",
    "read-only",
    "-",
  ]);

  expect(
    buildProviderArgv(
      "codex",
      { ...base, model, provider_session_mode: "resume_exact", provider_session_id: "thread-123" },
      "/run",
      "/worktree",
    ),
  ).toEqual([
    "codex",
    "exec",
    "--sandbox",
    "read-only",
    "resume",
    "--json",
    "--output-last-message",
    "/run/last_message.txt",
    "--model",
    model,
    "-c",
    'service_tier="default"',
    "thread-123",
    "-",
  ]);
});

test("buildProviderArgv runs omp with the default model chain and @file prompt", () => {
  const base = spec("reviewer", "omp-review");

  expect(buildProviderArgv("omp", { ...base, provider_session_mode: "ephemeral" }, "/run", "/worktree", "do review")).toEqual([
    "omp",
    "--model",
    "openai-codex/gpt-6-astra",
    "--thinking=high",
    "--config",
    "/run/omp-fallback.yml",
    "-p",
    "--mode",
    "json",
    "--tools",
    "read,grep,glob",
    "--no-session",
    "@/run/prompt.md",
  ]);

  expect(
    buildProviderArgv(
      "omp",
      { ...base, provider_session_mode: "resume_exact", provider_session_id: "sess-123" },
      "/run",
      "/worktree",
      "do review",
    ),
  ).toEqual([
    "omp",
    "--model",
    "openai-codex/gpt-6-astra",
    "--thinking=high",
    "--config",
    "/run/omp-fallback.yml",
    "-p",
    "--mode",
    "json",
    "--tools",
    "read,grep,glob",
    "--resume",
    "sess-123",
    "@/run/prompt.md",
  ]);

  // omp is not reviewer-only: write roles launch without the read-only tool set.
  expect(
    buildProviderArgv("omp", { ...spec("implementer", "omp-impl"), provider_session_mode: "ephemeral" }, "/run", "/worktree", "build"),
  ).toEqual([
    "omp",
    "--model",
    "openai-codex/gpt-6-astra",
    "--thinking=high",
    "--config",
    "/run/omp-fallback.yml",
    "-p",
    "--mode",
    "json",
    "--no-session",
    "@/run/prompt.md",
  ]);
});

test("ompModelChain puts the requested model first and keeps the rest as quota fallbacks", () => {
  expect(ompModelChain(null)).toEqual({
    primary: "openai-codex/gpt-6-astra",
    fallbacks: ["google-antigravity/gemini-3.1-pro"],
  });
  expect(ompModelChain("google-antigravity/gemini-3.1-pro")).toEqual({
    primary: "google-antigravity/gemini-3.1-pro",
    fallbacks: ["openai-codex/gpt-6-astra"],
  });
  // A model outside the chain gets no orch overlay: omp's own config governs.
  expect(ompModelChain("openai/gpt-5.5-pro")).toEqual({
    primary: "openai/gpt-5.5-pro",
    fallbacks: [],
  });
  expect(OMP_MODEL_CHAIN).toHaveLength(2);
});

test("ompFallbackConfigYaml renders omp's native retry.fallbackChains overlay", () => {
  expect(ompFallbackConfigYaml(["google-antigravity/gemini-3.1-pro", "openai-codex/gpt-5.6"])).toBe(
    ["retry:", "  fallbackChains:", "    default:", "      - google-antigravity/gemini-3.1-pro", "      - openai-codex/gpt-5.6", ""].join(
      "\n",
    ),
  );
});

test("buildProviderArgv matches read-only posture to the reviewer role per provider", () => {
  withoutNativeSchema();
  const base = spec("reviewer", "review-posture");

  // claude reviewer runs in plan mode (read-only, no edits), escalated to opus/high effort.
  expect(buildProviderArgv("claude", base, "/run", "/worktree")).toEqual([
    "claude",
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "text",
    "--model",
    "opus",
    "--effort",
    "high",
    "--permission-mode",
    "plan",
  ]);

  // codex reviewer runs with the read-only sandbox.
  expect(buildProviderArgv("codex", base, "/run", "/worktree")).toEqual([
    "codex",
    "exec",
    "--json",
    "--cd",
    "/worktree",
    "--output-last-message",
    "/run/last_message.txt",
    "-c",
    'service_tier="default"',
    "--sandbox",
    "read-only",
    "-",
  ]);

  // pi reviewer is restricted to read-only tools.
  expect(buildProviderArgv("pi", { ...base, provider_session_mode: "ephemeral" }, "/run", "/worktree")).toEqual([
    "pi",
    "--model",
    "openai-codex/gpt-6-astra",
    "--thinking",
    "high",
    "-p",
    "--mode",
    "json",
    "--tools",
    "read,grep,find,ls",
    "--no-session",
  ]);
});

test("buildProviderArgv gives researcher a read-only web-research posture on claude and codex", () => {
  withoutNativeSchema();
  const base = spec("researcher", "research-posture");

  // claude researcher runs fable at high effort (Fable's own default; xhigh
  // is a per-run --effort); web tools ride an explicit whitelist under
  // dontAsk (plan mode would deny them headless), no Edit/Write.
  expect(buildProviderArgv("claude", base, "/run", "/worktree")).toEqual([
    "claude",
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "text",
    "--model",
    "fable",
    "--effort",
    "high",
    "--allowedTools",
    CLAUDE_RESEARCHER_ALLOWED_TOOLS,
    "--permission-mode",
    "dontAsk",
  ]);

  // codex researcher defaults to gpt-6-astra at high reasoning with native
  // web search enabled, inside the read-only sandbox.
  expect(buildProviderArgv("codex", base, "/run", "/worktree")).toEqual([
    "codex",
    "exec",
    "--json",
    "--cd",
    "/worktree",
    "--output-last-message",
    "/run/last_message.txt",
    "--model",
    CODEX_RESEARCHER_MODEL,
    "-c",
    "model_reasoning_effort=high",
    "-c",
    "tools.web_search=true",
    "-c",
    'service_tier="default"',
    "--sandbox",
    "read-only",
    "-",
  ]);

  // an explicit model override wins over the researcher default.
  const overridden = buildProviderArgv("codex", { ...base, model: "gpt-6" }, "/run", "/worktree");
  expect(overridden).toContain("gpt-6");
  expect(overridden).not.toContain(CODEX_RESEARCHER_MODEL);

  // resume keeps the researcher flags.
  expect(
    buildProviderArgv(
      "codex",
      { ...base, provider_session_mode: "resume_exact", provider_session_id: "sess-1" },
      "/run",
      "/worktree",
    ),
  ).toEqual([
    "codex",
    "exec",
    "--sandbox",
    "read-only",
    "resume",
    "--json",
    "--output-last-message",
    "/run/last_message.txt",
    "--model",
    CODEX_RESEARCHER_MODEL,
    "-c",
    "model_reasoning_effort=high",
    "-c",
    "tools.web_search=true",
    "-c",
    'service_tier="default"',
    "sess-1",
    "-",
  ]);

  // omp researcher rides the normal gemini chain with read-only tools (no web).
  expect(buildProviderArgv("omp", { ...base, provider_session_mode: "ephemeral" }, "/run", "/worktree")).toEqual([
    "omp",
    "--model",
    "openai-codex/gpt-6-astra",
    "--thinking=high",
    "--config",
    "/run/omp-fallback.yml",
    "-p",
    "--mode",
    "json",
    "--tools",
    "read,grep,glob",
    "--no-session",
    "@/run/prompt.md",
  ]);

  // pi researcher: read-only tools, high thinking, an explicit --model wins.
  expect(buildProviderArgv("pi", { ...base, provider_session_mode: "ephemeral" }, "/run", "/worktree")).toEqual([
    "pi",
    "--model",
    "openai-codex/gpt-6-astra",
    "--thinking",
    "high",
    "-p",
    "--mode",
    "json",
    "--tools",
    "read,grep,find,ls",
    "--no-session",
  ]);
  expect(
    buildProviderArgv("pi", { ...base, model: "magpie/antigravity/gemini-4-argon", provider_session_mode: "ephemeral" }, "/run", "/worktree").slice(0, 5),
  ).toEqual(["pi", "--model", "magpie/antigravity/gemini-4-argon", "--thinking", "high"]);
});

test("extractResultFromText does not restart the object scan from braces inside string literals", () => {
  // native.jsonl shape: one JSON object per line whose string payload is full
  // of braces (tool output). A scan restarted from a brace inside a string
  // runs with inverted quote state to the end of the text, so this input
  // cost O(braces × text) — about a minute — before the trailing result was
  // reached; the closed enclosing objects now rule those braces out.
  const runSpec = spec("researcher", "research-braces");
  const payload = "{ ".repeat(100);
  const lines = Array.from({ length: 2000 }, (_, i) =>
    JSON.stringify({ type: "tool_execution_end", toolCallId: `c-${i}`, result: { content: [{ type: "text", text: payload }] } }),
  );
  lines.push(
    JSON.stringify({
      schema: "orch.result/researcher/v1",
      verdict: "completed",
      summary: "compared approaches",
      recommendation: "adopt approach B",
      risks: [],
      alternatives: [],
      open_questions: [],
    }),
  );
  const started = performance.now();
  const result = extractResultFromText(lines.join("\n"), runSpec);
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(result).toMatchObject({ schema: "orch.result/researcher/v1", run_id: "research-braces", verdict: "completed" });

  // Prose with a dangling fragment: the scan restarted from the brace inside
  // "y{z" runs with inverted quote state and closes on the result's own
  // brace, but that substring is not JSON, so nothing is ruled out and the
  // result is still read.
  const prose = `Draft: {"x": "y{z\n\nFinal:\n${lines.at(-1)!.replace('"recommendation":"adopt approach B"', '"recommendation":"say \\"hi\\""')}`;
  expect(extractResultFromText(prose, runSpec)).toMatchObject({ run_id: "research-braces", recommendation: 'say "hi"' });
});

test("extractResultFromText keeps the unambiguous researcher coercions and rejects renamed deliverables", () => {
  const runSpec = spec("researcher", "research-coerce");
  // Invented run_id, verdict synonym, omitted arrays: one reading each.
  const result = extractResultFromText(
    JSON.stringify({
      schema: "orch.result/researcher/v1",
      run_id: "invented",
      verdict: "complete",
      summary: "compared approaches",
      recommendation: "adopt approach B",
      sources: ["https://example.com/doc"],
    }),
    runSpec,
  );
  expect(result).toMatchObject({
    schema: "orch.result/researcher/v1",
    run_id: "research-coerce",
    verdict: "completed",
    recommendation: "adopt approach B",
    sources: ["https://example.com/doc"],
    alternatives: [],
    open_questions: [],
    risks: [],
  });

  // The deliverable under another name is not guessed at: the result is
  // rejected and the repair round asks the model for `recommendation`.
  expect(
    extractResultFromText(
      JSON.stringify({ schema: "orch.result/researcher/v1", verdict: "completed", summary: "s", proposal: "adopt approach B" }),
      runSpec,
    ),
  ).toBeNull();
});

test("extractResultFromText rejects a researcher result without summary instead of deriving one", () => {
  // summary used to be derived from the recommendation's first prose line;
  // that guessed a headline for the model. The validator now rejects it and
  // the repair round asks for the field.
  expect(
    extractResultFromText(
      JSON.stringify({
        schema: "orch.result/researcher/v1",
        verdict: "completed",
        recommendation: "## Destination\nMR 3440 完成 claude+omp 交叉评审。",
        risks: [],
        alternatives: [],
        open_questions: [],
      }),
      spec("researcher", "research-no-summary"),
    ),
  ).toBeNull();
});

test("extractResultFromText fails closed on any missing or blank researcher verdict", () => {
  // Completed and failed require identical content fields, so a missing
  // verdict is genuinely ambiguous: coercing it to completed would let failed
  // research dispatch write-role workers (orch new gates on completed). The
  // result must be rejected, whatever the missing-value spelling.
  const researcherBody = {
    schema: "orch.result/researcher/v1",
    summary: "cross-review MR 4245",
    recommendation: "## Destination\nreview lands as one merged comment",
    risks: ["reviewers may repeat settled findings"],
    alternatives: [],
    open_questions: [],
  };
  for (const verdict of [undefined, null, "", "   "]) {
    const body = verdict === undefined ? researcherBody : { ...researcherBody, verdict };
    // Prose preamble reproduces the real plan-run failure shape.
    const text = `调研完成，以下为计划 JSON。\n\n${JSON.stringify(body)}`;
    expect(extractResultFromText(text, spec("researcher", "research-no-verdict"))).toBeNull();
  }

  // An explicit verdict extracts through the same prose preamble — failed is
  // preserved, never rewritten to completed.
  for (const verdict of ["completed", "failed"]) {
    const text = `调研完成，以下为计划 JSON。\n\n${JSON.stringify({ ...researcherBody, verdict })}`;
    expect(extractResultFromText(text, spec("researcher", `research-${verdict}`))).toMatchObject({
      schema: "orch.result/researcher/v1",
      run_id: `research-${verdict}`,
      verdict,
      recommendation: researcherBody.recommendation,
      sources: [],
    });
  }
});

test("buildProviderArgv picks claude model/effort by role", () => {
  withoutNativeSchema();
  const argv = (role: RunSpec["role"], runId: string) =>
    buildProviderArgv("claude", spec(role, runId), "/run", "/worktree");

  // reviewer escalates to opus at high effort (paired with omp's gemini as a distinct model family).
  expect(argv("reviewer", "role-reviewer")).toEqual([
    "claude",
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "text",
    "--model",
    "opus",
    "--effort",
    "high",
    "--permission-mode",
    "plan",
  ]);

  // implementer stays on the CLI default model (sonnet), medium effort.
  expect(argv("implementer", "role-implementer")).toEqual([
    "claude",
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "text",
    "--effort",
    "medium",
    "--allowedTools",
    CLAUDE_WRITE_ALLOWED_TOOLS,
    "--permission-mode",
    "dontAsk",
    "--add-dir",
    "/run/evidence",
  ]);

  // verifier stays on the CLI default model (sonnet), medium effort like the implementer.
  expect(argv("verifier", "role-verifier")).toEqual([
    "claude",
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "text",
    "--effort",
    "medium",
    "--allowedTools",
    CLAUDE_WRITE_ALLOWED_TOOLS,
    "--permission-mode",
    "dontAsk",
    "--add-dir",
    "/run/evidence",
  ]);

  expect(argv("controller", "role-controller")).toEqual([
    "claude",
    "-p",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "text",
    "--effort",
    "medium",
    "--allowedTools",
    CLAUDE_CONTROLLER_ALLOWED_TOOLS,
    "--permission-mode",
    "dontAsk",
  ]);
  expect(CLAUDE_CONTROLLER_ALLOWED_TOOLS).toContain("Bash(orch *)");
  expect(CLAUDE_CONTROLLER_ALLOWED_TOOLS).toContain("Read");
  expect(CLAUDE_CONTROLLER_ALLOWED_TOOLS).not.toMatch(/\b(?:Edit|Write|MultiEdit)\b/);
  expect(() => buildProviderArgv("codex", spec("controller", "role-controller-codex"), "/run", "/worktree")).toThrow(
    "controller role only supports claude provider",
  );
});

test("claude write roles keep guardrails: dontAsk + broad whitelist, never bypass", () => {
  // Plan A: write roles no longer disable claude's sandbox via bypassPermissions.
  for (const role of ["implementer", "verifier"] as const) {
    const argv = buildProviderArgv("claude", spec(role, `guard-${role}`), "/run", "/worktree");
    expect(argv).not.toContain("bypassPermissions");
    expect(argv).toContain("dontAsk");
    expect(argv).toContain(CLAUDE_WRITE_ALLOWED_TOOLS);
  }
  // Broad enough for real implementer/verifier work; MCP tools stay separately gated.
  const tools = CLAUDE_WRITE_ALLOWED_TOOLS.split(",");
  for (const tool of ["Edit", "Write", "MultiEdit", "Bash", "Read"]) expect(tools).toContain(tool);
});

// ---------------- sandbox execution plan (seatbelt-v1) ----------------

// Hermetic seatbelt context: fake HOME with the provider's state initialized,
// real worktree/run dirs. The plan builder checks the real
// /usr/bin/sandbox-exec, so seatbelt-path tests are darwin-only.
function seatbeltContext(role: RunSpec["role"], provider: AgentName) {
  const root = tempDir();
  const home = join(root, "home");
  const worktree = join(root, "worktree");
  const runDir = join(root, "run");
  mkdirSync(join(home, provider === "claude" ? ".claude" : `.${provider}`), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  if (provider === "claude") writeFileSync(join(home, ".claude.json"), "{}", "utf8");
  const runSpec: RunSpec = { ...spec(role, `sbx-${role}-${provider}`), agent: provider, sandbox_engine: "seatbelt-v1" };
  const env = { PATH: "/usr/bin:/bin", HOME: home, XDG_STATE_HOME: join(home, ".local", "state") };
  return { root, home, worktree, runDir, env, spec: runSpec };
}

test("engine none: plan argv matches buildProviderArgv, native sandboxes stay on", () => {
  for (const provider of ["claude", "codex", "pi", "omp"] as const) {
    const base = { ...spec("implementer", `plain-${provider}`), agent: provider };
    const plan = buildProviderExecutionPlan({
      provider,
      spec: base,
      runDir: "/run",
      worktree: "/worktree",
      // -p: buildProviderArgv is the -p argv; the TUI argv derived from it is
      // pinned in claude-tui.test.ts.
      env: { PATH: "/usr/bin", HOME: "/home/orch", ORCH_CLAUDE_MODE: "print" },
    });
    expect(plan.argv).toEqual(buildProviderArgv(provider, base, "/run", "/worktree"));
    expect(plan.sandboxEngine).toBe("none");
    expect(plan.sandboxPosture).toBe("project-write");
    expect(plan.profileSha256).toBeNull();
    // codex/claude self-sandbox natively; pi/omp never had one.
    expect(plan.providerNativeSandbox).toBe(provider === "codex" || provider === "claude");
    expect(plan.env[SEATBELT_ENV_MARKER]).toBeUndefined();
    // The sandbox-disabling argv must never appear without the outer wrapper.
    expect(plan.argv).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(plan.argv.join(" ")).not.toContain('"sandbox":{"enabled":false}');
  }
});

test("unknown sandbox_engine in the spec fails closed instead of running unsandboxed", () => {
  const base = { ...spec("implementer", "future-engine"), sandbox_engine: "seatbelt-v2" as unknown as "seatbelt-v1" };
  expect(() =>
    buildProviderExecutionPlan({ provider: "pi", spec: base, runDir: "/run", worktree: "/wt", env: { HOME: "/home/orch" } }),
  ).toThrow(/unsupported sandbox_engine/);
});

test("seatbelt requested off darwin fails closed", () => {
  const ctx = { provider: "pi" as const, spec: { ...spec("implementer", "sbx-linux"), sandbox_engine: "seatbelt-v1" as const } };
  expect(() =>
    buildProviderExecutionPlan({ ...ctx, runDir: "/run", worktree: "/wt", platform: "linux", env: { HOME: "/home/orch" } }),
  ).toThrow(/requires macOS Seatbelt/);
});

test.skipIf(process.platform !== "darwin")("seatbelt plan wraps all four providers and flips native sandboxes off atomically", () => {
  for (const provider of ["claude", "codex", "pi", "omp"] as const) {
    const { worktree, runDir, env, spec: runSpec } = seatbeltContext("implementer", provider);
    const plan = buildProviderExecutionPlan({ provider, spec: runSpec, runDir, worktree, env });
    expect(plan.argv.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"]);
    expect(plan.sandboxEngine).toBe("seatbelt-v1");
    expect(plan.providerNativeSandbox).toBe(false);
    expect(plan.profileSha256).toMatch(/^[0-9a-f]{64}$/);
    // Worker env: nested-dispatch marker plus scratch redirections.
    expect(plan.env[SEATBELT_ENV_MARKER]).toBe("seatbelt-v1");
    expect(plan.env.TMPDIR).toBe(join(realpathSync(runDir), "scratch", "tmp"));
    expect(plan.env.XDG_CACHE_HOME).toBe(join(realpathSync(runDir), "scratch", "cache"));
    expect(plan.env.GIT_OPTIONAL_LOCKS).toBe("0");
    // Host-owned scratch is created before spawn.
    expect(existsSync(join(runDir, "scratch", "tmp"))).toBe(true);

    const inner = plan.argv.slice(3);
    if (provider === "codex") {
      // Official external-sandbox mode; the last message lands in scratch, not
      // in the formal run dir.
      expect(inner).toContain("--dangerously-bypass-approvals-and-sandbox");
      expect(inner).not.toContain("--sandbox");
      expect(inner).toContain(`${runDir}/scratch/last_message.txt`);
    } else if (provider === "claude") {
      // Inner OS sandbox off; role tool permissions stay on.
      expect(inner).toContain("--settings");
      expect(inner).toContain('{"sandbox":{"enabled":false}}');
      expect(inner).toContain("dontAsk");
    } else {
      // pi/omp have no native sandbox: same argv, outer jail only.
      expect(inner).toEqual(buildProviderArgv(provider, runSpec, runDir, worktree));
    }
  }
});

test.skipIf(process.platform !== "darwin")("seatbelt profile grants the minimum write set per role and provider", () => {
  const canonical = (path: string) => realpathSync(path);
  const profileFor = (role: RunSpec["role"], provider: AgentName) => {
    const ctx = seatbeltContext(role, provider);
    const plan = buildProviderExecutionPlan({ provider, spec: ctx.spec, runDir: ctx.runDir, worktree: ctx.worktree, env: ctx.env });
    return { profile: plan.argv[2]!, planEnv: plan.env, ...ctx };
  };

  const pi = profileFor("implementer", "pi");
  expect(pi.profile).toContain("(allow default)");
  expect(pi.profile).toContain("(deny file-write*)");
  // project-write: canonical worktree writable, Git metadata re-denied last.
  expect(pi.profile).toContain(`(subpath "${canonical(pi.worktree)}")`);
  const denyBlock = pi.profile.slice(pi.profile.lastIndexOf("(deny file-write*"));
  expect(denyBlock).toContain(`(literal "${canonical(pi.worktree)}/.git")`);
  expect(denyBlock).toContain(`(subpath "${canonical(pi.worktree)}/.git")`);
  // Only the selected provider's state; scratch, /private/tmp, /dev/null.
  expect(pi.profile).toContain(`(subpath "${canonical(join(pi.home, ".pi"))}")`);
  for (const other of [".claude", ".codex", ".omp", ".config", ".npm"]) {
    expect(pi.profile).not.toContain(other);
  }
  expect(pi.profile).toContain(`(subpath "${canonical(pi.runDir)}/scratch")`);
  expect(pi.profile).toContain('(subpath "/private/tmp")');
  expect(pi.profile).toContain('(literal "/dev/null")');
  // Persistent worker cache: only the narrow orch/worker slot, never ~/.cache
  // itself, and the env seam points tools (Gradle) into it.
  const piCache = canonical(join(pi.home, ".cache", "orch", "worker"));
  expect(pi.profile).toContain(`(subpath "${piCache}")`);
  expect(pi.profile).not.toContain(`(subpath "${canonical(join(pi.home, ".cache"))}")`);
  expect(pi.planEnv.ORCH_WORKER_CACHE).toBe(piCache);
  expect(pi.planEnv.GRADLE_USER_HOME).toBe(`${piCache}/gradle`);
  // The trial implementation's broad grants must be gone.
  for (const broad of ['(subpath "/private/var/folders")', '(subpath "/dev")', "Library/Caches", "Library/Application Support", "Library/Preferences", ".local/state"]) {
    expect(pi.profile).not.toContain(broad);
  }

  // Read-only roles: no worktree write rule at all, but the persistent worker
  // cache still applies (read-only tools may need mandatory cache writes).
  const reviewer = profileFor("reviewer", "omp");
  expect(reviewer.profile).not.toContain(`(subpath "${canonical(reviewer.worktree)}")`);
  expect(reviewer.profile).toContain(`(subpath "${canonical(join(reviewer.home, ".omp"))}")`);
  expect(reviewer.profile).toContain(`(subpath "${canonical(join(reviewer.home, ".cache", "orch", "worker"))}")`);

  // claude: root-level state files are exact literals (backup may not exist yet).
  const claude = profileFor("verifier", "claude");
  expect(claude.profile).toContain(`(literal "${canonical(join(claude.home, ".claude.json"))}")`);
  expect(claude.profile).toContain(`(literal "${canonical(claude.home)}/.claude.json.backup")`);

  // controller: worktree read-only + only the narrow dispatch outbox (F5: NOT
  // the whole orch state root, which would let it overwrite every run's
  // spec/status/result/sandbox.json).
  const controller = profileFor("controller", "claude");
  expect(controller.profile).not.toContain(`(subpath "${canonical(controller.worktree)}")`);
  expect(controller.profile).toContain(`(subpath "${canonical(controller.home)}/.local/state/orch/dispatch/pending/${controller.spec.run_id}")`);
  expect(controller.profile).not.toContain(`(subpath "${canonical(controller.home)}/.local/state/orch/dispatch/done")`);
  expect(controller.profile).not.toContain(`(subpath "${canonical(controller.home)}/.local/state/orch")`);
});

// F2 at the plan level: a symlinked provider-state dir that resolves to $HOME
// must fail closed, not silently widen the profile to a home-wide write.
test.skipIf(process.platform !== "darwin")("seatbelt plan fails closed when provider state symlinks to HOME", () => {
  const ctx = seatbeltContext("implementer", "pi");
  rmSync(join(ctx.home, ".pi"), { recursive: true, force: true });
  symlinkSync(ctx.home, join(ctx.home, ".pi")); // ~/.pi -> $HOME
  expect(() =>
    buildProviderExecutionPlan({ provider: "pi", spec: ctx.spec, runDir: ctx.runDir, worktree: ctx.worktree, env: ctx.env }),
  ).toThrow(/state-target[\s\S]*(exact provider-state slot|symlink)/);
});

test.skipIf(process.platform !== "darwin")("controller queue endpoints reject aliases in pending, claims, and done", () => {
  for (const kind of ["pending", "claims", "done"] as const) {
    const ctx = seatbeltContext("controller", "claude");
    const victim = join(ctx.root, `victim-${kind}`);
    const queueRoot = join(ctx.env.XDG_STATE_HOME, "orch", "dispatch", kind);
    mkdirSync(victim, { recursive: true });
    mkdirSync(queueRoot, { recursive: true });
    symlinkSync(victim, join(queueRoot, ctx.spec.run_id));

    expect(() =>
      buildProviderExecutionPlan({ provider: "claude", spec: ctx.spec, runDir: ctx.runDir, worktree: ctx.worktree, env: ctx.env }),
    ).toThrow(/state-target[\s\S]*exact host-owned state slot/);
  }
});

test.skipIf(process.platform !== "darwin")("controller dry-run accepts missing exact queue slots without creating them", () => {
  const ctx = seatbeltContext("controller", "claude");
  const dispatch = join(ctx.env.XDG_STATE_HOME, "orch", "dispatch");
  const plan = buildProviderExecutionPlan({
    provider: "claude",
    spec: ctx.spec,
    runDir: ctx.runDir,
    worktree: ctx.worktree,
    env: ctx.env,
    dryRun: true,
  });

  expect(plan.sandboxEngine).toBe("seatbelt-v1");
  expect(plan.argv[2]).toContain(`/dispatch/pending/${ctx.spec.run_id}`);
  expect(existsSync(dispatch)).toBe(false);
});

test.skipIf(process.platform !== "darwin")("seatbelt preflight fails closed: hardlinks, missing provider state, nesting, dry-run purity", () => {
  // Pre-existing hardlink inside the worktree = probe-verified escape → fail.
  const linked = seatbeltContext("implementer", "pi");
  writeFileSync(join(linked.root, "outside.txt"), "outside", "utf8");
  linkSync(join(linked.root, "outside.txt"), join(linked.worktree, "aliased.txt"));
  expect(() =>
    buildProviderExecutionPlan({ provider: "pi", spec: linked.spec, runDir: linked.runDir, worktree: linked.worktree, env: linked.env }),
  ).toThrow(/hardlink-preflight[\s\S]*aliased\.txt/);

  // The same hardlinked worktree must NOT block a read-only role: its profile
  // never write-allows the worktree, so the shared inode stays unreachable
  // (real-world case: Gradle hardlinks cxx intermediates to committed jniLibs).
  const linkedReadOnly = seatbeltContext("reviewer", "pi");
  writeFileSync(join(linkedReadOnly.root, "outside.txt"), "outside", "utf8");
  linkSync(join(linkedReadOnly.root, "outside.txt"), join(linkedReadOnly.worktree, "aliased.txt"));
  const readOnlyPlan = buildProviderExecutionPlan({
    provider: "pi",
    spec: linkedReadOnly.spec,
    runDir: linkedReadOnly.runDir,
    worktree: linkedReadOnly.worktree,
    env: linkedReadOnly.env,
  });
  expect(readOnlyPlan.sandboxEngine).toBe("seatbelt-v1");
  expect(readOnlyPlan.sandboxPosture).toBe("read-only");

  // Config-declared sandbox_write_dirs: a vetted narrow dir is granted; orch's
  // own state root, worktree overlaps, and relative paths all fail closed.
  const extra = seatbeltContext("implementer", "pi");
  const extraDir = join(extra.root, "gradle-home");
  mkdirSync(extraDir, { recursive: true });
  const extraPlan = buildProviderExecutionPlan({
    provider: "pi",
    spec: { ...extra.spec, sandbox_write_dirs: [extraDir] },
    runDir: extra.runDir,
    worktree: extra.worktree,
    env: extra.env,
  });
  expect(extraPlan.argv[2]).toContain(`(subpath "${realpathSync(extraDir)}")`);
  for (const [bad, why] of [
    [join(extra.env.XDG_STATE_HOME, "orch"), /orch state root/],
    [join(extra.env.XDG_STATE_HOME, "orch", "dispatch"), /orch state root/],
    [extra.worktree, /overlaps the worktree/],
    ["relative/dir", /not an absolute path/],
  ] as const) {
    expect(() =>
      buildProviderExecutionPlan({
        provider: "pi",
        spec: { ...extra.spec, sandbox_write_dirs: [bad] },
        runDir: extra.runDir,
        worktree: extra.worktree,
        env: extra.env,
      }),
    ).toThrow(why);
  }

  // A worker cache resolving into the worktree (hostile/broken XDG_CACHE_HOME)
  // must fail closed instead of write-opening project paths via the cache grant.
  const badCache = seatbeltContext("implementer", "pi");
  expect(() =>
    buildProviderExecutionPlan({
      provider: "pi",
      spec: badCache.spec,
      runDir: badCache.runDir,
      worktree: badCache.worktree,
      env: { ...badCache.env, XDG_CACHE_HOME: join(badCache.worktree, "cache") },
    }),
  ).toThrow(/cache-target[\s\S]*overlaps the worktree/);

  // Provider state missing → tell the user to log in, never open $HOME.
  const uninitialized = seatbeltContext("implementer", "pi");
  rmSync(join(uninitialized.home, ".pi"), { recursive: true, force: true });
  expect(() =>
    buildProviderExecutionPlan({ provider: "pi", spec: uninitialized.spec, runDir: uninitialized.runDir, worktree: uninitialized.worktree, env: uninitialized.env }),
  ).toThrow(/provider-state.*interactively once/);

  // Already inside an orch sandbox (controller dispatching a sandboxed worker)
  // → nested sandbox_apply cannot work; fail with the specific story.
  const nested = seatbeltContext("implementer", "pi");
  expect(() =>
    buildProviderExecutionPlan({
      provider: "pi",
      spec: nested.spec,
      runDir: nested.runDir,
      worktree: nested.worktree,
      env: { ...nested.env, [SEATBELT_ENV_MARKER]: "seatbelt-v1" },
    }),
  ).toThrow(/nesting/);

  // dry-run builds the identical plan but must not mutate the host.
  const dry = seatbeltContext("implementer", "pi");
  const previewRunDir = join(dry.root, "not-created-yet", "run");
  const plan = buildProviderExecutionPlan({
    provider: "pi",
    spec: dry.spec,
    runDir: previewRunDir,
    worktree: dry.worktree,
    env: dry.env,
    dryRun: true,
  });
  expect(plan.sandboxEngine).toBe("seatbelt-v1");
  expect(existsSync(join(previewRunDir, "scratch"))).toBe(false);
});

// Helper for the real-jail tests: skip when this test process itself already
// runs inside a Seatbelt (e.g. a sandboxed verifier running `bun test`) —
// nested sandbox_apply is expected to fail there (probe: exit 71).
function insideSeatbelt(): boolean {
  if (process.env[SEATBELT_ENV_MARKER]) return true;
  if (process.platform !== "darwin") return false;
  return Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]).exitCode !== 0;
}

// Real jail test: spawns real processes under the plan's own profile.
test.skipIf(process.platform !== "darwin" || insideSeatbelt())(
  "seatbelt jail enforces the boundary for real processes",
  async () => {
    const ctx = seatbeltContext("implementer", "pi");
    const { worktree, runDir, home, env } = ctx;
    // Real repo so the Git-metadata denial is exercised end to end.
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", worktree, ...args], { env: { ...process.env } });
    Bun.spawnSync(["git", "init"], { cwd: worktree });
    writeFileSync(join(worktree, "tracked.txt"), "v1\n", "utf8");
    Bun.spawnSync(["git", "-C", worktree, "add", "."], {});
    const plan = buildProviderExecutionPlan({ provider: "pi", spec: ctx.spec, runDir, worktree, env });
    const profile = plan.argv[2]!;

    const jailed = (...argv: string[]) =>
      Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", profile, ...argv], { cwd: worktree, env: { ...process.env, ...plan.env } });
    // Exit codes must be explicit: bun's uncaught-exception reporter itself
    // breaks inside the jail and exits 0, so a bare throw is not a signal.
    const tryWrite = (path: string) =>
      jailed(
        process.execPath,
        "-e",
        `try { require("node:fs").writeFileSync(${JSON.stringify(path)}, "ok") } catch { process.exit(3) }`,
      );

    // Provider-like process starts; worktree and scratch writes succeed.
    expect(jailed(process.execPath, "--version").exitCode).toBe(0);
    expect(tryWrite(join(worktree, "inside.txt")).exitCode).toBe(0);
    expect(readFileSync(join(worktree, "inside.txt"), "utf8")).toBe("ok");
    expect(tryWrite(join(runDir, "scratch", "probe.txt")).exitCode).toBe(0);

    // Formal run artifacts are NOT provider-writable (scratch only).
    expect(tryWrite(join(runDir, "native.jsonl")).exitCode).toBe(3);

    // Outside writes are denied: fake home root, real macOS cache location
    // (a trial-implementation regression guard), and Git metadata.
    expect(tryWrite(join(home, "escape.txt")).exitCode).toBe(3);
    expect(existsSync(join(home, "escape.txt"))).toBe(false);
    const cacheProbe = `${process.env.HOME}/Library/Caches/orch_probe_${Date.now()}`;
    try {
      expect(tryWrite(cacheProbe).exitCode).toBe(3);
      expect(existsSync(cacheProbe)).toBe(false);
    } finally {
      rmSync(cacheProbe, { force: true });
    }
    expect(tryWrite(join(worktree, ".git", "escape")).exitCode).toBe(3);

    // Git reads work under GIT_OPTIONAL_LOCKS=0; git add (index.lock) fails.
    expect(jailed("git", "status", "--porcelain").exitCode).toBe(0);
    writeFileSync(join(worktree, "tracked.txt"), "v2\n", "utf8");
    expect(jailed("git", "add", "tracked.txt").exitCode).not.toBe(0);
    expect(git("status").exitCode).toBe(0);
  },
);

test("driver fails closed when the sandbox plan cannot be built: no provider spawn, failed result", async () => {
  const root = tempDir();
  const runDir = join(root, "run");
  const worktree = join(root, "worktree");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  const runSpec: RunSpec = { ...spec("implementer", "sbx-fail-closed"), sandbox_engine: "seatbelt-v1" };
  const specPath = join(runDir, "spec.json");
  writeFileSync(specPath, JSON.stringify(runSpec), "utf8");

  // Force a plan failure on any platform: the nested marker fails on darwin,
  // the platform check fails elsewhere.
  const prevMarker = process.env[SEATBELT_ENV_MARKER];
  process.env[SEATBELT_ENV_MARKER] = "seatbelt-v1";
  try {
    const exitCode = await runProviderDriver("pi", ["--spec", specPath, "--run-dir", runDir, "--worktree", worktree]);
    expect(exitCode).toBe(1);
  } finally {
    if (prevMarker === undefined) delete process.env[SEATBELT_ENV_MARKER];
    else process.env[SEATBELT_ENV_MARKER] = prevMarker;
  }
  // The provider never ran: no native stream; the result is a failed verdict
  // naming the sandbox stage.
  expect(existsSync(join(runDir, "native.jsonl"))).toBe(false);
  const result = JSON.parse(readFileSync(join(runDir, "result.json"), "utf8")) as { verdict: string; summary: string };
  expect(result.verdict).toBe("failed");
  expect(result.summary).toContain("sandbox seatbelt-v1");
});

test("extractResultFromText repairs only deviations with one reading and rejects the rest", () => {
  const reviewSpec = spec("reviewer", "review-coerce");
  // Case, invented run_id, numeric id, a bare string as a non-blocking body.
  const unambiguous = JSON.stringify({
    schema: "orch.result/reviewer/v1",
    run_id: "model-invented-id",
    verdict: "Approved",
    reviews_run_id: 42,
    blocking_findings: [],
    non_blocking_findings: ["plain string finding"],
    suggested_tests: ["already a string"],
  });
  expect(extractResultFromText(unambiguous, reviewSpec)).toMatchObject({
    run_id: "review-coerce",
    verdict: "approve",
    reviews_run_id: "42",
    non_blocking_findings: [{ body: "plain string finding" }],
    suggested_tests: ["already a string"],
  });

  // A blocking finding without id/severity/file, a body under another key,
  // an object where a string belongs: each would need a guess, so the whole
  // result is rejected and goes to the repair round.
  const guessy = [
    { blocking_findings: ["plain string finding"] },
    { non_blocking_findings: [{ id: "nb-1", severity: "low", file: "a.ts", description: "body under wrong key" }] },
    { suggested_tests: [{ id: "st-1", body: "object instead of string" }] },
  ];
  for (const deviation of guessy) {
    const text = JSON.stringify({ schema: "orch.result/reviewer/v1", verdict: "approve", reviews_run_id: "r", ...deviation });
    expect(extractResultFromText(text, reviewSpec)).toBeNull();
  }

  const controlSpec = spec("controller", "control-coerce");
  expect(
    extractResultFromText(
      JSON.stringify({ schema: "orch.result/controller/v1", run_id: "model-invented-id", verdict: "Complete", summary: "coordinated one batch", actions: ["queued worker"] }),
      controlSpec,
    ),
  ).toMatchObject({ run_id: "control-coerce", verdict: "completed", actions: ["queued worker"] });
  expect(
    extractResultFromText(
      JSON.stringify({ schema: "orch.result/controller/v1", verdict: "completed", summary: "s", actions: [{ id: "ack", summary: "acked" }] }),
      controlSpec,
    ),
  ).toBeNull();
});

test("runProviderDriver records result_coercion events for verdict synonym coercions", async () => {
  const { runDir, exitCode } = await runFakeCodexResult({
    schema: "orch.result/reviewer/v1",
    run_id: "model-invented-id",
    verdict: "approved",
    reviews_run_id: "impl-a",
    blocking_findings: [],
    non_blocking_findings: [],
    suggested_tests: [],
  });

  expect(exitCode).toBe(0);
  const events = readRunEvents(runDir);
  const coercionEvent = events.find((event) => event.type === "result_coercion");
  expect(coercionEvent?.coercions?.some((coercion) => coercion.field === "verdict" && coercion.from === "approved" && coercion.to === "approve")).toBe(
    true,
  );
});

test("runProviderDriver does not record result_coercion events for conforming results", async () => {
  const { runDir, exitCode } = await runFakeCodexResult({
    schema: "orch.result/reviewer/v1",
    run_id: "review-coercion-event",
    verdict: "approve",
    reviews_run_id: "impl-a",
    blocking_findings: [],
    non_blocking_findings: [],
    suggested_tests: [],
  });

  expect(exitCode).toBe(0);
  expect(readRunEvents(runDir).some((event) => event.type === "result_coercion")).toBe(false);
});

test("runProviderDriver exits nonzero when a zero-exit provider returns no valid result", async () => {
  // Codex-review B1: provider exits 0 with a schema-complete researcher
  // answer that omits verdict. The driver must fail the run (nonzero exit so
  // the supervisor marks it failed, never done), write the failed fallback,
  // and preserve the raw answer.
  const { runDir, exitCode } = await runFakeCodexResult(
    {
      schema: "orch.result/researcher/v1",
      summary: "Repository access failed",
      recommendation: "## Destination\ngeneric ungrounded plan",
      risks: ["plan was not grounded in live code"],
      alternatives: [],
      sources: [],
      open_questions: [],
    },
    "researcher",
  );

  expect(exitCode).toBe(1);
  const result = JSON.parse(readFileSync(join(runDir, "result.json"), "utf8"));
  expect(result.verdict).toBe("failed");
  expect(result.summary).toContain("did not return a valid orch result JSON");
  expect(readFileSync(join(runDir, "result.raw.md"), "utf8")).toContain("generic ungrounded plan");
});

test("rawResultText returns the final-message candidate and null when empty", () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "native.jsonl"),
    `${JSON.stringify({ type: "result", result: "final prose answer without JSON" })}\n`,
    "utf8",
  );
  expect(rawResultText(dir)).toBe("final prose answer without JSON");

  const empty = tempDir();
  writeFileSync(join(empty, "native.jsonl"), "", "utf8");
  expect(rawResultText(empty)).toBeNull();
});

test("extractResultFromText coerces a flattened findings list and omitted empty arrays", () => {
  // Observed live from omp/gemini: one `findings` list instead of the two
  // schema arrays, and empty arrays plus reviews_run_id omitted entirely.
  const text = JSON.stringify({
    schema: "orch.result/reviewer/v1",
    verdict: "approve",
    findings: [],
  });
  expect(extractResultFromText(text, spec("reviewer", "flat-approve"))).toEqual({
    schema: "orch.result/reviewer/v1",
    run_id: "flat-approve",
    verdict: "approve",
    reviews_run_id: "",
    blocking_findings: [],
    non_blocking_findings: [],
    suggested_tests: [],
  });

  const withFinding = JSON.stringify({
    schema: "orch.result/reviewer/v1",
    verdict: "request_changes",
    findings: [{ id: "F1", severity: "high", file: "src/pager.ts:8", body: "off-by-one in pager" }],
  });
  expect(extractResultFromText(withFinding, spec("reviewer", "flat-findings"))).toMatchObject({
    verdict: "request_changes",
    // Flattened findings surface as blocking so nothing is dropped.
    blocking_findings: [{ id: "F1", severity: "high", file: "src/pager.ts:8", body: "off-by-one in pager" }],
    non_blocking_findings: [],
  });
  // A flattened blocking finding missing id/severity/file is not defaulted
  // to "unspecified" any more: rejected, repaired by the model.
  expect(
    extractResultFromText(
      JSON.stringify({ schema: "orch.result/reviewer/v1", verdict: "request_changes", findings: [{ body: "off-by-one in pager" }] }),
      spec("reviewer", "flat-findings-bare"),
    ),
  ).toBeNull();

  // An approving reviewer's flattened findings are non-blocking nits: routing
  // them to blocking would flip the downstream suggestion to rework.
  const approvedNits = JSON.stringify({
    schema: "orch.result/reviewer/v1",
    verdict: "approve",
    findings: [{ body: "naming nit in pager" }],
  });
  expect(extractResultFromText(approvedNits, spec("reviewer", "flat-nits"))).toMatchObject({
    verdict: "approve",
    blocking_findings: [],
    non_blocking_findings: [{ body: "naming nit in pager" }],
  });
});

test("extractResultFromRunDir parses multi-line plain-text JSON", () => {
  const runDir = tempDir();
  const result = {
    schema: "orch.result/reviewer/v1",
    run_id: "plain-review",
    verdict: "approve",
    reviews_run_id: "plain-review",
    blocking_findings: [],
    non_blocking_findings: [],
    suggested_tests: [],
  };
  // A plain-text provider may print pretty-printed JSON spanning multiple
  // lines (no native event wrapper); the whole stream is tried as one candidate.
  writeFileSync(join(runDir, "native.jsonl"), `Here is the review:\n${JSON.stringify(result, null, 2)}\n`);

  expect(extractResultFromRunDir(runDir, spec("reviewer", "plain-review"))).toEqual(result);
});

test("extractResultFromRunDir preserves codex agent_message extraction", () => {
  const runDir = tempDir();
  const result = {
    schema: "orch.result/implementer/v1",
    run_id: "impl-codex",
    verdict: "completed",
    summary: "codex native result",
    base_sha: "base",
    head_sha: "head",
    changed_files: ["src/orch.ts"],
    tests: [],
    acceptance: [],
    risks: [],
    rollback: "revert the codex change",
  };
  writeFileSync(
    join(runDir, "native.jsonl"),
    `${JSON.stringify({ item: { type: "agent_message", text: JSON.stringify(result) } })}\n`,
    "utf8",
  );

  expect(extractResultFromRunDir(runDir, spec("implementer", "impl-codex"))).toEqual(result);
});

test("extractResultFromRunDir reads claude stream-json result and assistant text events", () => {
  const resultRunDir = tempDir();
  const reviewer = {
    schema: "orch.result/reviewer/v1",
    run_id: "review-claude",
    verdict: "approve",
    reviews_run_id: "impl-a",
    blocking_findings: [],
    non_blocking_findings: [],
    suggested_tests: ["bun test"],
  };
  const assistantFallback = {
    ...reviewer,
    verdict: "request_changes",
    blocking_findings: [{ id: "assistant-fallback", severity: "blocking", file: "x", body: "wrong candidate" }],
  };
  writeFileSync(
    join(resultRunDir, "native.jsonl"),
    [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: JSON.stringify(assistantFallback) }] } }),
      JSON.stringify({ type: "result", result: `native claude output\n${JSON.stringify(reviewer)}` }),
      "",
    ].join("\n"),
    "utf8",
  );
  expect(extractResultFromRunDir(resultRunDir, spec("reviewer", "review-claude"))).toEqual(reviewer);

  const assistantRunDir = tempDir();
  const verifier = {
    schema: "orch.result/verifier/v1",
    run_id: "verify-claude",
    verdict: "pass",
    verifies_run_id: "impl-a",
    commands: [{ cmd: "bun test", exit_code: 0, summary: "passed" }],
    acceptance: [{ id: "native-assistant", status: "pass" }],
  };
  writeFileSync(
    join(assistantRunDir, "native.jsonl"),
    `${JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Here is the verifier result:" },
          { type: "tool_use", name: "ignored" },
          { type: "text", text: JSON.stringify(verifier) },
        ],
      },
    })}\n`,
    "utf8",
  );
  expect(extractResultFromRunDir(assistantRunDir, spec("verifier", "verify-claude"))).toEqual(verifier);
});

test("extractResultFromRunDir reads pi message_end assistant text events", () => {
  const runDir = tempDir();
  const reviewer = {
    schema: "orch.result/reviewer/v1",
    run_id: "review-pi",
    verdict: "approve",
    reviews_run_id: "impl-a",
    blocking_findings: [],
    non_blocking_findings: [{ id: "pi-note", body: "parsed from pi native output" }],
    suggested_tests: ["bun test"],
  };
  writeFileSync(
    join(runDir, "native.jsonl"),
    [
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", text: "ignore this" },
            { type: "text", text: "```json\n" + JSON.stringify(reviewer) + "\n```" },
          ],
        },
      }),
      JSON.stringify({
        type: "turn_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "```json\n" + JSON.stringify(reviewer) + "\n```" }],
        },
      }),
      "",
    ].join("\n"),
    "utf8",
  );

  expect(extractResultFromRunDir(runDir, spec("reviewer", "review-pi"))).toEqual(reviewer);
});

// Locks the candidate precedence of the normalizer-backed extraction: the
// claude final message beats assistant/codex decoys, and raw candidates from
// non-object JSON lines are tried but never accepted as results.
test("extractResultFromRunDir prefers the claude final message in a mixed native stream", () => {
  const runDir = tempDir();
  const winner = {
    schema: "orch.result/reviewer/v1",
    run_id: "review-mixed",
    verdict: "approve",
    reviews_run_id: "impl-a",
    blocking_findings: [],
    non_blocking_findings: [],
    suggested_tests: [],
  };
  const decoy = { ...winner, verdict: "request_changes" };
  writeFileSync(
    join(runDir, "native.jsonl"),
    [
      "[1, 2, 3]",
      "plain text noise, not JSON",
      JSON.stringify({ type: "reasoning_delta", delta: "stream noise" }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: JSON.stringify(decoy) }] },
      }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(decoy) } }),
      JSON.stringify({ type: "result", result: JSON.stringify(winner) }),
      "",
    ].join("\n"),
    "utf8",
  );

  expect(extractResultFromRunDir(runDir, spec("reviewer", "review-mixed"))).toEqual(winner);
});

test("extractResultFromRunDir reads pi agent_end messages", () => {
  const runDir = tempDir();
  const reviewer = {
    schema: "orch.result/reviewer/v1",
    run_id: "review-pi-agent-end",
    verdict: "approve",
    reviews_run_id: "impl-a",
    blocking_findings: [],
    non_blocking_findings: [{ body: "parsed from pi agent_end messages" }],
    suggested_tests: ["bun test"],
  };
  writeFileSync(
    join(runDir, "native.jsonl"),
    `${JSON.stringify({
      type: "agent_end",
      messages: [
        { role: "user", content: [{ type: "text", text: "ignored" }] },
        { role: "assistant", content: [{ type: "text", text: JSON.stringify(reviewer) }] },
      ],
    })}\n`,
    "utf8",
  );

  expect(extractResultFromRunDir(runDir, spec("reviewer", "review-pi-agent-end"))).toEqual(reviewer);
});

test("extractResultFromRunDir accepts schema-key and partial reviewer wrappers", () => {
  const runDir = tempDir();
  const reviewer = {
    verdict: "approve",
    blocking_findings: [],
    non_blocking_findings: [],
    suggested_tests: ["bun test"],
  };
  const expected = {
    schema: "orch.result/reviewer/v1",
    run_id: "review-codex",
    reviews_run_id: "",
    ...reviewer,
  };
  writeFileSync(
    join(runDir, "native.jsonl"),
    `${JSON.stringify({ item: { type: "agent_message", text: JSON.stringify({ "orch.result/reviewer/v1": reviewer }) } })}\n`,
    "utf8",
  );

  expect(extractResultFromRunDir(runDir, spec("reviewer", "review-codex"))).toEqual(expected);
  const worktree = tempDir();
  writeFileSync(join(worktree, "reviewer-result.json"), JSON.stringify({ "orch.result/reviewer/v1": reviewer }), "utf8");
  expect(extractResultFromRunDir(tempDir(), { ...spec("reviewer", "review-codex"), worktree })).toBeNull();
  expect(extractResultFromText(JSON.stringify({ result: reviewer }), spec("reviewer", "review-codex"))).toEqual(expected);
  expect(extractResultFromText(JSON.stringify({ schema: "orch.result/reviewer/v1", run_id: "review-codex", ...reviewer }), spec("reviewer", "review-codex"))).toEqual(expected);
  expect(extractResultFromText(JSON.stringify({ metadata: reviewer }), spec("reviewer", "review-codex"))).toBeNull();
  // A model-invented run_id no longer rejects the result: candidates only come
  // from this run's own stream, so the spec's run_id is authoritative.
  expect(
    extractResultFromText(JSON.stringify({ schema: "orch.result/reviewer/v1", run_id: "old-run", ...reviewer }), spec("reviewer", "review-codex")),
  ).toEqual(expected);
});

test("extractResultFromRunDir accepts claude final text with prose before result JSON", () => {
  const runDir = tempDir();
  const verifier = {
    schema: "orch.result/verifier/v1",
    run_id: "verify-claude-prose",
    verdict: "pass",
    verifies_run_id: "impl-a",
    commands: [{ cmd: "bun test drivers/driver-common.test.ts", exit_code: 0, summary: "passed" }],
    acceptance: [{ id: "result-extraction", status: "pass" }],
  };
  writeFileSync(
    join(runDir, "native.jsonl"),
    `${JSON.stringify({
      type: "result",
      result: `I checked the implementation first {not JSON}.\n${JSON.stringify(verifier)}\nNo further notes.`,
    })}\n`,
    "utf8",
  );

  expect(extractResultFromRunDir(runDir, spec("verifier", "verify-claude-prose"))).toEqual(verifier);
});

test("a fenced gemini-style result with finding/scenario prose is rejected and the validator names the missing body", () => {
  // Observed live from omp/gemini: the whole result inside a ```json fence,
  // findings carrying finding (title) + scenario (detail) instead of body.
  // Joining title and detail used to be guessed here; now the repair round
  // hands the model the validator's errors instead.
  const raw = [
    "```json",
    JSON.stringify(
      {
        schema: "orch.result/reviewer/v1",
        verdict: "request_changes",
        blocking_findings: [
          { severity: "critical", file: "src/x.ts:1", finding: "Broken cooldown", scenario: "When X flaps, Y alerts forever." },
        ],
        non_blocking_findings: [{ severity: "low", file: "src/y.ts:2", finding: "Doc gap", scenario: "Z is undocumented." }],
        suggested_tests: [],
        reviews_run_id: "review-fenced",
      },
      null,
      2,
    ),
    "```",
    "",
  ].join("\n");
  const runSpec = spec("reviewer", "review-fenced");
  expect(extractResultFromText(raw, runSpec)).toBeNull();

  const runDir = join(tempDir(), "run");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "last_message.txt"), raw, "utf8");
  expect(resultValidationErrors(runDir, runSpec)).toEqual([
    "blocking_findings[0].body is required",
    "blocking_findings[0].id is required",
    "non_blocking_findings[0].body is required",
  ]);
  writeFileSync(join(runDir, "last_message.txt"), "I could not finish the review.", "utf8");
  expect(resultValidationErrors(runDir, runSpec)).toEqual(["no JSON object was found in the final answer"]);
});

test("runProviderDriver runs one repair round with the validator's errors and accepts the corrected answer", async () => {
  // Fake codex: first call answers with a finding under the wrong key, the
  // repair call (recognized by the state file the first call left behind)
  // answers with the corrected object.
  const root = tempDir();
  const runDir = join(root, "run");
  const binDir = join(root, "bin");
  const worktree = join(root, "worktree");
  for (const dir of [runDir, binDir, worktree]) mkdirSync(dir, { recursive: true });
  const stateFile = join(root, "first-call-done");
  const invalid = JSON.stringify({ schema: "orch.result/reviewer/v1", verdict: "request_changes", reviews_run_id: "impl-1", blocking_findings: [{ id: "F1", severity: "high", file: "a.ts:1", finding: "Broken cooldown" }] });
  const valid = JSON.stringify({ schema: "orch.result/reviewer/v1", verdict: "request_changes", reviews_run_id: "impl-1", blocking_findings: [{ id: "F1", severity: "high", file: "a.ts:1", body: "Broken cooldown" }], non_blocking_findings: [], suggested_tests: [] });
  writeFileSync(
    join(binDir, "codex"),
    [
      "#!/bin/sh",
      "prompt=$(cat)",
      `if [ -e ${shellQuote(stateFile)} ]; then`,
      // The repair prompt must carry the validator's error and the previous answer.
      `  printf '%s' "$prompt" | grep -q 'blocking_findings\\[0\\].body is required' || exit 9`,
      `  printf '%s' "$prompt" | grep -q 'Broken cooldown' || exit 9`,
      `  printf '%s\\n' ${shellQuote(valid)}`,
      "else",
      `  : > ${shellQuote(stateFile)}`,
      `  printf '%s\\n' ${shellQuote(invalid)}`,
      "fi",
    ].join("\n") + "\n",
    "utf8",
  );
  chmodSync(join(binDir, "codex"), 0o755);
  const runSpec = spec("reviewer", "review-repair");
  const specPath = join(runDir, "spec.json");
  writeFileSync(specPath, `${JSON.stringify(runSpec, null, 2)}\n`, "utf8");
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}:${previousPath ?? ""}`;
  try {
    const exitCode = await runProviderDriver("codex", ["--spec", specPath, "--run-dir", runDir, "--worktree", worktree]);
    expect(exitCode).toBe(0);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
  expect(JSON.parse(readFileSync(join(runDir, "result.json"), "utf8"))).toMatchObject({
    run_id: "review-repair",
    verdict: "request_changes",
    blocking_findings: [{ id: "F1", body: "Broken cooldown" }],
  });
  const repair = readRunEvents(runDir).find((event) => event.type === "result_repair") as { errors?: string[]; outcome?: string } | undefined;
  expect(repair?.outcome).toBe("valid");
  expect(repair?.errors).toEqual(["blocking_findings[0].body is required"]);
  // The repair stream is appended after a marker so the run stays inspectable.
  expect(readFileSync(join(runDir, "native.jsonl"), "utf8")).toContain('{"type":"orch_result_repair","attempt":1');
});

test("pipeToFile drops message_update and tool_execution_update lines, including ones split across chunks", async () => {
  const kept1 = '{"type":"session","session_id":"s-1"}\n';
  const droppedWhole = `{"type":"message_update","assistantMessageEvent":{"partial":"${"x".repeat(50)}"}}\n`;
  const droppedSplit = `{"type":"message_update","assistantMessageEvent":{"partial":"${"y".repeat(50)}"}}\n`;
  const keptStart = '{"type":"tool_execution_start","toolCallId":"c-1","toolName":"bash","args":{"command":"ls"}}\n';
  const droppedTool = `{"type":"tool_execution_update","toolCallId":"c-1","toolName":"bash","args":{"command":"ls"},"partialResult":{"content":[{"type":"text","text":"${"z".repeat(50)}"}]}}\n`;
  // The sibling end line shares all but the last word of the prefix and must stay.
  const keptEnd = '{"type":"tool_execution_end","toolCallId":"c-1","toolName":"bash","result":{"content":[{"type":"text","text":"a\\nb"}]}}\n';
  const kept2 = '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}\n';
  const keptTail = "plain trailing line without newline";

  const encoder = new TextEncoder();
  const half = Math.floor(droppedSplit.length / 2);
  const chunks = [
    kept1 + droppedWhole,
    droppedSplit.slice(0, 10),
    droppedSplit.slice(10, half),
    droppedSplit.slice(half) + keptStart + droppedTool,
    // Split inside the type key, before the prefix is decidable.
    droppedTool.slice(0, 20),
    droppedTool.slice(20) + keptEnd + kept2,
    keptTail,
  ].map((part) => encoder.encode(part));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

  const path = join(tempDir(), "native.jsonl");
  await pipeToFile(stream, path);
  expect(readFileSync(path, "utf8")).toBe(kept1 + keptStart + keptEnd + kept2 + keptTail);
});

const deliveryResult = {
  schema: "orch.result/reviewer/v1", run_id: "delivery", verdict: "approve",
  reviews_run_id: "impl", blocking_findings: [], non_blocking_findings: [], suggested_tests: [],
};
const piAnswer = (text: string, stopReason = "stop") => ({ type: "message_end", message: {
  role: "assistant", stopReason, content: [{ type: "text", text }],
} });

test("latest Pi answer wins; invalid final cannot resurrect earlier valid JSON or tool output", () => {
  const dir = tempDir();
  const final = 'Done with "quotes" and \\paths\n{"verdict":"approve","bad":}';
  const lines = [piAnswer("I will inspect first"), piAnswer(JSON.stringify(deliveryResult)),
    { type: "tool_execution_end", result: { content: [{ type: "text", text: JSON.stringify(deliveryResult) }] } },
    piAnswer(final)];
  writeFileSync(join(dir, "native.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n"));
  writeFileSync(join(dir, "last_message.txt"), JSON.stringify(deliveryResult));
  expect(rawResultText(dir)).toBe(final);
  expect(extractResultFromRunDir(dir, spec("reviewer", "delivery"))).toBeNull();
});

test("Pi agent_end uses its last assistant; escaped JSON round trips", () => {
  const dir = tempDir();
  const result = { ...deliveryResult, suggested_tests: ['assert "quoted" at C:\\tmp\\x\nnext line'] };
  writeFileSync(join(dir, "native.jsonl"), JSON.stringify({ type: "agent_end", messages: [
    piAnswer("opening").message, piAnswer(JSON.stringify(result)).message,
  ] }));
  expect(extractResultFromRunDir(dir, spec("reviewer", "delivery"))).toEqual(result);
});

test("provider failed terminal invalidates valid-looking answer; repair attempts cannot reuse old output", () => {
  for (const ending of [piAnswer("", "error"), piAnswer("", "aborted"), { type: "turn.failed" },
    { type: "result", is_error: true, result: JSON.stringify(deliveryResult) }]) {
    const dir = tempDir();
    writeFileSync(join(dir, "native.jsonl"), [piAnswer(JSON.stringify(deliveryResult)), ending].map((line) => JSON.stringify(line)).join("\n"));
    expect(extractResultFromRunDir(dir, spec("reviewer", "delivery"))).toBeNull();
  }
  const dir = tempDir();
  writeFileSync(join(dir, "native.jsonl"), [piAnswer(JSON.stringify(deliveryResult)), { type: "orch_result_repair", attempt: 1 }].map((line) => JSON.stringify(line)).join("\n"));
  writeFileSync(join(dir, "last_message.txt"), JSON.stringify(deliveryResult));
  expect(rawResultText(dir)).toBeNull();
  expect(extractResultFromRunDir(dir, spec("reviewer", "delivery"))).toBeNull();
});

test("format repair cannot upgrade explicit failure or infer success from malformed JSON", () => {
  const runSpec = spec("reviewer", "delivery");
  const approve = extractResultFromText(JSON.stringify(deliveryResult), runSpec)!;
  expect(repairPreservesVerdict('{"verdict":"request_changes","blocking_findings":[{"finding":"broken"}]}', approve, runSpec)).toBe(false);
  expect(repairPreservesVerdict('{"verdict":"approve","summary":"bad "quote""}', approve, runSpec)).toBe(false);
  expect(repairPreservesVerdict('{"verdict":"approve","suggested_tests":{}}', approve, runSpec)).toBe(true);
});

test("driver refuses success after process failure or failed repair; original final is preserved", async () => {
  for (const mode of ["exit", "repair-exit", "upgrade", "native-error"] as const) {
    const root = tempDir();
    const runDir = join(root, "run"), binDir = join(root, "bin"), worktree = join(root, "worktree");
    for (const dir of [runDir, binDir, worktree]) mkdirSync(dir);
    const first = join(root, "first");
    const invalid = JSON.stringify({ ...deliveryResult, verdict: "request_changes", blocking_findings: [{ finding: "broken" }] });
    const original = mode === "exit" || mode === "native-error" ? JSON.stringify(deliveryResult) : invalid;
    const output = JSON.stringify(piAnswer(original, mode === "native-error" ? "error" : "stop"));
    writeFileSync(join(binDir, "codex"), `#!/bin/sh\nprompt=$(cat)\nif [ -e ${shellQuote(first)} ]; then\n printf '%s\\n' ${shellQuote(JSON.stringify(piAnswer(JSON.stringify(deliveryResult))))}\n exit ${mode === "repair-exit" ? 7 : 0}\nfi\n: > ${shellQuote(first)}\nprintf '%s\\n' ${shellQuote(JSON.stringify(piAnswer("opening")))}\nprintf '%s\\n' ${shellQuote(output)}\nexit ${mode === "exit" ? 3 : 0}\n`);
    chmodSync(join(binDir, "codex"), 0o755);
    const specPath = join(runDir, "spec.json");
    writeFileSync(specPath, JSON.stringify(spec("reviewer", "delivery")));
    const previousPath = process.env.PATH;
    process.env.PATH = `${binDir}:${previousPath ?? ""}`;
    try {
      expect(await runProviderDriver("codex", ["--spec", specPath, "--run-dir", runDir, "--worktree", worktree])).not.toBe(0);
    } finally { process.env.PATH = previousPath; }
    expect(JSON.parse(readFileSync(join(runDir, "result.json"), "utf8")).verdict).toBe("request_changes");
    expect(readFileSync(join(runDir, "result.raw.md"), "utf8")).toBe(original);
  }
});

test("format repair cannot delete failed checks while retaining a success verdict", () => {
  const s = spec("verifier", "negative");
  const result = extractResultFromText(JSON.stringify({ schema: "orch.result/verifier/v1", run_id: "negative", verdict: "pass", verifies_run_id: "impl", commands: [{ cmd: "check", exit_code: 0, summary: "passed" }], acceptance: [] }), s)!;
  expect(repairPreservesVerdict('{"verdict":"pass","commands":[{"cmd":"check","exit_code":1,"summary":"failed"}]}', result, s)).toBe(false);
  expect(repairPreservesVerdict('{"verdict":"pass","acceptance":[{"id":"AC1","status":"unmet"}]}', result, s)).toBe(false);
});

test("empty Pi message or terminal snapshot cannot retain an earlier result", () => {
  for (const final of [piAnswer(""), { type: "turn_end", message: piAnswer("").message }, { type: "agent_end", messages: [piAnswer("").message] }, { type: "agent_end", messages: [] }]) {
    const dir = tempDir();
    writeFileSync(join(dir, "native.jsonl"), [piAnswer(JSON.stringify(deliveryResult)), final].map((line) => JSON.stringify(line)).join("\n"));
    expect(extractResultFromRunDir(dir, spec("reviewer", "delivery"))).toBeNull();
  }
});

test("tool-only native streams never provide business results", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "native.jsonl"), JSON.stringify({ type: "tool_execution_end", result: deliveryResult }));
  expect(extractResultFromRunDir(dir, spec("reviewer", "delivery"))).toBeNull();
});

test("repair cannot erase contradictory passed status or required skipped evidence", () => {
  const s = spec("verifier", "negative");
  const result = extractResultFromText(JSON.stringify({ schema: "orch.result/verifier/v1", run_id: "negative", verdict: "pass", verifies_run_id: "impl", commands: [{ cmd: "check", exit_code: 0, summary: "passed" }], acceptance: [] }), s)!;
  for (const entry of [{ cmd: "check", exit_code: 1, status: "passed" }, { cmd: "check", status: "skipped" }]) {
    expect(repairPreservesVerdict(JSON.stringify({ verdict: "pass", commands: [entry] }), result, s)).toBe(false);
  }
  expect(repairPreservesVerdict('{"verdict":"pass","acceptance":[{"id":"required","status":"not_run"}]}', result, s)).toBe(false);
});

test("an incomplete latest assistant cannot revive a completed earlier answer", () => {
  for (const tail of [{ type: "message_start", message: { role: "assistant" } },
    { type: "item.started", item: { type: "agent_message", text: JSON.stringify(deliveryResult) } }]) {
    const dir = tempDir();
    writeFileSync(join(dir, "native.jsonl"), [piAnswer(JSON.stringify(deliveryResult)), tail].map((line) => JSON.stringify(line)).join("\n"));
    expect(extractResultFromRunDir(dir, spec("reviewer", "delivery"))).toBeNull();
  }
});

test("native envelopes without an answer ignore stale files and repair tool-shaped JSON", () => {
  for (const lines of [
    [{ type: "thread.started", thread_id: "session" }, { type: "turn.completed", usage: {} }],
    [{ type: "orch_result_repair", attempt: 1 }, { type: "tool_execution_end", result: deliveryResult }],
  ]) {
    const dir = tempDir();
    mkdirSync(join(dir, "scratch"));
    writeFileSync(join(dir, "scratch/last_message.txt"), JSON.stringify(deliveryResult));
    writeFileSync(join(dir, "native.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n"));
    expect(extractResultFromRunDir(dir, spec("reviewer", "delivery"))).toBeNull();
  }
});

test("Claude missing or malformed terminal text invalidates earlier success", () => {
  for (const ending of [{}, { result: null }, { result: {} }, { result: "" }]) {
    const dir = tempDir();
    writeFileSync(join(dir, "native.jsonl"), [
      { type: "assistant", message: { content: [{ type: "text", text: JSON.stringify(deliveryResult) }] } },
      { type: "result", subtype: "success", is_error: false, ...ending },
    ].map((line) => JSON.stringify(line)).join("\n"));
    writeFileSync(join(dir, "last_message.txt"), JSON.stringify(deliveryResult));
    expect(extractResultFromRunDir(dir, spec("reviewer", "delivery"))).toBeNull();
    expect(rawResultText(dir)).toBeNull();
  }
});

test("implementer format repair preserves legitimate skipped evidence", () => {
  const s = spec("implementer", "skip-checks");
  const repaired = { schema: "orch.result/implementer/v1", run_id: "skip-checks", verdict: "completed",
    summary: "Implementation ready for verification", base_sha: "base", head_sha: "head", changed_files: [],
    tests: [{ cmd: "integration check", exit_code: null, status: "skipped", summary: "Left to verifier" }],
    acceptance: [{ id: "integration", status: "skipped", evidence: "Left to verifier" }], risks: [], rollback: "Revert change" };
  const result = extractResultFromText(JSON.stringify(repaired), s)!;
  expect(result).not.toBeNull();
  expect(repairPreservesVerdict(JSON.stringify({ ...repaired, risks: {} }), result, s)).toBe(true);
  expect(repairPreservesVerdict(JSON.stringify({ ...repaired, tests: [{ cmd: "check", status: "passed", exit_code: 1 }] }), result, s)).toBe(false);
  expect(repairPreservesVerdict(JSON.stringify({ ...repaired, acceptance: [{ id: "check", status: "unmet" }] }), result, s)).toBe(false);
});

test("evidence dir: write roles get the prompt line, env and --add-dir on every codex/claude path; read-only roles none", () => {
  withoutNativeSchema();
  for (const role of ["implementer", "verifier"] as const) {
    const runSpec = spec(role, `ev-${role}`);
    const prompt = buildPrompt(runSpec, "codex", "/run");
    expect(prompt).toContain("Evidence dir: /run/evidence (also $ORCH_RUN_EVIDENCE_DIR)");
    expect(prompt).toContain("Keep fixture repositories and whole-tree copies in $TMPDIR");
    expect(buildPrompt(runSpec, "codex")).not.toContain("Evidence dir:"); // repair rounds pass no run dir
    const plan = buildProviderExecutionPlan({ provider: "codex", spec: runSpec, runDir: "/run", worktree: "/worktree", env: { HOME: "/h" } });
    expect(plan.evidenceDir).toBe("/run/evidence");
    expect(plan.env[ORCH_RUN_EVIDENCE_DIR_ENV]).toBe("/run/evidence");
    const resumed = { ...runSpec, provider_session_mode: "resume_exact" as const, provider_session_id: "thread-1" };
    for (const provider of ["codex", "claude"] as const) {
      for (const s of [runSpec, resumed]) {
        const argv = buildProviderArgv(provider, s, "/run", "/worktree");
        expect(argv.filter((arg, i) => arg === "--add-dir" && argv[i + 1] === "/run/evidence")).toHaveLength(1);
      }
    }
    // codex resume: the grant rides the parent exec level, before the subcommand.
    const resume = buildProviderArgv("codex", resumed, "/run", "/worktree");
    expect(resume.indexOf("--add-dir")).toBeLessThan(resume.indexOf("resume"));
    // pi / omp have no native sandbox: env and prompt only.
    expect(buildProviderArgv("pi", runSpec, "/run", "/worktree")).not.toContain("--add-dir");
  }
  for (const role of ["reviewer", "researcher", "controller"] as const) {
    const runSpec = spec(role, `ev-${role}`);
    expect(buildPrompt(runSpec, "claude", "/run")).not.toContain("Evidence dir:");
    const plan = buildProviderExecutionPlan({ provider: "claude", spec: runSpec, runDir: "/run", worktree: "/worktree", env: { HOME: "/h" } });
    expect(plan.evidenceDir).toBeNull();
    expect(plan.env[ORCH_RUN_EVIDENCE_DIR_ENV]).toBeUndefined();
    expect(plan.argv).not.toContain("--add-dir");
  }
});

test("pi thinking is medium for implementer/verifier and high for reviewer", () => {
  for (const role of ["implementer", "verifier"] as const) {
    const a = buildProviderArgv("pi", spec(role, `pi-${role}`), "/run", "/worktree");
    expect(a[a.indexOf("--thinking") + 1]).toBe("medium");
  }
  const r = buildProviderArgv("pi", spec("reviewer", "pi-reviewer"), "/run", "/worktree");
  expect(r[r.indexOf("--thinking") + 1]).toBe("high");
});

test("pi deepseek keeps high thinking even for medium roles", () => {
  const a = buildProviderArgv("pi", { ...spec("verifier", "pi-ds"), model: "mify-response/deepseek/deepseek-flash" }, "/run", "/worktree");
  expect(a[a.indexOf("--thinking") + 1]).toBe("high");
  const g = buildProviderArgv("pi", { ...spec("verifier", "pi-g"), model: "magpie/antigravity/gemini-4-argon" }, "/run", "/worktree");
  expect(g[g.indexOf("--thinking") + 1]).toBe("medium");
});

test("agy argv: stream-json in and out, effort by role, evidence dir, exact resume, read-only deny rules", () => {
  withoutNativeSchema();
  const verifier = { ...spec("verifier", "agy-v"), provider_session_mode: "ephemeral" as const };
  expect(buildProviderArgv("agy", verifier, "/run", "/worktree")).toEqual([
    "agy", "--model", "gemini-4-argon", "--effort", "medium",
    "--input-format", "stream-json", "--output-format", "stream-json",
    "--dangerously-skip-permissions", "--disable-slash-commands",
    "--add-dir", "/run/evidence",
  ]);
  const resumed = { ...verifier, model: "gemini-3.8-flash", provider_session_mode: "resume_exact" as const, provider_session_id: "conv-1" };
  const argv = buildProviderArgv("agy", resumed, "/run", "/worktree");
  expect(argv.slice(0, 3)).toEqual(["agy", "--model", "gemini-3.8-flash"]);
  expect(argv.slice(-2)).toEqual(["--conversation", "conv-1"]);
  // Write roles carry no deny rules.
  expect(buildProviderArgv("agy", verifier, "/run", "/worktree")).not.toContain("--settings");
  expect(buildProviderArgv("agy", spec("implementer", "agy-i"), "/run", "/worktree")).not.toContain("--settings");
  // Read-only roles: deny every file write, shell command and MCP tool; no evidence dir; high effort.
  for (const role of ["reviewer", "researcher"] as const) {
    const ro = buildProviderArgv("agy", { ...spec(role, `agy-${role}`), provider_session_mode: "ephemeral" as const }, "/run", "/worktree");
    expect(ro).toEqual([
      "agy", "--model", "gemini-4-argon", "--effort", "high",
      "--input-format", "stream-json", "--output-format", "stream-json",
      "--dangerously-skip-permissions", "--disable-slash-commands",
      "--settings", AGY_READ_ONLY_SETTINGS,
    ]);
    expect(JSON.parse(AGY_READ_ONLY_SETTINGS)).toEqual({ permissions: { deny: ["write_file(*)", "command(*)", "mcp(*)"] } });
  }
  const neon = buildProviderArgv("agy", { ...spec("researcher", "agy-neon"), model: "gemini-4-neon" }, "/run", "/worktree");
  expect(neon.slice(0, 3)).toEqual(["agy", "--model", "gemini-4-neon"]);
  expect(() => buildProviderArgv("agy", spec("controller", "agy-c"), "/run", "/worktree")).toThrow("controller role only supports claude provider");
  const line = agyStdinMessage("line one\n\"quoted\"");
  expect(line.endsWith("\n")).toBe(true);
  expect(line.trimEnd().includes("\n")).toBe(false);
  expect(JSON.parse(line)).toEqual({ event: "user", message: { role: "user", content: "line one\n\"quoted\"" } });
});

test("spec.effort overrides the built-in role effort for claude, pi and agy only", () => {
  withoutNativeSchema();
  const flagAfter = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

  // No spec.effort: the built-in role tables decide.
  expect(flagAfter(buildProviderArgv("claude", spec("researcher", "e1"), "/run", "/wt"), "--effort")).toBe("high");
  expect(flagAfter(buildProviderArgv("claude", spec("verifier", "e2"), "/run", "/wt"), "--effort")).toBe("medium");
  expect(flagAfter(buildProviderArgv("claude", spec("reviewer", "e3"), "/run", "/wt"), "--effort")).toBe("high");

  const withEffort = (role: RunSpec["role"], agent: AgentName, effort: string): RunSpec => ({ ...spec(role, `${agent}-${role}`), agent, effort });
  expect(flagAfter(buildProviderArgv("claude", withEffort("researcher", "claude", "xhigh"), "/run", "/wt"), "--effort")).toBe("xhigh");
  expect(flagAfter(buildProviderArgv("claude", withEffort("verifier", "claude", "high"), "/run", "/wt"), "--effort")).toBe("high");
  expect(flagAfter(buildProviderArgv("pi", withEffort("verifier", "pi", "high"), "/run", "/wt"), "--thinking")).toBe("high");
  expect(flagAfter(buildProviderArgv("pi", withEffort("reviewer", "pi", "low"), "/run", "/wt"), "--thinking")).toBe("low");
  // deepseek still reasons only at high and above.
  expect(flagAfter(buildProviderArgv("pi", { ...withEffort("verifier", "pi", "low"), model: "x/deepseek-v4" }, "/run", "/wt"), "--thinking")).toBe("high");
  expect(flagAfter(buildProviderArgv("agy", withEffort("implementer", "agy", "high"), "/run", "/wt"), "--effort")).toBe("high");
  // codex keeps its own reasoning setting: no effort flag appears.
  const codex = buildProviderArgv("codex", withEffort("verifier", "codex", "xhigh"), "/run", "/wt");
  expect(codex.join(" ")).not.toContain("xhigh");
  expect(codex).not.toContain("--effort");
});

test("built-in effort and model helpers mirror the argv builders", () => {
  expect(builtinRunEffort("claude", "researcher")).toBe("high");
  expect(builtinRunEffort("claude", "reviewer")).toBe("high");
  expect(builtinRunEffort("claude", "verifier")).toBe("medium");
  expect(builtinRunEffort("pi", "reviewer")).toBe("high");
  expect(builtinRunEffort("pi", "implementer")).toBe("medium");
  expect(builtinRunEffort("agy", "verifier")).toBe("medium");
  expect(builtinRunEffort("codex", "verifier")).toBeNull();
  expect(builtinRunModel("claude", "researcher")).toBe("fable");
  expect(builtinRunModel("claude", "reviewer")).toBe("opus");
  expect(builtinRunModel("claude", "implementer")).toBeNull();
  expect(providerTakesEffort("claude")).toBe(true);
  expect(providerTakesEffort("codex")).toBe(false);
  expect(providerTakesEffort("omp")).toBe(false);
});

test("codexToolCacheDirs: GRADLE_USER_HOME wins, else ~/.gradle; relative or unknown homes add nothing", () => {
  expect(codexToolCacheDirs({ HOME: "/home/a" })).toEqual(["/home/a/.gradle", "/home/a/.android", "/home/a/.m2"]);
  expect(codexToolCacheDirs({ HOME: "/home/a", GRADLE_USER_HOME: "/cache/gradle" })).toEqual(["/cache/gradle", "/home/a/.android", "/home/a/.m2"]);
  expect(codexToolCacheDirs({ HOME: "/home/a", GRADLE_USER_HOME: "  " })).toEqual(["/home/a/.gradle", "/home/a/.android", "/home/a/.m2"]);
  expect(codexToolCacheDirs({ GRADLE_USER_HOME: "relative/gradle" })).toEqual([]);
  expect(codexToolCacheDirs({ HOME: "relative", GRADLE_USER_HOME: "/cache/gradle" })).toEqual(["/cache/gradle"]);
  expect(codexToolCacheDirs({})).toEqual([]);
});

test("codex: only write roles get the tool cache dirs", () => {
  const dirs = codexToolCacheDirs();
  expect(dirs.length).toBeGreaterThan(0);
  const verifier = buildProviderArgv("codex", spec("verifier", "cache-v"), "/run", "/worktree");
  const reviewer = buildProviderArgv("codex", spec("reviewer", "cache-r"), "/run", "/worktree");
  for (const dir of dirs) {
    expect(verifier).toContain(dir);
    expect(reviewer).not.toContain(dir);
  }
});
