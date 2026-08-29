import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

// The gate is read from vibeLM's own config.json, whose location is fixed when src/dataPaths.ts is
// first imported — so the data dir has to be redirected before any dynamic import below.
const DATA_DIR = resolve(tmpdir(), `vibelm-index-data-${Date.now()}`);
process.env.VIBE_LM_DATA_DIR = DATA_DIR;

function writeGate(contextGovernor: boolean | undefined) {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  const config: Record<string, unknown> = { workspacePath: DATA_DIR };
  if (contextGovernor !== undefined) config.contextGovernor = contextGovernor;
  writeFileSync(resolve(DATA_DIR, "config.json"), JSON.stringify(config, null, 2));
}

// main() registers exactly one generation-loop owner. The two are mutually exclusive in the SDK:
// entry.ts throws "PredictionLoopHandler cannot be used with a tools provider" if both are present,
// and a throw out of main() means initCompleted() is never called — which the user sees as a plugin
// wedged on "Initializing plugin…".
//
// withToolsProvider is the safe half: it leaves rendering, reasoning-channel routing and tool-call
// parsing to LM Studio. withPredictionLoopHandler takes all three, which is how v0.2.9–0.2.11
// leaked reasoning prose and raw <think>/</think> tags into the chat bubble. So the governor is
// off unless config.json says otherwise, and the invariant asserted here is "exactly one of the
// two, never both, and the tools provider whenever the gate is off".
function makePluginContextSpy(options: { throwOnPredictionLoopHandler?: boolean } = {}) {
  const calls = {
    withToolsProvider: 0,
    withPredictionLoopHandler: 0,
    withPromptPreprocessor: 0,
    withConfigSchematics: 0,
  };
  const context: any = {
    withConfigSchematics: () => { calls.withConfigSchematics++; return context; },
    withGlobalConfigSchematics: () => context,
    withToolsProvider: () => { calls.withToolsProvider++; return context; },
    withPredictionLoopHandler: () => {
      calls.withPredictionLoopHandler++;
      if (options.throwOnPredictionLoopHandler) throw new Error("PredictionLoopHandler cannot be used with a tools provider");
      return context;
    },
    withPromptPreprocessor: () => { calls.withPromptPreprocessor++; return context; },
    withGenerator: () => context,
  };
  return { context, calls };
}

async function runMain(spy: ReturnType<typeof makePluginContextSpy>) {
  const { main } = await import("../src/index");
  await main(spy.context);
  return spy.calls;
}

describe("index.ts main() registration", () => {
  before(() => { writeGate(undefined); });
  beforeEach(() => { writeGate(undefined); });
  after(() => { rmSync(DATA_DIR, { recursive: true, force: true }); });

  it("registers withToolsProvider exactly once by default, so LM Studio owns the generation loop", async () => {
    const calls = await runMain(makePluginContextSpy());
    assert.equal(calls.withToolsProvider, 1);
  });

  it("does not register withPredictionLoopHandler unless the gate is explicitly on", async () => {
    const calls = await runMain(makePluginContextSpy());
    assert.equal(
      calls.withPredictionLoopHandler,
      0,
      "the prediction loop handler owns fragment rendering; it must stay off unless asked for",
    );
  });

  it("treats a config.json with contextGovernor: false as off", async () => {
    writeGate(false);
    const calls = await runMain(makePluginContextSpy());
    assert.equal(calls.withPredictionLoopHandler, 0);
    assert.equal(calls.withToolsProvider, 1);
  });

  it("registers the prediction loop handler INSTEAD of the tools provider when the gate is on", async () => {
    writeGate(true);
    const calls = await runMain(makePluginContextSpy());
    assert.equal(calls.withPredictionLoopHandler, 1);
    assert.equal(
      calls.withToolsProvider,
      0,
      "both registrations at once is the error entry.ts throws on, which wedges the plugin at startup",
    );
  });

  it("falls back to the tools provider when registering the governor throws", async () => {
    writeGate(true);
    const spy = makePluginContextSpy({ throwOnPredictionLoopHandler: true });
    const calls = await runMain(spy);
    assert.equal(calls.withPredictionLoopHandler, 1, "it must have been attempted");
    assert.equal(calls.withToolsProvider, 1, "and the failure must not leave the plugin with no tools");
  });

  it("registers exactly one generation-loop owner however the gate is set", async () => {
    for (const gate of [undefined, false, true]) {
      writeGate(gate as boolean | undefined);
      const calls = await runMain(makePluginContextSpy());
      assert.equal(
        calls.withToolsProvider + calls.withPredictionLoopHandler,
        1,
        `gate=${String(gate)} must produce exactly one registration`,
      );
    }
  });

  it("registers config schematics and the prompt preprocessor", async () => {
    const calls = await runMain(makePluginContextSpy());
    assert.equal(calls.withConfigSchematics, 1);
    assert.equal(calls.withPromptPreprocessor, 1);
  });
});
