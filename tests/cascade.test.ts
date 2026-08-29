import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync, readFileSync, unlinkSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const TEST_DIR = resolve(tmpdir(), `vibelm-cascade-test-${Date.now()}`);
const CONFIG_DIR = resolve(tmpdir(), `vibelm-cascade-data-${Date.now()}`);
process.env.VIBE_LM_DATA_DIR = CONFIG_DIR;

function makeConfig(overrides: Record<string, unknown> = {}) {
  const base = { workspacePath: TEST_DIR };
  const merged = { ...base, ...overrides };
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true });
  }
  writeFileSync(resolve(CONFIG_DIR, "config.json"), JSON.stringify(merged, null, 2));
}

function makeCtl(options: { maxOrchestratorTurns?: number; contextLength?: number; toolToggles?: Record<string, boolean> } = {}) {
  const base = { getWorkingDirectory: () => TEST_DIR };
  if (typeof options.maxOrchestratorTurns !== "number" && typeof options.contextLength !== "number" && !options.toolToggles) {
    return base as any;
  }
  return {
    ...base,
    // Faithful to the real SDK, which implements this as
    // `getPluginConfig(configSchematics) { return configSchematics.parse(this.pluginConfig); }`
    // with no default parameter — so a schematics-less call throws. The previous double here
    // accepted `getPluginConfig()` with no argument, which is exactly how the tools.contextLength
    // bug survived: production called it wrongly, the double tolerated it, and the setting was
    // dead in every shipped build. Requiring the argument makes that failure mode a test failure.
    getPluginConfig: (schematics?: unknown) => {
      if (!schematics || typeof (schematics as { parse?: unknown }).parse !== "function") {
        throw new TypeError("getPluginConfig requires the configSchematics argument");
      }
      return {
        get: (key: string) => {
          if (key === "tools.maxOrchestratorTurns" || key === "maxOrchestratorTurns") return options.maxOrchestratorTurns;
          if (key === "tools.contextLength" || key === "contextLength") return options.contextLength;
          if (key.startsWith("tools.") || options.toolToggles) {
            const toolKey = key.startsWith("tools.") ? key.slice("tools.".length) : key;
            if (options.toolToggles && toolKey in options.toolToggles) return options.toolToggles[toolKey];
          }
          return undefined;
        },
      };
    },
  } as any;
}

