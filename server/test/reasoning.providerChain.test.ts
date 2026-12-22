import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReasoningFailureKind } from "@toefl-prep/shared";
import { config, readAgyCliConfig, readGenerationProviderConfig } from "../src/lib/config.js";
import { classifyAgyFailure, parseAgyResult } from "../src/services/reasoning/agyRunner.js";
import { resolveCliCommand } from "../src/services/reasoning/cliCommand.js";
import { sanitizedCliEnv } from "../src/services/reasoning/cliProcess.js";
import type { CliProvider, ProviderResult, ReasoningEvent } from "../src/services/reasoning/contracts.js";
import { createProviderState } from "../src/services/reasoning/providerState.js";
import {
  runScoringSkillTask,
  runSkillTask,
  skillProviderChain,
  type SkillRouteDeps,
  type SkillTaskRequest,
} from "../src/services/reasoning/router.js";
import { composeCodexSkillPrompt } from "../src/services/reasoning/skillContext.js";
import { setupStatus, type SetupStatusDeps } from "../src/routes/setupStatus.js";

const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
const parse = (value: unknown) => value as { answer: string };

function success<P extends CliProvider>(provider: P, answer: string): ProviderResult<{ answer: string }, P> {
  return { ok: true, provider, value: { answer } };
}

function failure<P extends CliProvider>(provider: P, kind: ReasoningFailureKind): ProviderResult<{ answer: string }, P> {
  return { ok: false, failure: { provider, kind, source: "call" } };
}

function request(
  task: SkillTaskRequest<unknown>["task"],
  onEvent?: (event: ReasoningEvent) => unknown,
): SkillTaskRequest<{ answer: string }> {
  return { task, prompt: "/toefl-reading\nTASK body", jsonSchema: schema, parse, ...(onEvent ? { onEvent } : {}) };
}

function runners() {
  return {
    runClaude: vi.fn().mockResolvedValue(success("claude", "claude")),
    runCodex: vi.fn().mockResolvedValue(success("codex", "codex")),
    runAgy: vi.fn().mockResolvedValue(success("agy", "agy")),
  };
}

function deps(fakes: ReturnType<typeof runners>, extra: Partial<SkillRouteDeps> = {}): SkillRouteDeps {
  return { providerState: createProviderState(), onLog: () => undefined, ...fakes, ...extra } as SkillRouteDeps;
}

const savedLists = { generationProviders: config.generationProviders, verifyProviders: config.verifyProviders };
afterEach(() => {
  Object.assign(config, savedLists);
});

describe("generation and verification provider lists", () => {
  it("defaults to Claude then Codex for both, and verification follows generation when unset", () => {
    expect(readGenerationProviderConfig({})).toEqual({
      generationProviders: ["claude", "codex"],
      verifyProviders: ["claude", "codex"],
    });
    expect(readGenerationProviderConfig({ GENERATION_PROVIDERS: "codex" })).toEqual({
      generationProviders: ["codex"],
      verifyProviders: ["codex"],
    });
  });

  it("reads each list in the order written, so one CLI can write and another check", () => {
    expect(readGenerationProviderConfig({ GENERATION_PROVIDERS: " Claude , agy ", VERIFY_PROVIDERS: "codex" })).toEqual({
      generationProviders: ["claude", "agy"],
      verifyProviders: ["codex"],
    });
  });

  it("refuses an unknown or repeated provider at boot", () => {
    expect(() => readGenerationProviderConfig({ GENERATION_PROVIDERS: "claude,gemini" })).toThrow(/GENERATION_PROVIDERS/);
    expect(() => readGenerationProviderConfig({ VERIFY_PROVIDERS: "codex,codex" })).toThrow(/VERIFY_PROVIDERS/);
    expect(() => readGenerationProviderConfig({ VERIFY_PROVIDERS: "claude,," })).toThrow(/VERIFY_PROVIDERS/);
  });

  it("leaves the Antigravity model and effort unset unless pinned", () => {
    expect(readAgyCliConfig({})).toEqual({ agyBin: "agy", agyModel: undefined, agyEffort: undefined });
    expect(readAgyCliConfig({ AGY_MODEL: "some-model", AGY_EFFORT: "high" })).toMatchObject({ agyModel: "some-model", agyEffort: "high" });
    expect(() => readAgyCliConfig({ AGY_EFFORT: "ultra" })).toThrow(/AGY_EFFORT/);
  });

  it("gives verify its own list, plan and generate the generation list, and scoring Claude then Codex", () => {
    Object.assign(config, { generationProviders: ["codex"], verifyProviders: ["agy", "claude"] });
    expect(skillProviderChain("plan")).toEqual(["codex"]);
    expect(skillProviderChain("generate")).toEqual(["codex"]);
    expect(skillProviderChain("import")).toEqual(["codex"]);
    expect(skillProviderChain("verify")).toEqual(["agy", "claude"]);
    expect(skillProviderChain("aggregate")).toEqual(["claude", "codex"]);
  });
});

