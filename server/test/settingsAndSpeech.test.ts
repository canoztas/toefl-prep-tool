import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppSettings, DeliveryReport, JudgeReport, PronunciationReport } from "@toefl-prep/shared";
import { config } from "../src/lib/config.js";
import { agyInUse, defaultAppSettings, forgetAppSettings, getAppSettings, saveAppSettings } from "../src/services/appSettings.js";
import { deriveItemFlags } from "../src/services/arbiter.js";
import { EarsError } from "../src/services/ears.js";
import { deliveryFromLocal, hearRecording, pronunciationFromLocal } from "../src/services/hearing.js";
import { runJudges } from "../src/services/judgeEnsemble.js";
import { judgeEssay } from "../src/services/judges/index.js";
import { composeSpeakingJudgePrompt, pronunciationEvidence } from "../src/services/judges/prompts.js";
import { judgeSpeaking } from "../src/services/judges/speaking.js";
import { LocalEngineError, type LocalAssessmentItem } from "../src/services/pronunciation/localEngine.js";
import { skillProviderChain } from "../src/services/reasoning/router.js";
import { buildSettingsRoutes, settingsView } from "../src/routes/settings.js";
import { setupStatus, type SetupStatusDeps } from "../src/routes/setupStatus.js";

const settingsFile = () => path.join(config.dataDir, "settings.json");

function save(patch: Partial<AppSettings>): AppSettings {
  return saveAppSettings({ ...defaultAppSettings(), ...patch });
}

afterEach(() => {
  fs.rmSync(settingsFile(), { force: true });
  forgetAppSettings();
});

const delivery: DeliveryReport = {
  paceWpm: 120, pauses: "few", intelligibility: "clear", suspectedMispronunciations: [], intonation: "varied",
};

const measured: PronunciationReport = {
  engine: "local", accuracy: 71, fluency: 80, prosody: null, completeness: 90, overall: 74,
  words: [
    { word: "the", accuracy: 95, errorType: "none" },
    { word: "thorough", accuracy: 38, errorType: "mispronunciation", phonemes: [{ phoneme: "θ", accuracy: 20 }, { phoneme: "ə", accuracy: 80 }] },
    { word: "review", accuracy: null, errorType: "omission" },
  ],
};

const localItem: LocalAssessmentItem = {
  id: "item",
  transcript: "the thorough",
  scores: { accuracy: 71, fluency: 80, prosody: null, completeness: 90, overall: 74 },
  words: measured.words,
  pace: { durationSec: 4, speechSec: 3, wordsPerMinute: 110, articulationRate: 3.1, pauseCount: 2, longPauses: [{ start: 1.5, end: 2.6 }] },
  pitch: { medianHz: 180, rangeSemitones: 6.5 },
  error: null,
};

function judgeReport(judge: JudgeReport["judge"], itemIds: string[] = ["i1"]): JudgeReport {
  return {
    judge, taskType: "interview",
    items: itemIds.map((itemId) => ({ itemId, score: 4, dimensions: [], deductions: [] })),
  };
}