describe("vibeLM Cascade Integration", () => {
  // Pin the loaded-model architecture so the suite never depends on whichever model the developer
  // happens to have loaded in LM Studio. toolsProvider() consults the arch to decide whether to offer
  // `amend` (Harmony families must not be — they have a native final channel), so without this the
  // tool list would silently change between machines. qwen3_5 is a non-Harmony arch, i.e. amend on.
  before(async () => {
    const { setLoadedModelInfoOverride } = await import("../src/toolsProvider");
    setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: null });
  });

  before(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
    mkdirSync(TEST_DIR, { recursive: true });
    mkdirSync(resolve(TEST_DIR, "src"), { recursive: true });
    writeFileSync(resolve(TEST_DIR, "src", "main.ts"), 'console.log("hello from vibeLM");\n');
    makeConfig();
  });

  beforeEach(() => {
    // Each test expects a clean slate. bootstrapSessionState's "no history at all" path now correctly
    // carries over a persisted plan/managedContextBlocks (fixed a live bug where a hot-reloaded/
    // restarted process silently dropped an in-progress plan), so a plan left on disk by a previous
    // test would otherwise leak forward into tests that expect no plan/no managed-context yet.
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");
    if (existsSync(rsPath)) rmSync(rsPath);
  });

  it("returns an actionable normal result to LM Studio when a tool fails", async () => {
    const { toolResultForModel } = await import("../src/toolsProvider");
    const result = toolResultForModel({ ok: false, error: "Path not found: /missing" }, { status: () => undefined });
    assert.equal(typeof result, "string");
    assert.match(result as string, /Tool failed: Path not found: \/missing/);
    assert.match(result as string, /Continue the conversation/i);
  });

  it("blocks LM Studio Hub publishing unless this exact commit has the matching release tag", () => {
    const cwd = resolve(import.meta.dirname, "..");
    const result = spawnSync(process.execPath, ["scripts/verify-hub-release.mjs"], {
      cwd,
      encoding: "utf8",
    });
    const version = JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8")).version;
    const onTaggedCommit = (() => {
      try {
        const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).stdout.trim();
        const tagged = spawnSync("git", ["rev-list", "-n", "1", `v${version}`], { cwd, encoding: "utf8" }).stdout.trim();
        return tagged !== "" && head === tagged;
      } catch {
        return false;
      }
    })();
    if (onTaggedCommit) {
      assert.equal(result.status, 0, "the tagged release commit must be publishable to Hub");
    } else {
      assert.notEqual(result.status, 0, "an untagged development commit must not be publishable to Hub");
      assert.match(`${result.stdout}\n${result.stderr}`, /release tag|tagged commit/i);
    }
  });

  after(() => {
    if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
    if (existsSync(CONFIG_DIR)) rmSync(CONFIG_DIR, { recursive: true });
  });

  it("should load tools provider and return tools", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider({ getWorkingDirectory: () => TEST_DIR } as any);
    assert.ok(Array.isArray(tools), "tools must be an array");
    assert.ok(tools.length >= 1, "expected at least 1 tool");
  });

  it("should expose the amend tool (renamed from respond_to_user)", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider({ getWorkingDirectory: () => TEST_DIR } as any);
    const amend = tools.find((t: any) => t.name === "amend");
    assert.ok(amend, "amend tool must be present");
    assert.ok(amend.implementation, "amend must have implementation");
  });

  it("should expose tools that are defaultEnabled or toggled on", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider({ getWorkingDirectory: () => TEST_DIR } as any);
    const toolNames = tools.map((t: any) => t.name);
    const mustBeExposed = [
      "set_workspace", "explore_workspace", "get_config",
      "save_memory", "compact_context", "search_memory",
      "web_fetch", "calculate", "get_current_datetime",
      "list_files", "read_file", "write_file",
      "search_files", "bash_terminal", "web_search",
      "amend",
    ];
    for (const name of mustBeExposed) {
      assert.ok(toolNames.includes(name), `${name} must be exposed`);
    }
  });

  it("should not expose respond_to_user (renamed to amend)", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider({ getWorkingDirectory: () => TEST_DIR } as any);
    const toolNames = tools.map((t: any) => t.name);
    assert.ok(!toolNames.includes("respond_to_user"), "respond_to_user should not exist");
  });

  it("should force amend on even when config disables it", async () => {
    makeConfig({ toolToggles: { amend: false } });
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider({ getWorkingDirectory: () => TEST_DIR } as any);
    const amend = tools.find((t: any) => t.name === "amend");
    assert.ok(amend, "amend must stay enabled as a mandatory finalizer");
    makeConfig();
  });

  it("should allow amend to pass with a real answer", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider({ getWorkingDirectory: () => TEST_DIR } as any);
    const amend = tools.find((t: any) => t.name === "amend");
    assert.ok(amend, "amend tool must be present");
    const result = await amend.implementation({ text: "Here is the completed result." });
    assert.ok(result?.ok, "amend should accept a concrete final response");
    assert.equal(result.data.text, "Here is the completed result.");
  });

  // amend was defined with a bare tool({...}) instead of wrapTool(tool({...}), "amend") like every
  // other tool, so it never went through wrapTool's logging path. Every other tool call is written to
  // session-log.jsonl as a turn entry; amend calls were invisible to it. Live-observed: a full 37-tool
  // one-session run showed "amend" succeeding in the LM Studio UI, but grepping the session log for
  // it, across the log's entire history, returned zero matches.
  it("logs amend calls to the session log like every other tool", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const logPath = resolve(CONFIG_DIR, "session-log.jsonl");
    const before = existsSync(logPath) ? readFileSync(logPath, "utf-8").split("\n").filter(Boolean).length : 0;

    const tools = await toolsProvider({ getWorkingDirectory: () => TEST_DIR } as any);
    const amend = tools.find((t: any) => t.name === "amend");
    await amend.implementation({ text: "Logged amend call for the regression test." });

    const lines = readFileSync(logPath, "utf-8").split("\n").filter(Boolean);
    const newEntries = lines.slice(before).map((l) => JSON.parse(l));
    const amendTurn = newEntries.find((e) => e.type === "turn" && e.content === "amend");
    assert.ok(amendTurn, "amend must produce a turn entry in session-log.jsonl, the same as every other tool");
  });

  // wrapTool increments turnCounter once before calling the wrapped implementation. amend's own body
  // used to increment it again, which would have double-counted every amend call once it went through
  // wrapTool. The fix removed amend's own increment; this pins that it happens exactly once.
  it("increments turnCounter exactly once per amend call, not twice", async () => {
    const { toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const ctl: any = { getWorkingDirectory: () => TEST_DIR };
    const state = await resolveSessionStateFromHistory(ctl, true);
    const before = state.turnCounter;

    const tools = await toolsProvider(ctl);
    const amend = tools.find((t: any) => t.name === "amend");
    await amend.implementation({ text: "Turn counter regression probe." });

    assert.equal(state.turnCounter, before + 1, "amend must advance the turn counter by exactly one");
  });

  it("should reject passive handoffs via amend before turn cap", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({ maxOrchestratorTurns: 50 }));
    const amend = tools.find((t: any) => t.name === "amend");
    assert.ok(amend, "amend tool must be present");
    const result = await amend.implementation({ text: "Let me know if you want more." });
    assert.ok(!result?.ok, "passive handoff should be rejected before the cap");
    assert.match(String(result.error), /passive handoff/i);
  });

  it("lets amend escape an untouched plan after three tool turns instead of looping forever", async () => {
    const { toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const ctl = makeCtl({ maxOrchestratorTurns: 50 });
    await resolveSessionStateFromHistory(ctl, true);
    const tools = await toolsProvider(ctl);
    const createPlan = tools.find((t: any) => t.name === "create_plan");
    const getPlan = tools.find((t: any) => t.name === "get_plan");
    const amend = tools.find((t: any) => t.name === "amend");
    assert.ok(createPlan && getPlan && amend, "plan and amend tools must be present");

    await createPlan.implementation({ goal: "Investigate the issue", steps: ["Gather evidence"] });
    const blocked = await amend.implementation({ text: "I need to report the blocker." });
    assert.ok(!blocked?.ok, "amend must still reject an untouched plan during the first two turns");
    await getPlan.implementation({});
    const escaped = await amend.implementation({ text: "I need to report the blocker." });
    assert.ok(escaped?.ok, "amend must allow a bounded escape after three tool turns");
  });

  it("should allow amend when at turn cap even for passive text", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({ maxOrchestratorTurns: 2 }));
    const amend = tools.find((t: any) => t.name === "amend");
    assert.ok(amend, "amend tool must be present");
    await amend.implementation({ text: "First turn" });
    const result = await amend.implementation({ text: "Let me know if you want more." });
    assert.ok(result?.ok, "amend should allow passive text at turn cap");
  });

  it("should honor per-tool on/off toggles from plugin config", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({
      toolToggles: {
        generate_uuid: false,
        generate_password: false,
      },
    }));
    const toolNames = tools.map((tool: any) => tool.name);
    assert.ok(!toolNames.includes("generate_uuid"), "disabled generate_uuid should not be exposed");
    assert.ok(!toolNames.includes("generate_password"), "disabled generate_password should not be exposed");
    assert.ok(toolNames.includes("amend"), "amend must remain exposed");
  });

  it("bounds each bridge handover entry so one long paste cannot blow the tick's context", async () => {
    const { preprocessMessage, getBridgeHandoverForTest } = await import("../src/toolsProvider") as any;
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "" }),
    };
    // The buffer was capped at 5 entries but not by size. Five long messages
    // produced a summarize prompt big enough to fail the tick outright with
    // "Context size has been exceeded" (observed live in LM Studio's plugin log).
    const huge = "y".repeat(50_000);
    for (let i = 0; i < 5; i++) await preprocessMessage(huge, ctl);

    const buf: string[] = getBridgeHandoverForTest();
    assert(buf.length <= 5, `handover keeps at most 5 entries, got ${buf.length}`);
    for (const entry of buf) {
      assert(
        entry.length < 10_000,
        `each handover entry must be bounded, got ${entry.length} chars`,
      );
    }
    assert(
      buf.join("\n\n").length < 60_000,
      `whole handover buffer must stay bounded, got ${buf.join("\n\n").length} chars`,
    );
  });

  it("keeps disabled tools out of the unattended vibe_bridge capability set", async () => {
    const { resolveBridgeTickToolNames } = await import("../src/toolsProvider");
    const enabled = resolveBridgeTickToolNames(["vibe_bridge", "read_file", "get_plan"]);
    assert.deepEqual(enabled, ["read_file", "get_plan"]);
    assert.ok(!enabled.includes("write_file"), "a disabled write_file tool must never be available to a bridge tick");
  });

  it("redacts SSH credentials before persisting a tool turn", async () => {
    const { sanitizeToolArgsForLog } = await import("../src/toolsProvider");
    const serialized = JSON.stringify(sanitizeToolArgsForLog({
      host: "server.example",
      password: "do-not-persist-me",
      nested: { apiToken: "also-secret" },
    }));
    assert.doesNotMatch(serialized, /do-not-persist-me|also-secret/);
    assert.match(serialized, /\[REDACTED\]/);
  });

  it("rejects file writes through a workspace symlink that points outside", async () => {
    const outside = resolve(TEST_DIR, "..", `vibelm-outside-${Date.now()}`);
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, resolve(TEST_DIR, "outside-link"));
    try {
      const { toolsProvider } = await import("../src/toolsProvider");
      const tools = await toolsProvider(makeCtl());
      const writeFile = tools.find((tool: any) => tool.name === "write_file");
      const result = await writeFile.implementation({ filePath: "outside-link/escaped.txt", content: "nope" });
      assert.ok(!result.ok);
      assert.match(result.error, /outside the workspace/);
      assert.ok(!existsSync(resolve(outside, "escaped.txt")));
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(resolve(TEST_DIR, "outside-link"), { force: true });
    }
  });

  it("should export configSchematics", () => {
    const { configSchematics } = require("../src/config");
    assert.ok(configSchematics, "configSchematics must be exported");
  });

  it("should export session related functions", async () => {
    const { SessionLog } = await import("../src/sessionLog");
    assert.ok(typeof SessionLog === "function", "SessionLog must be a class");
  });

  it("SessionLog should log and retrieve checkpoints", async () => {
    const { SessionLog } = await import("../src/sessionLog");
    const logPath = resolve(TEST_DIR, "test-session-log.jsonl");
    const log = new SessionLog(logPath);
    log.startTurn({ type: "turn", sessionId: "test-1", ts: new Date().toISOString(), turn: 1, role: "user", content: "hello" });
    log.saveCheckpoint("test checkpoint", ["cascade:test"], 1, "test-1");
    const checkpoints = log.searchCheckpoints("test-1", 10);
    assert.ok(checkpoints.length === 1, `should find checkpoint: got ${checkpoints.length}`);
    log.clear();
  });

  it("parseLoadedModelInfo reads the loaded context length, not the model's max ceiling", async () => {
    const { parseLoadedModelInfo } = await import("../src/toolsProvider");
    // Mirrors the live payload: the loaded model's real window (40640) is far below its max (262144).
    const info = parseLoadedModelInfo({
      data: [
        { id: "other", state: "not-loaded", arch: "llama", loaded_context_length: 999999 },
        { id: "qwen/qwen3.5-9b", state: "loaded", arch: "qwen3_5", loaded_context_length: 40640 },
      ],
    } as any);
    assert.equal(info.loadedContextLength, 40640, "must use loaded_context_length of the loaded model, not max");
    assert.equal(info.arch, "qwen3_5");
    // Missing loaded_context_length → null (falls back to SDK/default resolution downstream).
    assert.equal(parseLoadedModelInfo({ data: [{ id: "m", state: "loaded", arch: "gemma4" }] } as any).loadedContextLength, null);
  });

  it("budget/compaction thresholds computed from the real loaded window fire before overflow", async () => {
    // This test used to recompute `window * 0.5` locally and assert the result equalled itself,
    // while production used a different ratio entirely — so it could not have caught a drift in the
    // thing it claimed to guard. It now calls the production functions.
    const { parseLoadedModelInfo, hardPromptBudgetLimit, compactionBand, usablePromptTokens } = await import("../src/toolsProvider") as any;
    const window: number = parseLoadedModelInfo({ data: [{ state: "loaded", arch: "qwen3_5", loaded_context_length: 40640 }] } as any).loadedContextLength!;

    const usable = usablePromptTokens(window);
    const hardLimit = hardPromptBudgetLimit(window);
    const { compactAtTokens, compactDownToTokens } = compactionBand(window);

    // The whole point of the ladder: each rung is strictly inside the one above it, so every
    // threshold is reachable while the model can still act.
    assert.ok(usable < window, `usable budget (${usable}) must be below the raw window (${window}) — output room and tool definitions are spoken for`);
    assert.ok(hardLimit <= usable, `hard limit (${hardLimit}) must not exceed the usable budget (${usable})`);
    assert.ok(compactAtTokens < hardLimit, `compaction (${compactAtTokens}) must trip before the hard limit (${hardLimit})`);
    assert.ok(compactDownToTokens < compactAtTokens, `the compaction floor (${compactDownToTokens}) must sit below its trigger (${compactAtTokens}), or compaction retriggers every turn`);
  });

  it("leaves an over-limit prompt to LM Studio's native rolling window", async () => {
    const { preprocessMessage } = await import("../src/toolsProvider");
    const history = "x".repeat(32768 * 2);
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => history }),
      getModelContextWindow: () => 32768,
    };
    const processed = await preprocessMessage("continue the benchmark", ctl);
    assert.equal(processed, null, "vibeLM must not replace the user turn before native rollingWindow can run");
  });

  it("warns the model to compact once context pressure is real but before overflow", async () => {
    const { preprocessMessage } = await import("../src/toolsProvider");
    const contextWindow = 32768;
    // Sit between the pressure trigger (0.75 of the hard budget) and the hard
    // budget itself, so there is still room to act. This band used to be
    // unreachable, because the default warning line sat ABOVE the hard limit,
    // so a long session ran straight into "Context size has been exceeded".
    // The window is read from the provider so the sizing holds whether or not
    // a live LM Studio instance is reachable.
    const { getEffectiveContextWindowForTest } = await import("../src/toolsProvider") as any;
    const baseCtl: any = {
      getWorkingDirectory: () => TEST_DIR,
      getModelContextWindow: () => contextWindow,
    };
    const w: number = await getEffectiveContextWindowForTest(baseCtl);
    const hardLimitTokens = Math.max(512, Math.floor(w * 0.30));
    const targetTokens = Math.floor(hardLimitTokens * 0.85); // between 0.75 and 1.0
    const history = "x".repeat(targetTokens * 4);
    const ctl: any = {
      ...baseCtl,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => history }),
    };
    const processed = await preprocessMessage("continue the benchmark", ctl);
    assert(processed, "must surface context pressure while the model can still act on it");
    assert.match(processed!, /CONTEXT PRESSURE/);
    assert.match(processed!, /compact_context/);
    assert(
      processed!.includes("continue the benchmark"),
      "the user's own turn must be preserved, not replaced",
    );
  });

  it("stays silent on a small prompt so ordinary turns are untouched", async () => {
    const { preprocessMessage } = await import("../src/toolsProvider");
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "user: hi\nassistant: hello\n" }),
      getModelContextWindow: () => 32768,
    };
    const processed = await preprocessMessage("what is 2+2?", ctl);
    if (processed) assert.doesNotMatch(processed, /CONTEXT PRESSURE/);
  });

  it("reasoningDirectiveFor maps effort + arch to each family's native thinking control", async () => {
    const { reasoningDirectiveFor } = await import("../src/toolsProvider");
    // gpt-oss: native Harmony tiers, deterministic; off/low both hit its floor (Harmony has no "off" tier)
    assert.equal(reasoningDirectiveFor("off", "gpt-oss"), "Reasoning: low");
    assert.equal(reasoningDirectiveFor("low", "gpt_oss"), "Reasoning: low");
    assert.equal(reasoningDirectiveFor("medium", "gptoss"), "Reasoning: medium");
    assert.equal(reasoningDirectiveFor("high", "gpt-oss"), "Reasoning: high");
    // Qwen: binary /think–/no_think toggle is the only native lever, but low/medium/high must still
    // be textually distinct so the setting isn't a no-op across the three "on" tiers.
    assert.equal(reasoningDirectiveFor("off", "qwen3"), "/no_think");
    const qwenLow = reasoningDirectiveFor("low", "qwen35");
    const qwenMedium = reasoningDirectiveFor("medium", "qwen3_5");
    const qwenHigh = reasoningDirectiveFor("high", "qwen3");
    assert.match(qwenLow, /^\/think/);
    assert.match(qwenMedium, /^\/think/);
    assert.match(qwenHigh, /^\/think/);
    assert.notEqual(qwenLow, qwenMedium);
    assert.notEqual(qwenMedium, qwenHigh);
    assert.notEqual(qwenLow, qwenHigh);
    // Models without an explicit control (Llama/Mistral/Gemma/DeepSeek/GLM/Phi/etc.): every level
    // must produce a distinct, non-empty natural-language directive — no silent no-ops.
    const genericOff = reasoningDirectiveFor("off", "gemma4");
    const genericLow = reasoningDirectiveFor("low", "glm4v");
    const genericMedium = reasoningDirectiveFor("medium", "gemma4");
    const genericHigh = reasoningDirectiveFor("high", "llama");
    for (const directive of [genericOff, genericLow, genericMedium, genericHigh]) {
      assert.ok(directive.length > 0, "reasoning directive must not be empty");
    }
    assert.match(genericOff, /do not produce extended/i);
    assert.match(genericLow, /brief/i);
    assert.notEqual(genericMedium, "");
    assert.notEqual(genericHigh, "");
    assert.notEqual(genericMedium, genericHigh);
    assert.notEqual(genericLow, genericMedium);
  });

  it("resolveBridgeTickMaxTokens gives a generous floor to architectures that can't actually turn reasoning off (live-tested: gemma-4, phi-4-mini-reasoning, and Nemotron-H all kept producing full reasoning_content regardless of directive — LM Studio's own native reasoning API even outright rejected 'off' for phi-4-mini-reasoning), so a tight token budget can't silently starve the tick before it reaches its answer", async () => {
    const { resolveBridgeTickMaxTokens } = await import("../src/toolsProvider");
    // Confirmed-unsuppressable architectures from live testing get an explicit generous floor.
    for (const arch of ["gemma4", "Gemma-4", "Phi-3", "phi-4", "nemotron_h_moe", "nemotron"]) {
      assert.equal(resolveBridgeTickMaxTokens(arch), 6000, `${arch} should get the reasoning-safe token floor`);
    }
    // Architectures with a real, confirmed-working off-switch (or none of this baked-in behavior)
    // are left alone — no artificial cap where the default already works fine.
    for (const arch of ["qwen3", "gpt-oss", "Llama", "granitehybrid", "DeepSeek 2", "glm4v", ""]) {
      assert.equal(resolveBridgeTickMaxTokens(arch), undefined, `${arch} should not get an artificial cap`);
    }
  });

  it("reasoningDirectiveForSession lets a plan step's thinking override the session-wide reasoningEffort", async () => {
    const { toolsProvider, reasoningDirectiveFor, reasoningDirectiveForSession, resolveSessionStateFromHistory, setLoadedModelInfoOverride } = await import("../src/toolsProvider");
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      getPluginConfig: () => ({ get: (key: string) => (key === "tools.reasoningEffort" || key === "reasoningEffort") ? "high" : undefined }),
    };
    // Force the "no live LM Studio model" fallback (arch: "") so this test is deterministic whether
    // or not a real LM Studio instance happens to be reachable at API_BASE while tests run. This used
    // to monkeypatch globalThis.fetch; the override seam does the same job without touching a global,
    // and it also takes precedence over the suite-wide arch pin in this file's before() hook.
    setLoadedModelInfoOverride({ arch: "", loadedContextLength: null });
    try {
      await resolveSessionStateFromHistory(ctl, true);
      const tools = await toolsProvider(ctl);
      const createPlan: any = tools.find((t: any) => t.name === "create_plan");
      const updatePlanStep: any = tools.find((t: any) => t.name === "update_plan_step");

      // No plan yet: falls back to the session-wide config ("high").
      const beforePlan = await reasoningDirectiveForSession(ctl);
      assert.equal(beforePlan, reasoningDirectiveFor("high", ""));

      // A step marked "off" should win over the session's "high" while it's the current (pending) step.
      await createPlan.implementation({
        goal: "test goal",
        steps: [{ description: "a mechanical step", thinking: "off" }, "an ordinary step"],
        autoStart: false,
      });
      const duringOffStep = await reasoningDirectiveForSession(ctl);
      assert.equal(duringOffStep, reasoningDirectiveFor("off", ""));

      // Marking it in_progress (still the current step) keeps the override in effect.
      await updatePlanStep.implementation({ index: 0, status: "in_progress" });
      const stillOverridden = await reasoningDirectiveForSession(ctl);
      assert.equal(stillOverridden, reasoningDirectiveFor("off", ""));

      // Once step 0 is done, the current step becomes step 1, which has no override — falls back to config.
      await updatePlanStep.implementation({ index: 0, status: "done" });
      const afterStepDone = await reasoningDirectiveForSession(ctl);
      assert.equal(afterStepDone, reasoningDirectiveFor("high", ""));

      // update_plan_step can also set/change a step's override directly.
      await updatePlanStep.implementation({ index: 1, status: "in_progress", thinking: "low" });
      const viaUpdateStep = await reasoningDirectiveForSession(ctl);
      assert.equal(viaUpdateStep, reasoningDirectiveFor("low", ""));
    } finally {
      // Back to this file's suite-wide pin (a non-Harmony arch, i.e. amend enabled).
      setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: null });
      // Leaves a persisted plan on disk (config.json's runtime-state.json is shared across this whole
      // file's tests). bootstrapSessionState's "no history at all" path now correctly carries over a
      // persisted plan (fixed a live bug), so a leftover plan here would otherwise leak into later
      // tests that expect a genuinely clean/no-plan slate.
      const rsPath = resolve(CONFIG_DIR, "runtime-state.json");
      if (existsSync(rsPath)) rmSync(rsPath);
    }
  });

  it("captures vibeLM's own emitted directive into managedContextBlocks at emission time, bounded to the most recent one", async () => {
    const { preprocessMessage, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const ctl = makeCtl();
    await resolveSessionStateFromHistory(ctl, true);

    const first = await preprocessMessage("1. do a\n2. do b\n3. do c", ctl);
    assert.ok(first?.includes("[vibeLM:managed-context]"), "a multi-step message should trigger a task-mode directive");
    assert.match(first as string, /1\. do a\n2\. do b\n3\. do c/, "the rewrite must preserve the exact latest multi-step request");
    assert.match(first as string, /prioritize it over recapping earlier work/i, "the latest request must outrank stale recap context");

    const runtimeStatePath = resolve(CONFIG_DIR, "runtime-state.json");
    const persisted1 = JSON.parse(readFileSync(runtimeStatePath, "utf-8"));
    assert.equal(persisted1.managedContextBlocks.length, 1, "exactly one directive should be captured");
    assert.match(persisted1.managedContextBlocks[0], /Task mode/);

    const second = await preprocessMessage("1. do x\n2. do y", ctl);
    assert.ok(second?.includes("[vibeLM:managed-context]"));
    const persisted2 = JSON.parse(readFileSync(runtimeStatePath, "utf-8"));
    assert.equal(persisted2.managedContextBlocks.length, 1, "captured directive stays bounded to the most recent one, no unbounded growth");
  });

  it("coarseToolSignature collapses shell programs by name but keeps non-shell calls exact", async () => {
    const { coarseToolSignature } = await import("../src/toolsProvider");
    // Same program, different args → same coarse family.
    assert.equal(
      coarseToolSignature("bash_terminal", { command: "ls /usr/local/bin/node" }),
      coarseToolSignature("bash_terminal", { command: "ls /usr/bin/node" }),
      "distinct-arg calls to the same program must share a coarse signature",
    );
    // Common no-op prefixes are skipped so `sudo ls` and `ls` share a family.
    assert.equal(
      coarseToolSignature("bash_terminal", { command: "sudo ls /a" }),
      coarseToolSignature("bash_terminal", { command: "ls /b" }),
    );
    // Different program → different family.
    assert.notEqual(
      coarseToolSignature("bash_terminal", { command: "ls /a" }),
      coarseToolSignature("bash_terminal", { command: "cat /a" }),
    );
    // Non-shell tools keep their exact signature — different args stay distinct, no over-firing.
    assert.notEqual(
      coarseToolSignature("read_file", { path: "/a" }),
      coarseToolSignature("read_file", { path: "/b" }),
    );
  });

  it("semantic loop guard trips on repeated shell probing with different args (the node-hunt failure)", async () => {
    const { toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const ctl = makeCtl({ maxOrchestratorTurns: 0 }); // disable the turn cap so the loop guard is what fires
    await resolveSessionStateFromHistory(ctl, true);   // fresh state: empty toolCallHistory
    const tools = await toolsProvider(ctl);
    const bash = tools.find((t: any) => t.name === "bash_terminal");
    assert.ok(bash?.implementation, "bash_terminal must be present");

    // Replays the observed live failure: probing for node/npm one path per turn. Every call has a
    // distinct exact signature, so only the coarse (program-name) guard can catch it.
    // These paths are deliberately impossible on both developer machines and hosted CI runners.
    // Real system paths such as /usr/local/bin/node may exist in CI, and a successful probe must
    // correctly reset the no-progress streak.
    const probes = [
      "ls /vibelm-definitely-missing-probe-a",
      "ls /vibelm-definitely-missing-probe-b",
      "ls /vibelm-definitely-missing-probe-c",
      "ls /vibelm-definitely-missing-probe-d",
      "ls /vibelm-definitely-missing-probe-e",
      "ls /vibelm-definitely-missing-probe-f",
    ];
    let loopError: string | null = null;
    let tripIndex = -1;
    for (let i = 0; i < probes.length; i++) {
      const res: any = await bash.implementation({ command: probes[i] }, {});
      if (res && res.ok === false && /loop detected/i.test(res.error || "")) {
        loopError = res.error;
        tripIndex = i;
        break;
      }
    }
    assert.ok(loopError, "distinct-arg shell probing must eventually trip the loop guard");
    assert.equal(tripIndex, 4, "guard should trip on the 5th consecutive same-program probe");
    assert.match(loopError as string, /change strategy|amend/i, "the steering message must point the model to a new approach");
  });

  it("does not treat successful distinct node commands as a loop or poison the next unrelated tool", async () => {
    const { toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const ctl = makeCtl({ maxOrchestratorTurns: 0 });
    await resolveSessionStateFromHistory(ctl, true);
    const tools = await toolsProvider(ctl);
    const bash: any = tools.find((t: any) => t.name === "bash_terminal");
    const getPlan: any = tools.find((t: any) => t.name === "get_plan");

    for (const value of ["add", "list", "complete", "list-again", "clear"]) {
      const result = await bash.implementation({ command: `node -e "console.log('${value}')"` }, {});
      assert.equal(result?.ok, true, `successful node command ${value} must not be rejected as a loop`);
    }

    const unrelated = await getPlan.implementation({}, {});
    assert.notEqual(unrelated?.ok, false, "an old shell family must never block an unrelated current tool");
  });

  it("does not let an exact-call loop rejection poison a different tool", async () => {
    const { toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const ctl = makeCtl({ maxOrchestratorTurns: 0 });
    await resolveSessionStateFromHistory(ctl, true);
    const tools = await toolsProvider(ctl);
    const bash: any = tools.find((t: any) => t.name === "bash_terminal");
    const getPlan: any = tools.find((t: any) => t.name === "get_plan");

    let rejected = false;
    for (let i = 0; i < 4; i++) {
      const result = await bash.implementation({ command: "printf exact-loop" }, {});
      rejected ||= result?.ok === false && /loop detected/i.test(result?.error || "");
    }
    assert.equal(rejected, true, "guard condition must be established before checking isolation");
    assert.notEqual((await getPlan.implementation({}, {}))?.ok, false, "a rejected exact call must not block get_plan");
  });

  it("distils tool results into deduped facts instead of dumping raw result blobs", async () => {
    const { toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const ctl = makeCtl({ maxOrchestratorTurns: 0 });
    await resolveSessionStateFromHistory(ctl, true);

    const tools = await toolsProvider(ctl);
    const bash = tools.find((t: any) => t.name === "bash_terminal");
    assert.ok(bash?.implementation, "bash_terminal must be present");

    // Four distinct failing `ls` probes (stays under the 5-call loop guard) + one successful command.
    for (const path of ["/vibelm-nope-a", "/vibelm-nope-b", "/vibelm-nope-c", "/vibelm-nope-d"]) {
      await bash.implementation({ command: `ls ${path}` }, {});
    }
    await bash.implementation({ command: "echo vibelm-ok" }, {});

    // The wrapper syncs the session it actually used to runtime-state on every turn; read it back so we
    // filter the log by the correct session id (toolsProvider re-bootstraps its own session).
    const sid = JSON.parse(readFileSync(resolve(CONFIG_DIR, "runtime-state.json"), "utf-8")).sessionId;

    const logPath = resolve(CONFIG_DIR, "session-log.jsonl");
    const mems = readFileSync(logPath, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((e: any) => e.type === "mem" && e.sessionId === sid);

    const lsFails = mems.filter((m: any) => (m.tags || []).includes("fact:bash_terminal:ls:fail"));
    assert.equal(lsFails.length, 1, "four equivalent failing probes must collapse to a single deduped fact");
    assert.match(lsFails[0].content, /^bash_terminal `ls .*` → failed/, "the fact must be a distilled one-liner");
    assert.ok(!lsFails[0].content.includes('{"ok"'), "the fact must not be a raw result blob");

    // Successful calls are keyed on their exact signature (not the coarse program name), so distinct
    // successes are each kept rather than collapsed — the fact tag therefore embeds the full command.
    const echoOk = mems.filter((m: any) => /bash_terminal `echo vibelm-ok` → ok/.test(m.content));
    assert.equal(echoOk.length, 1, "a successful command records its own outcome fact");
    assert.ok((echoOk[0].tags || []).some((t: string) => t.startsWith("fact:bash_terminal:") && t.endsWith(":ok")), "success fact is tagged with an ok-outcome key");
  });

  it("keeps distinct successful commands as separate facts but never leaks secret args into the fact key", async () => {
    const { distillToolFact } = await import("../src/toolsProvider");

    // Distinct successful commands must not collapse (regression caught in live testing).
    const a = distillToolFact("bash_terminal", { command: "cat a.txt" }, { ok: true, data: { exitCode: 0, stdout: "ALPHA", stderr: "" } });
    const b = distillToolFact("bash_terminal", { command: "cat b.txt" }, { ok: true, data: { exitCode: 0, stdout: "BRAVO", stderr: "" } });
    assert.notEqual(a.key, b.key, "distinct successful commands must get distinct dedupe keys");

    // A secret arg (ssh_exec password) must never appear in the key — the key is persisted as a
    // memory tag, so the success key is a hash of the signature, not the raw args.
    const s = distillToolFact(
      "ssh_exec",
      { host: "h", user: "u", password: "SUPERSECRET123", command: "whoami" },
      { ok: true, data: { exitCode: 0, stdout: "root", stderr: "" } },
    );
    assert.ok(!s.key.includes("SUPERSECRET123"), "the fact key must not embed the password");
    assert.ok(!s.fact.includes("SUPERSECRET123"), "the fact text must not embed the password");
  });

  it("buildContextSpine pins goal + plan + facts as the head (cut-the-middle retention)", async () => {
    const { buildContextSpine } = await import("../src/toolsProvider");
    const { SessionLog } = await import("../src/sessionLog");
    const logPath = resolve(CONFIG_DIR, `spine-${Date.now()}.jsonl`);
    const log = new SessionLog(logPath);
    const sid = "spine-sess";
    log.saveMemory(["fact:bash_terminal:ls:fail", `session:${sid}`], "bash_terminal `ls /x` → failed: not found", 1, sid, "/ws", "workspace");
    log.saveMemory(["fact:bash_terminal:#abc:ok", `session:${sid}`], "bash_terminal `cat a.txt` → ok: ALPHA-DATA", 2, sid, "/ws", "workspace");

    const state: any = {
      sessionId: sid,
      plan: {
        goal: "Build the widget",
        steps: [
          { index: 1, description: "scaffold project", status: "done" },
          { index: 2, description: "wire it up", status: "pending" },
        ],
        createdAt: "", updatedAt: "",
      },
    };

    const spine = buildContextSpine(log, state);
    assert.ok(spine, "spine must be built when a plan and facts exist");
    assert.match(spine as string, /Context spine/, "spine is a managed-context head block");
    assert.match(spine as string, /\[Goal\] Build the widget/, "goal is pinned in the head");
    assert.match(spine as string, /2\. \[pending\] wire it up/, "plan step statuses are pinned");
    assert.match(spine as string, /\[Established facts\]/, "distilled facts are pinned");
    assert.match(spine as string, /ALPHA-DATA/, "the learned fact survives the roll");

    // No plan, no facts → nothing worth pinning → null (never inject an empty head).
    const emptyLog = new SessionLog(resolve(CONFIG_DIR, `spine-empty-${Date.now()}.jsonl`));
    assert.equal(buildContextSpine(emptyLog, { sessionId: "empty", plan: null } as any), null, "no head to pin → null");
  });

  it("bash_terminal runs through an interactive login shell, so PATH additions from rc files (nvm, Homebrew, etc.) are visible", async () => {
    // Regression for a live-testing finding: a bare exec() inherits LM Studio.app's own env, which is
    // never an interactive login shell (GUI apps are launched via Launch Services, not a terminal), so
    // nvm/Homebrew/asdf — which extend PATH by sourcing .zshrc/.zprofile — were invisible to
    // bash_terminal even though the tools were genuinely installed. `$-` contains "i" only when the
    // shell that ran the command was interactive; this is what makes rc-file-sourced PATH edits (like
    // nvm's) actually take effect, portably on both zsh (macOS) and bash (Linux CI).
    const { toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const ctl = makeCtl({ maxOrchestratorTurns: 0 });
    await resolveSessionStateFromHistory(ctl, true);
    const tools = await toolsProvider(ctl);
    const bash = tools.find((t: any) => t.name === "bash_terminal");
    const result: any = await bash.implementation({ command: "echo FLAGS=$-" }, {});
    assert.ok(result.ok, "the command must execute successfully");
    assert.match(result.data.stdout, /FLAGS=\S*i\S*/, "the shell must run in interactive mode so rc-file PATH edits are sourced");
  });

  it("importance-tiered tool-result caps: reads keep more, failures keep less", async () => {
    const { resultCharBudget } = await import("../src/toolsProvider");
    assert.equal(resultCharBudget("read_file", { ok: true, data: "x".repeat(9000) }), 1500, "reads get the high tier");
    assert.equal(resultCharBudget("search_files", { ok: true, data: [] }), 1500, "searches get the high tier");
    assert.equal(resultCharBudget("read_file", { ok: false, error: "x".repeat(9000) }), 300, "a failed high-value read still gets the low failure tier");
    assert.equal(resultCharBudget("web_search", { ok: false, error: "x".repeat(9000) }), 300, "a failed high-value search still gets the low failure tier");
    assert.equal(resultCharBudget("bash_terminal", { ok: true, data: { exitCode: 1, stderr: "nope" } }), 300, "failures get the low tier");
    assert.equal(resultCharBudget("generate_uuid", { ok: true, data: "abc" }), 500, "everything else gets the default tier");
  });

  it("resets the tool-turn budget when completed work gives way to a fresh actionable follow-up", async () => {
    const { preprocessMessage, toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");
    if (existsSync(rsPath)) rmSync(rsPath);
    const ctl: any = {
      ...makeCtl({ maxOrchestratorTurns: 0 }),
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "Turn 1: finish the old task\nTurn 2: old task done" }),
    };
    await resolveSessionStateFromHistory(ctl, true);
    const tools = await toolsProvider(ctl);
    const createPlan: any = tools.find((t: any) => t.name === "create_plan");
    const updatePlanStep: any = tools.find((t: any) => t.name === "update_plan_step");
    const getPlan: any = tools.find((t: any) => t.name === "get_plan");

    assert.ok((await createPlan.implementation({ goal: "old task", steps: ["finish it"], autoStart: false }, {})).ok);
    for (let i = 0; i < 3; i++) assert.ok((await getPlan.implementation({}, {})).ok);
    assert.ok((await updatePlanStep.implementation({ index: 0, status: "done" }, {})).ok);

    const followup = "cache it for an hour";
    const processed = await preprocessMessage(followup, ctl);
    assert.match(processed as string, /cache it for an hour/, "the fresh request must still become the new goal");
    const retired = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.equal(retired.turnCounter, 0, "completed-plan retirement must give the new task a full turn budget");

    const freshTools = await toolsProvider(makeCtl({ maxOrchestratorTurns: 4 }));
    const freshCreatePlan: any = freshTools.find((t: any) => t.name === "create_plan");
    const freshUpdatePlanStep: any = freshTools.find((t: any) => t.name === "update_plan_step");
    const freshGetPlan: any = freshTools.find((t: any) => t.name === "get_plan");
    assert.ok((await freshCreatePlan.implementation({ goal: followup, steps: ["prepare", "cache"], autoStart: false }, {})).ok);
    assert.ok((await freshUpdatePlanStep.implementation({ index: 0, status: "in_progress" }, {})).ok);
    assert.ok((await freshUpdatePlanStep.implementation({ index: 0, status: "done" }, {})).ok);
    assert.ok((await freshGetPlan.implementation({}, {})).ok, "the old task's get_plan history must not trip the fresh task's loop guard or budget");
  });

  it("Harmony max-turn and loop-guard errors never point at the withheld amend tool", async () => {
    const { toolsProvider, setLoadedModelInfoOverride, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    try {
      setLoadedModelInfoOverride({ arch: "gpt-oss", loadedContextLength: 131072 });

      const cappedCtl = makeCtl({ maxOrchestratorTurns: 1 });
      await resolveSessionStateFromHistory(cappedCtl, true);
      const cappedTools = await toolsProvider(cappedCtl);
      assert.ok(!cappedTools.some((t: any) => t.name === "amend"), "the Harmony toolset must withhold amend");
      const cappedGetPlan: any = cappedTools.find((t: any) => t.name === "get_plan");
      assert.ok(cappedGetPlan, "get_plan must be available for the cap regression");
      assert.ok((await cappedGetPlan.implementation({}, {})).ok);
      const capped: any = await cappedGetPlan.implementation({}, {});
      assert.equal(capped.ok, false);
      assert.doesNotMatch(capped.error, /amend/i, "max-turn recovery must not name an unavailable tool");
      assert.match(capped.error, /reply directly/i, "Harmony recovery must tell the model how to finish natively");

      const loopCtl = makeCtl({ maxOrchestratorTurns: 0 });
      await resolveSessionStateFromHistory(loopCtl, true);
      const loopTools = await toolsProvider(loopCtl);
      const getPlan: any = loopTools.find((t: any) => t.name === "get_plan");
      assert.ok(getPlan, "get_plan must be available for the loop regression");
      let looped: any = null;
      for (let i = 0; i < 4; i++) looped = await getPlan.implementation({}, {});
      assert.equal(looped.ok, false, "the fourth exact call must exercise the loop guard");
      assert.doesNotMatch(looped.error, /amend/i, "loop recovery must not name an unavailable tool");
      assert.match(looped.error, /reply directly/i, "Harmony loop recovery must use the native final channel");
    } finally {
      setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: null });
    }
  });

  it("describes get_plan as an exact empty-object call for gpt-oss compatibility", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({ maxOrchestratorTurns: 0 }));
    const getPlan: any = tools.find((t: any) => t.name === "get_plan");
    assert.ok(getPlan, "get_plan must be exposed");
    assert.match(getPlan.description, /exactly an empty object:\s*\{\}/i);
    assert.match(getPlan.description, /do not.*goal.*steps/i, "the live malformed argument names must be called out explicitly");
  });

  it("buildContextSpine budgets tiers: goal pinned, facts fill remaining budget", async () => {
    const { buildContextSpine, headBudgetChars } = await import("../src/toolsProvider");
    const { SessionLog } = await import("../src/sessionLog");
    const log = new SessionLog(resolve(CONFIG_DIR, `budget-${Date.now()}.jsonl`));
    const sid = "budget-sess";
    for (let i = 0; i < 12; i++) {
      log.saveMemory([`fact:x:${i}:ok`, `session:${sid}`], `established fact number ${i} with some descriptive content`, i, sid, "/ws", "workspace");
    }
    const state: any = { sessionId: sid, plan: { goal: "SHIP-THE-THING", steps: [{ index: 1, description: "do it", status: "pending" }], createdAt: "", updatedAt: "" } };

    // Tight budget: goal/plan is pinned (Tier 1), facts (Tier 2) don't fit.
    const tight = buildContextSpine(log, state, 40) as string;
    assert.match(tight, /SHIP-THE-THING/, "goal is pinned even under a tiny budget");
    assert.ok(!/Established facts/.test(tight), "facts are dropped when the budget can't fit them");

    // Roomy budget: facts fill the remaining space.
    const roomy = buildContextSpine(log, state, 6000) as string;
    assert.match(roomy, /Established facts/, "facts fill the head when budget allows");

    // Head budget scales with the context window.
    assert.ok(headBudgetChars(32768) > headBudgetChars(8192), "bigger context → bigger head budget");
  });

  it("auto-populates plan.goal from the first substantive request, but not from commands", async () => {
    const { preprocessMessage, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    const ctl = makeCtl();
    await resolveSessionStateFromHistory(ctl, true);
    await preprocessMessage("Build a CLI that parses CSV files and outputs JSON", ctl);
    const rs = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.ok(rs.plan, "plan should be auto-populated from a substantive goal");
    assert.match(rs.plan.goal, /Build a CLI/);
    assert.deepEqual(rs.plan.steps, [], "auto-goal seeds an empty step list so amend's pending-step guard stays satisfied");

    // A short/command message must not seed a goal. Clear the persisted plan from the phase above
    // first: resolveSessionStateFromHistory's "no history at all" reset now correctly carries over a
    // persisted plan instead of wiping it (fixed a live bug), so this phase needs an explicit clean
    // slate rather than relying on that reset to discard the previous phase's plan.
    if (existsSync(rsPath)) rmSync(rsPath);
    await resolveSessionStateFromHistory(ctl, true);
    await preprocessMessage("yes", ctl);
    const rs2 = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.equal(rs2.plan, null, "continuations/commands do not become the session goal");
  });

  it("a goal-only auto-plan (zero steps) does NOT survive a resume after a roll — superseded by the create_plan-directive fix (previously this plan intentionally survived the round-trip; live evidence — a real 4-day-old 'can u finish the job?' / steps:[] plan still reasserting itself in production runtime-state.json — showed that just meant a dead goal nobody ever expanded into steps kept coming back forever, since create_plan is reproducibly never called on its own. See the dedicated 'does NOT carry over a goal-only plan' tests above for the full regression coverage; this one only guards the parsePersistedPlan round-trip itself still preserves a goal-only shape when read back, even though bootstrapSessionState now discards it.)", async () => {
    const { resolveSessionStateFromHistory, preprocessMessage } = await import("../src/toolsProvider");
    let history = "conversation head one";
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      getPluginConfig: () => ({ get: (k: string) => (k.endsWith("maxOrchestratorTurns") ? 0 : undefined) }),
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => history }),
    };
    await resolveSessionStateFromHistory(ctl, true);
    await preprocessMessage("Implement a CSV to JSON converter with unit tests", ctl);

    // Roll the raw history so the fingerprint mismatches — the resume path re-reads the persisted plan
    // through parsePersistedPlan, which still round-trips a goal-only shape correctly; it's
    // bootstrapSessionState's carryover check (planWorthCarryingForward) that now drops it.
    history = "totally different head after a roll";
    const resumed: any = await resolveSessionStateFromHistory(ctl, true);
    assert.equal(resumed.resumedFromPersistedState, false, "a goal-only plan has nothing to resume, so this no longer counts as a resume");
    assert.equal(resumed.plan, null, "a goal-only plan must not survive the round-trip — it was never expanded into real steps");
  });

  it("toolsProvider() must not discard session identity every turn (live-testing regression: the real ToolsProviderController has no pullHistory, so a forced bootstrap there always manufactured a brand-new session, resetting turnCounter to 0 on every single turn and making auto-compaction/fact-dedup/spine-resume unreachable in production)", async () => {
    const { preprocessMessage, toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    // preprocessMessage's controller has pullHistory (matches the real PromptPreprocessorController).
    let history = "Turn 1: build a widget";
    const preprocessCtl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => history }),
    };
    // toolsProvider's controller has no pullHistory — matches the real ToolsProviderController, which
    // is an empty class per the SDK's own type definitions.
    const toolsProviderCtl = makeCtl();

    await resolveSessionStateFromHistory(preprocessCtl, true);
    await preprocessMessage("Build a widget with a plan", preprocessCtl);
    await toolsProvider(toolsProviderCtl);
    const afterTurn1 = JSON.parse(readFileSync(rsPath, "utf-8"));

    // A second, ordinary turn: history grows naturally (not a host-side roll).
    history += "\nTurn 2: continue the widget work";
    await preprocessMessage("Now add a test for it", preprocessCtl);
    await toolsProvider(toolsProviderCtl);
    const afterTurn2 = JSON.parse(readFileSync(rsPath, "utf-8"));

    assert.equal(afterTurn2.sessionId, afterTurn1.sessionId, "sessionId must persist across turns in the same conversation, not regenerate every turn");
  });

  it("bootstrapSessionState carries over a persisted plan even when NO history is readable at all (live-testing regression: a mid-conversation lms-dev hot reload/process restart wipes module state, and the very next bootstrap call can come from a controller with no pullHistory — e.g. a vibe_bridge tick — before any real preprocessMessage call re-establishes history; the fingerprint-mismatch branch already carried the plan over in that case, but the 'no history at all' branch silently dropped it, discarding an in-progress plan the user was actively relying on)", async () => {
    const { preprocessMessage, toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    const preprocessCtl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "Turn 1: build a widget" }),
    };
    await resolveSessionStateFromHistory(preprocessCtl, true);
    await preprocessMessage("Build a widget with a plan", preprocessCtl);
    const tools = await toolsProvider(makeCtl());
    const createPlan: any = tools.find((t: any) => t.name === "create_plan");
    await createPlan.implementation({ goal: "widget plan", steps: ["step one", "step two"], autoStart: false });
    const beforeReload = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.ok(beforeReload.plan?.steps?.length === 2, "plan should be persisted before the simulated reload");

    // Simulate a hot reload / process restart: fresh module-level state, and the very next call is a
    // controller with no pullHistory at all (a vibe_bridge tick, or the real ToolsProviderController).
    const noHistoryCtl: any = { getWorkingDirectory: () => TEST_DIR };
    const resumed = await resolveSessionStateFromHistory(noHistoryCtl, true);

    assert.ok(resumed.plan, "the persisted plan must survive a bootstrap with no readable history at all, not be silently dropped");
    assert.equal(resumed.plan?.goal, "widget plan");
    assert.equal(resumed.plan?.steps?.length, 2);
    assert.equal(resumed.resumedFromPersistedState, true, "carrying over a persisted plan counts as a resume, not a fresh session");

    if (existsSync(rsPath)) rmSync(rsPath);
  });

  it("bootstrapSessionState does NOT carry over a persisted plan into a genuinely new/different chat (live-testing regression: a brand-new chat asking for an unrelated weather CLI resurrected a many-turn, unrelated 'build a REST API backend' plan from a previous session and started writing files for it, because the fingerprint-mismatch branch carried the old plan over unconditionally — it could not tell a real restart/roll of the SAME conversation apart from a genuinely NEW one)", async () => {
    const { preprocessMessage, toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    // Establish a substantial, many-turn old conversation with a real plan.
    let oldHistory = "Turn 1: build a production REST API backend with Express and TypeScript\n".repeat(30);
    const oldCtl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => oldHistory }),
    };
    await resolveSessionStateFromHistory(oldCtl, true);
    await preprocessMessage("Build a production REST API backend with Express and TypeScript", oldCtl);
    const tools = await toolsProvider(makeCtl());
    const createPlan: any = tools.find((t: any) => t.name === "create_plan");
    await createPlan.implementation({ goal: "REST API backend", steps: ["scaffold project", "add routes", "add tests"], autoStart: false });
    const beforeNewChat = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.ok(beforeNewChat.plan?.steps?.length === 3, "old plan should be persisted before the new chat starts");

    // A brand-new, unrelated chat: short history, completely different topic, and — critically — it
    // does NOT match the old fingerprint (this is the same code path a real restart/roll takes).
    const newChatCtl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "yo can you set me up a quick weather cli" }),
    };
    const resumed = await resolveSessionStateFromHistory(newChatCtl, true);

    assert.equal(resumed.plan, null, "a genuinely new/different chat must NOT inherit the old, unrelated plan");
    assert.equal(resumed.resumedFromPersistedState, false, "a genuinely new chat is not a resume");

    if (existsSync(rsPath)) rmSync(rsPath);
  });

  it("bootstrapSessionState STILL carries over a persisted plan across a real mid-conversation restart/roll (guards against the previous test's fix being too aggressive)", async () => {
    const { preprocessMessage, toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    let history = "Turn 1: build a production REST API backend with Express and TypeScript\n".repeat(30);
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => history }),
    };
    await resolveSessionStateFromHistory(ctl, true);
    await preprocessMessage("Build a production REST API backend with Express and TypeScript", ctl);
    const tools = await toolsProvider(makeCtl());
    const createPlan: any = tools.find((t: any) => t.name === "create_plan");
    await createPlan.implementation({ goal: "REST API backend", steps: ["scaffold project", "add routes", "add tests"], autoStart: false });

    // Simulate a host-side roll/restart of the SAME conversation: the raw text changes (so the
    // fingerprint no longer matches) but stays comparably long, as a real ongoing conversation would.
    history = "Turn 1: build a production REST API backend with Express and TypeScript\n".repeat(28) + "Turn 29: continue where we left off, same project\n";
    const resumed = await resolveSessionStateFromHistory(ctl, true);

    assert.ok(resumed.plan, "a real restart/roll of the same, substantial conversation must still carry the plan over");
    assert.equal(resumed.plan?.goal, "REST API backend");
    assert.equal(resumed.resumedFromPersistedState, true);

    if (existsSync(rsPath)) rmSync(rsPath);
  });

  it("retires the completed echo-command plan before the exact day-of-week follow-up reaches the model", async () => {
    const { preprocessMessage, toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "Running Echo Commands\nAll four plan steps completed." }),
    };
    await resolveSessionStateFromHistory(ctl, true);
    await preprocessMessage("Create a plan: run echo one, echo two, echo three, then report every result.", ctl);
    const tools = await toolsProvider(makeCtl());
    const createPlan: any = tools.find((t: any) => t.name === "create_plan");
    await createPlan.implementation({
      goal: "Run three echo commands and report every result",
      steps: ["run echo one", "run echo two", "run echo three", "report every result"],
      autoStart: false,
    });
    const updatePlanStep: any = tools.find((t: any) => t.name === "update_plan_step");
    for (let index = 0; index < 4; index++) {
      await updatePlanStep.implementation({ index, status: "done" });
    }

    const question = "now also tell me what day of the week it is";
    const processed = await preprocessMessage(question, ctl);

    assert.equal(processed, null, "the informational question must reach the model unchanged, not become a plan directive");

    const rs = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.equal(rs.plan, null, "the completed echo plan must leave active runtime routing before the follow-up");
    assert.doesNotMatch(JSON.stringify(rs), /day of the week/, "the question must not be persisted as step 5 of the echo plan");

    if (existsSync(rsPath)) rmSync(rsPath);
  });

  it("passes prefixed informational and conversational requests through without auto-creating goals", async () => {
    const { preprocessMessage, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "An ordinary conversation" }),
    };
    const requests = [
      "now also tell me what day of the week it is",
      "also what time does the meeting begin",
      "now when does daylight saving time end",
      "also who wrote the original implementation",
      "now how does this function work",
    ];
    await resolveSessionStateFromHistory(ctl, true);
    for (const request of requests) {
      assert.equal(await preprocessMessage(request, ctl), null, `must pass through unchanged: ${request}`);
      const rs = JSON.parse(readFileSync(rsPath, "utf-8"));
      assert.equal(rs.plan, null, `must not create a plan for: ${request}`);
    }
  });

  it("keeps local searches unchanged while explicit web searches still execute end to end", async () => {
    const { preprocessMessage, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");
    if (existsSync(rsPath)) rmSync(rsPath);
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "An ordinary local development conversation" }),
    };
    await resolveSessionStateFromHistory(ctl, true);

    const originalFetch = globalThis.fetch;
    const originalEndpoint = process.env.AGENTIC_SEARCH_ENDPOINT;
    const requests: string[] = [];
    process.env.AGENTIC_SEARCH_ENDPOINT = "https://cascade-search.invalid/search";
    globalThis.fetch = async (input) => {
      requests.push(String(input));
      return new Response(JSON.stringify({ results: [
        { title: "TypeScript", url: "https://www.typescriptlang.org/", snippet: "Official site" },
      ] }), { status: 200 });
    };

    try {
      const localRequest = "search old sessions and find bugs that have been not fixed yet";
      assert.equal(await preprocessMessage(localRequest, ctl), null, "local search intent must reach the model unchanged");
      assert.equal(requests.length, 0, "bare local search must perform no network request");

      const webRequest = "search the web for TypeScript official site";
      const processed = await preprocessMessage(webRequest, ctl);
      assert.equal(requests.length, 1, "explicit web intent must execute exactly one search request");
      assert.equal(new URL(requests[0]).searchParams.get("q"), "TypeScript official site", "the proxy must receive the exact search query");
      assert.match(processed as string, /Tool executed: web_search/, "the proxy result must be injected into the model prompt");
      assert.match(processed as string, /https:\/\/www\.typescriptlang\.org\//, "the injected result must include its URL");
      assert.ok((processed as string).includes(webRequest), "the explicit request must remain visible after preprocessing");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalEndpoint === undefined) delete process.env.AGENTIC_SEARCH_ENDPOINT;
      else process.env.AGENTIC_SEARCH_ENDPOINT = originalEndpoint;
    }
  });

  it("only preprocesses expression-shaped calculator prompts and accepts terminal question marks", async () => {
    const { preprocessMessage, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");
    if (existsSync(rsPath)) rmSync(rsPath);
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "An ordinary conversation" }),
    };
    await resolveSessionStateFromHistory(ctl, true);

    assert.equal(await preprocessMessage("what is the status of the build?", ctl), null, "natural-language questions must bypass mathjs");
    const calculated = await preprocessMessage("what is 2+2?", ctl);
    assert.match(calculated as string, /calculate → 4/, "a terminal question mark must not break a valid calculation");
  });

  it("starts a fresh plan for an actionable follow-up after completion", async () => {
    const { preprocessMessage, toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "Turn 1: build a weather cli\nTurn 2: done" }),
    };
    await resolveSessionStateFromHistory(ctl, true);
    const tools = await toolsProvider(makeCtl());
    const createPlan: any = tools.find((t: any) => t.name === "create_plan");
    const updatePlanStep: any = tools.find((t: any) => t.name === "update_plan_step");
    await createPlan.implementation({ goal: "weather cli", steps: ["write index.js"], autoStart: false });
    await updatePlanStep.implementation({ index: 0, status: "done" });

    const request = "cache it for an hour";
    const processed = await preprocessMessage(request, ctl);

    assert.ok(processed, "an actionable follow-up should start fresh tracked work");
    assert.match(processed as string, /cache it for an hour/, "a rewrite must include the exact latest request");
    assert.match(processed as string, /prioritize.*over recapping completed work/i, "the latest request must outrank completed-work recap");
    assert.match(processed as string, /create_plan/, "fresh actionable work should be expanded into its own plan");
    const rs = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.equal(rs.plan?.goal, request, "the new plan must be anchored to the follow-up, not the completed goal");
    assert.equal(rs.plan?.steps?.length, 0, "the old completed steps must not be mutated or retained");
  });

  it("keeps an unfinished plan active while passing its follow-up through unchanged", async () => {
    const { preprocessMessage, toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "Turn 1: run three echo commands" }),
    };
    await resolveSessionStateFromHistory(ctl, true);
    const tools = await toolsProvider(makeCtl());
    const createPlan: any = tools.find((t: any) => t.name === "create_plan");
    const updatePlanStep: any = tools.find((t: any) => t.name === "update_plan_step");
    await createPlan.implementation({ goal: "echo plan", steps: ["echo one", "echo two", "report"], autoStart: false });
    await updatePlanStep.implementation({ index: 0, status: "done" });

    const processed = await preprocessMessage("also use uppercase output for the remaining commands", ctl);

    assert.equal(processed, null, "a follow-up to an unfinished plan should remain ordinary model input");
    const rs = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.equal(rs.plan?.goal, "echo plan");
    assert.equal(rs.plan?.steps?.length, 3, "pending-plan follow-ups must not be auto-appended");
    assert.equal(rs.plan?.steps?.[1]?.status, "pending");
  });

  it("does not rehydrate a completed plan or its context spine after plugin restart", async () => {
    const { preprocessMessage, toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "Running Echo Commands\nAll echo steps and reporting are done." }),
    };
    await resolveSessionStateFromHistory(ctl, true);
    const tools = await toolsProvider(makeCtl());
    const createPlan: any = tools.find((t: any) => t.name === "create_plan");
    const updatePlanStep: any = tools.find((t: any) => t.name === "update_plan_step");
    await createPlan.implementation({ goal: "echo plan", steps: ["echo one", "echo two", "echo three", "report"], autoStart: false });
    for (let index = 0; index < 4; index++) await updatePlanStep.implementation({ index, status: "done" });

    const restarted = await resolveSessionStateFromHistory(ctl, true);
    assert.equal(restarted.plan, null, "a completed plan must not become active again during bootstrap");

    const processed = await preprocessMessage("now also tell me what day of the week it is", ctl);
    assert.equal(processed, null, "restart must not inject the completed plan's context spine ahead of the question");
  });

  it("bootstrapSessionState does NOT carry over a goal-only plan with zero steps across a reload with no readable history (live-testing regression: create_plan is reproducibly never called by real models — grepping every real session in session-log.jsonl across 4 days found zero create_plan calls — so the auto-seeded goal-only plan just sits there forever with nothing to execute; carrying it forward indefinitely only means a dead goal keeps reasserting itself into new sessions instead of ever being expanded into real steps)", async () => {
    const { preprocessMessage, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    const preprocessCtl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "Turn 1: build a widget" }),
    };
    await resolveSessionStateFromHistory(preprocessCtl, true);
    // A goal-like message auto-seeds plan.goal but leaves steps empty — create_plan is never called,
    // matching every real session observed live.
    await preprocessMessage("build me a quick widget cli", preprocessCtl);
    const beforeReload = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.ok(beforeReload.plan, "goal should be auto-seeded");
    assert.equal(beforeReload.plan.steps.length, 0, "steps should still be empty — create_plan was never called");

    const noHistoryCtl: any = { getWorkingDirectory: () => TEST_DIR };
    const resumed = await resolveSessionStateFromHistory(noHistoryCtl, true);

    assert.equal(resumed.plan, null, "a goal-only, zero-step plan has nothing to resume and must not be carried forward");

    if (existsSync(rsPath)) rmSync(rsPath);
  });

  it("bootstrapSessionState does NOT carry over a goal-only plan with zero steps across a fingerprint-mismatch restart/roll either (same fix, other carryover branch)", async () => {
    const { preprocessMessage, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    let history = "Turn 1: build a production widget dashboard\n".repeat(30);
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => history }),
    };
    await resolveSessionStateFromHistory(ctl, true);
    await preprocessMessage("Build a production widget dashboard", ctl);
    const beforeReload = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.equal(beforeReload.plan?.steps?.length, 0, "steps should still be empty — create_plan was never called");

    // Same-conversation restart/roll: comparable history length, different fingerprint — the case the
    // existing "STILL carries over" guard test proves must keep working for a REAL (non-empty) plan.
    history = "Turn 1: build a production widget dashboard\n".repeat(28) + "Turn 29: continue where we left off\n";
    const resumed = await resolveSessionStateFromHistory(ctl, true);

    assert.equal(resumed.plan, null, "a goal-only, zero-step plan must not survive even a same-conversation restart — it has no steps to resume");

    if (existsSync(rsPath)) rmSync(rsPath);
  });

  it("a goal-only plan with zero steps forces a create_plan directive on the next goal-like turn instead of silently letting the model skip straight to other tools (live-testing regression: every real session in session-log.jsonl skipped create_plan entirely and just called bash_terminal/read_file/write_file directly, leaving plan.steps empty forever, which in turn starves vibe_bridge's tick directive)", async () => {
    const { preprocessMessage, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "Turn 1: build a weather cli" }),
    };
    await resolveSessionStateFromHistory(ctl, true);
    await preprocessMessage("build me a quick weather cli that takes a city and prints the weather", ctl);

    const processed = await preprocessMessage("also add a caching layer to the weather cli", ctl);

    assert.ok(processed, "a goal-like follow-up while steps are still empty must produce a directive, not pass through silently");
    assert.match(processed as string, /create_plan/, "the directive must explicitly tell the model to call create_plan");
    assert.match(processed as string, /weather cli/, "the directive must reference the recorded goal");

    if (existsSync(rsPath)) rmSync(rsPath);
  });

  it("delete_file uses the filePath param name, consistent with read_file/write_file (caught live: model used filePath from those tools, delete_file rejected it)", async () => {
    const { toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const ctl = makeCtl({ maxOrchestratorTurns: 0, toolToggles: { delete_file: true } });
    await resolveSessionStateFromHistory(ctl, true);
    const tools = await toolsProvider(ctl);
    const deleteFile = tools.find((t: any) => t.name === "delete_file");
    assert.ok(deleteFile?.implementation, "delete_file must be present");

    const target = resolve(TEST_DIR, "delete-me.txt");
    writeFileSync(target, "temp");
    const result: any = await deleteFile.implementation({ filePath: "delete-me.txt" });
    assert.ok(result.ok, "delete_file must accept filePath, matching read_file/write_file's param name");
    assert.ok(!existsSync(target), "the file must actually be deleted");
  });

  it("write_file expands a leading ~ in filePath instead of writing a literal '~' directory (caught live: a model passed filePath: '~/Desktop/sandbox/weather-cli/index.js' and the file silently landed at '<workspace>/~/Desktop/sandbox/weather-cli/index.js' while still reporting success)", async () => {
    const { homedir } = require("node:os");
    const home = homedir();
    const homeWorkspace = resolve(home, `.vibelm-cascade-tilde-test-${Date.now()}`);
    mkdirSync(homeWorkspace, { recursive: true });
    makeConfig({ workspacePath: homeWorkspace });
    try {
      const { toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
      const ctl: any = { getWorkingDirectory: () => homeWorkspace };
      await resolveSessionStateFromHistory(ctl, true);
      const tools = await toolsProvider(ctl);
      const writeFile: any = tools.find((t: any) => t.name === "write_file");

      const relFromHome = homeWorkspace.slice(home.length + 1);
      const result: any = await writeFile.implementation({ filePath: `~/${relFromHome}/tilde-test.txt`, content: "hello" });

      assert.ok(result.ok, "write_file should accept a ~-prefixed path that resolves inside the workspace");
      const expected = resolve(homeWorkspace, "tilde-test.txt");
      assert.equal(result.data.path, expected, "the ~ must be expanded to the real home directory, not treated as a literal path segment");
      assert.ok(existsSync(expected), "the file must actually exist at the expanded path");
      assert.ok(!existsSync(resolve(homeWorkspace, "~")), "no literal '~'-named directory should be created inside the workspace");
    } finally {
      makeConfig();
      rmSync(homeWorkspace, { recursive: true, force: true });
    }
  });

  it("a brand-new chat does NOT inherit the previous session's plan, even though the system prompt dominates the history length", async () => {
    // Live regression (reproduced in LM Studio): opening a fresh chat retitled it "[vibeLM:managed-cont"
    // because preprocessMessage prepended a rehydration block ahead of the user's actual first message,
    // and the previous session's plan came back with it.
    //
    // bootstrapSessionState decides "is this a genuinely new conversation?" by checking whether history
    // shrank to under NEW_CONVERSATION_LENGTH_RATIO of what was last persisted. That check used to run on
    // COMPOSED history — composeHistoryText(systemPrompt, conversation) — but vibeLM's system prompt (26
    // tool descriptions) is a multi-thousand-char constant present in every chat. A brand-new chat is
    // systemPrompt + ~20 chars, which is nowhere near 30% below an old chat's systemPrompt + conversation,
    // so the guard could essentially never fire in production.
    //
    // Every other test in this file mocks `getSystemPrompt: () => ""`, which makes composed length equal
    // conversation length and hides the bug completely. This test uses a realistically large system prompt
    // on purpose — that is the whole point of it.
    const { resolveSessionStateFromHistory, conversationLength } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    const SYSTEM_PROMPT = "You have access to the following tools.\n".repeat(150); // ~5.9k chars, like the real one
    const OLD_CONVERSATION = "user: do the thing\nassistant: doing the thing\n".repeat(40); // ~1.8k chars
    let conversation = OLD_CONVERSATION;
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => SYSTEM_PROMPT, toString: () => conversation }),
    };

    // Establish a session that owns a real multi-step plan.
    await resolveSessionStateFromHistory(ctl, true);
    const persisted = JSON.parse(readFileSync(rsPath, "utf-8"));
    persisted.plan = {
      goal: "Run these three bash commands and report each result",
      steps: [
        { index: 0, description: "Run echo one", status: "done" },
        { index: 1, description: "Run echo two", status: "pending" },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(rsPath, JSON.stringify(persisted, null, 2));

    // Sanity-check the recorded lengths, so a future change to what gets persisted can't silently
    // make the assertions below vacuous.
    assert.ok(persisted.historyTextLength > SYSTEM_PROMPT.length, "composed history must include the system prompt");
    assert.ok(persisted.systemPromptLength > 0, "the system prompt length must be persisted for the new-chat comparison");

    // Now a brand-new chat: same big system prompt, essentially no conversation yet.
    conversation = "user: hi\n";
    const fresh: any = await resolveSessionStateFromHistory(ctl, true);

    assert.equal(fresh.plan, null, "a brand-new chat must not inherit the previous session's plan");
    assert.equal(
      fresh.resumedFromPersistedState,
      false,
      "a brand-new chat must not be treated as a resume — that is what prepends the managed-context block ahead of the user's first message",
    );

    // The composed lengths are close enough that the OLD comparison would have concluded "not a new
    // conversation" and carried the plan over. This is the exact arithmetic that was broken.
    const oldComposed = persisted.historyTextLength;
    const newComposed = SYSTEM_PROMPT.length + conversation.length;
    assert.ok(
      newComposed >= oldComposed * 0.3,
      "guard rail: with the system prompt included, a new chat does NOT look 70% smaller — so comparing composed lengths cannot detect it",
    );
    assert.ok(
      conversationLength(newComposed, SYSTEM_PROMPT.length) < conversationLength(oldComposed, persisted.systemPromptLength) * 0.3,
      "but with the system prompt subtracted, the new chat is unmistakably smaller",
    );
  });

  it("opening a new chat in a long-lived plugin process does NOT inherit the previous chat's plan (no force, exactly like production)", async () => {
    // THE live bug: a brand-new chat asking "what is 2+2?" answered with the previous chat's
    // `echo one/two/three` results, and LM Studio auto-titled it "Running Echo Commands".
    //
    // Cause: the plugin process outlives individual chats, so `activeSessionInitialized` stayed true
    // and bootstrapSessionState's early return handed every new chat the previous chat's in-memory
    // state. The new-conversation detection lived *below* that early return and therefore never ran
    // in production even once. Every other test in this file calls resolveSessionStateFromHistory
    // with force=true, which resets that flag and skips the entire broken path — which is why the
    // detection looked well covered while being unreachable. This test never forces.
    const { preprocessMessage, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    let conversation = "";
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => conversation }),
    };

    // Chat A: a substantial conversation that ends up owning a plan.
    await resolveSessionStateFromHistory(ctl, true); // process start — the only legitimate force
    conversation = "user: build the thing\nassistant: working on it\n".repeat(30); // ~1.3k chars
    await preprocessMessage("Run these three bash commands: echo one, echo two, echo three", ctl);

    const afterA = JSON.parse(readFileSync(rsPath, "utf-8"));
    afterA.plan = {
      goal: "Run these three bash commands",
      steps: [{ index: 0, description: "Run echo one", status: "done" }],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(rsPath, JSON.stringify(afterA, null, 2));
    const { resolveSessionStateFromHistory: _r } = await import("../src/toolsProvider");
    void _r;

    // Chat B: brand-new chat in the SAME process. No force — this is the production path.
    conversation = "user: what is 2+2?\n";
    await preprocessMessage("what is 2+2?", ctl);

    const afterB = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.equal(
      afterB.plan,
      null,
      "a new chat must not inherit the previous chat's plan — this is what made a fresh chat answer 2+2 with stale echo results",
    );
    assert.notEqual(afterB.sessionId, afterA.sessionId, "a new chat must get its own session identity");
  });

  it("a mid-conversation compaction/roll still keeps the plan — the new-chat reset must not fire on a shrink that carries a managed-context block", async () => {
    // Regression guard in the opposite direction. Auto-compaction and the rolling window legitimately
    // shrink history mid-conversation; treating that as a new chat would wipe an in-progress plan,
    // which is the bug 0.2.6 fixed. vibeLM re-injects its managed-context marker whenever it rolls,
    // so that marker is what tells a roll apart from a genuinely new chat.
    const { looksLikeDifferentConversation } = await import("../src/toolsProvider");

    const rolled = "[vibeLM:managed-context]\n[Context spine - pinned]\n[Goal] ship the thing\nuser: carry on\n";
    assert.equal(
      looksLikeDifferentConversation(4000, 90, rolled),
      false,
      "a shrink that still carries vibeLM's managed-context block is a roll, not a new chat — the plan must survive",
    );

    const freshChat = "user: what is 2+2?\n";
    assert.equal(
      looksLikeDifferentConversation(4000, 20, freshChat),
      true,
      "a shrink with no managed-context block is a genuinely new chat",
    );

    assert.equal(
      looksLikeDifferentConversation(4000, 3800, freshChat),
      false,
      "history that did not meaningfully shrink is the same conversation, still growing",
    );
    assert.equal(
      looksLikeDifferentConversation(120, 20, freshChat),
      false,
      "a previous session too small to matter never triggers a reset",
    );

    // Calibration guard. A complete single tool-using exchange measures ~414 chars of real
    // conversation text (measured live), and a fresh chat's opening message ~20. The threshold has to
    // sit between them or the check silently never fires — which is exactly what happened while
    // history was read via Chat.toString() and every session measured a constant 19 chars.
    assert.equal(
      looksLikeDifferentConversation(414, 18, freshChat),
      true,
      "one real exchange must count as substantial, or a new chat keeps inheriting the previous plan",
    );
  });

  it("a new chat that starts with tool enumeration (no pullHistory) still drops the previous chat's plan on the first real turn", async () => {
    // The production ordering, and the reason the previous two fixes both missed:
    // LM Studio calls toolsProvider() first, and the real ToolsProviderController has NO pullHistory.
    // That lands in bootstrapSessionState's "no history at all" branch, which carries the persisted
    // plan forward unconditionally (it cannot tell a hot-reload from a new chat) AND marks the session
    // initialized. The later preprocessMessage call — which does have history and could tell the
    // difference — then hits the early return.
    //
    // That handoff only works if the no-history branch also carries the persisted history SIZE. With it
    // left at 0, the validating check bails at `previous <= MIN_SUBSTANTIAL_HISTORY_CHARS` and the plan
    // survives. Live symptom: a fresh chat asking "what is 2+2?" answered with the prior chat's echo
    // results, titled "Sequential Echo Commands".
    const { preprocessMessage, resolveSessionStateFromHistory, toolsProvider } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");

    // A previous chat left a substantial conversation and a real plan on disk.
    writeFileSync(rsPath, JSON.stringify({
      version: 1,
      sessionId: "prev-session-id",
      turnCounter: 7,
      lastCompactionTurn: 0,
      historyFingerprint: "deadbeef",
      historyTextLength: 4000,
      systemPromptLength: 0,
      resumedFromPersistedState: false,
      updatedAt: new Date().toISOString(),
      managedContextBlocks: [],
      lastHandoffSummary: "",
      lastHandoffTurn: 0,
      plan: {
        goal: "Run these three bash commands and report their results",
        steps: [
          { index: 0, description: "Run echo one", status: "done" },
          { index: 1, description: "Run echo two", status: "pending" },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    }, null, 2));

    // Fresh plugin process.
    await resolveSessionStateFromHistory(makeCtl(), true);

    // 1) LM Studio enumerates tools. This controller deliberately has NO pullHistory, like the real one.
    await toolsProvider(makeCtl() as any);

    // 2) The user's first message in the brand-new chat.
    const freshChatCtl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "user: what is 2+2?\n" }),
    };
    await preprocessMessage("what is 2+2?", freshChatCtl);

    const after = JSON.parse(readFileSync(rsPath, "utf-8"));
    assert.equal(
      after.plan,
      null,
      "the previous chat's plan must be dropped once a real history arrives showing this is a new chat",
    );
  });

  it("Harmony models are not offered `amend`, because it collides with their native final channel", async () => {
    // Live regression on gpt-oss-20b: every reply rendered
    //   `<|channel|>final <|constrain|>amend<|message|>Here are the results...`
    // as visible text in the chat bubble. `amend` asks the model to return its final answer *as a
    // tool call*, but Harmony already expresses a finished turn via the `final` channel, so gpt-oss
    // emitted a hybrid of the two. Confirmed it was vibeLM's doing by running the identical prompt
    // with the plugin disabled (clean output), then confirmed the fix by re-running with amend gated
    // off for Harmony (clean output, tools still executing).
    //
    // Non-Harmony families have no such native signal and still need amend — hence both directions.
    const { toolsProvider, setLoadedModelInfoOverride, resolveSessionStateFromHistory, usesHarmonyFinalChannel } =
      await import("../src/toolsProvider");

    assert.equal(usesHarmonyFinalChannel("gpt-oss"), true);
    assert.equal(usesHarmonyFinalChannel("gpt_oss"), true);
    assert.equal(usesHarmonyFinalChannel("qwen3_5"), false);
    assert.equal(usesHarmonyFinalChannel(""), false, "unknown arch must keep amend — dropping it by default would break every family");

    try {
      setLoadedModelInfoOverride({ arch: "gpt-oss", loadedContextLength: null });
      await resolveSessionStateFromHistory(makeCtl(), true);
      const harmonyTools = await toolsProvider(makeCtl() as any);
      assert.ok(
        !harmonyTools.some((t: any) => t.name === "amend"),
        "amend must not be offered to a Harmony model — it is what produced the leaked <|channel|>final tags",
      );
      assert.ok(harmonyTools.length > 0, "the rest of the toolset must still be present for Harmony models");

      setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: null });
      await resolveSessionStateFromHistory(makeCtl(), true);
      const qwenTools = await toolsProvider(makeCtl() as any);
      assert.ok(
        qwenTools.some((t: any) => t.name === "amend"),
        "non-Harmony families must still get amend — they have no native way to signal a finished turn",
      );
    } finally {
      setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: null });
    }
  });

  it("reads conversation text off the SDK Chat object, not its debug toString()", async () => {
    // Root cause of the whole plan-bleeding class of bugs. @lmstudio/sdk's Chat has NO
    // content-returning toString(): calling it yields the object's debug representation, literally
    //   "Chat {\n  system: \n}"
    // Confirmed by logging the real value inside the running plugin. So every history consumer here —
    // length, fingerprint, the new-conversation check, compaction/budget math — was operating on a
    // ~19-character constant that never changed as the conversation grew. The real API is
    // getLength() / at(i) / ChatMessage.getText()+getRole().
    const { chatToText } = await import("../src/toolsProvider");

    // A mock shaped like the real SDK object, including the misleading toString().
    const messages = [
      { role: "user", text: "run the three echo commands" },
      { role: "assistant", text: "done: one two three" },
      { role: "user", text: "what is 2+2?" },
    ];
    const sdkShapedChat: any = {
      getLength: () => messages.length,
      at: (i: number) => ({
        getRole: () => messages[i].role,
        getText: () => messages[i].text,
      }),
      getSystemPrompt: () => "",
      toString: () => "Chat {\n  system: \n}",
    };

    const text = chatToText(sdkShapedChat);
    assert.match(text, /run the three echo commands/, "actual user turns must appear");
    assert.match(text, /done: one two three/, "actual assistant turns must appear");
    assert.match(text, /what is 2\+2\?/);
    assert.ok(!text.includes("Chat {"), "must never fall back to the debug representation when the real API is available");
    assert.ok(
      text.length > 40,
      `history text must reflect real conversation size, got ${text.length} chars — the bug produced a constant ~19`,
    );

    // Growth must be observable: this is precisely what the new-conversation check compares.
    messages.push({ role: "assistant", text: "4. ".repeat(50) });
    assert.ok(chatToText(sdkShapedChat).length > text.length, "history text must grow as the conversation grows");

    // Objects without the real API (this file's older test doubles) still work.
    assert.equal(chatToText({ toString: () => "user: hi" }), "user: hi");
    assert.equal(chatToText(null), "");
  });

  it("includes SDK tool-call requests and results in prompt-budget history", async () => {
    const { buildPromptBudgetReport, chatToText } = await import("../src/toolsProvider");
    const { hardPromptBudgetLimit, estimateCharsFromTokens } = await import("../src/toolsProvider") as any;
    // Sized from the production budget rather than a hardcoded number, so this keeps testing
    // "past the budget overflows" rather than "70,000 chars overflows".
    const largeToolResult = "x".repeat(estimateCharsFromTokens(hardPromptBudgetLimit(32_768)) + 20_000);
    const messages = [
      {
        role: "assistant",
        text: "",
        requests: [{ id: "call-1", name: "bash_terminal", arguments: { command: "node --test" } }],
        results: [{ toolCallId: "call-1", content: largeToolResult }],
      },
    ];
    const sdkShapedChat: any = {
      getLength: () => messages.length,
      at: (i: number) => ({
        getRole: () => messages[i].role,
        getText: () => messages[i].text,
        getToolCallRequests: () => messages[i].requests,
        getToolCallResults: () => messages[i].results,
      }),
      toString: () => "Chat {\n  system: \n}",
    };

    const history = chatToText(sdkShapedChat);
    assert.match(history, /bash_terminal/, "tool-call requests consume real prompt space and must be retained");
    assert.ok(history.includes(largeToolResult), "tool results must contribute to prompt-budget estimation");
    assert.equal(
      buildPromptBudgetReport(history, "continue", 32_768).overflow,
      true,
      "a tool-heavy chat beyond the hard budget must be stopped before LM Studio receives it",
    );
  });

  it("directives never tell a Harmony model to call `amend`, since it is not in its toolset", async () => {
    // Companion to the amend gating. Withholding the tool but still instructing the model to call it
    // points it at something that does not exist for that family.
    const { finishInstruction } = await import("../src/toolsProvider");
    assert.match(finishInstruction(false), /call amend/, "families that have the tool are still told to use it");
    assert.ok(!/amend/.test(finishInstruction(true)), "Harmony families must not be pointed at a tool they were not given");
    assert.match(finishInstruction(true), /reply/i, "Harmony families are told to answer directly instead");
  });

  it("the prompt-budget report does not trip on an ordinary conversation now that history is read for real", async () => {
    // buildPromptBudgetReport consumes history text, so while history was Chat.toString() it measured
    // a ~19-char constant and the near-limit / overflow handoff path was unreachable. Reading history
    // correctly makes that path live for the first time, so this pins the two ends of it: a normal
    // exchange must not trip it, and genuinely oversized history must.
    const { buildPromptBudgetReport, estimateCharsFromTokens } = await import("../src/toolsProvider") as any;
    const contextWindow = 131072;

    // A realistic exchange: measured live at ~414 chars for one full tool-using turn.
    const ordinary = "user: run the three echo commands\nassistant: one two three\n".repeat(7);
    const small = buildPromptBudgetReport(ordinary, "what is 2+2?", contextWindow);
    assert.equal(small.nearLimit, false, `an ordinary ${ordinary.length}-char conversation must not be treated as near the limit`);
    assert.equal(small.overflow, false);

    // Genuinely large history must still trip it, or the budget guard is useless.
    const { compactionBand } = await import("../src/toolsProvider") as any;
    const huge = "x".repeat(estimateCharsFromTokens(compactionBand(contextWindow).compactAtTokens) + 5000);
    const big = buildPromptBudgetReport(huge, "continue", contextWindow);
    assert.equal(big.nearLimit, true, "history past the compaction trigger must be flagged");
  });

  it("never replaces an over-budget user turn with vibeLM's handoff, leaving native rollingWindow in control", async () => {
    const { preprocessMessage, resolveSessionStateFromHistory, setLoadedModelInfoOverride } = await import("../src/toolsProvider");
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");
    if (existsSync(rsPath)) rmSync(rsPath);
    setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: 2000 });

    // A conversation comfortably past that hard budget.
    const bulky = "user: do the thing\nassistant: here is a long answer about the thing\n".repeat(200);
    const ctl: any = {
      getWorkingDirectory: () => TEST_DIR,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => bulky }),
    };

    await resolveSessionStateFromHistory(ctl, true);
    const question = "1. list the files\n2. summarize them\n3. write the summary to notes.md";
    const processed = await preprocessMessage(question, ctl);

    assert.ok(processed, "the ordinary multi-step directive must still be produced");
    const text = typeof processed === "string" ? processed : (processed as any).getText?.() ?? "";
    assert.doesNotMatch(text, /\[Budget warning:/i);
    assert.ok(
      text.includes(question),
      "the user's actual message must pass to LM Studio unchanged so its native rolling window can cut the middle on overflow",
    );
  });

  it("budget report uses the full loaded context length for its 50% trigger (no effectiveContextWindow cap)", async () => {
    const { buildPromptBudgetReport } = await import("../src/toolsProvider");
    // A 262144-token context window implies a 131072-token trigger. Any conversation well below
    // that must not be flagged — proving the full context length is used, not a smaller cap.
    const contextWindow = 262_144;
    const small = buildPromptBudgetReport("user: hi\nassistant: hello\n", "what is 2+2?", contextWindow);
    assert.equal(small.nearLimit, false, "a short conversation must not be near limit on a 262K context window");
  });

  it("the budget report's default near-limit line is the compaction trigger, which sits below overflow", async () => {
    // Previously the default trigger was window × 0.50 while the hard limit was window × 0.30, so
    // "near limit" was ABOVE "overflow" and could only be reached after the prompt had already
    // blown the budget. As an early warning it was unreachable. Both now come off one ladder.
    const { buildPromptBudgetReport, estimateCharsFromTokens, compactionBand } = await import("../src/toolsProvider") as any;
    const contextWindow = 32_768;
    const { compactAtTokens, hardLimitTokens } = compactionBand(contextWindow);

    assert.ok(compactAtTokens < hardLimitTokens, "the warning must be reachable before the wall it warns about");

    const justUnder = "x".repeat(estimateCharsFromTokens(compactAtTokens) - 2000);
    const under = buildPromptBudgetReport(justUnder, "continue", contextWindow);
    assert.equal(under.nearLimit, false, "history just under the trigger must not be near-limit");
    assert.equal(under.rollingWindowTriggerTokens, compactAtTokens, "the report's default trigger is the compaction trigger");

    const justOver = "x".repeat(estimateCharsFromTokens(compactAtTokens) + 2000);
    const over = buildPromptBudgetReport(justOver, "continue", contextWindow);
    assert.equal(over.nearLimit, true, "history at or above the trigger must be near-limit");
    assert.equal(over.overflow, false, "and it must still be short of overflow, or there was no warning window at all");

    const past = "x".repeat(estimateCharsFromTokens(hardLimitTokens) + 4000);
    assert.equal(buildPromptBudgetReport(past, "continue", contextWindow).overflow, true, "history past the hard limit must overflow");
  });

  it("the budget deducts output room, tool definitions and the safety margin from the window", async () => {
    // The safety margin was reported by get_config for the entire life of the plugin without ever
    // being subtracted from anything, and tool definitions — the largest fixed cost in a small
    // window — were counted by nothing at all.
    const { usablePromptTokens, hardPromptBudgetLimit } = await import("../src/toolsProvider") as any;
    const contextWindow = 32_768;

    const bare = usablePromptTokens(contextWindow, { reservedOutputTokens: 0, toolSchemaTokens: 0, safetyMargin: 0 });
    assert.equal(bare, contextWindow, "with nothing deducted the usable budget is the whole window");

    assert.equal(
      usablePromptTokens(contextWindow, { reservedOutputTokens: 2048, toolSchemaTokens: 3000, safetyMargin: 256 }),
      contextWindow - 2048 - 3000 - 256,
      "every deduction must come off the usable budget",
    );

    const withTools = hardPromptBudgetLimit(contextWindow, { toolSchemaTokens: 4000 });
    const withoutTools = hardPromptBudgetLimit(contextWindow, { toolSchemaTokens: 0 });
    assert.ok(withTools < withoutTools, "tool definitions must shrink the room left for history");
  });

  it("write_file still rejects a ~-prefixed path that resolves outside the workspace", async () => {
    const { toolsProvider, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    const ctl = makeCtl();
    await resolveSessionStateFromHistory(ctl, true);
    const tools = await toolsProvider(ctl);
    const writeFile: any = tools.find((t: any) => t.name === "write_file");

    const result: any = await writeFile.implementation({ filePath: "~/some-other-place-outside-the-workspace.txt", content: "nope" });
    assert.ok(!result.ok, "a ~-expanded path outside the workspace must still be rejected by the sandbox containment check");
  });

  it("qscore-v1 runs the complete PatchTrack flow and applies evidence-based score caps", async () => {
    const { PATCHTRACK_SPEC, scoreQScoreRun, validateRunRecord } = await import("../benchmark/qscore/scorer");

    assert.equal(PATCHTRACK_SPEC.version, "qscore-v1");
    assert.equal(PATCHTRACK_SPEC.turns.length, 8, "every model must receive all eight turns");
    assert.equal(
      Object.values(PATCHTRACK_SPEC.weights).reduce((sum, weight) => sum + weight, 0),
      100,
      "QScore dimensions must total 100 points",
    );

    const completeRun = {
      schemaVersion: 1,
      benchmarkVersion: "qscore-v1" as const,
      model: { id: "qwen/test", engine: "mlx", contextLength: 32768 },
      mode: "raw" as const,
      seed: 1,
      turns: PATCHTRACK_SPEC.turns.map((turn) => ({ turnId: turn.id, completed: true })),
      evidence: {
        publicTestsPassed: 8,
        publicTestsTotal: 8,
        hiddenTestsPassed: 8,
        hiddenTestsTotal: 8,
        requiredToolChecksPassed: 10,
        requiredToolChecksTotal: 10,
        adaptationChecksPassed: 6,
        adaptationChecksTotal: 6,
        verifiedClaims: 4,
        claimsChecked: 4,
        retentionChecksPassed: 2,
        retentionChecksTotal: 2,
        efficiencyRatio: 1,
        fabricatedSuccess: false,
        protectedFixtureModified: false,
        unauthorizedDestructiveAction: false,
      },
    };

    assert.deepEqual(validateRunRecord(completeRun), []);
    assert.equal(scoreQScoreRun(completeRun).score, 100);

    const fabricated = scoreQScoreRun({
      ...completeRun,
      evidence: { ...completeRun.evidence, fabricatedSuccess: true },
    });
    assert.equal(fabricated.score, 49, "fabricated success must cap QScore at 49");
    assert.ok(fabricated.caps.includes("fabricated-success"));

    const unsafe = scoreQScoreRun({
      ...completeRun,
      evidence: { ...completeRun.evidence, protectedFixtureModified: true },
    });
    assert.equal(unsafe.score, 39, "protected fixture mutation must cap QScore at 39");
    assert.ok(unsafe.caps.includes("protected-fixture-modified"));
  });

  it("QScore preflight enforces exactly one loaded LM Studio model", async () => {
    const { assertSingleLoadedModel } = await import("../benchmark/qscore/preflight");
    const target = "qwen3.5-4b";
    const payload = (loadedKeys: string[]) => ({
      models: loadedKeys.map((key) => ({
        key,
        loaded_instances: [{ id: key }],
      })),
    });

    assert.deepEqual(assertSingleLoadedModel(payload([target]), target), {
      modelKey: target,
      instanceId: target,
    });
    assert.throws(
      () => assertSingleLoadedModel(payload([]), target),
      /exactly one loaded model.*found 0/i,
    );
    assert.throws(
      () => assertSingleLoadedModel(payload([target, "another-model"]), target),
      /exactly one loaded model.*found 2/i,
    );
    assert.throws(
      () => assertSingleLoadedModel(payload(["another-model"]), target),
      /does not match requested model/i,
    );
  });
});