describe("skill route over a configured provider chain", () => {
  it("writes on one CLI and verifies on another, each from its own list", async () => {
    Object.assign(config, { generationProviders: ["codex"], verifyProviders: ["agy"] });
    const fakes = runners();

    const generated = await runSkillTask(request({ task: "generate", context: "reading" }), deps(fakes));
    const verified = await runSkillTask(request({ task: "verify", context: "reading" }), deps(fakes));

    expect(generated).toMatchObject({ ok: true, provider: "codex" });
    expect(verified).toMatchObject({ ok: true, provider: "agy" });
    expect(fakes.runClaude).not.toHaveBeenCalled();
    expect(fakes.runCodex).toHaveBeenCalledOnce();
    expect(fakes.runAgy).toHaveBeenCalledOnce();
  });

  it("hands Antigravity the packaged skill prompt and its pinned model, like the Codex leg", async () => {
    const saved = { agyModel: config.agyModel, agyEffort: config.agyEffort, agyBin: config.agyBin };
    Object.assign(config, { agyModel: "pinned-model", agyEffort: "high" });
    try {
      const fakes = runners();
      const verify = request({ task: "verify", context: "reading" });
      await runSkillTask(verify, deps(fakes, { providers: ["agy"] }));
      expect(fakes.runAgy).toHaveBeenCalledWith({
        prompt: composeCodexSkillPrompt(verify.task, verify.prompt),
        jsonSchema: schema,
        parse,
        bin: config.agyBin,
        model: "pinned-model",
        effort: "high",
        deadline: expect.objectContaining({ expiresAtMs: expect.any(Number) }),
        onTranscript: expect.any(Function),
      });
    } finally {
      Object.assign(config, saved);
    }
  });

  it("falls through the list in order, naming each provider it stood in for", async () => {
    const fakes = runners();
    fakes.runCodex.mockResolvedValue(failure("codex", "quota"));
    fakes.runAgy.mockResolvedValue(failure("agy", "timeout"));
    const events: ReasoningEvent[] = [];

    const result = await runSkillTask(
      request({ task: "generate", context: "reading" }, (event) => events.push(event)),
      deps(fakes, { providers: ["codex", "agy", "claude"] }),
    );

    expect(result).toEqual({
      ok: true,
      provider: "claude",
      value: { answer: "claude" },
      attempts: [{ provider: "codex", kind: "quota" }, { provider: "agy", kind: "timeout" }],
    });
    expect(events).toEqual([
      { state: "running", provider: "codex" },
      { state: "fallback", provider: "agy", fallbackFrom: "codex", failureKind: "quota" },
      { state: "running", provider: "agy", fallbackFrom: "codex" },
      { state: "fallback", provider: "claude", fallbackFrom: "agy", failureKind: "timeout" },
      { state: "running", provider: "claude", fallbackFrom: "agy" },
    ]);
  });

  it("fails without a stand-in when the list names one provider", async () => {
    const fakes = runners();
    fakes.runAgy.mockResolvedValue(failure("agy", "authentication"));

    const result = await runSkillTask(request({ task: "verify", context: "reading" }), deps(fakes, { providers: ["agy"] }));

    expect(result).toMatchObject({ ok: false, attempts: [{ provider: "agy", kind: "authentication" }] });
    expect(fakes.runClaude).not.toHaveBeenCalled();
    expect(fakes.runCodex).not.toHaveBeenCalled();
  });

  it("stops at a failure no other provider could survive", async () => {
    const fakes = runners();
    fakes.runCodex.mockResolvedValue(failure("codex", "configuration"));

    const result = await runSkillTask(
      request({ task: "generate", context: "reading" }),
      deps(fakes, { providers: ["codex", "agy"] }),
    );

    expect(result).toMatchObject({ ok: false, attempts: [{ provider: "codex", kind: "configuration" }] });
    expect(fakes.runAgy).not.toHaveBeenCalled();
  });

  it("keeps the Arbiter on Claude then Codex whatever the generation lists say", async () => {
    Object.assign(config, { generationProviders: ["agy"], verifyProviders: ["agy"] });
    const fakes = runners();
    fakes.runClaude.mockResolvedValue(failure("claude", "quota"));

    const result = await runScoringSkillTask(
      { ...request({ task: "aggregate", context: "email" }), prompt: "/toefl-writing\nAGGREGATE email" },
      deps(fakes),
    );

    expect(result).toMatchObject({ ok: true, provider: "codex" });
    expect(fakes.runAgy).not.toHaveBeenCalled();
    await expect(runScoringSkillTask(request({ task: "verify", context: "reading" }), deps(fakes))).rejects.toThrow(TypeError);
  });
});