describe("saved settings", () => {
  it("start from the .env provider lists, Claude then Codex arbitrating, the two original Judges and Gemini transcribing", () => {
    expect(getAppSettings()).toEqual({
      generationProviders: config.generationProviders,
      verifyProviders: config.verifyProviders,
      arbiterProviders: ["claude", "codex"],
      judges: ["gemini", "openai"],
      transcription: "gemini",
      pronunciation: "off",
    });
  });

  it("are written to settings.json in the data directory and read back by the next call", () => {
    save({ judges: ["agy", "claude"], transcription: "agy", pronunciation: "local" });
    forgetAppSettings();
    expect(getAppSettings().judges).toEqual(["agy", "claude"]);
    expect(JSON.parse(fs.readFileSync(settingsFile(), "utf8")).transcription).toBe("agy");
  });

  it("refuse an empty list, a repeated name and an unknown engine, and keep what was saved", () => {
    save({ judges: ["claude"] });
    expect(() => save({ judges: [] })).toThrow();
    expect(() => save({ arbiterProviders: ["codex", "codex"] })).toThrow();
    expect(() => saveAppSettings({ ...defaultAppSettings(), pronunciation: "cloud" })).toThrow();
    expect(getAppSettings().judges).toEqual(["claude"]);
  });

  it("fall back to the defaults for a file that is not settings, and fill in a key an older file lacks", () => {
    fs.writeFileSync(settingsFile(), "not json");
    forgetAppSettings();
    expect(getAppSettings()).toEqual(defaultAppSettings());
    fs.writeFileSync(settingsFile(), JSON.stringify({ judges: ["agy"] }));
    forgetAppSettings();
    expect(getAppSettings()).toEqual({ ...defaultAppSettings(), judges: ["agy"] });
  });

  it("decide the Arbiter's, the Verifier's and the writers' provider order", () => {
    save({ arbiterProviders: ["agy", "claude"], verifyProviders: ["agy"], generationProviders: ["codex"] });
    expect(skillProviderChain("aggregate")).toEqual(["agy", "claude"]);
    expect(skillProviderChain("verify")).toEqual(["agy"]);
    expect(skillProviderChain("generate")).toEqual(["codex"]);
  });

  it("count Antigravity as in use when any choice names it", () => {
    expect(agyInUse(defaultAppSettings())).toBe(false);
    expect(agyInUse({ ...defaultAppSettings(), transcription: "agy" })).toBe(true);
    expect(agyInUse({ ...defaultAppSettings(), judges: ["gemini", "agy"] })).toBe(true);
    expect(agyInUse({ ...defaultAppSettings(), arbiterProviders: ["agy"] })).toBe(true);
  });
});