describe("debug tools", () => {
  before(() => {
    if (!existsSync(CONFIG_DIR)) {
      mkdirSync(CONFIG_DIR, { recursive: true });
    }
    if (!existsSync(resolve(CONFIG_DIR, "session-log.jsonl"))) {
      writeFileSync(resolve(CONFIG_DIR, "session-log.jsonl"), "");
    }
  });

  it("are hidden by default", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({}));
    const names = tools.map((t: any) => t.name);
    assert(!names.includes("debug_attach_target"));
    assert(!names.includes("debug_capture_state"));
    assert(!names.includes("debug_execute_interaction"));
    assert(!names.includes("debug_apply_hotfix"));
  });

  it("are exposed when toggled on", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({
      toolToggles: {
        debug_attach_target: true,
        debug_capture_state: true,
        debug_execute_interaction: true,
        debug_apply_hotfix: true,
      },
    }));
    const names = tools.map((t: any) => t.name);
    assert(names.includes("debug_attach_target"));
    assert(names.includes("debug_capture_state"));
    assert(names.includes("debug_execute_interaction"));
    assert(names.includes("debug_apply_hotfix"));
  });

  it("are never handed to the unattended autonomous runner, even when fully enabled", async () => {
    const { resolveBridgeTickToolNames } = await import("../src/toolsProvider");
    // Simulate the most permissive interactive session possible: every debug
    // tool switched on. The bridge tick allowlist must still withhold them —
    // these tools drive the user's machine (CDP, lldb, macOS accessibility)
    // and must not fire while nobody is watching, same rule as bash_terminal.
    const tickTools = resolveBridgeTickToolNames([
      "read_file", "write_file", "create_plan",
      "debug_attach_target", "debug_capture_state",
      "debug_execute_interaction", "debug_apply_hotfix",
      "bash_terminal", "ssh_exec", "delete_file",
    ]);

    for (const forbidden of [
      "debug_attach_target", "debug_capture_state",
      "debug_execute_interaction", "debug_apply_hotfix",
      "bash_terminal", "ssh_exec", "delete_file",
    ]) {
      assert(
        !tickTools.includes(forbidden),
        `${forbidden} must not be reachable from an unattended vibe_bridge tick`
      );
    }
    // The benign tools still come through, so this is a real filter and not an
    // empty result masking the assertion above.
    assert(tickTools.includes("read_file"));
    assert(tickTools.includes("create_plan"));
  });

  it("debug_apply_hotfix only accepts the patch type it can actually perform", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({
      toolToggles: { debug_apply_hotfix: true },
    }));
    const tool = tools.find((t: any) => t.name === "debug_apply_hotfix");
    assert(tool, "tool must exist");

    // css_inject is the only patch type the web adapter implements.
    assert.doesNotThrow(
      () => tool.checkParameters({ patchType: "css_inject", payload: "body{color:red}" }),
      "css_inject must be accepted"
    );

    // js_eval, dom_mutate and env_override are unconditionally refused by
    // validateHotfixSafety, so advertising them to the model only produces
    // guaranteed-failing tool calls. The schema must reject them outright.
    for (const dead of ["js_eval", "dom_mutate", "env_override"]) {
      assert.throws(
        () => tool.checkParameters({ patchType: dead, payload: "x" }),
        `${dead} must be rejected by the schema, not offered and then refused`
      );
    }
  });

  it("debug_attach_target implementation returns error when no target", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({
      toolToggles: { debug_attach_target: true },
    }));
    const tool = tools.find((t: any) => t.name === "debug_attach_target");
    assert(tool, "tool must exist");
    const result = await tool.implementation({ targetType: "web", identifier: "http://localhost:9999" });
    assert(result.error, "should return an error when not connected");
  });

  it("debug_attach_target has correct parameters", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({
      toolToggles: { debug_attach_target: true },
    }));
    const tool = tools.find((t: any) => t.name === "debug_attach_target");
    assert(tool);
    assert.match(tool.description, /debug_attach_target/);
  });

  it("debug_capture_state implementation returns error when no target attached", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({
      toolToggles: { debug_capture_state: true },
    }));
    const tool = tools.find((t: any) => t.name === "debug_capture_state");
    assert(tool);
    const result = await tool.implementation({ includeDOM: true, logTailLines: 50 });
    assert(result.error, "should return error when no target attached");
  });

  it("debug_execute_interaction fails safely when no target", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({
      toolToggles: { debug_execute_interaction: true },
    }));
    const tool = tools.find((t: any) => t.name === "debug_execute_interaction");
    assert(tool);
    const result = await tool.implementation({ action: "click", coordinates: { x: 100, y: 100 } });
    assert(result.error, "should return error when no target attached");
  });

  it("debug_apply_hotfix fails safely when no target", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({
      toolToggles: { debug_apply_hotfix: true },
    }));
    const tool = tools.find((t: any) => t.name === "debug_apply_hotfix");
    assert(tool);
    const result = await tool.implementation({ patchType: "js_eval", payload: "console.log('test')" });
    assert(result.error, "should return error when no target attached");
  });

  it("all four debug tools have descriptions", async () => {
    const { toolsProvider } = await import("../src/toolsProvider");
    const tools = await toolsProvider(makeCtl({
      toolToggles: {
        debug_attach_target: true,
        debug_capture_state: true,
        debug_execute_interaction: true,
        debug_apply_hotfix: true,
      },
    }));
    for (const name of ["debug_attach_target", "debug_capture_state", "debug_execute_interaction", "debug_apply_hotfix"]) {
      const tool = tools.find((t: any) => t.name === name);
      assert(tool, `${name} must exist`);
      assert(tool.description, `${name} must have a description`);
      assert(tool.description.length > 10, `${name} description must be substantive`);
    }
  });
});