describe("Antigravity CLI output", () => {
  it("reads the final result event of the stream and ignores what came before it", () => {
    const stdout = [
      JSON.stringify({ event: "init", init: { model: "m" } }),
      JSON.stringify({ event: "step_update", step_update: { text_delta: "{\"answer\":\"draft\"}" } }),
      "not json",
      JSON.stringify({ event: "result", result: { status: "SUCCESS", structured_output: { answer: "final" } } }),
      "",
    ].join("\n");
    expect(parseAgyResult(stdout)).toEqual({ status: "SUCCESS", structured_output: { answer: "final" } });
    expect(parseAgyResult("no events here")).toBeUndefined();
  });

  it("classifies a failure from the error the CLI reports, not from a draft's words", () => {
    const exited = { timedOut: false, stderr: "", stderrTail: "" };
    expect(classifyAgyFailure(exited, { status: "ERROR", error: "invalid model selection (--model \"x\")" })).toBe("configuration");
    expect(classifyAgyFailure(exited, { status: "ERROR", error: "You are not logged in. Run agy login." })).toBe("authentication");
    expect(classifyAgyFailure(exited, { status: "ERROR", error: "quota exceeded for this week" })).toBe("quota");
    expect(classifyAgyFailure(exited, { status: "ERROR", error: "something else", response: "please login and check your quota" })).toBe("provider");
    expect(classifyAgyFailure({ ...exited, timedOut: true }, undefined)).toBe("timeout");
    expect(classifyAgyFailure({ ...exited, spawnErrorCode: "ENOENT" }, undefined)).toBe("missing-cli");
  });
});