describe("the chosen Judges", () => {
  it("are the ones asked, in the saved order, and the progress names them", async () => {
    save({ judges: ["agy", "claude"] });
    const asked: string[] = [];
    const progress: unknown[] = [];
    const result = await runJudges(
      async (judge) => {
        asked.push(judge);
        return { provider: judge === "agy" ? ("agy" as const) : ("claude" as const) };
      },
      { onProgress: (p) => progress.push(p.detail) },
    );
    expect(asked).toEqual(["agy", "claude"]);
    expect(result.fulfilled.map((f) => f.judge)).toEqual(["agy", "claude"]);
    expect(progress.at(-1)).toEqual({ judges: ["agy", "claude"], judgesDone: ["agy", "claude"], judgesFailed: [] });
  });

  it("run a Claude essay Judge on the Claude CLI alone, with the Judge's own prompt", async () => {
    const runCliText = vi.fn().mockResolvedValue({ ok: true, provider: "claude", attempts: [], value: { ...judgeReport("gemini"), taskType: "email" } });
    const result = await judgeEssay("claude", { taskType: "email", materials: { id: "i1" }, responseText: "Dear Sir" }, { runCliText });
    expect(runCliText).toHaveBeenCalledOnce();
    expect(runCliText.mock.calls[0]![0]).toBe("claude");
    expect(runCliText.mock.calls[0]![1].prompt).toContain("Dear Sir");
    // Stamped with the Judge that was asked, whatever name the model wrote.
    expect(result).toMatchObject({ provider: "claude", report: { judge: "claude", taskType: "email" } });
  });

  it("run the OpenAI Judge on Codex alone when the machine has no OpenAI key or model, for essays and Speaking", async () => {
    const saved = { openaiKey: config.openaiKey, openaiJudgeModel: config.openaiJudgeModel };
    Object.assign(config, { openaiKey: undefined, openaiJudgeModel: "" });
    try {
      const runCliText = vi.fn().mockResolvedValue({ ok: true, provider: "codex", attempts: [], value: judgeReport("gemini", ["q1"]) });
      const runOpenAiText = vi.fn();
      const essay = await judgeEssay("openai", { taskType: "email", materials: {}, responseText: "Hi" }, { runCliText, runOpenAiText });
      expect(runCliText.mock.calls[0]![0]).toBe("codex");
      expect(essay).toMatchObject({ provider: "codex", report: { judge: "openai" } });
      const spoken = await judgeSpeaking(
        "openai",
        { taskType: "interview", items: [{ itemId: "q1", audioPath: "/x/q1.mp3", transcript: "one", deliveryReport: delivery, question: "Why?" }] },
        { runCliText, runOpenAiText, fetchImpl: vi.fn() as unknown as typeof fetch },
      );
      expect(spoken).toMatchObject({ mode: "text-fallback", provider: "codex", report: { judge: "openai" } });
      expect(runOpenAiText).not.toHaveBeenCalled();
    } finally {
      Object.assign(config, saved);
    }
  });

  it("report a CLI Judge that produced nothing as unavailable", async () => {
    const runCliText = vi.fn().mockResolvedValue({ ok: false, error: "x", attempts: [{ provider: "agy", kind: "quota" }] });
    await expect(judgeEssay("agy", { taskType: "email", materials: {}, responseText: "Hi" }, { runCliText }))
      .rejects.toMatchObject({ judge: "agy", status: "unavailable" });
  });

  it("hand the Antigravity speaking Judge each recording as a file its prompt names, and call that listening", async () => {
    const runCliText = vi.fn().mockResolvedValue({ ok: true, provider: "agy", attempts: [], value: judgeReport("gemini", ["q1", "q2"]) });
    const items = [
      { itemId: "q1", audioPath: "/data/a/q1.mp3", transcript: "one", deliveryReport: delivery, question: "Why?" },
      { itemId: "q2", audioPath: "/data/a/q2.mp3", transcript: "two", deliveryReport: delivery, question: "How?" },
    ];
    const result = await judgeSpeaking("agy", { taskType: "interview", items }, { runCliText });
    const request = runCliText.mock.calls[0]![1];
    expect(request.attachments).toEqual([
      { name: "recording-1.mp3", path: "/data/a/q1.mp3" },
      { name: "recording-2.mp3", path: "/data/a/q2.mp3" },
    ]);
    expect(request.prompt).toContain("Recording file: recording-1.mp3");
    expect(request.prompt).toContain("Recording file: recording-2.mp3");
    // The prompt names files only by their place in the call's own directory.
    expect(request.prompt).not.toContain("/data/a/");
    expect(result).toMatchObject({ mode: "audio", provider: "agy", report: { judge: "agy" } });
  });

  it("have the Claude speaking Judge score from the transcript, and say so", async () => {
    const runCliText = vi.fn().mockResolvedValue({ ok: true, provider: "claude", attempts: [], value: judgeReport("gemini", ["q1"]) });
    const result = await judgeSpeaking(
      "claude",
      { taskType: "interview", items: [{ itemId: "q1", audioPath: "/x/q1.mp3", transcript: "one", deliveryReport: { ...delivery, pronunciation: measured }, question: "Why?" }] },
      { runCliText },
    );
    const request = runCliText.mock.calls[0]![1];
    expect(request.attachments).toBeUndefined();
    expect(request.prompt).toContain("No audio is available");
    expect(request.prompt).toContain("Measured pronunciation");
    expect(result.mode).toBe("text-fallback");
  });

  it("mark a score self-arbitrated when the CLI that arbitrated also judged", () => {
    expect(deriveItemFlags({ judgeCount: 2, itemScores: [4, 4], arbiterProvider: "claude", judges: ["claude", "agy"] }).selfArbitrated).toBe(true);
    expect(deriveItemFlags({ judgeCount: 2, itemScores: [4, 4], arbiterProvider: "claude", judges: ["gemini", "agy"] }).selfArbitrated).toBeUndefined();
    expect(deriveItemFlags({ judgeCount: 2, itemScores: [4, 4], arbiterProvider: "codex", openaiJudgeProvider: "codex", judges: ["openai"] }).selfArbitrated).toBe(true);
  });

  it("flag disagreement by the widest gap when more than two Judges scored", () => {
    expect(deriveItemFlags({ judgeCount: 3, itemScores: [4, 3.5, 2.5], arbiterProvider: "claude" }).lowConfidence).toBe(true);
    expect(deriveItemFlags({ judgeCount: 3, itemScores: [4, 3.5, 3], arbiterProvider: "claude" }).lowConfidence).toBeUndefined();
  });
});