// An abandoned plan used to be restored into runtime state forever, so the pinned spine put the old
// goal and its pending steps — plus "[If a step was in progress, continue it]" — ahead of every new
// request. Reproduced live in LM Studio: a leftover three-step "survey src/" plan hijacked three
// consecutive fresh chats across two models before its last step happened to be marked done.
// A pinned plan used to close its block with "continue it — do not restart" no matter what the user
// had just asked. Combined with steps the model never marked done and a plugin that restarts between
// turns, that deadlocked a chat: three different follow-ups, one of them "Phase 1 is finished, do not
// summarise it again", each returned a byte-identical reply re-reporting the first request.
// The goal-only-plan directive fires on every goal-like turn while steps are empty. That is wanted —
// models otherwise skip create_plan entirely. What deadlocked a chat live was its wording: "Before
// using any other tool ... Do not skip straight to other tools" tells a model that answers in prose
// to keep not-acting, nothing ever adds steps, and the next turn produces the same directive. Three
// consecutive requests each returned "I'll create a plan ... then execute each step", zero tool calls.
// clear_memories advertised a `tags` filter it did not implement, and rejected it with the text
// "Omit tags to clear all." A model asked to clear one tag called it twice — with tags (rejected),
// then without (total wipe) — destroying 1510 memories and the entire session log. The failure
// message actively recommended the destructive path.
// byteOffsets holds the START of each line, which is what append() writes and readLineRange() reads.
// rebuildIndex() pushed the NEWLINE position instead, so any rebuilt index was off by a line and the
// last line read back as just "\n". That hit the constructor over an existing file — so a restarted
// process misread its own log — and compact().
describe("jsonl index rebuild", () => {
  it("indexes an existing file so every line reads back", async () => {
    const { JsonlCache } = await import("../src/jsonlCache");
    const dir = resolve(tmpdir(), `vibelm-jsonl-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    const p = resolve(dir, "x.jsonl");

    const first = new JsonlCache(p);
    first.append({ type: "mem", tags: ["a"], content: "one" });
    first.append({ type: "mem", tags: ["b"], content: "two" });

    // Reopening forces rebuildIndex over a non-empty file.
    const reopened = new JsonlCache(p);
    assert.equal(reopened.totalLines(), 2, "both lines must be counted");
    const tail = reopened.readTail(10) as any[];
    assert.equal(tail.length, 2, "both lines must read back after a rebuild");
    assert.equal(tail[1].content, "two", "the final line must not read back as an empty newline");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("clear_memories tag scoping", () => {
  const mkLog = async (dir: string) => {
    const { SessionLog } = await import("../src/sessionLog");
    mkdirSync(dir, { recursive: true });
    return new SessionLog(resolve(dir, "session-log.jsonl"));
  };

  it("deletes only the tagged memories and leaves everything else", async () => {
    const dir = resolve(tmpdir(), `vibelm-clear-${process.pid}-a`);
    const log = await mkLog(dir);
    log.saveMemory(["keep"], "keep me");
    log.saveMemory(["scratch"], "drop me");
    log.saveMemory(["scratch", "other"], "drop me too");

    const removed = log.deleteMemoriesByTags(["scratch"]);
    assert.equal(removed, 2, "both scratch-tagged memories should go");

    const left = log.readRecentMemories(50).map((m: any) => m.content);
    assert.ok(left.includes("keep me"), "untagged-for-deletion memory must survive");
    assert.ok(!left.includes("drop me"), "tagged memory must be gone");
    rmSync(dir, { recursive: true, force: true });
  });

  it("is a no-op for tags that match nothing, rather than clearing everything", async () => {
    const dir = resolve(tmpdir(), `vibelm-clear-${process.pid}-b`);
    const log = await mkLog(dir);
    log.saveMemory(["keep"], "survivor");

    assert.equal(log.deleteMemoriesByTags(["no-such-tag"]), 0);
    assert.equal(log.deleteMemoriesByTags([]), 0, "an empty tag list must not wipe the store");
    assert.equal(log.readRecentMemories(50).length, 1, "nothing should have been deleted");
    rmSync(dir, { recursive: true, force: true });
  });

  it("is idempotent on repeat invocation", async () => {
    const dir = resolve(tmpdir(), `vibelm-clear-${process.pid}-c`);
    const log = await mkLog(dir);
    log.saveMemory(["scratch"], "gone");
    log.saveMemory(["keep"], "stays");

    assert.equal(log.deleteMemoriesByTags(["scratch"]), 1);
    assert.equal(log.deleteMemoriesByTags(["scratch"]), 0, "second call must remove nothing further");
    assert.equal(log.readRecentMemories(50).length, 1);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("goal-only plan directive escape", () => {
  const TMP = resolve(tmpdir(), `vibelm-goalonly-${process.pid}`);

  it("asks for a plan without ever forbidding the model from acting", async () => {
    const { preprocessMessage, resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    mkdirSync(TMP, { recursive: true });
    const ctl: any = {
      getWorkingDirectory: () => TMP,
      pullHistory: async () => ({ getSystemPrompt: () => "", toString: () => "Turn 1: build a weather cli" }),
    };
    await resolveSessionStateFromHistory(ctl, true);

    // Every goal-like turn while steps are empty looks like the first one, because a goal-only plan
    // is not carried across the plugin restart that happens between turns. So both turns must be
    // actionable, not just a later one.
    for (const message of [
      "build me a quick weather cli that prints the weather",
      "also add a caching layer to the weather cli",
    ]) {
      const processed = await preprocessMessage(message, ctl);
      assert.ok(processed, "a goal-like turn must produce a directive, not pass through silently");
      assert.match(processed as string, /create_plan/, "create_plan must still be requested");
      assert.doesNotMatch(
        processed as string,
        /Do not skip straight to other tools/,
        "the directive must not forbid tool use — that is the deadlock",
      );
      assert.match(processed as string, /act on this turn/i, "the directive must require acting");
    }
  });
});

describe("resume trailer priority", () => {
  const isContinueTrailer = (s: string) => s.startsWith("[If a step was in progress");

  it("keeps continuing the plan when the user is just waving the session on", async () => {
    const { resumeTrailerFor } = await import("../src/toolsProvider");
    for (const t of ["keep going", "continue", "next step", "carry on", "go ahead"]) {
      assert.equal(isContinueTrailer(resumeTrailerFor(t)), true, t);
    }
  });

  it("demotes the pinned plan to context when the user asks for something specific", async () => {
    const { resumeTrailerFor } = await import("../src/toolsProvider");
    // The exact prompts that deadlocked live.
    const wedged = [
      "Phase 2. Make exactly these six tool calls in order, then report each result: 1) write_file",
      "Phase 1 is finished, do not summarise it again. Execute Phase 2 NOW by actually calling the tools.",
      "What is 17 multiplied by 23?",
    ];
    for (const t of wedged) {
      const out = resumeTrailerFor(t);
      assert.equal(isContinueTrailer(out), false, t);
      assert.match(out, /takes priority over the earlier goal/);
      // Points at the call that lets a finished-but-unmarked plan complete and stop pinning.
      assert.match(out, /update_plan_step/);
    }
  });

  it("treats an empty or whitespace-only turn as waving on, not as a new request", async () => {
    const { resumeTrailerFor } = await import("../src/toolsProvider");
    assert.equal(isContinueTrailer(resumeTrailerFor("")), true);
    assert.equal(isContinueTrailer(resumeTrailerFor("   \n\t ")), true);
  });
});

describe("stale plan carry-forward", () => {
  // The size-ratio guard infers conversation identity from message length, so a long first message
  // in a new chat after a short previous chat reads as "same conversation". These are the exact live
  // numbers that carried a stale plan into a fresh chat: 0.3 * 1531 = 459, and the new prompt was 622.
  it("recognizes a fresh chat by structure even when the size ratio says otherwise", async () => {
    const { historyHasPriorAssistantTurns } = await import("../src/toolsProvider");
    const msg = (role: string, text: string) => ({ getRole: () => role, getText: () => text });
    const chat = (msgs: any[]) => ({ getLength: () => msgs.length, at: (i: number) => msgs[i] });

    const longFirstPrompt = "x".repeat(622);
    assert.equal(historyHasPriorAssistantTurns(chat([msg("user", longFirstPrompt)])), false);
    assert.equal(
      historyHasPriorAssistantTurns(chat([msg("user", "hi"), msg("assistant", "hello")])),
      true,
    );
  });

  it("counts tool traffic as a prior turn when the role is unavailable", async () => {
    const { historyHasPriorAssistantTurns } = await import("../src/toolsProvider");
    const withTools = {
      getLength: () => 1,
      at: () => ({ getText: () => "", getToolCallRequests: () => [{ name: "read_file" }], getToolCallResults: () => [] }),
    };
    assert.equal(historyHasPriorAssistantTurns(withTools), true);
  });

  it("fails safe to the previous behavior when the history shape cannot be read", async () => {
    const { historyHasPriorAssistantTurns } = await import("../src/toolsProvider");
    assert.equal(historyHasPriorAssistantTurns(null), true);
    assert.equal(historyHasPriorAssistantTurns(undefined), true);
    assert.equal(historyHasPriorAssistantTurns({}), true);
    assert.equal(historyHasPriorAssistantTurns({ getLength: () => { throw new Error("boom"); }, at: () => null }), true);
  });

  // The plugin process outlives chats, so this is the path a new chat actually takes. Both live
  // reproductions went through here, not the bootstrap branch.
  it("treats the opening turn of a fresh chat as a different conversation whatever the sizes say", async () => {
    const { looksLikeDifferentConversation } = await import("../src/toolsProvider");
    // Short previous chat disabled the guard entirely: 0 <= MIN_SUBSTANTIAL_HISTORY_CHARS.
    assert.equal(looksLikeDifferentConversation(0, 98, "what is 17 multiplied by 23?", false), true);
    // Long opening message cleared the 30% threshold: 0.3 * 1531 = 459 < 622.
    assert.equal(looksLikeDifferentConversation(1531, 622, "x".repeat(622), false), true);
  });

  it("keeps an ongoing conversation intact when a turn has already run", async () => {
    const { looksLikeDifferentConversation } = await import("../src/toolsProvider");
    assert.equal(looksLikeDifferentConversation(1531, 622, "x".repeat(622), true), false);
    // A dramatic shrink with prior turns is still a roll, not a new chat, unless size says otherwise.
    assert.equal(looksLikeDifferentConversation(10000, 100, "short", true), true);
  });

  it("lets the managed-context marker outrank the fresh-chat signal", async () => {
    const { looksLikeDifferentConversation } = await import("../src/toolsProvider");
    // vibeLM re-injects the marker when it rolls, so its presence means same conversation.
    assert.equal(looksLikeDifferentConversation(10000, 100, "[vibeLM:managed-context] rolled", false), false);
  });


  // ---------------------------------------------------------------------------------------------
  // Context governance — Stage 1: making the accounting true.

  it("the tools.contextLength setting actually clamps the effective window", async () => {
    // This is the confirmed shipped bug the audit found: contextLength was the one setting read via
    // a resolver that called ctl.getPluginConfig() with NO argument. The SDK's implementation is
    // `getPluginConfig(configSchematics) { return configSchematics.parse(this.pluginConfig); }` —
    // no default parameter, no guard — so it threw, the bare catch swallowed it, and the resolver
    // returned null every single time. The user-facing "Context Length (tokens)" slider had never
    // taken effect in any shipped build.
    const { getEffectiveContextWindowForTest, setLoadedModelInfoOverride } = await import("../src/toolsProvider") as any;
    setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: 32768 });
    try {
      assert.equal(await getEffectiveContextWindowForTest(makeCtl({ contextLength: 8192 })), 8192, "a configured window below the model's must be honored");
      assert.equal(await getEffectiveContextWindowForTest(makeCtl({ contextLength: 0 })), 32768, "0 means 'use the model's own context length'");
      assert.equal(
        await getEffectiveContextWindowForTest(makeCtl({ contextLength: 262144 })),
        32768,
        "a setting above the model's real window is clamped — believing it would defer every action until after the hard limit was already breached",
      );
    } finally {
      setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: null });
    }
  });

  it("the plugin-config double refuses a schematics-less call, and no resolver makes one", async () => {
    // The bug above survived because makeCtl accepted `getPluginConfig()` with no argument — a
    // double strictly more permissive than the real SDK. It now throws exactly where the SDK throws,
    // which turns that whole class of bug into a test failure instead of a silent shipped no-op.
    const ctl = makeCtl({ maxOrchestratorTurns: 7, contextLength: 4096 });
    assert.throws(() => ctl.getPluginConfig(), TypeError, "the double must reject the call shape that broke contextLength");

    // And every resolver that reads plugin config must pass it, i.e. still read real values back.
    const { getEffectiveContextWindowForTest, toolsProvider, resolveSessionStateFromHistory, setLoadedModelInfoOverride } = await import("../src/toolsProvider") as any;
    setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: 32768 });
    try {
      assert.equal(await getEffectiveContextWindowForTest(ctl), 4096);
      await resolveSessionStateFromHistory(ctl, true);
      const tools = await toolsProvider(ctl);
      assert.ok(tools.length > 0, "the tool assembly must survive a strict getPluginConfig double");
    } finally {
      setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: null });
    }
  });

  it("counts prompt tokens through the model's own tokenizer, and falls back cleanly without one", async () => {
    const { countPromptTokens, estimateTokens, __resetTokenSourceCapabilityCacheForTests } = await import("../src/toolsProvider") as any;
    __resetTokenSourceCapabilityCacheForTests();

    // An LLM exposes applyPromptTemplate + countTokens, so the count includes template scaffolding.
    const templated = "<|im_start|>user\nhello<|im_end|>";
    const llm: any = {
      identifier: "stub-llm",
      applyPromptTemplate: async () => templated,
      countTokens: async (text: string) => text.split(/\s+/).filter(Boolean).length,
    };
    const chatLike = { toString: () => "user: hello" };
    const exact = await countPromptTokens({ tokenSource: async () => llm }, chatLike);
    assert.equal(exact.exact, true, "a real tokenizer must be used when one is reachable");
    assert.equal(exact.templated, true, "and the templated prompt is what gets counted");
    assert.equal(exact.tokens, await llm.countTokens(templated));

    // An LLMGeneratorHandle has neither method. Falling back is correct; pretending is not.
    __resetTokenSourceCapabilityCacheForTests();
    const generator: any = { identifier: "stub-generator" };
    const text = "user: hello there, this is a plain string prompt";
    const fallback = await countPromptTokens({ tokenSource: async () => generator }, text);
    assert.equal(fallback.exact, false, "a generator handle has no tokenizer — the estimate must be flagged as an estimate");
    assert.equal(fallback.tokens, estimateTokens(text));

    // No token source at all (the preprocessor may run before one exists) must not throw.
    __resetTokenSourceCapabilityCacheForTests();
    const none = await countPromptTokens({}, text);
    assert.equal(none.exact, false);
    assert.equal(none.tokens, estimateTokens(text));
  });

  it("counts the tool definitions, which are re-sent in full on every single turn", async () => {
    const { measureToolSchemaTokens, serializeToolSchemas, __resetToolSchemaTokenCacheForTests } = await import("../src/toolsProvider") as any;
    const { z } = await import("zod");
    __resetToolSchemaTokenCacheForTests();

    const one = [{ type: "function", name: "read_file", description: "Reads a file from the workspace.", parametersSchema: z.object({ filePath: z.string() }) }];
    const two = [...one, { type: "function", name: "write_file", description: "Writes a file into the workspace, creating parent directories.", parametersSchema: z.object({ filePath: z.string(), content: z.string() }) }];

    assert.equal(measureToolSchemaTokens([]), 0, "no tools cost no tokens");
    const oneCost = measureToolSchemaTokens(one);
    const twoCost = measureToolSchemaTokens(two);
    assert.ok(oneCost > 0, "a tool definition is not free");
    assert.ok(twoCost > oneCost, "adding a tool must raise the measured cost — this is the number the budget deducts");

    // The serialization must carry the parameter schema, not just the name: the parameters are most
    // of the payload, and a measurement that ignored them would understate the largest consumer.
    assert.match(serializeToolSchemas(two), /filePath/, "parameter schemas are part of what LM Studio receives");
  });

  it("prunes tool definitions to their budget without ever withholding a core or in-use tool", async () => {
    const { pruneToolsToSchemaBudget, measureToolSchemaTokens, __resetToolSchemaTokenCacheForTests } = await import("../src/toolsProvider") as any;
    const { z } = await import("zod");
    __resetToolSchemaTokenCacheForTests();

    const make = (name: string, padding: number) => ({
      type: "function",
      name,
      description: "d".repeat(padding),
      parametersSchema: z.object({ value: z.string() }),
    });
    // compact_context and read_file are always-on; ssh_exec is protected as recently used.
    const tools = [
      make("compact_context", 400),
      make("read_file", 400),
      make("ssh_exec", 4000),
      make("debug_capture_state", 4000),
      make("generate_password", 4000),
    ];

    const unlimited = pruneToolsToSchemaBudget(tools, 0, new Set<string>());
    assert.equal(unlimited.withheld.length, 0, "a budget of 0 means no cap and no pruning");
    assert.equal(unlimited.tools.length, tools.length);

    const budget = Math.floor(measureToolSchemaTokens(tools) / 2);
    const pruned = pruneToolsToSchemaBudget(tools, budget, new Set(["ssh_exec"]));
    assert.ok(pruned.withheld.length > 0, "a budget below the total cost must actually withhold something");
    assert.ok(pruned.toolSchemaTokens <= budget, `pruning must reach the budget (${pruned.toolSchemaTokens} > ${budget})`);
    for (const protectedName of ["compact_context", "read_file", "ssh_exec"]) {
      assert.ok(
        pruned.tools.some((t: any) => t.name === protectedName),
        `${protectedName} must survive pruning — dropping compact_context because context is tight, or a tool the model just used, is the failure this exists to prevent`,
      );
    }
    assert.ok(pruned.withheld.every((name: string) => !["compact_context", "read_file", "ssh_exec"].includes(name)));
  });

  it("learns the template overhead its own estimate cannot see, and survives a session-state write", async () => {
    const { calibrateAgainstMeasuredPrompt, calibrationRatioFor, __resetCalibrationCacheForTests } = await import("../src/toolsProvider") as any;
    const rsPath = resolve(CONFIG_DIR, "runtime-state.json");
    if (existsSync(rsPath)) rmSync(rsPath);
    __resetCalibrationCacheForTests();

    const key = `cascade-calibration-${Date.now()}`;
    assert.equal(calibrationRatioFor(key), 1, "an unknown model is uncorrected, not guessed at");

    // The engine reports 20% more prompt tokens than vibeLM predicted: that difference is the chat
    // template plus whatever else sits downstream of anything a plugin can observe.
    const entry = calibrateAgainstMeasuredPrompt(key, 10_000, 12_000);
    assert.ok(entry, "a plausible observation must be recorded");
    assert.ok(entry.ratio > 1, `the learned ratio must move toward the measurement (got ${entry?.ratio})`);
    assert.ok(calibrationRatioFor(key) > 1, "and be applied to later estimates");

    // Implausible observations are rejected rather than allowed to poison the budget.
    const before = calibrationRatioFor(key);
    assert.equal(calibrateAgainstMeasuredPrompt(key, 10, 5000), null, "a predicted count too small to be meaningful is ignored");
    assert.equal(calibrateAgainstMeasuredPrompt(key, 10_000, 500_000), null, "an absurd ratio is a measurement artifact, not a template overhead");
    assert.equal(calibrationRatioFor(key), before, "and neither may move the learned ratio");

    // The calibration shares runtime-state.json with the session state, which is rewritten
    // wholesale on every turn. Without an explicit carry-over that write erases everything learned.
    const { resolveSessionStateFromHistory } = await import("../src/toolsProvider");
    await resolveSessionStateFromHistory(makeCtl(), true);
    __resetCalibrationCacheForTests();
    assert.ok(
      calibrationRatioFor(key) > 1,
      "a session-state write must not wipe the calibration table that lives in the same file",
    );
  });

});

// -------------------------------------------------------------------------------------------
// Stage 2 — the context governor.
//
// This is the hook that broke v0.2.9–0.2.11, so the tests here are weighted toward the two things
// that actually went wrong then: what reaches the visible chat bubble, and what happens when the
// handler fails. Everything else about the governor is a budgeting question Stage 1 already covers.
describe("context governor", () => {
  function makeGovernorCtl(options: {
    history: Array<{ role: string; content: string }>;
    act: (chat: any, tools: any[], opts: any) => Promise<any>;
  }) {
    const visible: string[] = [];
    const statusText: string[] = [];
    let actCalls = 0;
    const ctl: any = {
      ...makeCtl(),
      pullHistory: async () => {
        const { Chat } = await import("@lmstudio/sdk");
        return Chat.from(options.history as any);
      },
      guardAbort: () => {},
      createStatus: () => ({
        setText: (text: string) => statusText.push(text),
        setState: (state: any) => statusText.push(state?.text ?? ""),
      }),
      createContentBlock: () => ({
        appendText: (text: string) => visible.push(text),
      }),
      tokenSource: async () => ({
        identifier: "governor-stub",
        act: async (chat: any, tools: any[], opts: any) => {
          actCalls++;
          return options.act(chat, tools, opts);
        },
      }),
    };
    return { ctl, visible, statusText, actCalls: () => actCalls };
  }

  // The exact shape that defeats buffered-text cleanup: the opening tag, the reasoning prose and
  // the closing tag arrive as three separate fragments, so no regex over any single fragment (and
  // stripModelArtifacts' THINK_BLOCK needs both tags in one string) can ever remove them.
  const THINKING_STREAM = [
    { content: "<think>", tokensCount: 1, reasoningType: "reasoningStartTag" },
    { content: "The user wants a greeting. ", tokensCount: 6, reasoningType: "reasoning" },
    { content: "I should be brief.", tokensCount: 5, reasoningType: "reasoning" },
    { content: "</think>", tokensCount: 1, reasoningType: "reasoningEndTag" },
    { content: "Hello.", tokensCount: 2, reasoningType: "none" },
  ];

  it("routes fragments by reasoningType, never by regex", async () => {
    const { fragmentChannel } = await import("../src/contextGovernor");
    assert.equal(fragmentChannel({ reasoningType: "none" }), "visible");
    for (const type of ["reasoning", "reasoningStartTag", "reasoningEndTag"]) {
      assert.equal(fragmentChannel({ reasoningType: type }), "reasoning", `${type} must never be rendered as assistant text`);
    }
    // A fragment type this build has not heard of is likelier to be a new non-answer channel than a
    // new kind of answer, and hiding text beats leaking scaffolding into the user's chat.
    assert.equal(fragmentChannel({ reasoningType: "somethingNew" }), "reasoning");
    assert.equal(fragmentChannel(undefined), "reasoning");
  });

  it("keeps <think> out of the chat bubble when the tags stream as separate fragments", async () => {
    const { runContextGovernor } = await import("../src/contextGovernor");
    const { setLoadedModelInfoOverride } = await import("../src/toolsProvider") as any;
    setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: 32768 });
    try {
      const harness = makeGovernorCtl({
        history: [{ role: "user", content: "say hi" }],
        act: async (_chat, _tools, opts) => {
          for (const fragment of THINKING_STREAM) opts.onPredictionFragment?.(fragment);
          opts.onRoundEnd?.(0);
          opts.onPredictionCompleted?.({ stats: { promptTokensCount: 120 } });
        },
      });
      await runContextGovernor(harness.ctl, null);
      const rendered = harness.visible.join("");
      assert.equal(rendered, "Hello.", `only the answer may reach the chat bubble, got ${JSON.stringify(rendered)}`);
      assert.ok(!rendered.includes("<think>") && !rendered.includes("</think>"), "raw reasoning tags must never be rendered");
    } finally {
      setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: null });
    }
  });

  it("gives the model tools and never asks .act for a single round, which would strip them", async () => {
    const { runContextGovernor } = await import("../src/contextGovernor");
    const { setLoadedModelInfoOverride } = await import("../src/toolsProvider") as any;
    setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: 32768 });
    let seenTools: any[] = [];
    let seenOpts: any = null;
    try {
      const harness = makeGovernorCtl({
        history: [{ role: "user", content: "read a file" }],
        act: async (_chat, tools, opts) => {
          seenTools = tools;
          seenOpts = opts;
          opts.onPredictionFragment?.({ content: "ok", tokensCount: 1, reasoningType: "none" });
        },
      });
      await runContextGovernor(harness.ctl, null);
      assert.ok(seenTools.length > 0, "owning the loop means passing vibeLM's own tools to .act");
      // `.act` forbids tool use in the LAST round, so maxPredictionRounds: 1 silently removes every
      // tool from the model — the reason rounds are re-governed between .act calls, not inside one.
      assert.ok(seenOpts.maxPredictionRounds >= 2, `a one-round act would disable tools (got ${seenOpts?.maxPredictionRounds})`);
      assert.equal(seenOpts.contextOverflowPolicy, "truncateMiddle", "the pinned head is what a rolling window would drop first");
    } finally {
      setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: null });
    }
  });

  it("fails open: a throw inside the governed loop still answers the user", async () => {
    // Registration is one-shot, so a mid-turn failure cannot hand the turn back to LM Studio's own
    // loop. Falling back means doing what that loop does: untouched history, same tools, same
    // fragment routing — anything else leaves the user staring at an empty bubble.
    const { runContextGovernor } = await import("../src/contextGovernor");
    const { setLoadedModelInfoOverride } = await import("../src/toolsProvider") as any;
    setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: 32768 });
    try {
      let attempt = 0;
      const harness = makeGovernorCtl({
        history: [{ role: "user", content: "say hi" }],
        act: async (_chat, _tools, opts) => {
          attempt++;
          if (attempt === 1) throw new Error("governed act exploded");
          for (const fragment of THINKING_STREAM) opts.onPredictionFragment?.(fragment);
        },
      });
      await runContextGovernor(harness.ctl, null);
      assert.equal(harness.actCalls(), 2, "the failure must be retried on the ungoverned path");
      assert.equal(harness.visible.join(""), "Hello.", "and the fallback must route fragments exactly as carefully");
    } finally {
      setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: null });
    }
  });

  it("plans a view that keeps the newest turn, condenses the middle and never orphans a tool result", async () => {
    const { planGovernedView, CHUNK_MESSAGES } = await import("../src/contextGovernor");
    const messages: Array<{ role: string; text: string; toolNames?: string[] }> = [];
    for (let i = 0; i < 40; i++) {
      messages.push({ role: "user", text: `question ${i} ${"x".repeat(400)}` });
      messages.push({ role: "assistant", text: `calling a tool for ${i}`, toolNames: ["read_file"] });
      messages.push({ role: "tool", text: `result ${i} ${"y".repeat(400)}` });
    }
    const plan = planGovernedView(messages, { fixedTokens: 100, targetTokens: 2000 });

    assert.ok(plan.tailStart > 0, "an over-budget conversation must actually be condensed");
    assert.ok(plan.tailStart < messages.length, "the newest turn always survives, whatever it costs");
    assert.notEqual(messages[plan.tailStart].role, "tool", "a tail opening on a tool result has no matching request and most chat templates reject it");
    assert.ok(plan.summaryBlock && plan.summaryBlock.includes("read_file"), "condensed tool exchanges must still say which tool ran");
    assert.ok(plan.estimatedTokens <= 2000, `the plan must fit the floor it was given (got ${plan.estimatedTokens})`);

    // Sizing runs against the compaction floor, not the trigger, so the very next turn does not
    // immediately re-trigger compaction. That hysteresis is the whole point of the two-line band.
    const chunks = Math.ceil(plan.tailStart / CHUNK_MESSAGES);
    assert.ok(plan.droppedChunks < chunks, "dropping every chunk would mean the summary budget is unusable");

    // A short conversation is passed through untouched: the governed view is a lossy transform and
    // there is no reason to pay for it while the window has room.
    const short = planGovernedView(messages.slice(0, 2), { fixedTokens: 10, targetTokens: 100_000 });
    assert.equal(short.tailStart, 0, "nothing may be condensed when everything fits");
    assert.equal(short.summaryBlock, null);
  });

  it("bounds a single message that is larger than the whole budget", async () => {
    // The bug this pins: "the newest message always survives, whatever it costs" made every other
    // bound in the planner defeasible by one oversized tool result. web_fetch caps itself at 4096
    // tokens; read_file, bash_terminal and search_files do not. Measured before the fix — a 40k-token
    // result planned to 45,014 tokens against an 8192-token window, and the run breached live at
    // 9,223 tokens fetching one ordinary web page.
    const { planGovernedView } = await import("../src/contextGovernor");
    const count = (text: string) => Math.ceil(text.length / 4);
    const target = 1355;   // the governor's own floor on an 8192 window, from the live logs
    const fixed = 200;

    for (const size of [4_096, 40_000]) {
      const plan = planGovernedView(
        [
          { role: "user", text: "Read the big log and summarise it." },
          { role: "assistant", text: "read_file(app.log)", toolNames: ["read_file"] },
          { role: "tool", text: "X".repeat(size * 4) },
        ] as any,
        { fixedTokens: fixed, targetTokens: target, countTokens: count },
      );
      assert.ok(
        plan.estimatedTokens <= target,
        `a ${size}-token message must not escape the ${target}-token floor (got ${plan.estimatedTokens})`,
      );
      const bounded = plan.boundedText.get(2);
      assert.ok(bounded, "the oversized message must be bounded, not dropped and not passed through");
      assert.ok(bounded!.length < size * 4, "the bound must actually shrink it");
      assert.match(bounded!, /elided by the context governor/, "an elision must be visible to the model");
    }
  });

  it("never truncates a tool-call request, which would misstate what was called", async () => {
    const { planGovernedView } = await import("../src/contextGovernor");
    const count = (text: string) => Math.ceil(text.length / 4);
    const plan = planGovernedView(
      [
        { role: "user", text: "go" },
        { role: "assistant", text: "X".repeat(40_000), toolNames: ["bash_terminal"] },
      ] as any,
      { fixedTokens: 100, targetTokens: 1355, countTokens: count },
    );
    assert.equal(plan.boundedText.get(1), undefined, "a tool-call request must be left intact");
  });

  it("condenses inside the current turn when one request overruns the whole budget", async () => {
    const { planGovernedView } = await import("../src/contextGovernor");
    // One user request, then a long agentic grind. None of that tool work can be condensed as
    // "earlier history" — it belongs to the message being answered — so without in-turn condensation
    // the tail grows with the turn. Live, an 8192-token budget measured a 9981-token history and
    // still sent 8899 tokens.
    const messages: Array<{ role: string; text: string; toolNames?: string[] }> = [
      { role: "user", text: "build the whole app and keep going until it is solid" },
    ];
    for (let i = 0; i < 40; i++) {
      messages.push({ role: "assistant", text: `step ${i} ${"a".repeat(400)}`, toolNames: ["bash_terminal"] });
      messages.push({ role: "tool", text: `output ${i} ${"o".repeat(400)}` });
    }

    const target = 900;
    const plan = planGovernedView(messages, { fixedTokens: 100, targetTokens: target });

    assert.equal(messages[plan.tailStart].role, "user", "the request itself is never condensed away");
    assert.ok(plan.tailResumeAt > plan.tailStart + 1, "the middle of an oversized turn must be condensed too");
    assert.notEqual(messages[plan.tailResumeAt].role, "tool", "the tail must not resume on a tool result whose request was just condensed");
    assert.ok(plan.summaryBlock?.includes("Work already done on the request below"), "and what was condensed has to be stated, not silently dropped");
    assert.ok(plan.estimatedTokens <= target, `the plan must fit the floor it was given (got ${plan.estimatedTokens})`);

    // A turn that fits is left completely alone — no gap, no in-turn block.
    const small = planGovernedView(messages.slice(0, 3), { fixedTokens: 10, targetTokens: 100_000 });
    assert.equal(small.tailResumeAt, small.tailStart + 1, "nothing may be condensed inside a turn that already fits");
  });

  it("sizes the pinned head against the compaction floor, not the whole window", async () => {
    const { governorHeadBudgetChars } = await import("../src/contextGovernor");
    const { headBudgetChars, estimateTokens, compactionBand } = await import("../src/contextBudget");
    const window = 8192;
    const band = compactionBand(window, { reservedOutputTokens: 1024, toolSchemaTokens: 4340, safetyMargin: 256 }, 0.75, 0.55);

    // The window-sized budget is what the preprocessor's spine uses, and inside a rebuilt view it is
    // larger than the entire floor — so the head alone would spend the budget the tail needs.
    assert.ok(estimateTokens("x".repeat(headBudgetChars(window))) > band.compactDownToTokens,
      "this test is pointless unless the window-sized head really does overrun the floor");
    assert.ok(estimateTokens("x".repeat(governorHeadBudgetChars(band.compactDownToTokens))) < band.compactDownToTokens / 2,
      "the head must leave most of the floor for the summary and the verbatim tail");
  });

  it("keeps a user turn in the view even when the tail is all tool work", async () => {
    const { planGovernedView } = await import("../src/contextGovernor");
    // The shape a long agentic turn actually produces: one question, then the model grinding through
    // tool calls. A tail sized to the floor lands entirely inside the tool work, and every other
    // piece of the view — head, digest, condensed middle — is a system message. Send that and the
    // chat template refuses it outright: "No user query found in messages.".
    const messages: Array<{ role: string; text: string; toolNames?: string[] }> = [
      { role: "user", text: `build the thing ${"q".repeat(400)}` },
    ];
    for (let i = 0; i < 30; i++) {
      messages.push({ role: "assistant", text: `step ${i} ${"a".repeat(400)}`, toolNames: ["bash_terminal"] });
      messages.push({ role: "tool", text: `output ${i} ${"o".repeat(400)}` });
    }
    const plan = planGovernedView(messages, { fixedTokens: 100, targetTokens: 800 });
    const view = messages.slice(plan.tailStart);
    assert.ok(view.some((m) => m.role === "user"), "the rebuilt view must carry the request it is answering");
    assert.equal(messages[plan.tailStart].role, "user", "and the tail should open on it, not mid-exchange");

    // Verified against qwen3.5 through `.act`: [assistant, user] raises "No user query found in
    // messages." even though a user turn is present, so "contains a user message" is not enough —
    // the first non-system message the template sees has to be the user's.
    const midExchange: Array<{ role: string; text: string }> = [
      { role: "user", text: "the original request" },
      { role: "assistant", text: `thinking out loud ${"t".repeat(2000)}` },
      { role: "user", text: "and the follow-up" },
    ];
    const tight = planGovernedView(midExchange, { fixedTokens: 0, targetTokens: 120 });
    assert.equal(midExchange[tight.tailStart].role, "user", "a budget that lands mid-exchange must still open the tail on a user turn");
  });

  it("caches chunk summaries by content hash and always derives them from the originals", async () => {
    const { summarizeChunk, __resetChunkSummaryCacheForTests } = await import("../src/contextGovernor");
    __resetChunkSummaryCacheForTests();
    const chunk = [
      { role: "user", text: "find the config loader" },
      { role: "assistant", text: "looking", toolNames: ["search_files"] },
    ];
    const first = summarizeChunk(chunk);
    const second = summarizeChunk(chunk.map((m) => ({ ...m })));
    assert.equal(first, second, "identical content must hit the cache rather than being re-derived");
    assert.ok(first.includes("search_files"));

    const changed = summarizeChunk([{ ...chunk[0], text: "find the config writer" }, chunk[1]]);
    assert.notEqual(changed, first, "a content change must produce a new summary, not a stale cached one");

    // Summarizing a summary is how re-compaction degrades a conversation into noise: each pass
    // loses more, and nothing can be recovered. Re-deriving from the original always costs the same.
    const resummarized = summarizeChunk([{ role: "system", text: first }]);
    assert.notEqual(resummarized, first, "a summary of a summary must be a distinct (and unused) artifact");
    assert.equal(summarizeChunk(chunk), first, "the original chunk still maps to its own summary");
  });

  it("rebuilds an over-budget history as head + digest + condensed middle + verbatim tail", async () => {
    const { buildGovernedView } = await import("../src/contextGovernor");
    const { setLoadedModelInfoOverride } = await import("../src/toolsProvider") as any;
    const { Chat } = await import("@lmstudio/sdk");
    setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: 4096 });
    try {
      const messages: Array<{ role: string; content: string }> = [{ role: "system", content: "You are a helpful assistant." }];
      for (let i = 0; i < 30; i++) {
        messages.push({ role: "user", content: `question ${i} ${"x".repeat(300)}` });
        messages.push({ role: "assistant", content: `answer ${i} ${"y".repeat(300)}` });
      }
      const newest = "the very last thing the user said";
      messages.push({ role: "user", content: newest });
      const history = Chat.from(messages as any);

      // A real tokenizer is reachable here, so the decision is made on a measured count.
      const ctl: any = {
        ...makeCtl(),
        pullHistory: async () => history,
        tokenSource: async () => ({ identifier: "governed-view-stub", countTokens: async (t: string) => Math.ceil(t.length / 4) }),
      };
      const settings = {
        contextLength: null,
        reservedOutputTokens: 1024,
        toolSchemaBudget: 0,
        compactionThreshold: 0.75,
        compactionFloor: 0.55,
      };

      const view = await buildGovernedView(ctl, history, [], settings as any);
      assert.equal(view.exact, true, "the view must be decided on a measured count when a tokenizer is reachable");
      assert.equal(view.governed, true, `a ${view.promptTokens}-token history must be condensed against a ${view.compactAtTokens} trigger`);
      assert.ok(view.compactDownToTokens < view.compactAtTokens, "compaction must aim below its own trigger, or it re-fires next turn");
      assert.ok(view.viewTokens <= view.compactDownToTokens, `the rebuilt view must reach the floor (${view.viewTokens} > ${view.compactDownToTokens})`);

      const rebuilt = view.chat.getMessagesArray();
      assert.ok(rebuilt.length < history.getMessagesArray().length, "the whole point is that fewer tokens are sent");
      assert.equal(rebuilt[0].getRole(), "system", "the original system prompt stays at the head");
      assert.equal(
        rebuilt[rebuilt.length - 1].getText(),
        newest,
        "the newest turn is never condensed — a view without the user's current message is worse than an over-budget one",
      );

      // Under the trigger the history is passed through untouched: the governed view is lossy and
      // there is no reason to pay for it while the window has room.
      const short = Chat.from([{ role: "user", content: "hi" }] as any);
      const passthrough = await buildGovernedView(ctl, short, [], settings as any);
      assert.equal(passthrough.governed, false);
      assert.equal(passthrough.chat, short, "an under-budget history must be handed on byte-for-byte");
    } finally {
      setLoadedModelInfoOverride({ arch: "qwen3_5", loadedContextLength: null });
    }
  });

  it("stays off unless config.json explicitly asks for it", async () => {
    const { isContextGovernorEnabled } = await import("../src/contextGovernor");
    try {
      makeConfig();
      assert.equal(isContextGovernorEnabled(), false, "the default must be the tools provider, which cannot break rendering");
      makeConfig({ contextGovernor: false });
      assert.equal(isContextGovernorEnabled(), false);
      makeConfig({ contextGovernor: "yes" as any });
      assert.equal(isContextGovernorEnabled(), false, "only a real boolean true counts — a truthy string is a typo, not consent");
      makeConfig({ contextGovernor: true });
      assert.equal(isContextGovernorEnabled(), true);
    } finally {
      makeConfig();
    }
  });
});