describe("starting a CLI on Windows", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  function shimDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toefl-shim-"));
    dirs.push(dir);
    return dir;
  }

  it("passes a name through untouched on other platforms", () => {
    expect(resolveCliCommand("claude", { PATH: "/usr/bin" }, "linux")).toEqual({ bin: "claude", prefixArgs: [] });
  });

  it("starts the script an npm shim launches through Node, with no shell in between", () => {
    const dir = shimDir();
    const script = path.join(dir, "node_modules", "pkg", "bin", "cli.js");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, "");
    fs.writeFileSync(
      path.join(dir, "tool.CMD"),
      '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\pkg\\bin\\cli.js" %*\r\n',
    );
    expect(resolveCliCommand("tool", { PATH: dir, PATHEXT: ".EXE;.CMD" }, "win32")).toEqual({
      bin: process.execPath,
      prefixArgs: [script],
    });
  });

  it("starts the executable a shim launches directly, and a plain executable as found", () => {
    const dir = shimDir();
    const exe = path.join(dir, "node_modules", "pkg", "bin", "tool.exe");
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, "");
    fs.writeFileSync(path.join(dir, "tool.CMD"), '@ECHO off\r\n"%dp0%\\node_modules\\pkg\\bin\\tool.exe"   %*\r\n');
    fs.writeFileSync(path.join(dir, "plain.EXE"), "");
    const env = { Path: dir, PATHEXT: ".EXE;.CMD" };
    expect(resolveCliCommand("tool", env, "win32")).toEqual({ bin: exe, prefixArgs: [] });
    expect(resolveCliCommand("plain", env, "win32")).toEqual({ bin: path.join(dir, "plain.EXE"), prefixArgs: [] });
  });

  it("leaves a name it cannot find unchanged, so the spawn reports it missing", () => {
    expect(resolveCliCommand("nope", { PATH: shimDir(), PATHEXT: ".EXE;.CMD" }, "win32")).toEqual({ bin: "nope", prefixArgs: [] });
  });

  it("keeps the variables a Windows CLI needs to run and to find its sign-in, and nothing else", () => {
    const source = { Path: "C:\\bin", SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\u", APPDATA: "C:\\a", OPENAI_API_KEY: "secret" };
    const windows = sanitizedCliEnv(source, "win32");
    expect(windows).toMatchObject({ PATH: "C:\\bin", SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\u", APPDATA: "C:\\a" });
    expect(windows.OPENAI_API_KEY).toBeUndefined();
    expect(sanitizedCliEnv({ ...source, PATH: "/usr/bin" }, "linux")).toEqual({ PATH: "/usr/bin" });
  });
});

describe("setup status with Antigravity configured", () => {
  const base: SetupStatusDeps = {
    providers: () => [
      { provider: "claude", availability: "available" },
      { provider: "codex", availability: "available" },
    ],
    preflight: () => ({ claude: { ok: true }, codex: { ok: true } }),
    settings: () => ({
      geminiApiKey: "k",
      openaiApiKey: "k",
      geminiJudgeModel: "g",
      openaiJudgeModel: "o",
      openaiTextPrimary: "codex",
      generationProviders: ["claude", "codex"],
      verifyProviders: ["claude", "codex"],
    }),
    onPath: () => true,
    rubricsSource: () => "rewritten",
    recheckClis: async () => undefined,
  };

  it("does not list Antigravity on a machine whose lists do not name it", () => {
    const status = setupStatus(base);
    expect(status.agyCli).toBe("not-configured");
    expect(status.missing).toEqual([]);
    expect(status.generationProviders).toEqual(["claude", "codex"]);
  });

  it("turns generation off when the only verifier is an Antigravity CLI that is not signed in, and leaves scoring on", () => {
    const status = setupStatus({
      ...base,
      preflight: () => ({ claude: { ok: true }, codex: { ok: true }, agy: { ok: false, kind: "authentication", current: true } }),
      settings: () => ({ ...base.settings(), generationProviders: ["claude"], verifyProviders: ["agy"] }),
    });
    expect(status.agyCli).toBe("not-logged-in");
    expect(status.capabilities["reading-writing-generation"]).toBe(false);
    expect(status.capabilities["writing-scoring"]).toBe(true);
    expect(status.missing).toEqual([
      { piece: "agy-cli", disables: ["reading-writing-generation", "speaking-listening-generation"] },
    ]);
  });

  it("keeps generation on when another CLI in the same list covers a missing one", () => {
    const status = setupStatus({
      ...base,
      preflight: () => ({ claude: { ok: true }, codex: { ok: true }, agy: { ok: false, kind: "missing-cli", current: true } }),
      settings: () => ({ ...base.settings(), verifyProviders: ["agy", "codex"] }),
    });
    expect(status.agyCli).toBe("not-installed");
    expect(status.capabilities["reading-writing-generation"]).toBe(true);
    expect(status.missing).toEqual([{ piece: "agy-cli", disables: [] }]);
  });
});