describe("measured pronunciation as evidence", () => {
  it("gives a Judge the figures and only the words that were not said cleanly, with their weak sounds", () => {
    const text = pronunciationEvidence(measured);
    expect(text).toContain("accuracy 71, fluency 80, completeness 90");
    expect(text).not.toContain("prosody");
    expect(text).toContain('"thorough" (mispronunciation 38; weak sounds /θ/)');
    expect(text).toContain('"review" (omission)');
    expect(text).not.toContain('"the"');
  });

  it("is its own line of a speaking Judge prompt, outside the Delivery Report's JSON", () => {
    const prompt = composeSpeakingJudgePrompt("interview", [
      { itemId: "q1", audioPath: "/x.webm", transcript: "t", deliveryReport: { ...delivery, pronunciation: measured }, question: "Why?" },
    ]);
    expect(prompt).toContain(`Delivery report, describing HOW it was said (not what it means): ${JSON.stringify(delivery)}`);
    expect(prompt).toContain("Measured pronunciation");
  });
});

describe("hearing a recording", () => {
  const input = { audioPath: "/rec/item.webm", mimeType: "audio/webm" as const, context: "ctx" };

  it("uses Gemini and measures nothing by default", async () => {
    const hearWithGemini = vi.fn().mockResolvedValue({ transcript: "hello", deliveryReport: delivery });
    const runLocal = vi.fn();
    expect(await hearRecording({ ...input, reference: "hello there" }, { hearWithGemini, runLocal })).toEqual({ transcript: "hello", deliveryReport: delivery });
    // The target sentence never reaches the transcriber.
    expect(hearWithGemini.mock.calls[0]![0]).not.toHaveProperty("reference");
    expect(runLocal).not.toHaveBeenCalled();
  });

  it("has the Antigravity CLI listen to the recording as a file, and keeps the target out of its prompt", async () => {
    save({ transcription: "agy" });
    const runCliText = vi.fn().mockResolvedValue({ ok: true, provider: "agy", attempts: [], value: { transcript: "hello", deliveryReport: delivery } });
    const heard = await hearRecording({ ...input, reference: "the secret target" }, { runCliText });
    expect(heard.transcript).toBe("hello");
    const [provider, request] = runCliText.mock.calls[0]!;
    expect(provider).toBe("agy");
    expect(request.attachments).toEqual([{ name: "recording.webm", path: "/rec/item.webm" }]);
    expect(request.prompt).toContain("recording.webm");
    expect(request.prompt).not.toContain("secret target");
  });

  it("reports an Antigravity failure as an Ears failure of the matching kind", async () => {
    save({ transcription: "agy" });
    const runCliText = vi.fn().mockResolvedValue({ ok: false, error: "x", attempts: [{ provider: "agy", kind: "authentication" }] });
    await expect(hearRecording(input, { runCliText })).rejects.toMatchObject({ kind: "authentication" });
    await expect(hearRecording(input, { runCliText })).rejects.toBeInstanceOf(EarsError);
  });

  it("adds the local engine's measurement to another transcriber's Delivery Report, against the target when there is one", async () => {
    save({ pronunciation: "local" });
    const hearWithGemini = vi.fn().mockResolvedValue({ transcript: "the thorough", deliveryReport: delivery });
    const runLocal = vi.fn().mockResolvedValue([localItem]);
    const heard = await hearRecording({ ...input, reference: "the thorough review" }, { hearWithGemini, runLocal });
    expect(runLocal).toHaveBeenCalledWith({ items: [{ id: "item", audioPath: "/rec/item.webm", reference: "the thorough review" }], transcribe: false });
    expect(heard.deliveryReport).toEqual({ ...delivery, pronunciation: measured });
  });

  it("measures against the transcript when nothing was asked for, and not at all when nothing was said", async () => {
    save({ pronunciation: "local" });
    const runLocal = vi.fn().mockResolvedValue([localItem]);
    await hearRecording(input, { hearWithGemini: vi.fn().mockResolvedValue({ transcript: "free speech", deliveryReport: delivery }), runLocal });
    expect(runLocal.mock.calls[0]![0].items[0].reference).toBe("free speech");
    runLocal.mockClear();
    await hearRecording(input, { hearWithGemini: vi.fn().mockResolvedValue({ transcript: " ", deliveryReport: delivery }), runLocal });
    expect(runLocal).not.toHaveBeenCalled();
  });

  it("keeps the transcript when the pronunciation engine fails", async () => {
    save({ pronunciation: "local" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const heard = await hearRecording(input, {
      hearWithGemini: vi.fn().mockResolvedValue({ transcript: "hello", deliveryReport: delivery }),
      runLocal: vi.fn().mockRejectedValue(new LocalEngineError("not-installed", "x")),
    });
    warn.mockRestore();
    expect(heard).toEqual({ transcript: "hello", deliveryReport: delivery });
  });

  it("skips the measurement for a caller that only wants the words", async () => {
    save({ pronunciation: "local" });
    const runLocal = vi.fn();
    await hearRecording({ ...input, measurePronunciation: false }, {
      hearWithGemini: vi.fn().mockResolvedValue({ transcript: "hello", deliveryReport: delivery }), runLocal,
    });
    expect(runLocal).not.toHaveBeenCalled();
  });

  it("transcribes and measures in one local run, writing the Delivery Report from what was measured", async () => {
    save({ transcription: "local", pronunciation: "local" });
    const runLocal = vi.fn().mockResolvedValue([localItem]);
    const heard = await hearRecording({ ...input, reference: "the thorough review" }, { runLocal });
    expect(runLocal).toHaveBeenCalledOnce();
    expect(runLocal.mock.calls[0]![0]).toMatchObject({ transcribe: true, items: [{ reference: "the thorough review" }] });
    expect(heard.transcript).toBe("the thorough");
    expect(heard.deliveryReport.paceWpm).toBe(110);
    expect(heard.deliveryReport.suspectedMispronunciations).toEqual(["thorough"]);
    expect(heard.deliveryReport.pronunciation).toEqual(measured);
  });

  it("returns an empty transcript for a local run that heard no speech, and a configuration failure when the engine is not installed", async () => {
    save({ transcription: "local" });
    const silent = await hearRecording(input, { runLocal: vi.fn().mockResolvedValue([{ id: "item", error: { kind: "no-speech", message: "x" } }]) });
    expect(silent.transcript).toBe("");
    await expect(hearRecording(input, { runLocal: vi.fn().mockRejectedValue(new LocalEngineError("not-installed", "x")) }))
      .rejects.toMatchObject({ kind: "configuration" });
  });

  it("describes local measurements in the Delivery Report's own terms", () => {
    expect(deliveryFromLocal(localItem)).toEqual({
      paceWpm: 110,
      pauses: "2 pauses; 1 long (the longest 1.1 s, the first at 1.5 s)",
      intelligibility: "measured pronunciation accuracy 71/100 (mostly clear)",
      suspectedMispronunciations: ["thorough"],
      intonation: "pitch range 6.5 semitones around 180 Hz (moderately varied)",
    });
    expect(pronunciationFromLocal({ id: "item", error: { kind: "x", message: "y" } })).toBeUndefined();
  });
});

describe("setup status and the settings route", () => {
  const base: SetupStatusDeps = {
    providers: () => [
      { provider: "claude", availability: "available" },
      { provider: "codex", availability: "available" },
      { provider: "agy", availability: "available" },
    ],
    preflight: () => ({}),
    settings: () => ({
      geminiApiKey: undefined, openaiApiKey: undefined, geminiJudgeModel: "", openaiJudgeModel: "",
      openaiTextPrimary: "codex", generationProviders: ["claude"], verifyProviders: ["codex"],
    }),
    onPath: () => true,
    rubricsSource: () => "rewritten",
    recheckClis: async () => undefined,
  };
  const withSettings = (extra: Partial<ReturnType<SetupStatusDeps["settings"]>>): SetupStatusDeps => ({
    ...base, settings: () => ({ ...base.settings(), ...extra }),
  });

  it("leaves Speaking scoring off on a machine with no key and the original choices", () => {
    expect(setupStatus(base).capabilities["speaking-scoring"]).toBe(false);
  });

  it("turns Speaking scoring on with no key once a CLI transcribes and a CLI judges", () => {
    const status = setupStatus(withSettings({ transcription: "agy", judges: ["agy", "claude"], arbiterProviders: ["claude"] }));
    expect(status.capabilities["speaking-scoring"]).toBe(true);
    expect(status.capabilities["writing-scoring"]).toBe(true);
    expect(status.agyCli).toBe("ready");
  });

  it("needs the local speech engine only when it transcribes, never for a measurement", () => {
    const transcribing = setupStatus(withSettings({ transcription: "local", judges: ["claude"], localSpeechEngine: false }));
    expect(transcribing.capabilities["speaking-scoring"]).toBe(false);
    expect(transcribing.missing).toContainEqual({ piece: "local-speech-engine", disables: ["speaking-scoring"] });
    const measuring = setupStatus(withSettings({ transcription: "agy", judges: ["agy"], pronunciation: "local", localSpeechEngine: false }));
    expect(measuring.capabilities["speaking-scoring"]).toBe(true);
    expect(measuring.missing).toContainEqual({ piece: "local-speech-engine", disables: [] });
  });

  it("turns scoring off when the only Arbiter is not signed in", () => {
    const status = setupStatus({
      ...withSettings({ transcription: "agy", judges: ["agy"], arbiterProviders: ["codex"] }),
      providers: () => [
        { provider: "claude", availability: "available" },
        { provider: "codex", availability: "circuit-open", failureKind: "authentication" },
        { provider: "agy", availability: "available" },
      ],
    });
    expect(status.capabilities["writing-scoring"]).toBe(false);
    expect(status.capabilities["speaking-scoring"]).toBe(false);
  });

  function routes(afterSave = vi.fn()) {
    const deps = {
      read: () => getAppSettings(),
      save: (next: unknown) => saveAppSettings(next),
      status: () => setupStatus(withSettings({ ...getAppSettings(), localSpeechEngine: true })),
      cliInstalled: () => true,
      afterSave,
    };
    return { app: buildSettingsRoutes(deps), deps, afterSave };
  }

  it("serves the saved choices with what this machine can do, naming what a missing option needs", () => {
    const view = settingsView(routes().deps);
    expect(view.settings).toEqual(defaultAppSettings());
    expect(view.options.judges.gemini).toEqual({ ready: false, reason: "needs a Gemini key", hearsAudio: true });
    expect(view.options.judges.agy).toEqual({ ready: true, hearsAudio: true });
    expect(view.options.judges.claude).toEqual({ ready: true, hearsAudio: false });
    expect(view.options.transcription.local).toEqual({ ready: true });
    expect(view.options.pronunciation.azure.ready).toBe(false);
  });

  it("saves a full set of choices, re-runs the checks and answers with the new view", async () => {
    const { app, afterSave } = routes();
    const next = { ...defaultAppSettings(), judges: ["agy", "claude"], transcription: "agy", pronunciation: "local" };
    const response = await app.request("/", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(next) });
    expect(response.status).toBe(200);
    expect((await response.json()).settings).toEqual(next);
    expect(getAppSettings()).toEqual(next);
    expect(afterSave).toHaveBeenCalledOnce();
  });

  it("refuses choices the schema does not allow and saves nothing", async () => {
    const { app, afterSave } = routes();
    const response = await app.request("/", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...defaultAppSettings(), judges: [] }) });
    expect(response.status).toBe(400);
    expect(getAppSettings()).toEqual(defaultAppSettings());
    expect(afterSave).not.toHaveBeenCalled();
  });
});
